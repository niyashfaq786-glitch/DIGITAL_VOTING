-- 12_results.sql  (Digital Vote, Phase 7) - results you can trust
-- Run AFTER 01-03 and 09. Safe to run more than once.
--   1. A SNAPSHOT is stored when results are published (eligible, voted, turnout, department turnout),
--      so public numbers never change afterwards, even if students are added or deactivated.
--   2. Departments with fewer than 5 eligible students are merged into "Other (small groups)"
--      (or left out), so a public chart can never reveal whether one particular student voted.
--   3. publish_results now REFUSES to publish if ballots and voters do not add up.
--   4. verify_results(): admin integrity check (voters = ballots = published totals).
-- Nothing here can show who voted for whom.

create table if not exists public.result_summaries (
  election_id  uuid primary key references public.elections(id),
  eligible_count int not null check (eligible_count >= 0),
  voted_count    int not null check (voted_count >= 0),
  turnout_pct    numeric(5,1) not null,
  published_at   timestamptz not null default now()
);
create table if not exists public.result_departments (
  election_id uuid not null references public.elections(id),
  department  text not null,
  eligible    int not null,
  voted       int not null,
  primary key (election_id, department)
);
alter table public.result_summaries   enable row level security;
alter table public.result_departments enable row level security;
revoke all on public.result_summaries, public.result_departments from anon, authenticated;
grant select on public.result_summaries, public.result_departments to anon, authenticated;
drop policy if exists summaries_read on public.result_summaries;
drop policy if exists resdept_read   on public.result_departments;
create policy summaries_read on public.result_summaries for select to anon, authenticated
  using (exists (select 1 from public.elections e where e.id = result_summaries.election_id and e.status = 'published'));
create policy resdept_read on public.result_departments for select to anon, authenticated
  using (exists (select 1 from public.elections e where e.id = result_departments.election_id and e.status = 'published'));

-- internal: write the snapshot rows (never called from the website)
create or replace function public._snapshot_election(p_election_id uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare v_elig int; v_voted int;
begin
  select count(*) into v_elig  from public._eligible_ids(p_election_id);
  select count(*) into v_voted from public.voter_status vs where vs.election_id = p_election_id and vs.state = 'voted';
  v_elig := greatest(v_elig, v_voted);                       -- a student deactivated after voting must not push turnout over 100%
  insert into public.result_summaries (election_id, eligible_count, voted_count, turnout_pct)
  values (p_election_id, v_elig, v_voted, case when v_elig > 0 then round(100.0 * v_voted / v_elig, 1) else 0 end)
  on conflict (election_id) do nothing;

  insert into public.result_departments (election_id, department, eligible, voted)
  select p_election_id, g.department, g.eligible::int, g.voted::int
  from (
    with d as (
      select s.department, count(*) as eligible,
             count(*) filter (where exists (
               select 1 from public.profiles p join public.voter_status vs on vs.user_id = p.id
                where p.student_id = s.student_id and vs.election_id = p_election_id and vs.state = 'voted')) as voted
        from public.students s
       where s.student_id in (select student_id from public._eligible_ids(p_election_id))
       group by s.department)
    select department, eligible, voted from d where eligible >= 5
    union all
    select 'Other (small groups)', sum(eligible), sum(voted) from d where eligible < 5 having sum(eligible) >= 5
  ) g
  on conflict do nothing;
end $$;

-- replaces the Phase 2 version: same rules + integrity check + snapshot
create or replace function public.publish_results(p_election_id uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare v_el public.elections%rowtype; v_voted bigint; v_bad int;
begin
  perform public._require_admin();
  select * into v_el from public.elections where id = p_election_id for update;
  if not found then raise exception 'election_not_found'; end if;
  if v_el.status <> 'closed' then raise exception 'election_not_closed'; end if;

  -- every voter must have exactly one ballot row for every position
  select count(*) into v_voted from public.voter_status vs where vs.election_id = p_election_id and vs.state = 'voted';
  select count(*) into v_bad from public.positions p
   where p.election_id = p_election_id
     and (select count(*) from public.ballots b where b.position_id = p.id) <> v_voted;
  if v_bad > 0 then raise exception 'results_mismatch'; end if;

  insert into public.results (election_id, position_id, candidate_id, vote_count)
  select p_election_id, c.position_id, c.id, count(b.id)
    from public.candidates c left join public.ballots b on b.candidate_id = c.id
   where c.election_id = p_election_id group by c.position_id, c.id;

  perform public._snapshot_election(p_election_id);
  update public.elections set status = 'published' where id = p_election_id;
  perform public._audit('results_published', 'results', p_election_id::text, null, 'success');
end $$;

-- admin integrity check: one row per position
create or replace function public.verify_results(p_election_id uuid)
returns table (position_title text, voters bigint, ballots bigint, snapshot bigint, ok boolean)
language plpgsql stable security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
declare v_voters bigint; v_status text;
begin
  perform public._require_admin();
  select e.status into v_status from public.elections e where e.id = p_election_id;
  select count(*) into v_voters from public.voter_status vs where vs.election_id = p_election_id and vs.state = 'voted';
  return query
    select p.title, v_voters,
           (select count(*) from public.ballots b where b.position_id = p.id),
           (select coalesce(sum(r.vote_count), 0) from public.results r where r.position_id = p.id),
           v_voters = (select count(*) from public.ballots b where b.position_id = p.id)
           and (v_status <> 'published'
                or (select coalesce(sum(r.vote_count), 0) from public.results r where r.position_id = p.id)
                   = (select count(*) from public.ballots b where b.position_id = p.id))
      from public.positions p where p.election_id = p_election_id order by p.sort_order, p.title;
end $$;

revoke execute on function public._snapshot_election(uuid), public.publish_results(uuid), public.verify_results(uuid)
  from public, anon, authenticated;
grant execute on function public.publish_results(uuid), public.verify_results(uuid) to authenticated;

-- elections that were published BEFORE this file existed get a snapshot from today's numbers
do $$
declare r record;
begin
  for r in select e.id from public.elections e
            where e.status = 'published'
              and not exists (select 1 from public.result_summaries s where s.election_id = e.id)
  loop perform public._snapshot_election(r.id); end loop;
end $$;
