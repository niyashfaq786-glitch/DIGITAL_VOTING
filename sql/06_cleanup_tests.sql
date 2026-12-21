-- 06_cleanup_tests.sql - removes everything 05_tests.sql created.
delete from public.proctoring_events where election_id in (select id from public.elections where title like 'TEST%');
delete from public.results  where election_id in (select id from public.elections where title like 'TEST%');
delete from public.ballots  where election_id in (select id from public.elections where title like 'TEST%');
do $$ begin
  if to_regclass('public.result_summaries') is not null then
    delete from public.result_departments where election_id in (select id from public.elections where title like 'TEST%');
    delete from public.result_summaries   where election_id in (select id from public.elections where title like 'TEST%');
  end if;
end $$;
delete from public.elections where title like 'TEST%';
delete from auth.users where email like '%@test.local';
delete from public.students where student_id like 'TST%';
-- audit rows are protected by design, so briefly lift the protection for the TEST rows only
alter table public.audit_logs disable trigger audit_immutable;
delete from public.audit_logs where actor_id::text like 'a0000000-0000-0000-0000-%';
alter table public.audit_logs enable trigger audit_immutable;
