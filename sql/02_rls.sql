-- 02_rls.sql  (Digital Vote) - Row Level Security + privileges
-- Run AFTER 01_tables.sql and BEFORE 03_functions.sql.

-- ---------- helper functions used by the policies ----------
create or replace function public.is_admin()
returns boolean language sql stable security definer
set search_path = public, pg_temp as $$
  select exists (select 1 from public.profiles
                 where id = auth.uid() and role = 'admin');
$$;

create or replace function public.my_student_id()
returns text language sql stable security definer
set search_path = public, pg_temp as $$
  select student_id from public.profiles where id = auth.uid();
$$;

-- ---------- turn RLS on for EVERY table ----------
alter table public.profiles             enable row level security;
alter table public.students             enable row level security;
alter table public.elections            enable row level security;
alter table public.positions            enable row level security;
alter table public.candidates           enable row level security;
alter table public.election_eligibility enable row level security;
alter table public.voter_status         enable row level security;
alter table public.ballots              enable row level security;
alter table public.results              enable row level security;
alter table public.audit_logs           enable row level security;
alter table public.proctoring_events    enable row level security;
alter table public.system_settings      enable row level security;

-- ---------- start from ZERO privileges, then grant only what is needed ----------
revoke all on all tables    in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;

grant select on public.profiles, public.students, public.election_eligibility,
                public.voter_status, public.audit_logs, public.proctoring_events,
                public.system_settings
      to authenticated;
grant select on public.elections, public.positions, public.candidates, public.results
      to anon, authenticated;

-- profiles: a user may change ONLY avatar and preferences (never role)
grant update (avatar_url, preferences) on public.profiles to authenticated;

-- elections: status can NEVER be written directly (only by the functions)
grant insert (title, description, start_at, end_at, created_by) on public.elections to authenticated;
grant update (title, description, start_at, end_at)             on public.elections to authenticated;
grant delete on public.elections to authenticated;

-- admin-managed tables (the policies below limit these to admins)
grant insert, update, delete on public.students, public.positions, public.candidates,
      public.system_settings to authenticated;
grant insert, delete on public.election_eligibility to authenticated;

-- ballots: NOTHING granted to anyone. audit_logs / voter_status / results /
-- proctoring_events: no write privileges at all (functions only).

-- ---------- policies ----------
-- profiles
create policy profiles_select on public.profiles for select to authenticated
  using (id = (select auth.uid()) or (select public.is_admin()));
create policy profiles_update_own on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

-- students
create policy students_admin_all on public.students for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));
create policy students_select_own on public.students for select to authenticated
  using (student_id = (select public.my_student_id()));

-- election_eligibility
create policy elig_admin_all on public.election_eligibility for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));
create policy elig_select_own on public.election_eligibility for select to authenticated
  using (student_id = (select public.my_student_id()));

-- elections (public read; admin write; delete only while upcoming)
create policy elections_read on public.elections for select to anon, authenticated using (true);
create policy elections_insert on public.elections for insert to authenticated
  with check ((select public.is_admin()) and created_by = (select auth.uid()));
create policy elections_update on public.elections for update to authenticated
  using ((select public.is_admin()) and status in ('upcoming','active'))
  with check ((select public.is_admin()));
create policy elections_delete on public.elections for delete to authenticated
  using ((select public.is_admin()) and status = 'upcoming');

-- positions and candidates (public read; admin write)
create policy positions_read on public.positions for select to anon, authenticated using (true);
create policy positions_admin_write on public.positions for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));
create policy candidates_read on public.candidates for select to anon, authenticated using (true);
create policy candidates_admin_write on public.candidates for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));

-- voter_status: who voted (never what). Own row, or admin.
create policy voter_status_select on public.voter_status for select to authenticated
  using (user_id = (select auth.uid()) or (select public.is_admin()));

-- ballots: RLS on + zero policies + zero privileges = nobody can touch it.

-- results: only for PUBLISHED elections
create policy results_read on public.results for select to anon, authenticated
  using (exists (select 1 from public.elections e
                 where e.id = results.election_id and e.status = 'published'));

-- audit_logs and proctoring_events: admin read only
create policy audit_admin_read on public.audit_logs for select to authenticated
  using ((select public.is_admin()));
create policy proctoring_admin_read on public.proctoring_events for select to authenticated
  using ((select public.is_admin()));

-- system_settings: any logged-in user reads (the voting page needs the proctoring switches); admin writes
create policy settings_read on public.system_settings for select to authenticated using (true);
create policy settings_admin_write on public.system_settings for all to authenticated
  using ((select public.is_admin())) with check ((select public.is_admin()));

-- ---------- audit log is append-only, even for powerful roles ----------
create or replace function public.audit_no_change()
returns trigger language plpgsql as $$
begin
  raise exception 'audit_logs is append-only';
end $$;
create trigger audit_immutable before update or delete on public.audit_logs
  for each row execute function public.audit_no_change();
create trigger audit_no_truncate before truncate on public.audit_logs
  for each statement execute function public.audit_no_change();

-- ---------- ballot structure is frozen once an election leaves 'upcoming' ----------
create or replace function public.guard_ballot_structure()
returns trigger language plpgsql security definer
set search_path = public, pg_temp as $$
declare v_id uuid; v_status text;
begin
  if tg_op = 'DELETE' then v_id := old.election_id; else v_id := new.election_id; end if;
  select status into v_status from public.elections where id = v_id;
  if found and v_status <> 'upcoming' then
    raise exception 'election_locked';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
create trigger positions_guard  before insert or update or delete on public.positions
  for each row execute function public.guard_ballot_structure();
create trigger candidates_guard before insert or update or delete on public.candidates
  for each row execute function public.guard_ballot_structure();
