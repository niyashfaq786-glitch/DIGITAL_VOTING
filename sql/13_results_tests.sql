-- 13_results_tests.sql (Digital Vote, Phase 7) - proves the published results are trustworthy.
-- Run AFTER 01-03, 09 and 12. Paste the WHOLE file, press Run ONCE, read the PASS/FAIL table.
-- Afterwards run 06_cleanup_tests.sql.

-- ---------- 0. clean ----------
delete from public.proctoring_events where election_id in (select id from public.elections where title like 'TEST%');
delete from public.results where election_id in (select id from public.elections where title like 'TEST%');
delete from public.ballots where election_id in (select id from public.elections where title like 'TEST%');
do $$ begin
  if to_regclass('public.result_summaries') is not null then
    delete from public.result_departments where election_id in (select id from public.elections where title like 'TEST%');
    delete from public.result_summaries   where election_id in (select id from public.elections where title like 'TEST%');
  end if;
end $$;
delete from public.elections where title like 'TEST%';
delete from auth.users where email like '%@test.local';
delete from public.students where student_id like 'TST%';

-- ---------- 1. data: 6 Alpha students (>= 5, shown) + 2 Beta students (< 5, hidden) ----------
insert into auth.users (id, email, aud, role)
select ('a0000000-0000-0000-0000-0000000001' || lpad(n::text, 2, '0'))::uuid, 'v' || n || '@test.local', 'authenticated', 'authenticated'
  from generate_series(1, 8) n;
insert into auth.users (id, email, aud, role) values ('a0000000-0000-0000-0000-000000000001', 'admin@test.local', 'authenticated', 'authenticated');
insert into public.students (student_id, full_name, department, year, active)
select 'TST2' || lpad(n::text, 2, '0'), 'Voter ' || n, case when n <= 6 then 'Alpha' else 'Beta' end, 1, true from generate_series(1, 8) n;
insert into public.profiles (id, role, student_id, full_name, email)
select ('a0000000-0000-0000-0000-0000000001' || lpad(n::text, 2, '0'))::uuid, 'student', 'TST2' || lpad(n::text, 2, '0'), 'Voter ' || n, 'v' || n || '@test.local' from generate_series(1, 8) n;
insert into public.profiles (id, role, full_name, email) values ('a0000000-0000-0000-0000-000000000001', 'admin', 'Test Admin', 'admin@test.local');

insert into public.elections (id, title, start_at, end_at) values
 ('e0000000-0000-0000-0000-0000000000b1', 'TEST results election', now() - interval '1 hour', now() + interval '2 hours'),
 ('e0000000-0000-0000-0000-0000000000b2', 'TEST tampered election', now() - interval '1 hour', now() + interval '2 hours'),
 ('e0000000-0000-0000-0000-0000000000b3', 'TEST small groups', now() - interval '3 hours', now() - interval '2 hours');
insert into public.positions (id, election_id, title) values
 ('b0000000-0000-0000-0000-0000000000b1', 'e0000000-0000-0000-0000-0000000000b1', 'Chairman'),
 ('b0000000-0000-0000-0000-0000000000b2', 'e0000000-0000-0000-0000-0000000000b2', 'Chairman');
insert into public.candidates (id, election_id, position_id, full_name) values
 ('c0000000-0000-0000-0000-0000000000b1', 'e0000000-0000-0000-0000-0000000000b1', 'b0000000-0000-0000-0000-0000000000b1', 'Cand A'),
 ('c0000000-0000-0000-0000-0000000000b2', 'e0000000-0000-0000-0000-0000000000b1', 'b0000000-0000-0000-0000-0000000000b1', 'Cand B'),
 ('c0000000-0000-0000-0000-0000000000b3', 'e0000000-0000-0000-0000-0000000000b2', 'b0000000-0000-0000-0000-0000000000b2', 'Cand C');

create temp table zz_results (n serial, test text, expected text, got text, verdict text);
create or replace function pg_temp.run_as(p_role text, p_uid uuid, p_sql text) returns text language plpgsql as $$
declare v_rows bigint;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', p_role)::text, true);
  execute format('set local role %I', p_role);
  begin execute p_sql; get diagnostics v_rows = row_count; reset role; return 'OK rows=' || v_rows;
  exception when others then reset role; return 'ERROR: ' || sqlerrm; end;
end $$;
create or replace function pg_temp.t(p_test text, p_expected text, p_got text) returns void language plpgsql as $$
begin insert into zz_results (test, expected, got, verdict) values (p_test, p_expected, p_got,
  case when position(lower(p_expected) in lower(p_got)) > 0 then 'PASS' else '*** FAIL ***' end); end $$;

create or replace function pg_temp.vok(p_uid uuid, p_e text) returns text language plpgsql as $$
declare r text;
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_uid)::text, true);
  select bool_and(ok)::text into r from public.verify_results(p_e::uuid);
  perform set_config('request.jwt.claims', '', true);
  return r;
end $$;

do $$
declare
  adm uuid := 'a0000000-0000-0000-0000-000000000001';
  e1 text := 'e0000000-0000-0000-0000-0000000000b1'; e2 text := 'e0000000-0000-0000-0000-0000000000b2'; e3 text := 'e0000000-0000-0000-0000-0000000000b3';
  p1 text := 'b0000000-0000-0000-0000-0000000000b1'; p2 text := 'b0000000-0000-0000-0000-0000000000b2';
  ca text := 'c0000000-0000-0000-0000-0000000000b1'; cb text := 'c0000000-0000-0000-0000-0000000000b2'; cc text := 'c0000000-0000-0000-0000-0000000000b3';
  v uuid; i int; pick text;
begin
  perform pg_temp.run_as('authenticated', adm, format('select public.activate_election(%L)', e1));
  perform pg_temp.run_as('authenticated', adm, format('select public.activate_election(%L)', e2));
  -- voters 1,2,4 (Alpha) choose A, voter 3 (Alpha) chooses B, voter 7 (Beta) chooses B
  foreach i in array array[1, 2, 3, 4, 7] loop
    v := ('a0000000-0000-0000-0000-0000000001' || lpad(i::text, 2, '0'))::uuid;
    pick := case when i in (3, 7) then cb else ca end;
    perform pg_temp.run_as('authenticated', v, format('select public.start_voting(%L)', e1));
    perform pg_temp.run_as('authenticated', v, format('select public.submit_ballot(%L, %L::jsonb)', e1, format('{"%s":"%s"}', p1, pick)));
  end loop;
  -- election 2: one voter
  v := 'a0000000-0000-0000-0000-000000000101';
  perform pg_temp.run_as('authenticated', v, format('select public.start_voting(%L)', e2));
  perform pg_temp.run_as('authenticated', v, format('select public.submit_ballot(%L, %L::jsonb)', e2, format('{"%s":"%s"}', p2, cc)));

  -- A. who may publish and when
  perform pg_temp.t('A1 cannot publish while voting is open', 'election_not_closed', pg_temp.run_as('authenticated', adm, format('select public.publish_results(%L)', e1)));
  perform pg_temp.t('A2 integrity check works while open (1 position)', 'OK rows=1', pg_temp.run_as('authenticated', adm, format('select * from public.verify_results(%L)', e1)));
  perform pg_temp.t('A3 student cannot run the integrity check', 'not_admin', pg_temp.run_as('authenticated', 'a0000000-0000-0000-0000-000000000101', format('select * from public.verify_results(%L)', e1)));
  perform pg_temp.t('A4 anonymous cannot run the integrity check', 'permission denied', pg_temp.run_as('anon', null, format('select * from public.verify_results(%L)', e1)));
  perform pg_temp.t('A5 integrity check says OK before publishing', 'true', pg_temp.vok(adm, e1));
  perform pg_temp.t('A6 no snapshot is visible before publishing', 'OK rows=0', pg_temp.run_as('anon', null, 'select * from public.result_summaries'));
  perform pg_temp.run_as('authenticated', adm, format('select public.close_election(%L)', e1));
  perform pg_temp.t('A7 student cannot publish', 'not_admin', pg_temp.run_as('authenticated', 'a0000000-0000-0000-0000-000000000101', format('select public.publish_results(%L)', e1)));
  perform pg_temp.t('A8 admin publishes', 'OK', pg_temp.run_as('authenticated', adm, format('select public.publish_results(%L)', e1)));

  -- B. snapshot content
  perform pg_temp.t('B1 snapshot: 8 eligible, 5 voted, 62.5 %', '8/5/62.5', (select eligible_count || '/' || voted_count || '/' || turnout_pct from public.result_summaries where election_id = e1::uuid));
  perform pg_temp.t('B2 candidate totals A=3, B=2', '3/2', (select string_agg(vote_count::text, '/' order by vote_count desc) from public.results where election_id = e1::uuid));
  perform pg_temp.t('B3 department Alpha shown with 6 eligible, 4 voted', 'Alpha/6/4', (select department || '/' || eligible || '/' || voted from public.result_departments where election_id = e1::uuid));
  perform pg_temp.t('B4 department Beta (2 students) is NOT shown', '1', (select count(*)::text from public.result_departments where election_id = e1::uuid));
  perform pg_temp.t('B5 anyone can read the published snapshot', 'OK rows=1', pg_temp.run_as('anon', null, 'select * from public.result_summaries'));
  perform pg_temp.t('B6 anyone can read department figures', 'OK rows=1', pg_temp.run_as('anon', null, 'select * from public.result_departments'));
  perform pg_temp.t('B7 nobody can edit the snapshot', 'permission denied', pg_temp.run_as('authenticated', adm, 'update public.result_summaries set voted_count = 99'));

  -- C. the snapshot does not drift
  update public.students set active = false where student_id in ('TST201', 'TST202', 'TST203');
  perform pg_temp.t('C1 deactivating students later does not change the published numbers', '8/5/62.5', (select eligible_count || '/' || voted_count || '/' || turnout_pct from public.result_summaries where election_id = e1::uuid));
  perform pg_temp.t('C2 integrity check passes after publishing', 'true', pg_temp.vok(adm, e1));
  perform pg_temp.t('C3 cannot publish twice', 'election_not_closed', pg_temp.run_as('authenticated', adm, format('select public.publish_results(%L)', e1)));

  -- D. refuses to publish numbers that do not add up
  perform pg_temp.run_as('authenticated', adm, format('select public.close_election(%L)', e2));
  delete from public.ballots where id = (select id from public.ballots where election_id = e2::uuid limit 1);   -- simulate tampering
  perform pg_temp.t('D1 integrity check flags the missing ballot', 'false', pg_temp.vok(adm, e2));
  perform pg_temp.t('D2 publishing is refused', 'results_mismatch', pg_temp.run_as('authenticated', adm, format('select public.publish_results(%L)', e2)));
  perform pg_temp.t('D3 the election stays closed, nothing was published', 'closed/0', (select status || '/' || (select count(*) from public.results where election_id = e2::uuid) from public.elections where id = e2::uuid));

  -- E. small departments are merged, never shown alone
  insert into public.election_eligibility (election_id, student_id)
    select e3::uuid, s.student_id from public.students s where s.student_id like 'TST2%';
  update public.students set active = true where student_id like 'TST2%';
  update public.students set department = 'Gamma' where student_id in ('TST201', 'TST202', 'TST203');
  update public.students set department = 'Delta' where student_id in ('TST204', 'TST205', 'TST206');
  update public.students set department = 'Beta'  where student_id in ('TST207', 'TST208');
  perform public._snapshot_election(e3::uuid);
  perform pg_temp.t('E1 three groups of 3, 3 and 2 are merged into one "Other" row of 8', 'Other (small groups)/8', (select department || '/' || eligible from public.result_departments where election_id = e3::uuid));
end $$;

select n, test, expected, got, verdict from zz_results order by n;
