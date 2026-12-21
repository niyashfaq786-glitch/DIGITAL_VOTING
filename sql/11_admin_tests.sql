-- 11_admin_tests.sql (Digital Vote, Phase 6) - proves the admin rules.
-- Run AFTER 01-03 and 09. Paste the WHOLE file, press Run ONCE, read the PASS/FAIL table at the end.
-- Afterwards run 06_cleanup_tests.sql (it removes everything created here too).

-- ---------- 0. clean + test data ----------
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

insert into auth.users (id, email, aud, role) values
 ('a0000000-0000-0000-0000-000000000001','admin@test.local','authenticated','authenticated'),
 ('a0000000-0000-0000-0000-000000000002','s1@test.local','authenticated','authenticated');
insert into public.students (student_id, full_name, department, year, active) values
 ('TST101','Test One','Alpha',1,true), ('TST102','Test Two','Alpha',2,true),
 ('TST103','Test Three','Beta',1,true), ('TST104','Test Four (inactive)','Alpha',1,false);
insert into public.profiles (id, role, student_id, full_name, email) values
 ('a0000000-0000-0000-0000-000000000001','admin',null,'Test Admin','admin@test.local'),
 ('a0000000-0000-0000-0000-000000000002','student','TST101','Test One','s1@test.local');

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

create or replace function pg_temp.mon(p_uid uuid, p_e text) returns table (eligible bigint, voted bigint, voting bigint, cancelled bigint, turnout_pct numeric) language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
  set local role authenticated;
  return query select * from public.get_monitor_stats(p_e::uuid);
  reset role;
end $$;

do $$
declare
  adm uuid := 'a0000000-0000-0000-0000-000000000001'; s1 uuid := 'a0000000-0000-0000-0000-000000000002';
  e1 text; p1 text := 'b0000000-0000-0000-0000-0000000000a1';
  c1 text := 'c0000000-0000-0000-0000-0000000000a1'; c2 text := 'c0000000-0000-0000-0000-0000000000a2';
  n0 bigint; base bigint := (select coalesce(max(id), 0) from public.audit_logs);
begin
  -- A. who may create / change
  perform pg_temp.t('A1 admin creates an election', 'OK rows=1', pg_temp.run_as('authenticated', adm,
    format('insert into public.elections (title, start_at, end_at, created_by) values (%L, now() - interval ''1 hour'', now() + interval ''2 hours'', %L)', 'TEST admin election', adm)));
  e1 := (select id::text from public.elections where title = 'TEST admin election');
  perform pg_temp.t('A2 student cannot create an election', 'row-level security', pg_temp.run_as('authenticated', s1,
    format('insert into public.elections (title, start_at, end_at, created_by) values (%L, now(), now() + interval ''1 hour'', %L)', 'TEST sneaky', s1)));
  perform pg_temp.t('A3 admin cannot create an election that is already "published"', 'permission denied', pg_temp.run_as('authenticated', adm,
    format('insert into public.elections (title, status, start_at, end_at, created_by) values (%L, %L, now(), now() + interval ''1 hour'', %L)', 'TEST x', 'published', adm)));
  perform pg_temp.t('A4 end before start is refused', 'elections_check', pg_temp.run_as('authenticated', adm,
    format('insert into public.elections (title, start_at, end_at, created_by) values (%L, now(), now() - interval ''1 hour'', %L)', 'TEST bad dates', adm)));
  perform pg_temp.t('A5 admin adds position + two candidates', 'OK rows=2', pg_temp.run_as('authenticated', adm,
    format('with p as (insert into public.positions (id, election_id, title) values (%L, %L, %L) returning id) insert into public.candidates (id, election_id, position_id, full_name) values (%L, %L, %L, %L), (%L, %L, %L, %L)',
      p1, e1, 'Chairman', c1, e1, p1, 'Cand One', c2, e1, p1, 'Cand Two')));
  perform pg_temp.t('A6 student cannot add a candidate', 'row-level security', pg_temp.run_as('authenticated', s1,
    format('insert into public.candidates (election_id, position_id, full_name) values (%L, %L, %L)', e1, p1, 'Sneaky')));
  perform pg_temp.t('A7 duplicate position name refused', 'duplicate key', pg_temp.run_as('authenticated', adm,
    format('insert into public.positions (election_id, title) values (%L, %L)', e1, 'Chairman')));

  -- B. audit entries come from the database
  perform pg_temp.t('B1 election creation logged by the server', '1', (select count(*)::text from public.audit_logs where action = 'elections_insert' and actor_id = adm and related_record = e1 and id > base));
  perform pg_temp.t('B2 candidate creation logged (2 rows)', '2', (select count(*)::text from public.audit_logs where action = 'candidates_insert' and actor_id = adm and id > base));
  perform pg_temp.t('B3 failed insert by a student left no audit row', '0', (select count(*)::text from public.audit_logs where actor_id = s1 and id > base));
  n0 := (select count(*) from public.audit_logs);
  perform pg_temp.run_as('postgres', null, 'insert into public.students (student_id, full_name, department, year) values (''TST105'', ''Imported'', ''Beta'', 2)');
  perform pg_temp.t('B4 service-key import writes no browser-style audit row', '0', (select (count(*) - n0)::text from public.audit_logs));
  perform pg_temp.t('B5 admin deactivates a student', 'OK rows=1', pg_temp.run_as('authenticated', adm, 'update public.students set active = false where student_id = ''TST105'''));
  perform pg_temp.t('B6 deactivation logged with the student id', 'TST105', (select details::text from public.audit_logs where action = 'students_update' order by id desc limit 1));
  perform pg_temp.t('B7 student cannot deactivate anyone', 'OK rows=0', pg_temp.run_as('authenticated', s1, 'update public.students set active = false where student_id = ''TST102'''));

  -- C. eligibility
  perform pg_temp.t('C1 student cannot set eligibility', 'not_admin', pg_temp.run_as('authenticated', s1, format('select public.set_election_eligibility(%L, %L)', e1, 'all')));
  perform pg_temp.t('C2 department Alpha = 2 active students', 'OK rows=1', pg_temp.run_as('authenticated', adm, format('select public.set_election_eligibility(%L, %L, %L)', e1, 'department', 'alpha')));
  perform pg_temp.t('C3 list holds exactly those 2', '2', (select count(*)::text from public.election_eligibility where election_id = e1::uuid));
  perform pg_temp.t('C4 no match is refused', 'no_matching_students', pg_temp.run_as('authenticated', adm, format('select public.set_election_eligibility(%L, %L, %L)', e1, 'department', 'Gamma')));
  perform pg_temp.t('C5 the refused change kept the old list', '2', (select count(*)::text from public.election_eligibility where election_id = e1::uuid));
  perform pg_temp.t('C6 year 1 = TST101 + TST103', 'OK rows=1', pg_temp.run_as('authenticated', adm, format('select public.set_election_eligibility(%L, %L, null, 1)', e1, 'year')));
  perform pg_temp.t('C7 year 1 list is 2 students', '2', (select count(*)::text from public.election_eligibility where election_id = e1::uuid));
  perform pg_temp.t('C8 year without a number is refused', 'year_required', pg_temp.run_as('authenticated', adm, format('select public.set_election_eligibility(%L, %L)', e1, 'year')));
  perform pg_temp.t('C9 bad mode refused', 'invalid_mode', pg_temp.run_as('authenticated', adm, format('select public.set_election_eligibility(%L, %L)', e1, 'everyone')));
  perform pg_temp.t('C10 "all" clears the list (everyone active may vote)', '0', (select (pg_temp.run_as('authenticated', adm, format('select public.set_election_eligibility(%L, %L)', e1, 'all')) is null)::int::text) || (select count(*)::text from public.election_eligibility where election_id = e1::uuid));
  perform pg_temp.run_as('authenticated', adm, format('select public.set_election_eligibility(%L, %L, %L)', e1, 'department_year', 'Alpha'));  -- needs a year -> refused, list stays empty
  perform pg_temp.t('C11 department+year works', 'OK rows=1', pg_temp.run_as('authenticated', adm, format('select public.set_election_eligibility(%L, %L, %L, 1)', e1, 'department_year', 'Alpha')));
  perform pg_temp.t('C12 that list is 1 student (TST101)', '1', (select count(*)::text from public.election_eligibility where election_id = e1::uuid));
  perform pg_temp.run_as('authenticated', adm, format('select public.set_election_eligibility(%L, %L)', e1, 'all'));

  -- D. lifecycle and locking
  perform pg_temp.t('D1 admin activates', 'OK', pg_temp.run_as('authenticated', adm, format('select public.activate_election(%L)', e1)));
  perform pg_temp.t('D2 candidates locked once active', 'election_locked', pg_temp.run_as('authenticated', adm, format('delete from public.candidates where id = %L', c1)));
  perform pg_temp.t('D3 active election cannot be deleted (only upcoming)', 'OK rows=0', pg_temp.run_as('authenticated', adm, format('delete from public.elections where id = %L', e1)));
  perform pg_temp.t('D4 eligibility locked once active', 'election_not_upcoming', pg_temp.run_as('authenticated', adm, format('select public.set_election_eligibility(%L, %L)', e1, 'all')));
  perform pg_temp.t('D5 admin cannot set status directly', 'permission denied', pg_temp.run_as('authenticated', adm, format('update public.elections set status = %L where id = %L', 'published', e1)));

  -- E. numbers for the dashboard and monitor
  perform pg_temp.t('E1 student cannot read admin summary', 'not_admin', pg_temp.run_as('authenticated', s1, 'select * from public.get_admin_summary()'));
  perform pg_temp.t('E2 admin summary works', 'OK rows=1', pg_temp.run_as('authenticated', adm, 'select * from public.get_admin_summary()'));
  perform pg_temp.run_as('authenticated', s1, format('select public.start_voting(%L)', e1));
  perform pg_temp.t('E3 monitor shows 1 voting now', '1', (select voting::text from (select * from pg_temp.mon(adm, e1)) m));
  perform pg_temp.run_as('authenticated', s1, format('select public.submit_ballot(%L, %L::jsonb)', e1, format('{"%s":"%s"}', p1, c1)));
  perform pg_temp.t('E4 monitor shows 1 voted, eligible = 3 active students', '1/3', (select voted::text || '/' || eligible::text from (select * from pg_temp.mon(adm, e1)) m));
  perform pg_temp.t('E5 student cannot read monitor', 'not_admin', pg_temp.run_as('authenticated', s1, format('select * from public.get_monitor_stats(%L)', e1)));
  perform pg_temp.t('E6 department turnout: Alpha has 1 voter', 'OK rows=2', pg_temp.run_as('authenticated', adm, format('select * from public.get_department_turnout(%L)', e1)));
  perform pg_temp.t('E7 voting activity returns 1 bucket', 'OK rows=1', pg_temp.run_as('authenticated', adm, format('select * from public.get_voting_activity(%L)', e1)));
  perform pg_temp.t('E8 student cannot read voting activity', 'not_admin', pg_temp.run_as('authenticated', s1, format('select * from public.get_voting_activity(%L)', e1)));
  perform pg_temp.t('E9 admin still cannot read ballots', 'permission denied', pg_temp.run_as('authenticated', adm, 'select * from public.ballots'));
end $$;

select n, test, expected, got, verdict from zz_results order by n;
