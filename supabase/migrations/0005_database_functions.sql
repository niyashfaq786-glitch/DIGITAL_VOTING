-- =====================================================================
-- Digital Vote - Migration 0005: Secure Database Functions (RPCs)
-- All SECURITY DEFINER functions use fixed safe search_path, revoke PUBLIC
-- execution grants, and enforce caller role/status/MFA server-side.
-- =====================================================================

-- 1. Public Aggregate Landing Stats (Zero PII, aggregate counts only)
CREATE OR REPLACE FUNCTION public.get_public_landing_stats()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'active_elections', (SELECT count(*) FROM public.elections WHERE status = 'active'),
    'registered_students', (SELECT count(*) FROM public.profiles WHERE role = 'student' AND account_status <> 'disabled'),
    'published_candidates', (SELECT count(*) FROM public.candidates WHERE is_published = true),
    'votes_cast', (SELECT count(*) FROM public.voter_status WHERE has_voted = true)
  );
$$;

-- 2. Admin Registration Approval (Atomic, no self-approval, no replay)
CREATE OR REPLACE FUNCTION public.approve_admin_registration(
  p_request_id uuid,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_req public.admin_registration_requests%ROWTYPE;
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Only an active MFA-verified administrator can approve requests.';
  END IF;

  SELECT * INTO v_req
  FROM public.admin_registration_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Admin registration request not found.';
  END IF;

  IF v_req.user_id = v_actor THEN
    RAISE EXCEPTION 'Self-approval is strictly prohibited.';
  END IF;

  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'Request is already decided (current status: %).', v_req.status;
  END IF;

  IF v_req.email_verified_at IS NULL THEN
    RAISE EXCEPTION 'Applicant email is not verified yet.';
  END IF;

  PERFORM set_config('app.trusted_profile_write', 'on', true);

  UPDATE public.admin_registration_requests
  SET status = 'approved',
      decision_reason = NULLIF(trim(coalesce(p_reason, '')), ''),
      decided_by = v_actor,
      decided_at = now(),
      updated_at = now()
  WHERE id = p_request_id;

  UPDATE public.profiles
  SET role = 'admin',
      account_status = 'active',
      department = COALESCE(v_req.department, department),
      staff_id = COALESCE(v_req.staff_identifier, staff_id),
      updated_at = now()
  WHERE id = v_req.user_id;

  INSERT INTO public.admin_approval_history (
    request_id, actor_user_id, action, previous_status, new_status, reason
  ) VALUES (
    p_request_id, v_actor, 'approved', v_req.status, 'approved', NULLIF(trim(coalesce(p_reason, '')), '')
  );

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Approved admin registration', 'Admin Approvals',
    'admin_registration_request', p_request_id::text, p_reason, 'success',
    jsonb_build_object('applicant_user_id', v_req.user_id)
  );

  RETURN jsonb_build_object('request_id', p_request_id, 'status', 'approved', 'user_id', v_req.user_id);
END;
$$;

-- 3. Admin Registration Rejection (Atomic, reason required)
CREATE OR REPLACE FUNCTION public.reject_admin_registration(
  p_request_id uuid,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_req public.admin_registration_requests%ROWTYPE;
  v_reason text := trim(coalesce(p_reason, ''));
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Only an active MFA-verified administrator can reject requests.';
  END IF;

  IF length(v_reason) = 0 THEN
    RAISE EXCEPTION 'A rejection reason is required.';
  END IF;

  SELECT * INTO v_req
  FROM public.admin_registration_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Admin registration request not found.';
  END IF;

  IF v_req.user_id = v_actor THEN
    RAISE EXCEPTION 'Self-rejection is not permitted.';
  END IF;

  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'Request is already decided (current status: %).', v_req.status;
  END IF;

  PERFORM set_config('app.trusted_profile_write', 'on', true);

  UPDATE public.admin_registration_requests
  SET status = 'rejected',
      decision_reason = v_reason,
      decided_by = v_actor,
      decided_at = now(),
      updated_at = now()
  WHERE id = p_request_id;

  UPDATE public.profiles
  SET role = 'admin_applicant',
      account_status = 'rejected',
      updated_at = now()
  WHERE id = v_req.user_id;

  INSERT INTO public.admin_approval_history (
    request_id, actor_user_id, action, previous_status, new_status, reason
  ) VALUES (
    p_request_id, v_actor, 'rejected', v_req.status, 'rejected', v_reason
  );

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Rejected admin registration', 'Admin Approvals',
    'admin_registration_request', p_request_id::text, v_reason, 'success',
    jsonb_build_object('applicant_user_id', v_req.user_id)
  );

  RETURN jsonb_build_object('request_id', p_request_id, 'status', 'rejected', 'user_id', v_req.user_id);
END;
$$;

-- 4. Suspend / Disable / Reactivate Admin Account
CREATE OR REPLACE FUNCTION public.set_admin_account_status(
  p_target_user_id uuid,
  p_new_status text,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_target public.profiles%ROWTYPE;
  v_reason text := trim(coalesce(p_reason, ''));
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  IF p_target_user_id = v_actor THEN
    RAISE EXCEPTION 'You cannot change your own admin status.';
  END IF;

  IF p_new_status NOT IN ('active', 'suspended', 'disabled') THEN
    RAISE EXCEPTION 'Invalid target status: %', p_new_status;
  END IF;

  IF length(v_reason) = 0 THEN
    RAISE EXCEPTION 'A reason is required.';
  END IF;

  SELECT * INTO v_target FROM public.profiles WHERE id = p_target_user_id FOR UPDATE;
  IF NOT FOUND OR v_target.role <> 'admin' THEN
    RAISE EXCEPTION 'Target administrator not found.';
  END IF;

  PERFORM set_config('app.trusted_profile_write', 'on', true);

  UPDATE public.profiles
  SET account_status = p_new_status,
      updated_at = now()
  WHERE id = p_target_user_id;

  UPDATE public.admin_registration_requests
  SET status = CASE WHEN p_new_status = 'active' THEN 'approved' ELSE p_new_status END,
      decision_reason = v_reason,
      updated_at = now()
  WHERE user_id = p_target_user_id
    AND status IN ('approved', 'suspended', 'disabled');

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Changed admin account status to ' || p_new_status, 'Security',
    'profile', p_target_user_id::text, v_reason, 'success'
  );

  RETURN jsonb_build_object('user_id', p_target_user_id, 'account_status', p_new_status);
END;
$$;

-- 5. Admin: Create Election with Positions & Optional Eligibility
CREATE OR REPLACE FUNCTION public.create_election_with_positions(
  p_title text,
  p_description text,
  p_election_type text,
  p_voting_starts_at timestamptz,
  p_voting_ends_at timestamptz,
  p_nomination_starts_at timestamptz DEFAULT NULL,
  p_nomination_ends_at timestamptz DEFAULT NULL,
  p_positions text[] DEFAULT '{}'::text[],
  p_departments text[] DEFAULT '{}'::text[],
  p_academic_years text[] DEFAULT '{}'::text[]
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_election_id bigint;
  v_pos text;
  v_idx integer := 1;
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  IF length(trim(coalesce(p_title, ''))) = 0 THEN
    RAISE EXCEPTION 'Election title is required.';
  END IF;

  INSERT INTO public.elections (
    title, description, election_type, status,
    voting_starts_at, voting_ends_at, nomination_starts_at, nomination_ends_at, created_by
  ) VALUES (
    trim(p_title), coalesce(trim(p_description), ''), coalesce(p_election_type, 'General'), 'upcoming',
    p_voting_starts_at, p_voting_ends_at, p_nomination_starts_at, p_nomination_ends_at, v_actor
  )
  RETURNING id INTO v_election_id;

  INSERT INTO public.election_eligibility (election_id, departments, academic_years)
  VALUES (v_election_id, coalesce(p_departments, '{}'::text[]), coalesce(p_academic_years, '{}'::text[]));

  IF p_positions IS NOT NULL THEN
    FOREACH v_pos IN ARRAY p_positions
    LOOP
      IF length(trim(coalesce(v_pos, ''))) > 0 THEN
        INSERT INTO public.positions (election_id, title, display_order)
        VALUES (v_election_id, trim(v_pos), v_idx)
        ON CONFLICT (election_id, title) DO NOTHING;
        v_idx := v_idx + 1;
      END IF;
    END LOOP;
  END IF;

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Created election: ' || trim(p_title), 'Elections',
    'election', v_election_id::text, NULL, 'success'
  );

  RETURN v_election_id;
END;
$$;

-- 6. Admin: Configure Nomination Drive / Window & Positions
CREATE OR REPLACE FUNCTION public.configure_nomination_drive(
  p_election_id bigint DEFAULT NULL,
  p_title text DEFAULT NULL,
  p_nomination_starts_at timestamptz DEFAULT NULL,
  p_nomination_ends_at timestamptz DEFAULT NULL,
  p_positions text[] DEFAULT '{}'::text[]
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_eid bigint := p_election_id;
  v_pos text;
  v_idx integer := 1;
  v_title text := trim(coalesce(p_title, ''));
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  IF p_nomination_starts_at IS NULL OR p_nomination_ends_at IS NULL OR p_nomination_ends_at <= p_nomination_starts_at THEN
    RAISE EXCEPTION 'Valid nomination start and end timestamps are required.';
  END IF;

  IF coalesce(array_length(p_positions, 1), 0) = 0 THEN
    RAISE EXCEPTION 'Select at least one position.';
  END IF;

  IF v_eid IS NULL THEN
    IF length(v_title) = 0 THEN
      RAISE EXCEPTION 'Nomination title is required.';
    END IF;
    INSERT INTO public.elections (
      title, election_type, status, nomination_starts_at, nomination_ends_at, created_by
    ) VALUES (
      v_title, 'NominationDrive', 'upcoming', p_nomination_starts_at, p_nomination_ends_at, v_actor
    )
    RETURNING id INTO v_eid;
    INSERT INTO public.election_eligibility (election_id) VALUES (v_eid);
  ELSE
    UPDATE public.elections
    SET nomination_starts_at = p_nomination_starts_at,
        nomination_ends_at = p_nomination_ends_at,
        title = CASE WHEN election_type = 'NominationDrive' AND length(v_title) > 0 THEN v_title ELSE title END,
        updated_at = now()
    WHERE id = v_eid;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Election not found.';
    END IF;
  END IF;

  FOREACH v_pos IN ARRAY p_positions
  LOOP
    IF length(trim(coalesce(v_pos, ''))) > 0 THEN
      INSERT INTO public.positions (election_id, title, display_order)
      VALUES (v_eid, trim(v_pos), v_idx)
      ON CONFLICT (election_id, title) DO UPDATE SET display_order = EXCLUDED.display_order;
      v_idx := v_idx + 1;
    END IF;
  END LOOP;

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Configured nomination period', 'Nominations',
    'election', v_eid::text, NULL, 'success'
  );

  RETURN v_eid;
END;
$$;

-- 7. Student: Submit or Resubmit Nomination (Validates eligibility, window, duplicates)
CREATE OR REPLACE FUNCTION public.submit_nomination(
  p_election_id bigint,
  p_position_id bigint,
  p_manifesto text,
  p_docs jsonb DEFAULT '[]'::jsonb
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_elec public.elections%ROWTYPE;
  v_existing public.nominations%ROWTYPE;
  v_nom_id bigint;
  v_doc jsonb;
  v_manifesto text := trim(coalesce(p_manifesto, ''));
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Only active email-verified students can submit nominations.';
  END IF;

  IF length(v_manifesto) = 0 OR length(v_manifesto) > 2000 THEN
    RAISE EXCEPTION 'Manifesto must be between 1 and 2000 characters.';
  END IF;

  SELECT * INTO v_elec FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_elec.nomination_starts_at IS NULL OR v_elec.nomination_ends_at IS NULL
     OR now() < v_elec.nomination_starts_at OR now() > v_elec.nomination_ends_at THEN
    RAISE EXCEPTION 'Nomination window is not open.';
  END IF;

  IF v_elec.candidate_list_published THEN
    RAISE EXCEPTION 'Candidate list is already published.';
  END IF;

  IF NOT private.is_student_eligible_for_election(p_election_id, v_uid) THEN
    RAISE EXCEPTION 'You are not eligible for this election.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.positions WHERE id = p_position_id AND election_id = p_election_id
  ) THEN
    RAISE EXCEPTION 'Invalid position for this election.';
  END IF;

  SELECT * INTO v_existing
  FROM public.nominations
  WHERE election_id = p_election_id AND position_id = p_position_id AND student_user_id = v_uid
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.status <> 'correction_required' THEN
      RAISE EXCEPTION 'You have already submitted a nomination for this position.';
    END IF;

    UPDATE public.nominations
    SET manifesto = v_manifesto,
        status = 'pending',
        review_reason = NULL,
        updated_at = now()
    WHERE id = v_existing.id
    RETURNING id INTO v_nom_id;

    INSERT INTO public.nomination_history (nomination_id, actor_user_id, action)
    VALUES (v_nom_id, v_uid, 'resubmitted');
  ELSE
    INSERT INTO public.nominations (election_id, position_id, student_user_id, manifesto, status)
    VALUES (p_election_id, p_position_id, v_uid, v_manifesto, 'pending')
    RETURNING id INTO v_nom_id;

    INSERT INTO public.nomination_history (nomination_id, actor_user_id, action)
    VALUES (v_nom_id, v_uid, 'submitted');
  END IF;

  IF p_docs IS NOT NULL AND jsonb_typeof(p_docs) = 'array' THEN
    IF jsonb_array_length(p_docs) > 3 THEN
      RAISE EXCEPTION 'Maximum 3 supporting documents allowed.';
    END IF;
    FOR v_doc IN SELECT value FROM jsonb_array_elements(p_docs)
    LOOP
      IF coalesce(v_doc->>'storage_path', '') NOT LIKE (p_election_id::text || '/' || v_uid::text || '/%') THEN
        RAISE EXCEPTION 'Invalid document storage path.';
      END IF;
      INSERT INTO public.nomination_documents (
        nomination_id, storage_path, file_name, mime_type, byte_size, uploaded_by
      ) VALUES (
        v_nom_id,
        v_doc->>'storage_path',
        v_doc->>'file_name',
        v_doc->>'mime_type',
        (v_doc->>'byte_size')::integer,
        v_uid
      );
    END LOOP;
  END IF;

  RETURN v_nom_id;
END;
$$;

-- 8. Admin: Review Nomination (Approve / Reject / Request Correction)
CREATE OR REPLACE FUNCTION public.review_nomination(
  p_nomination_id bigint,
  p_decision text,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_nom public.nominations%ROWTYPE;
  v_elec public.elections%ROWTYPE;
  v_reason text := NULLIF(trim(coalesce(p_reason, '')), '');
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  IF p_decision NOT IN ('approved', 'rejected', 'correction_required') THEN
    RAISE EXCEPTION 'Invalid decision.';
  END IF;

  IF p_decision <> 'approved' AND v_reason IS NULL THEN
    RAISE EXCEPTION 'A reason is required to reject or request corrections.';
  END IF;

  SELECT * INTO v_nom FROM public.nominations WHERE id = p_nomination_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Nomination not found.';
  END IF;

  SELECT * INTO v_elec FROM public.elections WHERE id = v_nom.election_id;
  IF v_elec.candidate_list_published THEN
    RAISE EXCEPTION 'Candidate list is already published.';
  END IF;

  UPDATE public.nominations
  SET status = p_decision,
      review_reason = v_reason,
      reviewed_by = v_actor,
      reviewed_at = now(),
      updated_at = now()
  WHERE id = p_nomination_id;

  INSERT INTO public.nomination_history (nomination_id, actor_user_id, action, reason)
  VALUES (p_nomination_id, v_actor, p_decision, v_reason);

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Nomination ' || p_decision, 'Nominations',
    'nomination', p_nomination_id::text, v_reason, 'success'
  );

  RETURN jsonb_build_object('nomination_id', p_nomination_id, 'status', p_decision);
END;
$$;

-- 9. Admin: Exceptional Manual Nomination (Separate audited permission)
CREATE OR REPLACE FUNCTION public.admin_create_manual_nomination(
  p_election_id bigint,
  p_position_id bigint,
  p_student_user_id uuid,
  p_manifesto text,
  p_reason text
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_nom_id bigint;
  v_reason text := trim(coalesce(p_reason, ''));
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  IF length(v_reason) = 0 THEN
    RAISE EXCEPTION 'A documented reason is required for exceptional manual nomination.';
  END IF;

  INSERT INTO public.nominations (
    election_id, position_id, student_user_id, manifesto, status,
    review_reason, is_manual_exceptional, reviewed_by, reviewed_at
  ) VALUES (
    p_election_id, p_position_id, p_student_user_id, trim(p_manifesto), 'approved',
    v_reason, true, v_actor, now()
  )
  RETURNING id INTO v_nom_id;

  INSERT INTO public.nomination_history (nomination_id, actor_user_id, action, reason)
  VALUES (v_nom_id, v_actor, 'manual_exceptional_approved', v_reason);

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Created exceptional manual nomination', 'Nominations',
    'nomination', v_nom_id::text, v_reason, 'success',
    jsonb_build_object('election_id', p_election_id, 'position_id', p_position_id)
  );

  RETURN v_nom_id;
END;
$$;

-- 10. Admin: Publish Final Candidate List (Only approved nominations become candidates)
CREATE OR REPLACE FUNCTION public.publish_candidate_list(p_election_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_elec public.elections%ROWTYPE;
  v_count integer := 0;
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  SELECT * INTO v_elec FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_elec.candidate_list_published THEN
    RAISE EXCEPTION 'Candidate list is already published.';
  END IF;

  INSERT INTO public.candidates (
    election_id, position_id, nomination_id, display_name, department, academic_year, manifesto, photo_path, is_published
  )
  SELECT
    n.election_id,
    n.position_id,
    n.id,
    p.full_name,
    s.department,
    s.academic_year,
    n.manifesto,
    p.avatar_url,
    true
  FROM public.nominations n
  JOIN public.students s ON s.user_id = n.student_user_id
  JOIN public.profiles p ON p.id = s.user_id
  WHERE n.election_id = p_election_id
    AND n.status = 'approved'
  ON CONFLICT (nomination_id) DO UPDATE SET is_published = true;

  GET DIAGNOSTICS v_count = ROW_COUNT;

  IF v_count = 0 THEN
    RAISE EXCEPTION 'No approved nominations found to publish.';
  END IF;

  UPDATE public.elections
  SET candidate_list_published = true,
      candidate_list_published_at = now(),
      updated_at = now()
  WHERE id = p_election_id;

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Published final candidate list', 'Nominations',
    'election', p_election_id::text, NULL, 'success',
    jsonb_build_object('candidate_count', v_count)
  );

  RETURN jsonb_build_object('election_id', p_election_id, 'candidate_count', v_count);
END;
$$;

-- 11. Election Lifecycle: Activate / Close / Reopen
CREATE OR REPLACE FUNCTION public.activate_election(p_election_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_elec public.elections%ROWTYPE;
  v_cand_count integer;
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  SELECT * INTO v_elec FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_elec.status <> 'upcoming' THEN
    RAISE EXCEPTION 'Only upcoming elections can be activated.';
  END IF;

  IF v_elec.voting_starts_at IS NULL OR v_elec.voting_ends_at IS NULL THEN
    RAISE EXCEPTION 'Configure voting start and end times before activating.';
  END IF;

  SELECT count(*) INTO v_cand_count FROM public.candidates WHERE election_id = p_election_id AND is_published = true;
  IF v_cand_count = 0 THEN
    RAISE EXCEPTION 'Publish at least one approved candidate before activating.';
  END IF;

  UPDATE public.elections
  SET status = 'active',
      election_type = CASE WHEN election_type = 'NominationDrive' THEN 'General' ELSE election_type END,
      updated_at = now()
  WHERE id = p_election_id;

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Activated election: ' || v_elec.title, 'Elections',
    'election', p_election_id::text, NULL, 'success'
  );

  RETURN jsonb_build_object('election_id', p_election_id, 'status', 'active');
END;
$$;

CREATE OR REPLACE FUNCTION public.close_election(p_election_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_elec public.elections%ROWTYPE;
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  SELECT * INTO v_elec FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_elec.status <> 'active' THEN
    RAISE EXCEPTION 'Only active elections can be closed.';
  END IF;

  UPDATE public.voting_sessions
  SET status = 'expired',
      ended_at = now()
  WHERE election_id = p_election_id
    AND status IN ('active', 'paused');

  UPDATE public.elections
  SET status = 'closed',
      updated_at = now()
  WHERE id = p_election_id;

  -- Compute reproducible aggregate results from private.ballots
  DELETE FROM public.election_results WHERE election_id = p_election_id AND is_published = false;

  INSERT INTO public.election_results (
    election_id, position_id, candidate_id, vote_count, total_position_votes, is_published, computed_at
  )
  WITH counts AS (
    SELECT
      c.election_id,
      c.position_id,
      c.id AS candidate_id,
      count(b.id)::integer AS vote_count
    FROM public.candidates c
    LEFT JOIN private.ballots b
      ON b.election_id = c.election_id
     AND b.position_id = c.position_id
     AND b.candidate_id = c.id
    WHERE c.election_id = p_election_id
      AND c.is_published = true
    GROUP BY c.election_id, c.position_id, c.id
  ),
  totals AS (
    SELECT position_id, sum(vote_count)::integer AS total_votes
    FROM counts
    GROUP BY position_id
  )
  SELECT
    ct.election_id,
    ct.position_id,
    ct.candidate_id,
    ct.vote_count,
    coalesce(t.total_votes, 0),
    false,
    now()
  FROM counts ct
  JOIN totals t ON t.position_id = ct.position_id
  ON CONFLICT (election_id, position_id, candidate_id) DO UPDATE
    SET vote_count = EXCLUDED.vote_count,
        total_position_votes = EXCLUDED.total_position_votes,
        computed_at = EXCLUDED.computed_at;

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Closed election and tallied results: ' || v_elec.title, 'Elections',
    'election', p_election_id::text, NULL, 'success'
  );

  RETURN jsonb_build_object('election_id', p_election_id, 'status', 'closed');
END;
$$;

CREATE OR REPLACE FUNCTION public.reopen_election(p_election_id bigint, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_elec public.elections%ROWTYPE;
  v_reason text := trim(coalesce(p_reason, ''));
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  IF length(v_reason) = 0 THEN
    RAISE EXCEPTION 'A reason is required to reopen an election.';
  END IF;

  SELECT * INTO v_elec FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND OR v_elec.status <> 'closed' THEN
    RAISE EXCEPTION 'Only closed (unpublished) elections can be reopened.';
  END IF;

  UPDATE public.elections
  SET status = 'active',
      updated_at = now()
  WHERE id = p_election_id;

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Reopened election: ' || v_elec.title, 'Elections',
    'election', p_election_id::text, v_reason, 'success'
  );

  RETURN jsonb_build_object('election_id', p_election_id, 'status', 'active');
END;
$$;

-- 12. Publish Results (Only active MFA admin; optional second approver)
CREATE OR REPLACE FUNCTION public.publish_results(
  p_election_id bigint,
  p_second_approver_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_elec public.elections%ROWTYPE;
  v_require_two boolean := false;
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  SELECT * INTO v_elec FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND OR v_elec.status <> 'closed' THEN
    RAISE EXCEPTION 'Only closed elections can be published.';
  END IF;

  SELECT coalesce((value->>'require_two_person_publish')::boolean, false)
  INTO v_require_two
  FROM public.system_settings WHERE key = 'security_policies';

  IF v_require_two THEN
    IF p_second_approver_id IS NULL OR p_second_approver_id = v_actor THEN
      RAISE EXCEPTION 'A distinct second active administrator is required to publish results.';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.profiles WHERE id = p_second_approver_id AND role = 'admin' AND account_status = 'active'
    ) THEN
      RAISE EXCEPTION 'Second approver is not an active administrator.';
    END IF;
  END IF;

  UPDATE public.election_results
  SET is_published = true,
      computed_at = now()
  WHERE election_id = p_election_id;

  UPDATE public.elections
  SET status = 'published',
      results_published_at = now(),
      published_by = v_actor,
      second_approver_id = p_second_approver_id,
      updated_at = now()
  WHERE id = p_election_id;

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Published results: ' || v_elec.title, 'Results',
    'election', p_election_id::text, NULL, 'success',
    jsonb_build_object('second_approver_id', p_second_approver_id)
  );

  RETURN jsonb_build_object('election_id', p_election_id, 'status', 'published');
END;
$$;

-- 13. Secure Voting: start_voting
CREATE OR REPLACE FUNCTION public.start_voting(p_election_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_elec public.elections%ROWTYPE;
  v_sess public.voting_sessions%ROWTYPE;
  v_dur_mins integer := 15;
  v_rl jsonb;
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Verified active student login required.';
  END IF;

  v_rl := private.check_rate_limit('start_voting', v_uid::text || ':' || p_election_id::text, 10, 60, 120);
  IF NOT (v_rl->>'allowed')::boolean THEN
    RAISE EXCEPTION 'Too many voting session attempts. Wait % seconds.', v_rl->>'retry_after_seconds';
  END IF;

  SELECT * INTO v_elec FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND OR v_elec.status <> 'active' THEN
    RAISE EXCEPTION 'This election is not active.';
  END IF;

  IF (v_elec.voting_starts_at IS NOT NULL AND now() < v_elec.voting_starts_at)
     OR (v_elec.voting_ends_at IS NOT NULL AND now() > v_elec.voting_ends_at) THEN
    RAISE EXCEPTION 'Election is outside the voting window.';
  END IF;

  IF NOT private.is_student_eligible_for_election(p_election_id, v_uid) THEN
    RAISE EXCEPTION 'You are not eligible to vote in this election.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.voter_status WHERE election_id = p_election_id AND student_user_id = v_uid AND has_voted = true
  ) THEN
    RAISE EXCEPTION 'You have already voted in this election.';
  END IF;

  -- Expire any timed-out active/paused session first
  UPDATE public.voting_sessions
  SET status = 'expired',
      ended_at = now()
  WHERE election_id = p_election_id
    AND student_user_id = v_uid
    AND status IN ('active', 'paused')
    AND expires_at <= now();

  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE election_id = p_election_id
    AND student_user_id = v_uid
    AND status IN ('active', 'paused', 'suspended')
  FOR UPDATE;

  IF FOUND THEN
    IF v_sess.status = 'suspended' THEN
      RAISE EXCEPTION 'Your voting session is suspended for administrator review.';
    END IF;
    RETURN jsonb_build_object(
      'session_id', v_sess.id,
      'status', v_sess.status,
      'expires_at', v_sess.expires_at,
      'warning_count', v_sess.warning_count
    );
  END IF;

  SELECT coalesce((value->>'session_duration_minutes')::integer, 15)
  INTO v_dur_mins
  FROM public.system_settings WHERE key = 'proctoring_policy';

  INSERT INTO public.voting_sessions (
    election_id, student_user_id, status, expires_at
  ) VALUES (
    p_election_id, v_uid, 'active', LEAST(coalesce(v_elec.voting_ends_at, now() + interval '1 day'), now() + make_interval(mins => v_dur_mins))
  )
  RETURNING * INTO v_sess;

  RETURN jsonb_build_object(
    'session_id', v_sess.id,
    'status', v_sess.status,
    'expires_at', v_sess.expires_at,
    'warning_count', v_sess.warning_count
  );
END;
$$;

-- 14. Secure Voting: submit_ballot (Atomic, idempotent, strictly anonymous)
CREATE OR REPLACE FUNCTION public.submit_ballot(
  p_session_id uuid,
  p_idempotency_key uuid,
  p_choices jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_sess public.voting_sessions%ROWTYPE;
  v_elec public.elections%ROWTYPE;
  v_rl jsonb;
  v_pos_count integer;
  v_choice_count integer;
  v_vs_id bigint;
  v_item jsonb;
  v_pos_id bigint;
  v_cand_id bigint;
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'Idempotency key is required.';
  END IF;

  -- Idempotent retry check
  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE id = p_session_id
    AND student_user_id = v_uid
    AND idempotency_key = p_idempotency_key
    AND status = 'completed';

  IF FOUND THEN
    RETURN jsonb_build_object(
      'status', 'accepted',
      'already_accepted', true,
      'election_id', v_sess.election_id
    );
  END IF;

  v_rl := private.check_rate_limit('submit_ballot', v_uid::text, 5, 60, 120);
  IF NOT (v_rl->>'allowed')::boolean THEN
    RAISE EXCEPTION 'Too many ballot requests. Please wait % seconds.', v_rl->>'retry_after_seconds';
  END IF;

  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE id = p_session_id
    AND student_user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Voting session not found.';
  END IF;

  IF v_sess.status <> 'active' THEN
    RAISE EXCEPTION 'Voting session is not active (status: %).', v_sess.status;
  END IF;

  IF v_sess.expires_at <= now() THEN
    UPDATE public.voting_sessions SET status = 'expired', ended_at = now() WHERE id = v_sess.id;
    RAISE EXCEPTION 'Voting session has expired.';
  END IF;

  SELECT * INTO v_elec FROM public.elections WHERE id = v_sess.election_id FOR SHARE;
  IF NOT FOUND OR v_elec.status <> 'active' THEN
    RAISE EXCEPTION 'Election is no longer active.';
  END IF;

  IF (v_elec.voting_starts_at IS NOT NULL AND now() < v_elec.voting_starts_at)
     OR (v_elec.voting_ends_at IS NOT NULL AND now() > v_elec.voting_ends_at) THEN
    RAISE EXCEPTION 'Election voting window is closed.';
  END IF;

  IF NOT private.is_student_eligible_for_election(v_sess.election_id, v_uid) THEN
    RAISE EXCEPTION 'Eligibility check failed.';
  END IF;

  IF p_choices IS NULL OR jsonb_typeof(p_choices) <> 'array' THEN
    RAISE EXCEPTION 'Malformed ballot payload.';
  END IF;

  -- Check required positions count matches distinct positions in payload
  SELECT count(*) INTO v_pos_count FROM public.positions WHERE election_id = v_sess.election_id;
  SELECT count(DISTINCT (item->>'position_id')::bigint)
  INTO v_choice_count
  FROM jsonb_array_elements(p_choices) item;

  IF v_pos_count = 0 OR jsonb_array_length(p_choices) <> v_pos_count OR v_choice_count <> v_pos_count THEN
    RAISE EXCEPTION 'Ballot must include exactly one choice per election position.';
  END IF;

  -- Validate every candidate belongs to the election/position and is published
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_choices)
  LOOP
    v_pos_id := (v_item->>'position_id')::bigint;
    v_cand_id := (v_item->>'candidate_id')::bigint;
    IF NOT EXISTS (
      SELECT 1 FROM public.candidates c
      WHERE c.id = v_cand_id
        AND c.election_id = v_sess.election_id
        AND c.position_id = v_pos_id
        AND c.is_published = true
    ) THEN
      RAISE EXCEPTION 'Invalid or unpublished candidate selection.';
    END IF;
  END LOOP;

  -- Atomic duplicate vote lock (separate participation table; no choices stored here)
  INSERT INTO public.voter_status (election_id, student_user_id, has_voted, voted_day)
  VALUES (v_sess.election_id, v_uid, true, CURRENT_DATE)
  ON CONFLICT (election_id, student_user_id) DO NOTHING
  RETURNING id INTO v_vs_id;

  IF v_vs_id IS NULL THEN
    RAISE EXCEPTION 'Duplicate vote prevented: participation already recorded.';
  END IF;

  -- Insert strictly anonymous ballots in randomized order; coarsen time to hour bucket
  INSERT INTO private.ballots (election_id, position_id, candidate_id, time_bucket)
  SELECT
    v_sess.election_id,
    (item->>'position_id')::bigint,
    (item->>'candidate_id')::bigint,
    date_trunc('hour', now())
  FROM jsonb_array_elements(p_choices) item
  ORDER BY random();

  UPDATE public.voting_sessions
  SET status = 'completed',
      idempotency_key = p_idempotency_key,
      ended_at = now(),
      last_seen_at = now()
  WHERE id = v_sess.id;

  RETURN jsonb_build_object(
    'status', 'accepted',
    'already_accepted', false,
    'election_id', v_sess.election_id
  );
END;
$$;

-- 15. Cancel Voting Session (Only if unsubmitted)
CREATE OR REPLACE FUNCTION public.cancel_voting(
  p_session_id uuid,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_sess public.voting_sessions%ROWTYPE;
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE id = p_session_id AND student_user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Session not found.';
  END IF;

  IF v_sess.status = 'completed' THEN
    RAISE EXCEPTION 'Cannot cancel a completed ballot.';
  END IF;

  UPDATE public.voting_sessions
  SET status = 'cancelled',
      ended_at = now(),
      revocation_reason = NULLIF(trim(coalesce(p_reason, '')), '')
  WHERE id = v_sess.id;

  RETURN jsonb_build_object('session_id', v_sess.id, 'status', 'cancelled');
END;
$$;

-- 16. Admin Reset Voter Session (Never permits second vote if voter_status.has_voted = true)
CREATE OR REPLACE FUNCTION public.admin_reset_voter(
  p_election_id bigint,
  p_student_user_id uuid,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_reason text := trim(coalesce(p_reason, ''));
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  IF length(v_reason) = 0 THEN
    RAISE EXCEPTION 'A reason is required.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.voter_status
    WHERE election_id = p_election_id AND student_user_id = p_student_user_id AND has_voted = true
  ) THEN
    RAISE EXCEPTION 'Cannot reset voter: ballot has already been accepted. A second vote is strictly forbidden.';
  END IF;

  UPDATE public.voting_sessions
  SET status = 'revoked',
      ended_at = now(),
      revocation_reason = v_reason
  WHERE election_id = p_election_id
    AND student_user_id = p_student_user_id
    AND status IN ('active', 'paused', 'suspended');

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Reset unsubmitted voter session', 'Security',
    'student', p_student_user_id::text, v_reason, 'success',
    jsonb_build_object('election_id', p_election_id)
  );

  RETURN jsonb_build_object('election_id', p_election_id, 'student_user_id', p_student_user_id, 'reset', true);
END;
$$;

-- 17. Voting-Only Proctoring Event & Graduated Response
CREATE OR REPLACE FUNCTION public.log_proctoring_event(
  p_session_id uuid,
  p_event_type text,
  p_severity smallint DEFAULT 1
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_sess public.voting_sessions%ROWTYPE;
  v_new_warnings integer;
  v_new_status text;
  v_pause_th integer := 2;
  v_susp_th integer := 4;
  v_ret_days integer := 30;
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE id = p_session_id AND student_user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND OR v_sess.status IN ('completed', 'revoked', 'expired', 'cancelled') THEN
    RAISE EXCEPTION 'Proctoring only runs during an active voting session.';
  END IF;

  SELECT
    coalesce((value->>'pause_threshold')::integer, 2),
    coalesce((value->>'suspend_threshold')::integer, 4),
    coalesce((value->>'retention_days')::integer, 30)
  INTO v_pause_th, v_susp_th, v_ret_days
  FROM public.system_settings WHERE key = 'proctoring_policy';

  v_new_warnings := v_sess.warning_count + 1;
  v_new_status := CASE
    WHEN v_new_warnings >= v_susp_th THEN 'suspended'
    WHEN v_new_warnings >= v_pause_th THEN 'paused'
    ELSE 'active'
  END;

  INSERT INTO public.proctoring_events (
    voting_session_id, election_id, student_user_id, event_type, severity, expires_at
  ) VALUES (
    v_sess.id, v_sess.election_id, v_uid, trim(p_event_type),
    LEAST(4::smallint, GREATEST(1::smallint, coalesce(p_severity, 1::smallint))),
    now() + make_interval(days => v_ret_days)
  );

  UPDATE public.voting_sessions
  SET warning_count = v_new_warnings,
      status = v_new_status,
      last_seen_at = now()
  WHERE id = v_sess.id;

  RETURN jsonb_build_object(
    'session_id', v_sess.id,
    'status', v_new_status,
    'warning_count', v_new_warnings
  );
END;
$$;

-- Student revalidates paused session (only if paused, never if suspended or completed)
CREATE OR REPLACE FUNCTION public.revalidate_voting_session(p_session_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_sess public.voting_sessions%ROWTYPE;
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE id = p_session_id AND student_user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND OR v_sess.status <> 'paused' THEN
    RAISE EXCEPTION 'Session cannot be self-revalidated in its current state.';
  END IF;

  IF v_sess.expires_at <= now() THEN
    UPDATE public.voting_sessions SET status = 'expired', ended_at = now() WHERE id = v_sess.id;
    RAISE EXCEPTION 'Voting session has expired.';
  END IF;

  UPDATE public.voting_sessions
  SET status = 'active',
      last_seen_at = now()
  WHERE id = v_sess.id;

  RETURN jsonb_build_object('session_id', v_sess.id, 'status', 'active');
END;
$$;

-- Admin review of proctoring alert (reactivate unsubmitted session / mark false positive / confirm violation)
CREATE OR REPLACE FUNCTION public.review_proctoring_event(
  p_event_id bigint,
  p_action text,
  p_note text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_ev public.proctoring_events%ROWTYPE;
  v_note text := trim(coalesce(p_note, ''));
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  IF length(v_note) = 0 THEN
    RAISE EXCEPTION 'A review note is required.';
  END IF;

  IF p_action NOT IN ('reactivate', 'false_positive', 'confirm_violation') THEN
    RAISE EXCEPTION 'Invalid action.';
  END IF;

  SELECT * INTO v_ev FROM public.proctoring_events WHERE id = p_event_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Proctoring event not found.';
  END IF;

  IF p_action = 'reactivate' THEN
    IF EXISTS (
      SELECT 1 FROM public.voter_status
      WHERE election_id = v_ev.election_id AND student_user_id = v_ev.student_user_id AND has_voted = true
    ) THEN
      RAISE EXCEPTION 'Cannot reactivate: ballot already accepted.';
    END IF;

    UPDATE public.voting_sessions
    SET status = 'active',
        warning_count = 1,
        last_seen_at = now()
    WHERE id = v_ev.voting_session_id
      AND status IN ('paused', 'suspended')
      AND expires_at > now();
  ELSIF p_action = 'confirm_violation' THEN
    -- Never delete or invalidate an already accepted ballot; only revoke unsubmitted live session
    UPDATE public.voting_sessions
    SET status = 'revoked',
        ended_at = now(),
        revocation_reason = v_note
    WHERE id = v_ev.voting_session_id
      AND status IN ('active', 'paused', 'suspended');
  END IF;

  UPDATE public.proctoring_events
  SET review_status = CASE
        WHEN p_action = 'reactivate' THEN 'resolved'
        WHEN p_action = 'false_positive' THEN 'false_positive'
        ELSE 'confirmed_violation'
      END,
      review_note = v_note,
      reviewed_by = v_actor,
      reviewed_at = now()
  WHERE id = p_event_id;

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Proctoring review: ' || p_action, 'Security',
    'proctoring_event', p_event_id::text, v_note, 'success'
  );

  RETURN jsonb_build_object('event_id', p_event_id, 'action', p_action);
END;
$$;

-- 18. Aggregate Statistics & Results Queries
CREATE OR REPLACE FUNCTION public.get_election_statistics(p_election_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_elec public.elections%ROWTYPE;
  v_eligible bigint;
  v_voted bigint;
  v_active_sessions bigint;
  v_suspended_sessions bigint;
  v_open_alerts bigint;
  v_cands bigint;
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  SELECT * INTO v_elec FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  SELECT count(*) INTO v_eligible
  FROM public.students s
  WHERE private.is_student_eligible_for_election(p_election_id, s.user_id);

  SELECT count(*) INTO v_voted FROM public.voter_status WHERE election_id = p_election_id AND has_voted = true;
  SELECT count(*) INTO v_active_sessions FROM public.voting_sessions WHERE election_id = p_election_id AND status = 'active' AND expires_at > now();
  SELECT count(*) INTO v_suspended_sessions FROM public.voting_sessions WHERE election_id = p_election_id AND status = 'suspended';
  SELECT count(*) INTO v_open_alerts FROM public.proctoring_events WHERE election_id = p_election_id AND review_status IN ('open', 'under_review');
  SELECT count(*) INTO v_cands FROM public.candidates WHERE election_id = p_election_id AND is_published = true;

  RETURN jsonb_build_object(
    'election_id', p_election_id,
    'status', v_elec.status,
    'eligible_count', v_eligible,
    'votes_cast', v_voted,
    'candidates_count', v_cands,
    'active_sessions', v_active_sessions,
    'suspended_sessions', v_suspended_sessions,
    'open_alerts', v_open_alerts
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_live_results(p_election_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_elec public.elections%ROWTYPE;
  v_is_admin boolean := private.is_active_admin_mfa();
  v_rows jsonb;
BEGIN
  SELECT * INTO v_elec FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_elec.status <> 'published' AND NOT (v_is_admin AND v_elec.status = 'closed') THEN
    RAISE EXCEPTION 'Results are not available.';
  END IF;

  SELECT coalesce(jsonb_agg(row_to_json(t) ORDER BY t.display_order, t.vote_count DESC), '[]'::jsonb)
  INTO v_rows
  FROM (
    SELECT
      p.id AS position_id,
      p.title AS position_title,
      p.display_order,
      c.id AS candidate_id,
      c.display_name,
      c.department,
      c.academic_year,
      c.photo_path,
      r.vote_count,
      r.total_position_votes,
      r.is_published,
      r.computed_at
    FROM public.election_results r
    JOIN public.positions p ON p.id = r.position_id
    JOIN public.candidates c ON c.id = r.candidate_id
    WHERE r.election_id = p_election_id
      AND (r.is_published = true OR v_is_admin)
  ) t;

  RETURN v_rows;
END;
$$;

-- 19. Admin Student Management (Disable/Enable & Identity Correction)
CREATE OR REPLACE FUNCTION public.admin_set_student_status(
  p_student_user_id uuid,
  p_new_status text,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_reason text := trim(coalesce(p_reason, ''));
  v_verified boolean;
  v_target_status text;
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  IF length(v_reason) = 0 THEN
    RAISE EXCEPTION 'A reason is required.';
  END IF;

  IF p_new_status NOT IN ('enable', 'disable') THEN
    RAISE EXCEPTION 'Invalid action.';
  END IF;

  SELECT (s.email_verified_at IS NOT NULL) INTO v_verified
  FROM public.students s
  JOIN public.profiles p ON p.id = s.user_id
  WHERE s.user_id = p_student_user_id AND p.role = 'student';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Student not found.';
  END IF;

  v_target_status := CASE
    WHEN p_new_status = 'disable' THEN 'disabled'
    WHEN v_verified THEN 'active'
    ELSE 'pending_verification'
  END;

  PERFORM set_config('app.trusted_profile_write', 'on', true);

  UPDATE public.profiles
  SET account_status = v_target_status,
      updated_at = now()
  WHERE id = p_student_user_id;

  IF p_new_status = 'disable' THEN
    UPDATE public.voting_sessions
    SET status = 'revoked',
        ended_at = now(),
        revocation_reason = v_reason
    WHERE student_user_id = p_student_user_id
      AND status IN ('active', 'paused', 'suspended');
  END IF;

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Student account ' || p_new_status, 'Students',
    'student', p_student_user_id::text, v_reason, 'success'
  );

  RETURN jsonb_build_object('student_user_id', p_student_user_id, 'account_status', v_target_status);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_update_student_identity(
  p_student_user_id uuid,
  p_full_name text,
  p_department text,
  p_programme text,
  p_academic_year text,
  p_semester text,
  p_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_reason text := trim(coalesce(p_reason, ''));
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  IF length(v_reason) = 0 THEN
    RAISE EXCEPTION 'A reason is required for identity corrections.';
  END IF;

  UPDATE public.profiles
  SET full_name = trim(p_full_name),
      department = trim(p_department),
      updated_at = now()
  WHERE id = p_student_user_id AND role = 'student';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Student not found.';
  END IF;

  UPDATE public.students
  SET department = trim(p_department),
      programme = NULLIF(trim(coalesce(p_programme, '')), ''),
      academic_year = trim(p_academic_year),
      semester = NULLIF(trim(coalesce(p_semester, '')), ''),
      updated_at = now()
  WHERE user_id = p_student_user_id;

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Corrected student identity record', 'Students',
    'student', p_student_user_id::text, v_reason, 'success'
  );

  RETURN jsonb_build_object('student_user_id', p_student_user_id, 'updated', true);
END;
$$;

-- =====================================================================
-- 20. Strict Function Execution Privileges (Revoke PUBLIC, Grant Least Privilege)
-- =====================================================================

REVOKE ALL ON FUNCTION public.get_public_landing_stats() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.approve_admin_registration(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reject_admin_registration(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.set_admin_account_status(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_election_with_positions(text, text, text, timestamptz, timestamptz, timestamptz, timestamptz, text[], text[], text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.configure_nomination_drive(bigint, text, timestamptz, timestamptz, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.submit_nomination(bigint, bigint, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.review_nomination(bigint, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_create_manual_nomination(bigint, bigint, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.publish_candidate_list(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.activate_election(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.close_election(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reopen_election(bigint, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.publish_results(bigint, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.start_voting(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.submit_ballot(uuid, uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cancel_voting(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_reset_voter(bigint, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.log_proctoring_event(uuid, text, smallint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.revalidate_voting_session(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.review_proctoring_event(bigint, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_election_statistics(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_live_results(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_set_student_status(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_update_student_identity(uuid, text, text, text, text, text, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.get_public_landing_stats() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_live_results(bigint) TO anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.approve_admin_registration(uuid, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reject_admin_registration(uuid, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.set_admin_account_status(uuid, text, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_election_with_positions(text, text, text, timestamptz, timestamptz, timestamptz, timestamptz, text[], text[], text[]) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.configure_nomination_drive(bigint, text, timestamptz, timestamptz, text[]) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.submit_nomination(bigint, bigint, text, jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.review_nomination(bigint, text, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_create_manual_nomination(bigint, bigint, uuid, text, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.publish_candidate_list(bigint) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.activate_election(bigint) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.close_election(bigint) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reopen_election(bigint, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.publish_results(bigint, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.start_voting(bigint) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.submit_ballot(uuid, uuid, jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cancel_voting(uuid, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_reset_voter(bigint, uuid, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.log_proctoring_event(uuid, text, smallint) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.revalidate_voting_session(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.review_proctoring_event(bigint, text, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_election_statistics(bigint) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_set_student_status(uuid, text, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_update_student_identity(uuid, text, text, text, text, text, text) TO authenticated, service_role;
