-- 07_public_summary.sql  (Digital Vote, Phase 4)
-- One public function that returns four COUNTS for the landing page.
-- No names, no IDs, nothing about individual students or votes.
-- Run AFTER 01-03. Safe to run more than once.

create or replace function public.get_public_summary()
returns table (active_elections bigint, registered_students bigint,
               candidates bigint, votes_cast bigint)
language sql stable security definer set search_path = public, pg_temp as $$
  select
    (select count(*) from public.elections e
      where e.status = 'active' and now() between e.start_at and e.end_at),
    (select count(*) from public.students s where s.active),
    (select count(*) from public.candidates),
    (select count(*) from public.voter_status vs where vs.state = 'voted');
$$;

revoke execute on function public.get_public_summary() from public, anon, authenticated;
grant  execute on function public.get_public_summary() to anon, authenticated;
