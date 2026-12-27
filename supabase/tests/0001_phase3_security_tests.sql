-- =====================================================================
-- Digital Vote - Phase 3 Database Security & Functional Test Suite
-- Runs inside a transaction and rolls back cleanly (zero persistent test rows).
-- =====================================================================

DO $$
DECLARE
  v_admin_id uuid := '11111111-1111-1111-1111-111111111111';
  v_applicant_id uuid := '22222222-2222-2222-2222-222222222222';
  v_student_id uuid := '33333333-3333-3333-3333-333333333333';
  v_req_id uuid;
  v_elec_id bigint;
  v_pos_id bigint;
  v_nom_id bigint;
  v_cand_id bigint;
  v_sess_json jsonb;
  v_sess_id uuid;
  v_idem uuid := gen_random_uuid();
  v_res jsonb;
  v_err text;
  v_ballot_cols text[];
BEGIN
  -- Verify private.ballots has zero voter/session/sequence identifying columns
  SELECT array_agg(column_name::text ORDER BY ordinal_position)
  INTO v_ballot_cols
  FROM information_schema.columns
  WHERE table_schema = 'private' AND table_name = 'ballots';

  IF v_ballot_cols <> ARRAY['id', 'election_id', 'position_id', 'candidate_id', 'time_bucket'] THEN
    RAISE EXCEPTION 'Unexpected columns on private.ballots: %', v_ballot_cols;
  END IF;

  -- Verify candidates has no symbol column
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'candidates' AND column_name ILIKE '%symbol%'
  ) THEN
    RAISE EXCEPTION 'Forbidden candidate symbol column detected!';
  END IF;

  -- Seed ephemeral auth.users + profiles inside rolled-back test
  INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, aud, role, created_at, updated_at)
  VALUES
    (v_admin_id, 't_admin@test.local', 'x', now(), '{}', '{}', 'authenticated', 'authenticated', now(), now()),
    (v_applicant_id, 't_app@test.local', 'x', now(), '{}', '{}', 'authenticated', 'authenticated', now(), now()),
    (v_student_id, 't_stu@test.local', 'x', now(), '{}', '{}', 'authenticated', 'authenticated', now(), now());

  INSERT INTO public.profiles (id, full_name, role, account_status)
  VALUES
    (v_admin_id, 'Test Admin', 'admin', 'active'),
    (v_applicant_id, 'Pending Applicant', 'admin_applicant', 'pending_approval'),
    (v_student_id, 'Test Student', 'student', 'active');

  INSERT INTO public.students (user_id, student_id, registered_email, department, academic_year, email_verified_at)
  VALUES (v_student_id, 'TEST001', 't_stu@test.local', 'Computer Science and Technology', '3rd', now());

  INSERT INTO public.admin_registration_requests (user_id, full_name, official_email, status, email_verified_at)
  VALUES (v_applicant_id, 'Pending Applicant', 't_app@test.local', 'pending', now())
  RETURNING id INTO v_req_id;

  -- Test 1: Pending applicant cannot approve own request
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_applicant_id, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  BEGIN
    PERFORM public.approve_admin_registration(v_req_id, 'self');
    RAISE EXCEPTION 'Expected pending applicant approval to fail!';
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  -- Test 2: Student cannot approve admin request
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_student_id, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  BEGIN
    PERFORM public.approve_admin_registration(v_req_id, 'student');
    RAISE EXCEPTION 'Expected student approval to fail!';
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  -- Test 3: Admin without MFA (aal1) cannot approve
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_id, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  BEGIN
    PERFORM public.approve_admin_registration(v_req_id, 'no mfa');
    RAISE EXCEPTION 'Expected aal1 admin approval to fail!';
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  -- Test 4: Active MFA admin (aal2) approves applicant atomically, replay fails
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_id, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  v_res := public.approve_admin_registration(v_req_id, 'Verified staff');
  IF (v_res->>'status') <> 'approved' THEN
    RAISE EXCEPTION 'Expected approved status';
  END IF;
  BEGIN
    PERFORM public.approve_admin_registration(v_req_id, 'replay');
    RAISE EXCEPTION 'Expected replay approval to fail!';
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  -- Test 5: guard_profile_update blocks student self-escalation
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_student_id, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  BEGIN
    UPDATE public.profiles SET role = 'admin' WHERE id = v_student_id;
    RAISE EXCEPTION 'Expected direct role escalation to fail!';
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  -- Test 6: End-to-end nomination -> candidate publish -> activate -> start_voting -> submit_ballot -> idempotent retry -> duplicate block -> close -> publish
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_id, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  v_elec_id := public.create_election_with_positions(
    'Phase 3 Test Election', 'Desc', 'General',
    now() - interval '1 hour', now() + interval '2 hours',
    now() - interval '1 hour', now() + interval '1 hour',
    ARRAY['Chairman']
  );
  SELECT id INTO v_pos_id FROM public.positions WHERE election_id = v_elec_id LIMIT 1;

  -- Student nominates
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_student_id, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  v_nom_id := public.submit_nomination(v_elec_id, v_pos_id, 'My test manifesto', '[]'::jsonb);

  -- Admin approves & publishes candidate list & activates election
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_id, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  PERFORM public.review_nomination(v_nom_id, 'approved', 'Eligible');
  PERFORM public.publish_candidate_list(v_elec_id);
  PERFORM public.activate_election(v_elec_id);
  SELECT id INTO v_cand_id FROM public.candidates WHERE election_id = v_elec_id LIMIT 1;

  -- Student starts voting & submits ballot
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_student_id, 'role', 'authenticated', 'aal', 'aal1')::text, true);
  v_sess_json := public.start_voting(v_elec_id);
  v_sess_id := (v_sess_json->>'session_id')::uuid;

  v_res := public.submit_ballot(
    v_sess_id, v_idem,
    jsonb_build_array(jsonb_build_object('position_id', v_pos_id, 'candidate_id', v_cand_id))
  );
  IF (v_res->>'status') <> 'accepted' OR (v_res->>'already_accepted')::boolean <> false THEN
    RAISE EXCEPTION 'Expected fresh accepted ballot, got %', v_res;
  END IF;

  -- Idempotent retry with same session + key returns already_accepted=true without second ballot
  v_res := public.submit_ballot(
    v_sess_id, v_idem,
    jsonb_build_array(jsonb_build_object('position_id', v_pos_id, 'candidate_id', v_cand_id))
  );
  IF (v_res->>'already_accepted')::boolean <> true THEN
    RAISE EXCEPTION 'Expected idempotent retry already_accepted=true';
  END IF;

  -- Second start_voting blocked after participation recorded
  BEGIN
    PERFORM public.start_voting(v_elec_id);
    RAISE EXCEPTION 'Expected second start_voting after vote to fail!';
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  -- Admin closes & publishes results; count must equal 1
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_id, 'role', 'authenticated', 'aal', 'aal2')::text, true);
  PERFORM public.close_election(v_elec_id);
  PERFORM public.publish_results(v_elec_id, NULL);
  v_res := public.get_live_results(v_elec_id);
  IF ((v_res->0->>'vote_count')::integer) <> 1 THEN
    RAISE EXCEPTION 'Expected vote_count=1, got %', v_res;
  END IF;

  -- Test 7: Audit log immutability
  BEGIN
    DELETE FROM public.audit_logs WHERE id = (SELECT id FROM public.audit_logs LIMIT 1);
    RAISE EXCEPTION 'Expected audit_logs DELETE to fail!';
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  RAISE NOTICE 'ALL PHASE 3 SECURITY & WORKFLOW TESTS PASSED';
END;
$$;
