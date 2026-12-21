-- 05_tests.sql  (Digital Vote) - security proof script
-- Run AFTER 01, 02, 03. Paste the WHOLE file into the SQL Editor and press Run ONCE.
-- It creates TEST users/elections (names start with "TEST"), runs the checks,
-- and the last line shows a PASS/FAIL table. Afterwards run 06_cleanup_tests.sql.

-- ---------- 0. start clean (safe to re-run) ----------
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

-- ---------- 1. test data (created as the database owner) ----------
insert into auth.users (id, email, aud, role) values
 ('a0000000-0000-0000-0000-000000000001','admin@test.local','authenticated','authenticated'),
 ('a0000000-0000-0000-0000-000000000002','s1@test.local','authenticated','authenticated'),
 ('a0000000-0000-0000-0000-000000000003','s2@test.local','authenticated','authenticated'),
 ('a0000000-0000-0000-0000-000000000004','s3@test.local','authenticated','authenticated');

insert into public.students (student_id, full_name, department, year, active) values
 ('TST001','Test Student One','CHE',2,true),
 ('TST002','Test Student Two','CHE',2,true),
 ('TST003','Test Student Three (inactive)','CHE',2,false);

insert into public.profiles (id, role, student_id, full_name, email) values
 ('a0000000-0000-0000-0000-000000000001','admin',null,'Test Admin','admin@test.local'),
 ('a0000000-0000-0000-0000-000000000002','student','TST001','Test Student One','s1@test.local'),
 ('a0000000-0000-0000-0000-000000000003','student','TST002','Test Student Two','s2@test.local'),
 ('a0000000-0000-0000-0000-000000000004','student','TST003','Test Student Three','s3@test.local');

-- E1 open now | E2 starts tomorrow | E3 window already over | E4 only TST002 may vote
insert into public.elections (id, title, start_at, end_at) values
 ('e0000000-0000-0000-0000-000000000001','TEST open election', now()-interval '1 hour', now()+interval '1 hour'),
 ('e0000000-0000-0000-0000-000000000002','TEST future election', now()+interval '1 day', now()+interval '2 days'),
 ('e0000000-0000-0000-0000-000000000003','TEST past election', now()-interval '3 hours', now()-interval '2 hours'),
 ('e0000000-0000-0000-0000-000000000004','TEST restricted election', now()-interval '1 hour', now()+interval '1 hour');

insert into public.positions (id, election_id, title, sort_order) values
 ('b0000000-0000-0000-0000-000000000001','e0000000-0000-0000-0000-000000000001','President',1),
 ('b0000000-0000-0000-0000-000000000002','e0000000-0000-0000-0000-000000000001','Secretary',2);
insert into public.candidates (id, election_id, position_id, full_name) values
 ('c0000000-0000-0000-0000-000000000001','e0000000-0000-0000-0000-000000000001','b0000000-0000-0000-0000-000000000001','Cand P-A'),
 ('c0000000-0000-0000-0000-000000000002','e0000000-0000-0000-0000-000000000001','b0000000-0000-0000-0000-000000000001','Cand P-B'),
 ('c0000000-0000-0000-0000-000000000003','e0000000-0000-0000-0000-000000000001','b0000000-0000-0000-0000-000000000002','Cand S-A'),
 ('c0000000-0000-0000-0000-000000000004','e0000000-0000-0000-0000-000000000001','b0000000-0000-0000-0000-000000000002','Cand S-B');
insert into public.election_eligibility values
 ('e0000000-0000-0000-0000-000000000004','TST002');

update public.elections set status = 'active'
 where id in ('e0000000-0000-0000-0000-000000000001',
              'e0000000-0000-0000-0000-000000000003',
              'e0000000-0000-0000-0000-000000000004');

-- ---------- 2. test helpers (temporary, vanish when the session ends) ----------
create temp table zz_results (n serial, test text, expected text, got text, verdict text);

-- run one statement "as" a user: sets the role + login identity, runs it, reports OK or the error
create or replace function pg_temp.run_as(p_role text, p_uid uuid, p_sql text)
returns text language plpgsql as $$
declare v_rows bigint;
begin
  perform set_config('request.jwt.claims',
     json_build_object('sub', p_uid, 'role', p_role)::text, true);
  execute format('set local role %I', p_role);
  begin
    execute p_sql;
    get diagnostics v_rows = row_count;
    reset role;
    return 'OK rows=' || v_rows;
  exception when others then
    reset role;
    return 'ERROR: ' || sqlerrm;
  end;
end $$;

create or replace function pg_temp.t(p_test text, p_expected text, p_got text)
returns void language plpgsql as $$
begin
  insert into zz_results (test, expected, got, verdict)
  values (p_test, p_expected, p_got,
          case when position(lower(p_expected) in lower(p_got)) > 0 then 'PASS' else '*** FAIL ***' end);
end $$;

-- ---------- 3. the tests ----------
do $$
declare
  adm uuid := 'a0000000-0000-0000-0000-000000000001';
  s1  uuid := 'a0000000-0000-0000-0000-000000000002';
  s2  uuid := 'a0000000-0000-0000-0000-000000000003';
  s3  uuid := 'a0000000-0000-0000-0000-000000000004';
  e1  text := 'e0000000-0000-0000-0000-000000000001';
  e2  text := 'e0000000-0000-0000-0000-000000000002';
  e3  text := 'e0000000-0000-0000-0000-000000000003';
  e4  text := 'e0000000-0000-0000-0000-000000000004';
  p1  text := 'b0000000-0000-0000-0000-000000000001';
  p2  text := 'b0000000-0000-0000-0000-000000000002';
  ca  text := 'c0000000-0000-0000-0000-000000000001'; -- President candidate A
  cb  text := 'c0000000-0000-0000-0000-000000000002';
  cs  text := 'c0000000-0000-0000-0000-000000000003'; -- Secretary candidate A
  good_ballot text;
begin
  good_ballot := format('{"%s":"%s","%s":"%s"}', p1, ca, p2, cs);

  -- A. BALLOT SECRECY: nobody can touch the ballots table
  perform pg_temp.t('A1 student cannot read ballots',  'permission denied', pg_temp.run_as('authenticated', s1,  'select * from public.ballots'));
  perform pg_temp.t('A2 admin cannot read ballots',    'permission denied', pg_temp.run_as('authenticated', adm, 'select * from public.ballots'));
  perform pg_temp.t('A3 anonymous cannot read ballots','permission denied', pg_temp.run_as('anon', null,        'select * from public.ballots'));
  perform pg_temp.t('A4 student cannot insert a ballot directly','permission denied',
     pg_temp.run_as('authenticated', s1, format('insert into public.ballots (election_id, position_id, candidate_id) values (%L,%L,%L)', e1, p1, ca)));
  perform pg_temp.t('A5 student cannot forge voter_status','permission denied',
     pg_temp.run_as('authenticated', s1, format('update public.voter_status set state=%L', 'not_started')));

  -- B. ELIGIBILITY AND TIME WINDOW
  perform pg_temp.t('B1 admin account cannot vote',          'not_a_student',     pg_temp.run_as('authenticated', adm, format('select public.start_voting(%L)', e1)));
  perform pg_temp.t('B2 inactive student rejected',          'not_on_roster',     pg_temp.run_as('authenticated', s3,  format('select public.start_voting(%L)', e1)));
  perform pg_temp.t('B3 election not started yet rejected',  'election_not_open', pg_temp.run_as('authenticated', s1,  format('select public.start_voting(%L)', e2)));
  perform pg_temp.t('B4 election window over rejected',      'election_not_open', pg_temp.run_as('authenticated', s1,  format('select public.start_voting(%L)', e3)));
  perform pg_temp.t('B5 student not in eligibility list rejected','not_eligible', pg_temp.run_as('authenticated', s1,  format('select public.start_voting(%L)', e4)));
  perform pg_temp.t('B6 anonymous cannot call start_voting', 'permission denied', pg_temp.run_as('anon', null,       format('select public.start_voting(%L)', e1)));

  -- C. VOTING RULES
  perform pg_temp.t('C1 submit without starting rejected',   'voting_not_started', pg_temp.run_as('authenticated', s2, format('select public.submit_ballot(%L, %L::jsonb)', e1, good_ballot)));
  perform pg_temp.t('C2 start voting works',                 'OK',                pg_temp.run_as('authenticated', s1, format('select public.start_voting(%L)', e1)));
  perform pg_temp.t('C3 incomplete ballot rejected',         'incomplete_ballot', pg_temp.run_as('authenticated', s1, format('select public.submit_ballot(%L, %L::jsonb)', e1, format('{"%s":"%s"}', p1, ca))));
  perform pg_temp.t('C4 candidate from wrong position rejected','invalid_candidate', pg_temp.run_as('authenticated', s1, format('select public.submit_ballot(%L, %L::jsonb)', e1, format('{"%s":"%s","%s":"%s"}', p1, ca, p2, cb))));
  perform pg_temp.t('C5 valid ballot accepted',              'OK',                pg_temp.run_as('authenticated', s1, format('select public.submit_ballot(%L, %L::jsonb)', e1, good_ballot)));
  perform pg_temp.t('C6 SECOND VOTE rejected',               'already_voted',     pg_temp.run_as('authenticated', s1, format('select public.submit_ballot(%L, %L::jsonb)', e1, good_ballot)));
  perform pg_temp.t('C7 start voting again after voting rejected','already_voted', pg_temp.run_as('authenticated', s1, format('select public.start_voting(%L)', e1)));
  perform pg_temp.t('C8 exactly 2 ballot rows exist (one per position)', '2', (select count(*)::text from public.ballots where election_id = e1::uuid));
  perform pg_temp.t('C9 student cannot change own status to not_started','permission denied', pg_temp.run_as('authenticated', s1, format('update public.voter_status set state=%L where election_id=%L', 'not_started', e1)));
  perform pg_temp.t('C10 voted student cannot be reset by admin','cannot_reset_voted', pg_temp.run_as('authenticated', adm, format('select public.admin_reset_voter(%L,%L,%L)', e1, s1, 'test')));

  -- D. CANCEL AND ADMIN RESET (strict proctoring flow)
  perform pg_temp.t('D1 student 2 starts voting',            'OK',                pg_temp.run_as('authenticated', s2, format('select public.start_voting(%L)', e1)));
  perform pg_temp.t('D2 student 1 cannot see student 2 status','OK rows=0',       pg_temp.run_as('authenticated', s1, format('select * from public.voter_status where user_id=%L', s2)));
  perform pg_temp.t('D3 cancel needs a reason',              'reason_required',   pg_temp.run_as('authenticated', s2, format('select public.cancel_voting(%L, %L)', e1, '  ')));
  perform pg_temp.t('D4 cancel works',                       'OK',                pg_temp.run_as('authenticated', s2, format('select public.cancel_voting(%L, %L)', e1, 'looking away')));
  perform pg_temp.t('D5 cancelled voter cannot start again', 'voting_cancelled',  pg_temp.run_as('authenticated', s2, format('select public.start_voting(%L)', e1)));
  perform pg_temp.t('D6 cancelled voter cannot submit',      'voting_cancelled',  pg_temp.run_as('authenticated', s2, format('select public.submit_ballot(%L, %L::jsonb)', e1, good_ballot)));
  perform pg_temp.t('D7 student cannot reset a voter',       'not_admin',         pg_temp.run_as('authenticated', s2, format('select public.admin_reset_voter(%L,%L,%L)', e1, s2, 'please')));
  perform pg_temp.t('D8 admin reset needs a reason',         'reason_required',   pg_temp.run_as('authenticated', adm, format('select public.admin_reset_voter(%L,%L,%L)', e1, s2, '')));
  perform pg_temp.t('D9 admin reset with reason works',      'OK',                pg_temp.run_as('authenticated', adm, format('select public.admin_reset_voter(%L,%L,%L)', e1, s2, 'phone angle problem')));
  perform pg_temp.t('D10 reset voter can start again',       'OK',                pg_temp.run_as('authenticated', s2, format('select public.start_voting(%L)', e1)));

  -- E. DATA ACCESS (RLS)
  perform pg_temp.t('E1 student sees only own profile',      'OK rows=1', pg_temp.run_as('authenticated', s1, 'select * from public.profiles'));
  perform pg_temp.t('E2 student sees only own roster row',   'OK rows=1', pg_temp.run_as('authenticated', s1, 'select * from public.students'));
  perform pg_temp.t('E3 student cannot read audit logs',     'OK rows=0', pg_temp.run_as('authenticated', s1, 'select * from public.audit_logs'));
  perform pg_temp.t('E4 student cannot read proctoring events','OK rows=0', pg_temp.run_as('authenticated', s1, 'select * from public.proctoring_events'));
  perform pg_temp.t('E5 student cannot make themselves admin','permission denied', pg_temp.run_as('authenticated', s1, format('update public.profiles set role=%L where id=%L', 'admin', s1)));
  perform pg_temp.t('E6 student cannot change election status','permission denied', pg_temp.run_as('authenticated', s1, format('update public.elections set status=%L where id=%L', 'published', e1)));
  perform pg_temp.t('E7 student cannot call live results',   'not_admin', pg_temp.run_as('authenticated', s1, format('select * from public.get_live_results(%L)', e1)));
  perform pg_temp.t('E8 admin can read audit logs',          'OK rows=', pg_temp.run_as('authenticated', adm, 'select * from public.audit_logs'));
  perform pg_temp.t('E9 admin can call live results',        'OK rows=4', pg_temp.run_as('authenticated', adm, format('select * from public.get_live_results(%L)', e1)));
  perform pg_temp.t('E10 public stats readable (counts only)','OK', pg_temp.run_as('anon', null, 'select * from public.get_election_stats()'));
  perform pg_temp.t('E11 results hidden before publishing',  'OK rows=0', pg_temp.run_as('anon', null, 'select * from public.results'));

  -- F. AUDIT LOG CANNOT BE EDITED OR DELETED
  perform pg_temp.t('F1 admin cannot delete audit rows',     'permission denied', pg_temp.run_as('authenticated', adm, 'delete from public.audit_logs'));
  perform pg_temp.t('F2 admin cannot edit audit rows',       'permission denied', pg_temp.run_as('authenticated', adm, format('update public.audit_logs set action=%L', 'x')));
  perform pg_temp.t('F3 admin cannot insert fake audit rows','permission denied', pg_temp.run_as('authenticated', adm, format('insert into public.audit_logs (action) values (%L)', 'fake')));
  perform pg_temp.t('F4 even the database owner is blocked', 'append-only',       pg_temp.run_as('postgres', null, 'delete from public.audit_logs'));
  perform pg_temp.t('F5 student cannot write proctoring rows directly','permission denied', pg_temp.run_as('authenticated', s1, format('insert into public.proctoring_events (event_type) values (%L)', 'x')));
  perform pg_temp.t('F6 student can log own session event',  'OK', pg_temp.run_as('authenticated', s1, format('select public.log_proctoring_event(%L, %L)', e1, 'tab_hidden')));
  perform pg_temp.t('F7 no event for an election never entered','no_session', pg_temp.run_as('authenticated', s3, format('select public.log_proctoring_event(%L, %L)', e1, 'tab_hidden')));

  -- G. ELECTION LIFECYCLE AND RESULTS
  perform pg_temp.t('G1 student cannot publish',             'not_admin', pg_temp.run_as('authenticated', s1, format('select public.publish_results(%L)', e1)));
  perform pg_temp.t('G2 cannot publish while still active',  'election_not_closed', pg_temp.run_as('authenticated', adm, format('select public.publish_results(%L)', e1)));
  perform pg_temp.t('G3 cannot activate election with no positions','no_positions', pg_temp.run_as('authenticated', adm, format('select public.activate_election(%L)', e2)));
  perform pg_temp.t('G4 admin closes election',              'OK', pg_temp.run_as('authenticated', adm, format('select public.close_election(%L)', e1)));
  perform pg_temp.t('G5 vote after close rejected',          'election_not_open', pg_temp.run_as('authenticated', s2, format('select public.submit_ballot(%L, %L::jsonb)', e1, good_ballot)));
  perform pg_temp.t('G6 structure locked after activation',  'election_locked', pg_temp.run_as('postgres', null, format('delete from public.candidates where id=%L', ca)));
  perform pg_temp.t('G7 admin publishes results',            'OK', pg_temp.run_as('authenticated', adm, format('select public.publish_results(%L)', e1)));
  perform pg_temp.t('G8 published totals equal ballots (2)', '2', (select sum(vote_count)::text from public.results where election_id = e1::uuid));
  perform pg_temp.t('G9 public can now read published results','OK rows=4', pg_temp.run_as('anon', null, 'select * from public.results'));
  perform pg_temp.t('G10 cannot publish twice',              'election_not_closed', pg_temp.run_as('authenticated', adm, format('select public.publish_results(%L)', e1)));
end $$;

-- ---------- 4. THE RESULT: every row must say PASS ----------
select n, test, expected, got, verdict from zz_results order by n;
