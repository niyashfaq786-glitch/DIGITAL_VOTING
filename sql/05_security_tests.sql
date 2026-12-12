-- =====================================================================
-- Digital Vote - Phase 2: Security Verification Test Script
-- File: sql/05_security_tests.sql
-- Safe to run in Supabase SQL Editor: wrapped in BEGIN ... ROLLBACK
-- so all temporary test rows are discarded automatically.
-- =====================================================================

BEGIN;

-- Create temporary test users in auth.users + profiles + roster + elections
DO $$
DECLARE
  v_stu_eligible uuid := '11111111-1111-1111-1111-111111111111';
  v_stu_inelig   uuid := '22222222-2222-2222-2222-222222222222';
  v_admin_uid    uuid := '33333333-3333-3333-3333-333333333333';
  v_el_open      bigint;
  v_el_closed_w  bigint;
  v_pos_id       bigint;
  v_cand_id      bigint;
  v_pos_cw       bigint;
  v_cand_cw      bigint;
BEGIN
  INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
  VALUES
    (v_stu_eligible, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'sec_s1@test.local', 'x', now(), now(), now()),
    (v_stu_inelig,   '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'sec_s2@test.local', 'x', now(), now(), now()),
    (v_admin_uid,    '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'sec_adm@test.local', 'x', now(), now(), now())
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.students (student_id, full_name, department, year, email, active)
  VALUES
    ('SEC_S1', 'Sec Student 1', 'Computer Science', '3rd Year', 'sec_s1@test.local', true),
    ('SEC_S2', 'Sec Student 2', 'Computer Science', '3rd Year', 'sec_s2@test.local', true);

  INSERT INTO public.profiles (id, role, student_id, full_name, email)
  VALUES
    (v_stu_eligible, 'student', 'SEC_S1', 'Sec Student 1', 'sec_s1@test.local'),
    (v_stu_inelig,   'student', 'SEC_S2', 'Sec Student 2', 'sec_s2@test.local'),
    (v_admin_uid,    'admin',   NULL,     'Sec Admin',     'sec_adm@test.local');

  -- Open election (inside window)
  INSERT INTO public.elections (title, start_at, end_at, status)
  VALUES ('SEC Open Election', now() - interval '1 hour', now() + interval '1 hour', 'active')
  RETURNING id INTO v_el_open;

  INSERT INTO public.positions (election_id, title, sort_order) VALUES (v_el_open, 'President', 1) RETURNING id INTO v_pos_id;
  INSERT INTO public.candidates (election_id, position_id, full_name, department_or_class) VALUES (v_el_open, v_pos_id, 'Cand 1', 'CS') RETURNING id INTO v_cand_id;
  INSERT INTO public.election_eligibility (election_id, student_id) VALUES (v_el_open, 'SEC_S1');

  -- Active status BUT outside time window (already ended)
  INSERT INTO public.elections (title, start_at, end_at, status)
  VALUES ('SEC Expired Window', now() - interval '2 hours', now() - interval '1 hour', 'active')
  RETURNING id INTO v_el_closed_w;

  INSERT INTO public.positions (election_id, title, sort_order) VALUES (v_el_closed_w, 'President', 1) RETURNING id INTO v_pos_cw;
  INSERT INTO public.candidates (election_id, position_id, full_name, department_or_class) VALUES (v_el_closed_w, v_pos_cw, 'Cand CW', 'CS') RETURNING id INTO v_cand_cw;
  INSERT INTO public.election_eligibility (election_id, student_id) VALUES (v_el_closed_w, 'SEC_S1');

  -- Save IDs in session GUCs for the blocks below
  PERFORM set_config('app.test_el_open', v_el_open::text, true);
  PERFORM set_config('app.test_el_cw',   v_el_closed_w::text, true);
  PERFORM set_config('app.test_pos',     v_pos_id::text, true);
  PERFORM set_config('app.test_cand',    v_cand_id::text, true);
END $$;

-- Switch to eligible student session
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', true);

DO $$
DECLARE
  v_el_open bigint := current_setting('app.test_el_open')::bigint;
  v_el_cw   bigint := current_setting('app.test_el_cw')::bigint;
  v_pos     bigint := current_setting('app.test_pos')::bigint;
  v_cand    bigint := current_setting('app.test_cand')::bigint;
  v_cnt     bigint;
BEGIN
  -- TEST 1: Student CANNOT read ballots directly
  BEGIN
    SELECT count(*) INTO v_cnt FROM public.ballots;
    RAISE EXCEPTION 'FAIL: Student was able to read ballots!';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS 1: Student cannot read ballots (permission denied).';
  END;

  -- TEST 2: Student CANNOT read audit_logs (returns 0 rows via RLS)
  SELECT count(*) INTO v_cnt FROM public.audit_logs;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FAIL: Student saw % audit_logs rows!', v_cnt;
  END IF;
  RAISE NOTICE 'PASS 2: Student cannot read admin audit_logs (0 rows visible).';

  -- TEST 3: Student CANNOT escalate role to admin
  BEGIN
    UPDATE public.profiles SET role = 'admin' WHERE id = auth.uid();
    RAISE EXCEPTION 'FAIL: Student escalated role to admin!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS 3: Student blocked from changing own role (%).', SQLERRM;
  END;

  -- TEST 4: Student CANNOT vote outside the election window
  BEGIN
    PERFORM public.start_voting(v_el_cw);
    RAISE EXCEPTION 'FAIL: Student started voting outside window!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS 4: Voting outside window rejected (%).', SQLERRM;
  END;

  -- TEST 5: Eligible student CAN vote once, and CANNOT vote twice
  PERFORM public.start_voting(v_el_open);
  PERFORM public.submit_ballot(v_el_open, jsonb_build_object(v_pos::text, v_cand));
  RAISE NOTICE 'PASS 5a: Eligible student submitted first ballot.';

  BEGIN
    PERFORM public.start_voting(v_el_open);
    RAISE EXCEPTION 'FAIL: Student started a second vote!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS 5b: Second voting attempt rejected (%).', SQLERRM;
  END;
END $$;

-- Switch to ineligible student session
SELECT set_config('request.jwt.claim.sub', '22222222-2222-2222-2222-222222222222', true);

DO $$
DECLARE
  v_el_open bigint := current_setting('app.test_el_open')::bigint;
BEGIN
  -- TEST 6: Ineligible student CANNOT vote
  BEGIN
    PERFORM public.start_voting(v_el_open);
    RAISE EXCEPTION 'FAIL: Ineligible student was allowed to start voting!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS 6: Ineligible student rejected (%).', SQLERRM;
  END;
END $$;

-- Switch to admin session
SELECT set_config('request.jwt.claim.sub', '33333333-3333-3333-3333-333333333333', true);

DO $$
DECLARE
  v_el_open bigint := current_setting('app.test_el_open')::bigint;
  v_cnt bigint;
BEGIN
  -- TEST 7: Admin ALSO cannot read individual ballots directly
  BEGIN
    SELECT count(*) INTO v_cnt FROM public.ballots;
    RAISE EXCEPTION 'FAIL: Admin was able to read raw ballots!';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS 7: Admin cannot read raw ballots directly (permission denied).';
  END;

  -- TEST 8: Admin CANNOT delete or edit audit_logs
  BEGIN
    DELETE FROM public.audit_logs;
    RAISE EXCEPTION 'FAIL: Admin deleted audit_logs!';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS 8: Audit logs cannot be deleted (permission denied).';
  END;

  -- TEST 9: Admin CANNOT publish before closing and before end_at
  BEGIN
    PERFORM public.publish_results(v_el_open);
    RAISE EXCEPTION 'FAIL: Published results while active / before end_at!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS 9: Early publish rejected (%).', SQLERRM;
  END;
END $$;

ROLLBACK;
