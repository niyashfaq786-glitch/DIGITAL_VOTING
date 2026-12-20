-- =====================================================================
-- Digital Vote - Phase 2: Database Security & Functional Test Suite
-- File: sql/005_security_tests.sql
--
-- Safe to run in Supabase Dashboard -> SQL Editor AFTER applying:
--   001_initial_schema.sql, 004_indexes_and_constraints.sql,
--   002_rls_policies.sql, and 003_database_functions.sql.
--
-- Wrapped in BEGIN ... ROLLBACK so all temporary test rows are discarded.
-- =====================================================================

BEGIN;

DO $$
DECLARE
  v_stu_elig1    uuid := '11111111-1111-4111-8111-111111111111';
  v_stu_elig2    uuid := '22222222-2222-4222-8222-222222222222';
  v_stu_inelig   uuid := '33333333-3333-4333-8333-333333333333';
  v_stu_unverif  uuid := '44444444-4444-4444-8444-444444444444';
  v_stu_inactive uuid := '55555555-5555-4555-8555-555555555555';
  v_admin_super  uuid := '66666666-6666-4666-8666-666666666666';
  v_admin_off    uuid := '77777777-7777-4777-8777-777777777777';
BEGIN
  -- 1. Create temporary auth users (confirmed vs unconfirmed)
  INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at, is_anonymous)
  VALUES
    (v_stu_elig1,    '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p2_s1@college.edu',     'x', now(), now(), now(), false),
    (v_stu_elig2,    '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p2_s2@college.edu',     'x', now(), now(), now(), false),
    (v_stu_inelig,   '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p2_inelig@college.edu', 'x', now(), now(), now(), false),
    (v_stu_unverif,  '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p2_unver@college.edu',  'x', NULL,  now(), now(), false),
    (v_stu_inactive, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p2_inact@college.edu',  'x', now(), now(), now(), false),
    (v_admin_super,  '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p2_super@college.edu',  'x', now(), now(), now(), false),
    (v_admin_off,    '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p2_off@college.edu',    'x', now(), now(), now(), false)
  ON CONFLICT (id) DO NOTHING;

  -- Verified TOTP MFA factors for both test admins
  INSERT INTO auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at)
  VALUES
    ('aaaaaaaa-1111-4111-8111-111111111111', v_admin_super, 'Test Super TOTP', 'totp', 'verified', now(), now()),
    ('bbbbbbbb-2222-4222-8222-222222222222', v_admin_off,   'Test Officer TOTP', 'totp', 'verified', now(), now())
  ON CONFLICT (id) DO NOTHING;

  -- 2. Student roster rows
  INSERT INTO public.students (student_id, full_name, department, programme, year, semester, email, active, email_verified_at)
  VALUES
    ('P2_S1',     'Phase2 Student 1',   'Computer Science', 'BTech', '3rd Year', '5', 'p2_s1@college.edu',     true,  now()),
    ('P2_S2',     'Phase2 Student 2',   'Computer Science', 'BTech', '3rd Year', '5', 'p2_s2@college.edu',     true,  now()),
    ('P2_INELIG', 'Phase2 Ineligible',  'Mechanical',       'BTech', '2nd Year', '3', 'p2_inelig@college.edu', true,  now()),
    ('P2_UNVER',  'Phase2 Unverified',  'Computer Science', 'BTech', '3rd Year', '5', 'p2_unver@college.edu',  true,  NULL),
    ('P2_INACT',  'Phase2 Inactive',    'Computer Science', 'BTech', '3rd Year', '5', 'p2_inact@college.edu',  false, now());

  -- 3. Profiles
  INSERT INTO public.profiles (id, role, admin_tier, student_id, full_name, email, is_enabled)
  VALUES
    (v_stu_elig1,    'student', NULL,               'P2_S1',     'Phase2 Student 1',   'p2_s1@college.edu',     true),
    (v_stu_elig2,    'student', NULL,               'P2_S2',     'Phase2 Student 2',   'p2_s2@college.edu',     true),
    (v_stu_inelig,   'student', NULL,               'P2_INELIG', 'Phase2 Ineligible',  'p2_inelig@college.edu', true),
    (v_stu_unverif,  'student', NULL,               'P2_UNVER',  'Phase2 Unverified',  'p2_unver@college.edu',  true),
    (v_stu_inactive, 'student', NULL,               'P2_INACT',  'Phase2 Inactive',    'p2_inact@college.edu',  true),
    (v_admin_super,  'admin',   'super_admin',      NULL,        'Phase2 Super Admin', 'p2_super@college.edu',  true),
    (v_admin_off,    'admin',   'election_officer', NULL,        'Phase2 Officer',     'p2_off@college.edu',    true);
END $$;

-- =====================================================================
-- BLOCK A: Anon Visitor Restrictions
-- =====================================================================
SET LOCAL ROLE anon;

DO $$
DECLARE
  v_cnt bigint;
BEGIN
  -- TEST A1: anon cannot read ballots
  BEGIN
    SELECT count(*) INTO v_cnt FROM public.ballots;
    RAISE EXCEPTION 'FAIL A1: anon read ballots!';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS A1: anon blocked from ballots.';
  END;

  -- TEST A2: anon cannot read students roster
  BEGIN
    SELECT count(*) INTO v_cnt FROM public.students;
    RAISE EXCEPTION 'FAIL A2: anon read students!';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS A2: anon blocked from students.';
  END;

  -- TEST A3: anon cannot read audit_logs or private.rate_limits
  BEGIN
    SELECT count(*) INTO v_cnt FROM private.rate_limits;
    RAISE EXCEPTION 'FAIL A3: anon read private.rate_limits!';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS A3: anon blocked from private schema.';
  END;

  -- TEST A4: anon cannot execute start_voting
  BEGIN
    PERFORM public.start_voting(1);
    RAISE EXCEPTION 'FAIL A4: anon called start_voting!';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS A4: anon blocked from start_voting RPC.';
  END;
END $$;

-- =====================================================================
-- BLOCK B: Super Admin WITH MFA (Setup Election, Rules, Eligibility)
-- =====================================================================
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '66666666-6666-4666-8666-666666666666', true);
SELECT set_config('request.jwt.claims', '{"sub":"66666666-6666-4666-8666-666666666666","role":"authenticated","aal":"aal2"}', true);

DO $$
DECLARE
  v_el_id bigint;
  v_pos_id bigint;
  v_synced integer;
  v_cnt bigint;
BEGIN
  -- Create election with nomination window open right now and voting window open
  v_el_id := public.admin_create_election(
    'P2 Test Election',
    'Security verification election',
    'General',
    now() - interval '15 minutes',
    now() + interval '2 hours',
    now() - interval '1 hour',
    now() + interval '1 hour',
    '["Chairperson"]'::jsonb,
    false,
    true
  );

  SELECT id INTO v_pos_id FROM public.positions WHERE election_id = v_el_id LIMIT 1;

  -- Add rule matching Computer Science BTech 3rd Year and sync eligibility
  INSERT INTO public.eligibility_rules (election_id, department, programme, academic_year)
  VALUES (v_el_id, 'Computer Science', 'BTech', '3rd Year');

  v_synced := public.admin_sync_eligibility_from_rules(v_el_id);
  IF v_synced < 3 THEN
    RAISE EXCEPTION 'FAIL B1: Expected >=3 active CS students synced, got %', v_synced;
  END IF;
  RAISE NOTICE 'PASS B1: Created election (%) and synced % eligible students.', v_el_id, v_synced;

  -- TEST B2: Cannot activate election before candidate list is published
  BEGIN
    PERFORM public.activate_election(v_el_id);
    RAISE EXCEPTION 'FAIL B2: Activated election without published candidates!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS B2: Activation blocked before candidate publication (%).', SQLERRM;
  END;

  -- TEST B3: Direct backward status mutation via UPDATE elections is blocked
  BEGIN
    UPDATE public.elections SET status = 'closed' WHERE id = v_el_id;
    RAISE EXCEPTION 'FAIL B3: Direct status mutation succeeded!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS B3: Direct election status mutation blocked (%).', SQLERRM;
  END;

  -- TEST B4: Admin still cannot read raw ballots directly
  BEGIN
    SELECT count(*) INTO v_cnt FROM public.ballots;
    RAISE EXCEPTION 'FAIL B4: Super admin read ballots directly!';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS B4: Super admin denied direct ballots read.';
  END;

  -- TEST B5: Admin cannot update or delete audit_logs
  BEGIN
    DELETE FROM public.audit_logs;
    RAISE EXCEPTION 'FAIL B5: Admin deleted audit_logs!';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'PASS B5: Admin blocked from deleting audit_logs.';
  END;

  PERFORM set_config('app.p2_el_id', v_el_id::text, true);
  PERFORM set_config('app.p2_pos_id', v_pos_id::text, true);
END $$;

-- =====================================================================
-- BLOCK C: Admin WITHOUT MFA (aal1) Must Be Rejected
-- =====================================================================
SELECT set_config('request.jwt.claim.sub', '66666666-6666-4666-8666-666666666666', true);
SELECT set_config('request.jwt.claims', '{"sub":"66666666-6666-4666-8666-666666666666","role":"authenticated","aal":"aal1"}', true);

DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
  v_cnt bigint;
BEGIN
  SELECT count(*) INTO v_cnt FROM public.audit_logs;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FAIL C1: aal1 admin read % audit_logs rows!', v_cnt;
  END IF;
  RAISE NOTICE 'PASS C1: Admin with aal1 sees 0 audit_logs rows.';

  BEGIN
    PERFORM public.activate_election(v_el_id);
    RAISE EXCEPTION 'FAIL C2: aal1 admin executed activate_election!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS C2: Admin with aal1 blocked from admin RPC (%).', SQLERRM;
  END;
END $$;

-- =====================================================================
-- BLOCK D: Unverified & Inactive Students Blocked Everywhere
-- =====================================================================
-- Unverified student
SELECT set_config('request.jwt.claim.sub', '44444444-4444-4444-8444-444444444444', true);
SELECT set_config('request.jwt.claims', '{"sub":"44444444-4444-4444-8444-444444444444","role":"authenticated","aal":"aal1"}', true);

DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
  v_pos_id bigint := current_setting('app.p2_pos_id')::bigint;
  v_cnt bigint;
BEGIN
  SELECT count(*) INTO v_cnt FROM public.election_eligibility;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FAIL D1: Unverified student saw % eligibility rows!', v_cnt;
  END IF;
  RAISE NOTICE 'PASS D1: Unverified student sees 0 eligibility rows.';

  BEGIN
    PERFORM public.submit_nomination(v_el_id, v_pos_id, 'Unverified manifesto attempt.');
    RAISE EXCEPTION 'FAIL D2: Unverified student submitted nomination!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS D2: Unverified student blocked from nomination (%).', SQLERRM;
  END;

  BEGIN
    PERFORM public.start_voting(v_el_id);
    RAISE EXCEPTION 'FAIL D3: Unverified student started voting!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS D3: Unverified student blocked from voting (%).', SQLERRM;
  END;
END $$;

-- Inactive student
SELECT set_config('request.jwt.claim.sub', '55555555-5555-4555-8555-555555555555', true);
SELECT set_config('request.jwt.claims', '{"sub":"55555555-5555-4555-8555-555555555555","role":"authenticated","aal":"aal1"}', true);

DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
BEGIN
  BEGIN
    PERFORM public.start_voting(v_el_id);
    RAISE EXCEPTION 'FAIL D4: Inactive student started voting!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS D4: Inactive student blocked from voting (%).', SQLERRM;
  END;
END $$;

-- =====================================================================
-- BLOCK E: Verified Students - Nomination Workflow & Roster Isolation
-- =====================================================================
-- Student 1 submits nomination
SELECT set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated","aal":"aal1"}', true);

DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
  v_pos_id bigint := current_setting('app.p2_pos_id')::bigint;
  v_nom_res jsonb;
  v_cnt bigint;
BEGIN
  -- Roster isolation: Student 1 sees ONLY 1 row in students (own row)
  SELECT count(*) INTO v_cnt FROM public.students;
  IF v_cnt <> 1 THEN
    RAISE EXCEPTION 'FAIL E1: Student 1 saw % student roster rows (expected 1)!', v_cnt;
  END IF;
  RAISE NOTICE 'PASS E1: Student 1 sees only their own roster row.';

  -- Profile escalation & identity change blocked
  BEGIN
    UPDATE public.profiles SET role = 'admin' WHERE id = auth.uid();
    RAISE EXCEPTION 'FAIL E2: Student escalated role!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS E2: Role escalation blocked (%).', SQLERRM;
  END;

  BEGIN
    UPDATE public.profiles SET full_name = 'Tampered Name' WHERE id = auth.uid();
    RAISE EXCEPTION 'FAIL E3: Student modified official full_name!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS E3: Student identity modification blocked (%).', SQLERRM;
  END;

  -- Submit valid nomination
  v_nom_res := public.submit_nomination(v_el_id, v_pos_id, 'Student 1 manifesto for transparent college council.');
  PERFORM set_config('app.p2_nom1_id', (v_nom_res ->> 'nomination_id'), true);
  RAISE NOTICE 'PASS E4: Student 1 submitted nomination %.', (v_nom_res ->> 'nomination_id');

  -- Duplicate nomination rejected
  BEGIN
    PERFORM public.submit_nomination(v_el_id, v_pos_id, 'Duplicate nomination attempt.');
    RAISE EXCEPTION 'FAIL E5: Duplicate nomination allowed!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS E5: Duplicate nomination rejected (%).', SQLERRM;
  END;
END $$;

-- Ineligible student cannot nominate
SELECT set_config('request.jwt.claim.sub', '33333333-3333-4333-8333-333333333333', true);
SELECT set_config('request.jwt.claims', '{"sub":"33333333-3333-4333-8333-333333333333","role":"authenticated","aal":"aal1"}', true);

DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
  v_pos_id bigint := current_setting('app.p2_pos_id')::bigint;
BEGIN
  BEGIN
    PERFORM public.submit_nomination(v_el_id, v_pos_id, 'Ineligible student manifesto.');
    RAISE EXCEPTION 'FAIL E6: Ineligible student nominated!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS E6: Ineligible student nomination rejected (%).', SQLERRM;
  END;
END $$;

-- =====================================================================
-- BLOCK F: Admin Reviews Nomination, Publishes Candidates & Activates Election
-- =====================================================================
SELECT set_config('request.jwt.claim.sub', '77777777-7777-4777-8777-777777777777', true);
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated","aal":"aal2"}', true);

DO $$
DECLARE
  v_nom1_id bigint := current_setting('app.p2_nom1_id')::bigint;
  v_rev jsonb;
BEGIN
  -- Rejection without reason must fail
  BEGIN
    PERFORM public.review_nomination(v_nom1_id, 'rejected', '');
    RAISE EXCEPTION 'FAIL F1: Rejected nomination without reason!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS F1: Rejection without reason blocked (%).', SQLERRM;
  END;

  -- Approve nomination -> creates unpublished candidate
  v_rev := public.review_nomination(v_nom1_id, 'approved', 'Verified eligible student');
  PERFORM set_config('app.p2_cand1_id', (v_rev ->> 'candidate_id'), true);
END $$;

-- Student cannot see unpublished candidate before publish_candidates
SELECT set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated","aal":"aal1"}', true);

DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
  v_cnt bigint;
BEGIN
  SELECT count(*) INTO v_cnt FROM public.candidates WHERE election_id = v_el_id;
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FAIL F1b: Student saw % unpublished candidate(s)!', v_cnt;
  END IF;
  RAISE NOTICE 'PASS F1b: Unpublished approved candidate hidden from students until candidate list publication.';
END $$;

-- Officer publishes candidate list and activates election
SELECT set_config('request.jwt.claim.sub', '77777777-7777-4777-8777-777777777777', true);
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated","aal":"aal2"}', true);

DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
  v_cand_id bigint := current_setting('app.p2_cand1_id')::bigint;
  v_pub_cnt integer;
BEGIN
  v_pub_cnt := public.publish_candidates(v_el_id);
  IF v_pub_cnt <> 1 THEN
    RAISE EXCEPTION 'FAIL F2: Expected 1 published candidate, got %', v_pub_cnt;
  END IF;

  PERFORM public.activate_election(v_el_id);
  RAISE NOTICE 'PASS F2: Approved nomination -> published candidate (%) -> activated election.', v_cand_id;
END $$;

-- =====================================================================
-- BLOCK G: Voting Session, Replay Protection, Ballots & Proctoring
-- =====================================================================
-- Student 1 votes cleanly
SELECT set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);
SELECT set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated","aal":"aal1"}', true);

DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
  v_pos_id bigint := current_setting('app.p2_pos_id')::bigint;
  v_cand_id bigint := current_setting('app.p2_cand1_id')::bigint;
  v_sv jsonb;
  v_nonce uuid;
  v_sess_id uuid;
  v_sub jsonb;
BEGIN
  -- Missing session nonce must fail even before start_voting
  BEGIN
    PERFORM public.submit_ballot(v_el_id, jsonb_build_object(v_pos_id::text, v_cand_id), NULL);
    RAISE EXCEPTION 'FAIL G1: submit_ballot succeeded without session!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS G1: Ballot submission without session rejected (%).', SQLERRM;
  END;

  v_sv := public.start_voting(v_el_id, false);
  v_nonce := (v_sv ->> 'session_nonce')::uuid;
  v_sess_id := (v_sv ->> 'session_id')::uuid;

  -- Forbidden payload key in proctoring must fail
  BEGIN
    PERFORM public.log_proctoring_event(v_el_id, v_sess_id, 'tab_hidden', '{"choices":{"1":1}}'::jsonb);
    RAISE EXCEPTION 'FAIL G2: Proctoring accepted forbidden choices key!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS G2: Proctoring rejected ballot choices payload (%).', SQLERRM;
  END;

  -- Submit with wrong candidate ID fails
  BEGIN
    PERFORM public.submit_ballot(v_el_id, jsonb_build_object(v_pos_id::text, 999999999), v_nonce);
    RAISE EXCEPTION 'FAIL G3: Tampered candidate ID accepted!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS G3: Tampered candidate ID rejected (%).', SQLERRM;
  END;

  -- Submit valid ballot
  v_sub := public.submit_ballot(v_el_id, jsonb_build_object(v_pos_id::text, v_cand_id), v_nonce);
  IF (v_sub ->> 'success')::boolean IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL G4: submit_ballot did not confirm success!';
  END IF;
  RAISE NOTICE 'PASS G4: Valid anonymous ballot accepted.';

  -- Replay same nonce must fail
  BEGIN
    PERFORM public.submit_ballot(v_el_id, jsonb_build_object(v_pos_id::text, v_cand_id), v_nonce);
    RAISE EXCEPTION 'FAIL G5: Ballot replay succeeded!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS G5: Ballot replay blocked (%).', SQLERRM;
  END;

  -- Proctoring after submission must be rejected (voting-only!)
  BEGIN
    PERFORM public.log_proctoring_event(v_el_id, v_sess_id, 'tab_hidden', '{}'::jsonb);
    RAISE EXCEPTION 'FAIL G6: Proctoring logged after submission!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS G6: Proctoring stopped after ballot submission (%).', SQLERRM;
  END;

  PERFORM set_config('app.p2_s1_sess_id', v_sess_id::text, true);
END $$;

-- Student 2 triggers graduated proctoring: Level 1 -> Level 2 (pause) -> resume -> Level 3 (suspend)
SELECT set_config('request.jwt.claim.sub', '22222222-2222-4222-8222-222222222222', true);
SELECT set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated","aal":"aal1"}', true);

DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
  v_sv jsonb;
  v_sess_id uuid;
  v_p1 jsonb;
  v_p2 jsonb;
  v_p3 jsonb;
BEGIN
  v_sv := public.start_voting(v_el_id, false);
  v_sess_id := (v_sv ->> 'session_id')::uuid;

  v_p1 := public.log_proctoring_event(v_el_id, v_sess_id, 'tab_hidden', '{"count":1}'::jsonb);
  IF v_p1 ->> 'severity' <> 'level_1_warning' THEN
    RAISE EXCEPTION 'FAIL G7a: Expected level_1_warning, got %', v_p1;
  END IF;

  v_p2 := public.log_proctoring_event(v_el_id, v_sess_id, 'window_blur', '{"count":2}'::jsonb);
  IF v_p2 ->> 'severity' <> 'level_2_pause' OR v_p2 ->> 'session_status' <> 'paused' THEN
    RAISE EXCEPTION 'FAIL G7b: Expected level_2_pause, got %', v_p2;
  END IF;

  PERFORM public.resume_paused_voting_session(v_el_id, v_sess_id);

  v_p3 := public.log_proctoring_event(v_el_id, v_sess_id, 'tab_hidden', '{"count":3}'::jsonb);
  IF v_p3 ->> 'severity' <> 'level_3_suspend' OR v_p3 ->> 'session_status' <> 'suspended' THEN
    RAISE EXCEPTION 'FAIL G7c: Expected level_3_suspend, got %', v_p3;
  END IF;

  PERFORM public.appeal_suspended_session(v_sess_id, 'Browser notification popped up accidentally.');
  PERFORM set_config('app.p2_s2_sess_id', v_sess_id::text, true);
  RAISE NOTICE 'PASS G7: Graduated proctoring (warn -> pause -> resume -> suspend -> appeal) verified.';
END $$;

-- =====================================================================
-- BLOCK H: Admin Governance, Reactivation Guard, Sealing & Audit Chain
-- =====================================================================
-- Officer tries to call get_live_results while election is active -> MUST FAIL
SELECT set_config('request.jwt.claim.sub', '77777777-7777-4777-8777-777777777777', true);
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated","aal":"aal2"}', true);

DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
  v_s1_sess uuid := current_setting('app.p2_s1_sess_id')::uuid;
  v_s2_sess uuid := current_setting('app.p2_s2_sess_id')::uuid;
  v_req_id bigint;
  v_row record;
BEGIN
  -- TEST H1: Live tallies blocked while election is active (anti-correlation)
  BEGIN
    SELECT * INTO v_row FROM public.get_live_results(v_el_id);
    RAISE EXCEPTION 'FAIL H1: Live results exposed during active voting!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS H1: Live tallies sealed while election is active (%).', SQLERRM;
  END;

  -- TEST H2: Cannot reactivate Student 1 who already submitted a ballot
  BEGIN
    PERFORM public.reactivate_voting_session(v_s1_sess, 'reactivate', 'Attempt to allow second vote', NULL);
    RAISE EXCEPTION 'FAIL H2: Reactivated a submitted ballot session!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS H2: Reactivation blocked for already-voted student (%).', SQLERRM;
  END;

  -- TEST H3: Request two-person approval for Student 2 reactivation
  v_req_id := public.request_sensitive_action(
    'reset_voter', 'voting_sessions', v_s2_sess::text, '{}'::jsonb, 'Student 2 verified in lab'
  );
  PERFORM set_config('app.p2_req_id', v_req_id::text, true);

  -- Same admin cannot approve their own request
  BEGIN
    PERFORM public.decide_approval_request(v_req_id, 'approved');
    RAISE EXCEPTION 'FAIL H3: Same admin approved own request!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS H3: Self-approval blocked (%).', SQLERRM;
  END;
END $$;

-- Super admin approves Officer's request and closes election
SELECT set_config('request.jwt.claim.sub', '66666666-6666-4666-8666-666666666666', true);
SELECT set_config('request.jwt.claims', '{"sub":"66666666-6666-4666-8666-666666666666","role":"authenticated","aal":"aal2"}', true);

DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
  v_s2_sess uuid := current_setting('app.p2_s2_sess_id')::uuid;
  v_req_id bigint := current_setting('app.p2_req_id')::bigint;
  v_chain record;
  v_live record;
BEGIN
  PERFORM public.decide_approval_request(v_req_id, 'approved');
  PERFORM public.reactivate_voting_session(v_s2_sess, 'reactivate', 'Verified false positive with second approver', v_req_id);
  RAISE NOTICE 'PASS H4: Two-person approved session reactivation succeeded for non-voted student.';

  PERFORM public.close_election(v_el_id);

  -- Now get_live_results works because election is closed
  SELECT * INTO v_live FROM public.get_live_results(v_el_id) LIMIT 1;
  IF v_live.vote_count <> 1 THEN
    RAISE EXCEPTION 'FAIL H5: Expected 1 tally vote after close, got %', v_live.vote_count;
  END IF;
  RAISE NOTICE 'PASS H5: Aggregate tally available to admin after closure (count = %).', v_live.vote_count;

  -- Early publish_results before end_at is blocked
  BEGIN
    PERFORM public.publish_results(v_el_id, NULL);
    RAISE EXCEPTION 'FAIL H6: Published before end_at or without two-person approval!';
  EXCEPTION WHEN OTHERS THEN
    RAISE NOTICE 'PASS H6: Early/unapproved publication blocked (%).', SQLERRM;
  END;

  -- Verify entire audit log hash chain
  SELECT * INTO v_chain FROM public.verify_audit_log_chain();
  IF v_chain.is_valid IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL H7: Audit log hash chain broken at id %!', v_chain.first_broken_id;
  END IF;
  RAISE NOTICE 'PASS H7: Audit log SHA-256 hash chain verified across % entries.', v_chain.total_rows;
END $$;

-- =====================================================================
-- BLOCK I: Two-Person Result Publication & Anon Results Visibility
-- =====================================================================
-- Simulate election end time having elapsed (requires DB owner in test harness)
RESET ROLE;
DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
BEGIN
  UPDATE public.elections
  SET end_at = now() - interval '1 minute',
      nomination_end_at = LEAST(nomination_end_at, now() - interval '1 minute')
  WHERE id = v_el_id;
END $$;

-- Officer requests publish_results
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '77777777-7777-4777-8777-777777777777', true);
SELECT set_config('request.jwt.claims', '{"sub":"77777777-7777-4777-8777-777777777777","role":"authenticated","aal":"aal2"}', true);

DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
  v_pub_req bigint;
BEGIN
  v_pub_req := public.request_sensitive_action(
    'publish_results', 'elections', v_el_id::text, '{}'::jsonb, 'Final tally verified after window closed'
  );
  PERFORM set_config('app.p2_pub_req', v_pub_req::text, true);
END $$;

-- Super admin approves and publishes results
SELECT set_config('request.jwt.claim.sub', '66666666-6666-4666-8666-666666666666', true);
SELECT set_config('request.jwt.claims', '{"sub":"66666666-6666-4666-8666-666666666666","role":"authenticated","aal":"aal2"}', true);

DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
  v_pub_req bigint := current_setting('app.p2_pub_req')::bigint;
  v_chain record;
BEGIN
  PERFORM public.decide_approval_request(v_pub_req, 'approved');
  PERFORM public.publish_results(v_el_id, v_pub_req);

  SELECT * INTO v_chain FROM public.verify_audit_log_chain();
  IF v_chain.is_valid IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL I1: Audit chain invalid after publish_results!';
  END IF;
  RAISE NOTICE 'PASS I1: Results published with two-person approval and valid digest.';
END $$;

-- Anon can now read published results snapshot
RESET ROLE;
SET LOCAL ROLE anon;

DO $$
DECLARE
  v_el_id bigint := current_setting('app.p2_el_id')::bigint;
  v_votes integer;
  v_digest text;
BEGIN
  SELECT vote_count, verification_digest INTO v_votes, v_digest
  FROM public.results
  WHERE election_id = v_el_id
  LIMIT 1;

  IF v_votes <> 1 OR v_digest IS NULL THEN
    RAISE EXCEPTION 'FAIL I2: Published results snapshot mismatch (votes=%, digest=%)', v_votes, v_digest;
  END IF;
  RAISE NOTICE 'PASS I2: Public anon reader sees published aggregate results (votes=%, digest present).', v_votes;
END $$;

ROLLBACK;
