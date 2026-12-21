-- 09_admin.sql  (Digital Vote, Phase 6) - admin portal support
-- Run AFTER 01-03. Safe to run more than once.
--   1. Automatic audit entries (written by the DATABASE, so the browser cannot skip or fake them)
--   2. set_election_eligibility(): who may vote in an election
--   3. Admin-only numbers: summary, live monitor, voting activity, turnout by department
-- No function here can reveal who voted for whom.

-- ================= 1. automatic audit trail =================
create or replace function public.audit_row_change()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare v_row jsonb; v_name text; v_details jsonb;
begin
  -- changes made by the service key (the student import) have no logged-in admin: that function logs itself
  if auth.uid() is null then return coalesce(new, old); end if;
  -- status changes are logged by activate/close/publish themselves
  if tg_table_name = 'elections' and tg_op = 'UPDATE'
     and (to_jsonb(old) ->> 'status') is distinct from (to_jsonb(new) ->> 'status') then
    return new;
  end if;

  v_row  := to_jsonb(case when tg_op = 'DELETE' then old else new end);
  v_name := coalesce(v_row ->> 'title', v_row ->> 'full_name', v_row ->> 'student_id');
  v_details := jsonb_build_object('name', v_name);
  if tg_table_name = 'students' then
    v_details := v_details || jsonb_build_object('student_id', v_row ->> 'student_id', 'active', v_row -> 'active');
  end if;

  insert into public.audit_logs (actor_id, actor_role, action, module, related_record, details, status)
  values (auth.uid(), (select p.role from public.profiles p where p.id = auth.uid()),
          tg_table_name || '_' || lower(tg_op), initcap(tg_table_name), v_row ->> 'id', v_details, 'success');
  return coalesce(new, old);
end $$;

drop trigger if exists audit_elections  on public.elections;
drop trigger if exists audit_positions  on public.positions;
drop trigger if exists audit_candidates on public.candidates;
drop trigger if exists audit_students   on public.students;
create trigger audit_elections  after insert or update or delete on public.elections  for each row execute function public.audit_row_change();
create trigger audit_positions  after insert or update or delete on public.positions  for each row execute function public.audit_row_change();
create trigger audit_candidates after insert or update or delete on public.candidates for each row execute function public.audit_row_change();
create trigger audit_students   after insert or update or delete on public.students   for each row execute function public.audit_row_change();

-- ================= 2. who may vote =================
-- internal: ids of students allowed to vote (no eligibility rows = every active student)
create or replace function public._eligible_ids(p_election_id uuid)
returns table (student_id text) language sql stable security definer set search_path = public, pg_temp as $$
  select s.student_id from public.students s
   where s.active
     and (not exists (select 1 from public.election_eligibility e where e.election_id = p_election_id)
          or exists (select 1 from public.election_eligibility e
                      where e.election_id = p_election_id and e.student_id = s.student_id));
$$;

-- p_mode: 'all' | 'department' | 'year' | 'department_year'.  Only while the election is 'upcoming'.
create or replace function public.set_election_eligibility(p_election_id uuid, p_mode text,
                                                          p_department text default null, p_year int default null)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare v_status text; v_count int; v_dept text := lower(btrim(coalesce(p_department, '')));
begin
  perform public._require_admin();
  select e.status into v_status from public.elections e where e.id = p_election_id for update;
  if not found then raise exception 'election_not_found'; end if;
  if v_status <> 'upcoming' then raise exception 'election_not_upcoming'; end if;
  if p_mode not in ('all', 'department', 'year', 'department_year') then raise exception 'invalid_mode'; end if;
  if p_mode in ('department', 'department_year') and v_dept = '' then raise exception 'department_required'; end if;
  if p_mode in ('year', 'department_year') and (p_year is null or p_year < 1 or p_year > 4) then raise exception 'year_required'; end if;

  delete from public.election_eligibility where election_id = p_election_id;
  if p_mode = 'all' then
    select count(*) into v_count from public.students s where s.active;
  else
    insert into public.election_eligibility (election_id, student_id)
    select p_election_id, s.student_id from public.students s
     where s.active
       and (p_mode not in ('department', 'department_year') or lower(btrim(s.department)) = v_dept)
       and (p_mode not in ('year', 'department_year') or s.year = p_year);
    get diagnostics v_count = row_count;
    if v_count = 0 then raise exception 'no_matching_students'; end if;   -- rolls the delete back too
  end if;
  perform public._audit('eligibility_set', 'elections', p_election_id::text,
         jsonb_build_object('mode', p_mode, 'department', p_department, 'year', p_year, 'students', v_count), 'success');
  return v_count;
end $$;

-- ================= 3. admin-only numbers (counts only) =================
create or replace function public.get_admin_summary()
returns table (total_students bigint, active_students bigint, elections_total bigint, elections_active bigint,
               elections_upcoming bigint, candidates bigint, votes_cast bigint, voting_now bigint)
language plpgsql stable security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
begin
  perform public._require_admin();
  return query select
    (select count(*) from public.students),
    (select count(*) from public.students s where s.active),
    (select count(*) from public.elections),
    (select count(*) from public.elections e where e.status = 'active'),
    (select count(*) from public.elections e where e.status = 'upcoming'),
    (select count(*) from public.candidates),
    (select count(*) from public.voter_status vs where vs.state = 'voted'),
    (select count(*) from public.voter_status vs where vs.state = 'voting');
end $$;

create or replace function public.get_monitor_stats(p_election_id uuid)
returns table (eligible bigint, voted bigint, voting bigint, cancelled bigint, turnout_pct numeric)
language plpgsql stable security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare v_el bigint; v_voted bigint;
begin
  perform public._require_admin();
  select count(*) into v_el from public._eligible_ids(p_election_id);
  select count(*) into v_voted from public.voter_status vs where vs.election_id = p_election_id and vs.state = 'voted';
  return query select v_el, v_voted,
    (select count(*) from public.voter_status vs where vs.election_id = p_election_id and vs.state = 'voting'),
    (select count(*) from public.voter_status vs where vs.election_id = p_election_id and vs.state = 'cancelled'),
    case when v_el > 0 then round(100.0 * v_voted / v_el, 1) else 0 end;
end $$;

-- votes per hour (counts only; ballots themselves have no time)
create or replace function public.get_voting_activity(p_election_id uuid)
returns table (bucket timestamptz, votes bigint)
language plpgsql stable security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
begin
  perform public._require_admin();
  return query select date_trunc('hour', vs.updated_at), count(*)
    from public.voter_status vs where vs.election_id = p_election_id and vs.state = 'voted'
   group by 1 order by 1;
end $$;

create or replace function public.get_department_turnout(p_election_id uuid)
returns table (department text, eligible bigint, voted bigint)
language plpgsql stable security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
begin
  perform public._require_admin();
  return query
    select s.department, count(*),
           count(*) filter (where exists (
             select 1 from public.profiles p join public.voter_status vs on vs.user_id = p.id
              where p.student_id = s.student_id and vs.election_id = p_election_id and vs.state = 'voted'))
      from public.students s
     where s.student_id in (select student_id from public._eligible_ids(p_election_id))
     group by s.department order by s.department;
end $$;

-- ================= who may call what =================
revoke execute on function
  public.audit_row_change(), public._eligible_ids(uuid),
  public.set_election_eligibility(uuid, text, text, int), public.get_admin_summary(),
  public.get_monitor_stats(uuid), public.get_voting_activity(uuid), public.get_department_turnout(uuid)
from public, anon, authenticated;
grant execute on function
  public.set_election_eligibility(uuid, text, text, int), public.get_admin_summary(),
  public.get_monitor_stats(uuid), public.get_voting_activity(uuid), public.get_department_turnout(uuid)
to authenticated;
