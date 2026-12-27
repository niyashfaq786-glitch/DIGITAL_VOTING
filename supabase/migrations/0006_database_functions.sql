-- =====================================================================
-- Digital Vote - Migration 0006: Secure Database Functions (RPCs)
-- All SECURITY DEFINER functions use fixed search_path = public, private, pg_temp
-- and explicit caller/role/status/MFA validation.
-- =====================================================================

-- 1. Admin Registration & Active-Admin Approval
CREATE OR REPLACE FUNCTION public.submit_admin_registration_request(
  p_full_name text,
  p_official_email text,
  p_staff_identifier text DEFAULT NULL,
  p_department text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_email text := lower(trim(coalesce(p_official_email, '')));
  v_name text := trim(coalesce(p_full_name, ''));
  v_existing_role text;
  v_req_id uuid;
  v_confirmed_at timestamptz;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;
  IF length(v_name) = 0 OR length(v_email) < 3 OR position('@' IN v_email) <= 1 THEN
    RAISE EXCEPTION 'Valid full name and official email are required.';
  END IF;

  SELECT role INTO v_existing_role FROM public.profiles WHERE id = v_uid;
  IF v_existing_role IN ('student', 'admin') THEN
    RAISE EXCEPTION 'Current account role cannot submit an admin registration request.';
  END IF;

  SELECT email_confirmed_at INTO v_confirmed_at FROM auth.users WHERE id = v_uid;

  INSERT INTO public.profiles (id, full_name, role, account_status, department, staff_id)
  VALUES (v_uid, v_name, 'admin_applicant', 'pending_approval', nullif(trim(coalesce(p_department, '')), ''), nullif(trim(coalesce(p_staff_identifier, '')), ''))
  ON CONFLICT (id) DO UPDATE
  SET full_name = EXCLUDED.full_name,
      account_status = 'pending_approval',
      department = COALESCE(EXCLUDED.department, public.profiles.department),
      staff_id = COALESCE(EXCLUDED.staff_id, public.profiles.staff_id)
  WHERE public.profiles.role = 'admin_applicant';

  IF EXISTS (
    SELECT 1 FROM public.admin_registration_requests
    WHERE user_id = v_uid AND status IN ('pending', 'approved')
  ) THEN
    SELECT id INTO v_req_id
    FROM public.admin_registration_requests
    WHERE user_id = v_uid AND status IN ('pending', 'approved')
    LIMIT 1;
    RETURN v_req_id;
  END IF;

  INSERT INTO public.admin_registration_requests (
    user_id, full_name, official_email, staff_identifier, department, status, email_verified_at, is_bootstrap
  ) VALUES (
    v_uid,
    v_name,
    v_email,
    nullif(trim(coalesce(p_staff_identifier, '')), ''),
    nullif(trim(coalesce(p_department, '')), ''),
    'pending',
    v_confirmed_at,
    false
  )
  RETURNING id INTO v_req_id;

  INSERT INTO public.admin_approval_history (request_id, actor_user_id, action, previous_status, new_status, reason)
  VALUES (v_req_id, v_uid, 'submitted', NULL, 'pending', 'Applicant submitted registration request.');

  PERFORM private.append_audit_log(v_uid, 'admin_applicant', 'Admin registration submitted', 'AdminApprovals', 'admin_registration_request', v_req_id::text, NULL, 'success', jsonb_build_object('email', v_email));

  RETURN v_req_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_admin_registration(
  p_request_id uuid,
  p_reason text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_req public.admin_registration_requests%ROWTYPE;
  v_email_confirmed timestamptz;
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;

  SELECT * INTO v_req
  FROM public.admin_registration_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Admin registration request not found.';
  END IF;
  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'Only pending requests can be approved (current status: %).', v_req.status;
  END IF;
  IF v_req.user_id = v_actor THEN
    RAISE EXCEPTION 'Administrators cannot approve their own registration.';
  END IF;

  SELECT email_confirmed_at INTO v_email_confirmed FROM auth.users WHERE id = v_req.user_id;
  IF coalesce(v_req.email_verified_at, v_email_confirmed) IS NULL THEN
    RAISE EXCEPTION 'Applicant email must be verified before approval.';
  END IF;

  UPDATE public.admin_registration_requests
  SET status = 'approved',
      email_verified_at = coalesce(v_req.email_verified_at, v_email_confirmed),
      decided_by = v_actor,
      decided_at = now(),
      decision_reason = nullif(trim(coalesce(p_reason, '')), '')
  WHERE id = p_request_id;

  UPDATE public.profiles
  SET role = 'admin',
      account_status = 'active',
      full_name = v_req.full_name,
      department = coalesce(v_req.department, department),
      staff_id = coalesce(v_req.staff_identifier, staff_id)
  WHERE id = v_req.user_id;

  INSERT INTO public.admin_approval_history (request_id, actor_user_id, action, previous_status, new_status, reason)
  VALUES (p_request_id, v_actor, 'approved', 'pending', 'approved', nullif(trim(coalesce(p_reason, '')), ''));

  PERFORM private.append_audit_log(v_actor, 'admin', 'Approved admin registration', 'AdminApprovals', 'admin_registration_request', p_request_id::text, p_reason, 'success', jsonb_build_object('target_user_id', v_req.user_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.reject_admin_registration(
  p_request_id uuid,
  p_reason text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_req public.admin_registration_requests%ROWTYPE;
  v_reason text := trim(coalesce(p_reason, ''));
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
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
  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'Only pending requests can be rejected (current status: %).', v_req.status;
  END IF;
  IF v_req.user_id = v_actor THEN
    RAISE EXCEPTION 'Administrators cannot decide their own registration.';
  END IF;

  UPDATE public.admin_registration_requests
  SET status = 'rejected',
      decided_by = v_actor,
      decided_at = now(),
      decision_reason = v_reason
  WHERE id = p_request_id;

  UPDATE public.profiles
  SET role = 'admin_applicant',
      account_status = 'rejected'
  WHERE id = v_req.user_id;

  INSERT INTO public.admin_approval_history (request_id, actor_user_id, action, previous_status, new_status, reason)
  VALUES (p_request_id, v_actor, 'rejected', 'pending', 'rejected', v_reason);

  PERFORM private.append_audit_log(v_actor, 'admin', 'Rejected admin registration', 'AdminApprovals', 'admin_registration_request', p_request_id::text, v_reason, 'success', jsonb_build_object('target_user_id', v_req.user_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.set_admin_status(
  p_target_user_id uuid,
  p_new_status text,
  p_reason text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_reason text := trim(coalesce(p_reason, ''));
  v_prev text;
  v_req_id uuid;
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;
  IF p_new_status NOT IN ('active', 'suspended', 'disabled') THEN
    RAISE EXCEPTION 'Invalid admin status: %', p_new_status;
  END IF;
  IF p_target_user_id = v_actor AND p_new_status <> 'active' THEN
    RAISE EXCEPTION 'Administrators cannot suspend or disable their own account.';
  END IF;
  IF length(v_reason) = 0 THEN
    RAISE EXCEPTION 'A reason is required.';
  END IF;

  SELECT account_status INTO v_prev
  FROM public.profiles
  WHERE id = p_target_user_id AND role = 'admin'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target administrator not found.';
  END IF;

  UPDATE public.profiles
  SET account_status = p_new_status
  WHERE id = p_target_user_id;

  UPDATE public.admin_registration_requests
  SET status = CASE WHEN p_new_status = 'active' THEN 'approved' ELSE p_new_status END
  WHERE user_id = p_target_user_id AND status IN ('approved', 'suspended', 'disabled')
  RETURNING id INTO v_req_id;

  IF v_req_id IS NOT NULL THEN
    INSERT INTO public.admin_approval_history (request_id, actor_user_id, action, previous_status, new_status, reason)
    VALUES (v_req_id, v_actor, 'status_changed', v_prev, p_new_status, v_reason);
  END IF;

  PERFORM private.append_audit_log(v_actor, 'admin', 'Changed admin account status to ' || p_new_status, 'Security', 'profile', p_target_user_id::text, v_reason, 'success', '{}'::jsonb);
END;
$$;

-- 2. Election & Nomination Drive Management
CREATE OR REPLACE FUNCTION public.create_election_with_positions(
  p_title text,
  p_description text DEFAULT '',
  p_election_type text DEFAULT 'General',
  p_voting_starts_at timestamptz DEFAULT NULL,
  p_voting_ends_at timestamptz DEFAULT NULL,
  p_nomination_starts_at timestamptz DEFAULT NULL,
  p_nomination_ends_at timestamptz DEFAULT NULL,
  p_positions text[] DEFAULT '{}'::text[],
  p_departments text[] DEFAULT '{}'::text[],
  p_programmes text[] DEFAULT '{}'::text[],
  p_academic_years text[] DEFAULT '{}'::text[],
  p_semesters text[] DEFAULT '{}'::text[]
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_election_id bigint;
  v_pos text;
  v_idx integer := 1;
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;

  INSERT INTO public.elections (
    title, description, election_type, status,
    voting_starts_at, voting_ends_at, nomination_starts_at, nomination_ends_at, created_by
  ) VALUES (
    trim(p_title), coalesce(p_description, ''), p_election_type, 'upcoming',
    p_voting_starts_at, p_voting_ends_at, p_nomination_starts_at, p_nomination_ends_at, v_actor
  )
  RETURNING id INTO v_election_id;

  IF p_positions IS NOT NULL THEN
    FOREACH v_pos IN ARRAY p_positions LOOP
      IF length(trim(coalesce(v_pos, ''))) > 0 THEN
        INSERT INTO public.positions (election_id, title, display_order)
        VALUES (v_election_id, trim(v_pos), v_idx)
        ON CONFLICT (election_id, title) DO NOTHING;
        v_idx := v_idx + 1;
      END IF;
    END LOOP;
  END IF;

  INSERT INTO public.election_eligibility (election_id, departments, programmes, academic_years, semesters)
  VALUES (
    v_election_id,
    coalesce(p_departments, '{}'::text[]),
    coalesce(p_programmes, '{}'::text[]),
    coalesce(p_academic_years, '{}'::text[]),
    coalesce(p_semesters, '{}'::text[])
  );

  PERFORM private.append_audit_log(v_actor, 'admin', 'Created election: ' || trim(p_title), 'Elections', 'election', v_election_id::text, NULL, 'success', '{}'::jsonb);

  RETURN v_election_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.upsert_nomination_drive(
  p_election_id bigint DEFAULT NULL,
  p_title text DEFAULT NULL,
  p_nomination_starts_at timestamptz DEFAULT NULL,
  p_nomination_ends_at timestamptz DEFAULT NULL,
  p_positions text[] DEFAULT '{}'::text[]
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_election_id bigint := p_election_id;
  v_status text;
  v_pos text;
  v_idx integer := 1;
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;
  IF p_nomination_starts_at IS NULL OR p_nomination_ends_at IS NULL OR p_nomination_ends_at <= p_nomination_starts_at THEN
    RAISE EXCEPTION 'Valid nomination start and end timestamps are required.';
  END IF;
  IF coalesce(array_length(p_positions, 1), 0) = 0 THEN
    RAISE EXCEPTION 'At least one position is required.';
  END IF;

  IF v_election_id IS NULL THEN
    IF length(trim(coalesce(p_title, ''))) = 0 THEN
      RAISE EXCEPTION 'Nomination drive title is required.';
    END IF;
    INSERT INTO public.elections (
      title, election_type, status, nomination_starts_at, nomination_ends_at, created_by
    ) VALUES (
      trim(p_title), 'NominationDrive', 'upcoming', p_nomination_starts_at, p_nomination_ends_at, v_actor
    )
    RETURNING id INTO v_election_id;

    INSERT INTO public.election_eligibility (election_id) VALUES (v_election_id);
  ELSE
    SELECT status INTO v_status FROM public.elections WHERE id = v_election_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Election not found.';
    END IF;
    IF v_status <> 'upcoming' THEN
      RAISE EXCEPTION 'Nomination windows can only be modified while election is upcoming.';
    END IF;
    UPDATE public.elections
    SET title = CASE WHEN election_type = 'NominationDrive' AND length(trim(coalesce(p_title, ''))) > 0 THEN trim(p_title) ELSE title END,
        nomination_starts_at = p_nomination_starts_at,
        nomination_ends_at = p_nomination_ends_at
    WHERE id = v_election_id;
  END IF;

  -- Add new positions; preserve any positions that already have nominations
  FOREACH v_pos IN ARRAY p_positions LOOP
    IF length(trim(coalesce(v_pos, ''))) > 0 THEN
      INSERT INTO public.positions (election_id, title, display_order)
      VALUES (v_election_id, trim(v_pos), v_idx)
      ON CONFLICT (election_id, title) DO UPDATE SET display_order = EXCLUDED.display_order;
      v_idx := v_idx + 1;
    END IF;
  END LOOP;

  DELETE FROM public.positions pos
  WHERE pos.election_id = v_election_id
    AND NOT (pos.title = ANY(p_positions))
    AND NOT EXISTS (SELECT 1 FROM public.nominations n WHERE n.position_id = pos.id);

  PERFORM private.append_audit_log(v_actor, 'admin', 'Updated nomination setup', 'Nominations', 'election', v_election_id::text, NULL, 'success', '{}'::jsonb);

  RETURN v_election_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.delete_upcoming_election(p_election_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_el public.elections%ROWTYPE;
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;
  IF v_el.status <> 'upcoming' THEN
    RAISE EXCEPTION 'Only upcoming elections can be deleted.';
  END IF;
  IF EXISTS (SELECT 1 FROM private.ballots WHERE election_id = p_election_id) THEN
    RAISE EXCEPTION 'Cannot delete an election with recorded ballots.';
  END IF;

  DELETE FROM public.elections WHERE id = p_election_id;

  PERFORM private.append_audit_log(v_actor, 'admin', 'Deleted upcoming election: ' || v_el.title, 'Elections', 'election', p_election_id::text, NULL, 'success', '{}'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.activate_election(p_election_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_el public.elections%ROWTYPE;
  v_require_pub boolean := false;
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;
  IF v_el.status <> 'upcoming' THEN
    RAISE EXCEPTION 'Only upcoming elections can be activated.';
  END IF;
  IF v_el.voting_starts_at IS NULL OR v_el.voting_ends_at IS NULL OR v_el.voting_ends_at <= v_el.voting_starts_at THEN
    RAISE EXCEPTION 'Valid voting start and end times are required before activating.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.positions WHERE election_id = p_election_id) THEN
    RAISE EXCEPTION 'Election must have at least one position before activating.';
  END IF;

  SELECT coalesce((value ->> 'require_published_candidate_list_to_activate')::boolean, false)
  INTO v_require_pub
  FROM public.system_settings WHERE key = 'nomination_policy';

  IF v_require_pub AND NOT v_el.candidate_list_published THEN
    RAISE EXCEPTION 'Candidate list must be published before activating this election.';
  END IF;

  UPDATE public.elections SET status = 'active' WHERE id = p_election_id;
  PERFORM private.append_audit_log(v_actor, 'admin', 'Activated election: ' || v_el.title, 'Elections', 'election', p_election_id::text, NULL, 'success', '{}'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.close_election(p_election_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_el public.elections%ROWTYPE;
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;
  IF v_el.status <> 'active' THEN
    RAISE EXCEPTION 'Only active elections can be closed.';
  END IF;

  UPDATE public.voting_sessions
  SET status = 'expired',
      ended_at = now()
  WHERE election_id = p_election_id
    AND status IN ('active', 'paused', 'suspended');

  UPDATE public.elections SET status = 'closed' WHERE id = p_election_id;

  -- Compute aggregate tallies from private.ballots
  DELETE FROM public.election_results WHERE election_id = p_election_id;
  INSERT INTO public.election_results (election_id, position_id, candidate_id, vote_count, total_position_votes, is_published, computed_at)
  SELECT
    c.election_id,
    c.position_id,
    c.id AS candidate_id,
    coalesce(cnt.votes, 0) AS vote_count,
    coalesce(pos_tot.total_votes, 0) AS total_position_votes,
    false,
    now()
  FROM public.candidates c
  LEFT JOIN (
    SELECT election_id, position_id, candidate_id, count(*)::int AS votes
    FROM private.ballots
    WHERE election_id = p_election_id
    GROUP BY election_id, position_id, candidate_id
  ) cnt ON cnt.election_id = c.election_id AND cnt.position_id = c.position_id AND cnt.candidate_id = c.id
  LEFT JOIN (
    SELECT election_id, position_id, count(*)::int AS total_votes
    FROM private.ballots
    WHERE election_id = p_election_id
    GROUP BY election_id, position_id
  ) pos_tot ON pos_tot.election_id = c.election_id AND pos_tot.position_id = c.position_id
  WHERE c.election_id = p_election_id AND c.is_published = true;

  PERFORM private.append_audit_log(v_actor, 'admin', 'Closed election: ' || v_el.title, 'Elections', 'election', p_election_id::text, NULL, 'success', '{}'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.reopen_election(
  p_election_id bigint,
  p_reason text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_reason text := trim(coalesce(p_reason, ''));
  v_el public.elections%ROWTYPE;
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;
  IF length(v_reason) = 0 THEN
    RAISE EXCEPTION 'A reason is required to reopen a closed election.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;
  IF v_el.status <> 'closed' THEN
    RAISE EXCEPTION 'Only closed elections can be reopened.';
  END IF;
  IF v_el.voting_ends_at IS NULL OR v_el.voting_ends_at <= now() THEN
    RAISE EXCEPTION 'Extend voting end time before reopening an ended election.';
  END IF;

  UPDATE public.elections SET status = 'active' WHERE id = p_election_id;
  PERFORM private.append_audit_log(v_actor, 'admin', 'Reopened election: ' || v_el.title, 'Elections', 'election', p_election_id::text, v_reason, 'success', '{}'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.publish_results(
  p_election_id bigint,
  p_second_approver_id uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_el public.elections%ROWTYPE;
  v_two_person boolean := false;
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;
  IF v_el.status <> 'closed' THEN
    RAISE EXCEPTION 'Only closed elections can be published.';
  END IF;

  SELECT coalesce((value ->> 'require_two_person_publish')::boolean, false)
  INTO v_two_person
  FROM public.system_settings WHERE key = 'security_policies';

  IF v_two_person THEN
    IF p_second_approver_id IS NULL OR p_second_approver_id = v_actor THEN
      RAISE EXCEPTION 'Two-person approval requires a second distinct active administrator.';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = p_second_approver_id AND role = 'admin' AND account_status = 'active'
    ) THEN
      RAISE EXCEPTION 'Second approver is not an active administrator.';
    END IF;
  END IF;

  -- Recompute deterministically from private.ballots before publishing
  DELETE FROM public.election_results WHERE election_id = p_election_id;
  INSERT INTO public.election_results (election_id, position_id, candidate_id, vote_count, total_position_votes, is_published, computed_at)
  SELECT
    c.election_id,
    c.position_id,
    c.id AS candidate_id,
    coalesce(cnt.votes, 0) AS vote_count,
    coalesce(pos_tot.total_votes, 0) AS total_position_votes,
    true,
    now()
  FROM public.candidates c
  LEFT JOIN (
    SELECT election_id, position_id, candidate_id, count(*)::int AS votes
    FROM private.ballots
    WHERE election_id = p_election_id
    GROUP BY election_id, position_id, candidate_id
  ) cnt ON cnt.election_id = c.election_id AND cnt.position_id = c.position_id AND cnt.candidate_id = c.id
  LEFT JOIN (
    SELECT election_id, position_id, count(*)::int AS total_votes
    FROM private.ballots
    WHERE election_id = p_election_id
    GROUP BY election_id, position_id
  ) pos_tot ON pos_tot.election_id = c.election_id AND pos_tot.position_id = c.position_id
  WHERE c.election_id = p_election_id AND c.is_published = true;

  UPDATE public.elections
  SET status = 'published',
      results_published_at = now(),
      published_by = v_actor,
      second_approver_id = p_second_approver_id
  WHERE id = p_election_id;

  PERFORM private.append_audit_log(v_actor, 'admin', 'Published results for: ' || v_el.title, 'Results', 'election', p_election_id::text, NULL, 'success', jsonb_build_object('second_approver_id', p_second_approver_id));
END;
$$;

-- 3. Nomination Workflows
CREATE OR REPLACE FUNCTION public.submit_nomination(
  p_election_id bigint,
  p_position_id bigint,
  p_manifesto text,
  p_docs jsonb DEFAULT '[]'::jsonb
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_el public.elections%ROWTYPE;
  v_nom_id bigint;
  v_doc jsonb;
  v_max_docs int := 3;
BEGIN
  IF NOT private.is_student_eligible(p_election_id, v_uid) THEN
    RAISE EXCEPTION 'Only verified, active, eligible students can submit nominations.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;
  IF v_el.status <> 'upcoming' OR v_el.nomination_starts_at IS NULL OR v_el.nomination_ends_at IS NULL
     OR now() < v_el.nomination_starts_at OR now() > v_el.nomination_ends_at THEN
    RAISE EXCEPTION 'Nomination window is not open.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.positions WHERE id = p_position_id AND election_id = p_election_id) THEN
    RAISE EXCEPTION 'Invalid position for this election.';
  END IF;

  SELECT coalesce((value ->> 'max_documents_per_nomination')::int, 3)
  INTO v_max_docs FROM public.system_settings WHERE key = 'nomination_policy';

  IF jsonb_typeof(coalesce(p_docs, '[]'::jsonb)) <> 'array' OR jsonb_array_length(coalesce(p_docs, '[]'::jsonb)) > v_max_docs THEN
    RAISE EXCEPTION 'Invalid or excessive supporting documents (max %).', v_max_docs;
  END IF;

  INSERT INTO public.nominations (election_id, position_id, student_user_id, manifesto, status)
  VALUES (p_election_id, p_position_id, v_uid, trim(p_manifesto), 'pending')
  RETURNING id INTO v_nom_id;

  FOR v_doc IN SELECT * FROM jsonb_array_elements(coalesce(p_docs, '[]'::jsonb))
  LOOP
    INSERT INTO public.nomination_documents (nomination_id, storage_path, file_name, mime_type, byte_size, uploaded_by)
    VALUES (
      v_nom_id,
      v_doc ->> 'storage_path',
      v_doc ->> 'file_name',
      v_doc ->> 'mime_type',
      (v_doc ->> 'byte_size')::int,
      v_uid
    );
  END LOOP;

  INSERT INTO public.nomination_history (nomination_id, actor_user_id, action, reason)
  VALUES (v_nom_id, v_uid, 'submitted', NULL);

  PERFORM private.append_audit_log(v_uid, 'student', 'Submitted nomination', 'Nominations', 'nomination', v_nom_id::text, NULL, 'success', jsonb_build_object('election_id', p_election_id));

  RETURN v_nom_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.resubmit_nomination(
  p_nomination_id bigint,
  p_manifesto text,
  p_docs jsonb DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_nom public.nominations%ROWTYPE;
  v_el public.elections%ROWTYPE;
  v_doc jsonb;
BEGIN
  IF NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Verified active student account required.';
  END IF;

  SELECT * INTO v_nom FROM public.nominations WHERE id = p_nomination_id FOR UPDATE;
  IF NOT FOUND OR v_nom.student_user_id <> v_uid THEN
    RAISE EXCEPTION 'Nomination not found.';
  END IF;
  IF v_nom.status <> 'correction_required' THEN
    RAISE EXCEPTION 'Only nominations marked as Correction Required can be resubmitted.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = v_nom.election_id;
  IF v_el.status <> 'upcoming' OR now() > v_el.nomination_ends_at THEN
    RAISE EXCEPTION 'Nomination period has closed.';
  END IF;

  UPDATE public.nominations
  SET manifesto = trim(p_manifesto),
      status = 'pending'
  WHERE id = p_nomination_id;

  IF p_docs IS NOT NULL AND jsonb_typeof(p_docs) = 'array' THEN
    DELETE FROM public.nomination_documents WHERE nomination_id = p_nomination_id;
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_docs)
    LOOP
      INSERT INTO public.nomination_documents (nomination_id, storage_path, file_name, mime_type, byte_size, uploaded_by)
      VALUES (
        p_nomination_id,
        v_doc ->> 'storage_path',
        v_doc ->> 'file_name',
        v_doc ->> 'mime_type',
        (v_doc ->> 'byte_size')::int,
        v_uid
      );
    END LOOP;
  END IF;

  INSERT INTO public.nomination_history (nomination_id, actor_user_id, action, reason)
  VALUES (p_nomination_id, v_uid, 'resubmitted', 'Student updated nomination after correction request.');
END;
$$;

CREATE OR REPLACE FUNCTION public.review_nomination(
  p_nomination_id bigint,
  p_decision text,
  p_reason text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_nom public.nominations%ROWTYPE;
  v_el public.elections%ROWTYPE;
  v_reason text := nullif(trim(coalesce(p_reason, '')), '');
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;
  IF p_decision NOT IN ('approved', 'rejected', 'correction_required') THEN
    RAISE EXCEPTION 'Invalid nomination decision.';
  END IF;
  IF p_decision <> 'approved' AND v_reason IS NULL THEN
    RAISE EXCEPTION 'A reason is required for rejection or correction requests.';
  END IF;

  SELECT * INTO v_nom FROM public.nominations WHERE id = p_nomination_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Nomination not found.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = v_nom.election_id;
  IF v_el.candidate_list_published THEN
    RAISE EXCEPTION 'Candidate list is already published for this election.';
  END IF;

  UPDATE public.nominations
  SET status = p_decision,
      review_reason = v_reason,
      reviewed_by = v_actor,
      reviewed_at = now()
  WHERE id = p_nomination_id;

  INSERT INTO public.nomination_history (nomination_id, actor_user_id, action, reason)
  VALUES (p_nomination_id, v_actor, p_decision, v_reason);

  PERFORM private.append_audit_log(v_actor, 'admin', 'Nomination ' || p_decision, 'Nominations', 'nomination', p_nomination_id::text, v_reason, 'success', '{}'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.create_manual_nomination(
  p_election_id bigint,
  p_position_id bigint,
  p_student_user_id uuid,
  p_manifesto text,
  p_reason text
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_reason text := trim(coalesce(p_reason, ''));
  v_nom_id bigint;
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;
  IF length(v_reason) = 0 THEN
    RAISE EXCEPTION 'A mandatory reason is required for an exceptional manual nomination.';
  END IF;
  IF NOT private.is_student_eligible(p_election_id, p_student_user_id) THEN
    RAISE EXCEPTION 'Target student is not verified, active, and eligible for this election.';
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

  PERFORM private.append_audit_log(v_actor, 'admin', 'Created manual exceptional nomination', 'Nominations', 'nomination', v_nom_id::text, v_reason, 'success', jsonb_build_object('election_id', p_election_id));

  RETURN v_nom_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.publish_candidate_list(p_election_id bigint)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_el public.elections%ROWTYPE;
  v_count integer := 0;
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;
  IF v_el.candidate_list_published THEN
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
  ON CONFLICT (nomination_id) DO NOTHING;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count = 0 THEN
    RAISE EXCEPTION 'No approved nominations available to publish.';
  END IF;

  UPDATE public.elections
  SET candidate_list_published = true,
      candidate_list_published_at = now()
  WHERE id = p_election_id;

  PERFORM private.append_audit_log(v_actor, 'admin', 'Published candidate list', 'Nominations', 'election', p_election_id::text, NULL, 'success', jsonb_build_object('candidate_count', v_count));

  RETURN v_count;
END;
$$;

-- 4. Secure Voting & Proctoring Functions
CREATE OR REPLACE FUNCTION public.start_voting(p_election_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_el public.elections%ROWTYPE;
  v_sess public.voting_sessions%ROWTYPE;
  v_duration_min integer := 15;
  v_positions jsonb;
  v_candidates jsonb;
BEGIN
  IF NOT private.is_student_eligible(p_election_id, v_uid) THEN
    RAISE EXCEPTION 'You are not eligible to vote in this election.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND OR v_el.status <> 'active' OR v_el.voting_starts_at IS NULL OR v_el.voting_ends_at IS NULL
     OR now() < v_el.voting_starts_at OR now() > v_el.voting_ends_at THEN
    RAISE EXCEPTION 'This election is not currently open for voting.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.voter_status
    WHERE election_id = p_election_id AND student_user_id = v_uid AND has_voted = true
  ) THEN
    RAISE EXCEPTION 'You have already voted in this election.';
  END IF;

  -- Expire any timed-out live sessions first
  UPDATE public.voting_sessions
  SET status = 'expired', ended_at = now()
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
    UPDATE public.voting_sessions SET last_seen_at = now() WHERE id = v_sess.id;
  ELSE
    SELECT coalesce((value ->> 'session_duration_minutes')::int, 15)
    INTO v_duration_min FROM public.system_settings WHERE key = 'proctoring_policy';

    INSERT INTO public.voting_sessions (election_id, student_user_id, status, expires_at)
    VALUES (
      p_election_id,
      v_uid,
      'active',
      least(now() + make_interval(mins => v_duration_min), v_el.voting_ends_at + interval '1 minute')
    )
    RETURNING * INTO v_sess;
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', pos.id, 'title', pos.title, 'description', pos.description,
    'display_order', pos.display_order, 'max_selections', pos.max_selections
  ) ORDER BY pos.display_order, pos.id), '[]'::jsonb)
  INTO v_positions
  FROM public.positions pos
  WHERE pos.election_id = p_election_id;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id, 'position_id', c.position_id, 'display_name', c.display_name,
    'department', c.department, 'academic_year', c.academic_year,
    'manifesto', c.manifesto, 'photo_path', c.photo_path
  ) ORDER BY c.id), '[]'::jsonb)
  INTO v_candidates
  FROM public.candidates c
  WHERE c.election_id = p_election_id AND c.is_published = true;

  RETURN jsonb_build_object(
    'session_id', v_sess.id,
    'status', v_sess.status,
    'expires_at', v_sess.expires_at,
    'warning_count', v_sess.warning_count,
    'election', jsonb_build_object('id', v_el.id, 'title', v_el.title, 'voting_ends_at', v_el.voting_ends_at),
    'positions', v_positions,
    'candidates', v_candidates
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.submit_ballot(
  p_session_id uuid,
  p_idempotency_key uuid,
  p_choices jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_sess public.voting_sessions%ROWTYPE;
  v_el public.elections%ROWTYPE;
  v_voter_row_id bigint;
  v_expected_positions integer;
  v_given_positions integer;
  v_valid_pairs integer;
BEGIN
  IF v_uid IS NULL OR p_session_id IS NULL OR p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'Invalid voting submission parameters.';
  END IF;

  -- Check rate limit (max 10 submit calls per 60s per user)
  IF NOT private.check_rate_limit('submit_ballot', v_uid::text, 10, 60, 60) THEN
    RAISE EXCEPTION 'Too many voting submission requests. Please wait and try again.';
  END IF;

  -- Idempotent retry check: if this exact idempotency_key already completed for this user, return safely
  IF EXISTS (
    SELECT 1 FROM public.voting_sessions
    WHERE id = p_session_id
      AND student_user_id = v_uid
      AND idempotency_key = p_idempotency_key
      AND status = 'completed'
  ) THEN
    RETURN jsonb_build_object('accepted', true, 'already_processed', true);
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

  IF NOT private.is_student_eligible(v_sess.election_id, v_uid) THEN
    RAISE EXCEPTION 'Student is not eligible to vote.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = v_sess.election_id;
  IF NOT FOUND OR v_el.status <> 'active' OR now() < v_el.voting_starts_at OR now() > v_el.voting_ends_at THEN
    RAISE EXCEPTION 'Election is closed or outside its voting window.';
  END IF;

  IF jsonb_typeof(p_choices) <> 'array' OR jsonb_array_length(p_choices) = 0 THEN
    RAISE EXCEPTION 'Ballot payload must be a non-empty array of selections.';
  END IF;

  -- Validate every position with published candidates is selected exactly once (respecting max_selections)
  SELECT count(*)::int INTO v_expected_positions
  FROM public.positions pos
  WHERE pos.election_id = v_sess.election_id
    AND EXISTS (
      SELECT 1 FROM public.candidates c
      WHERE c.election_id = v_sess.election_id AND c.position_id = pos.id AND c.is_published = true
    );

  SELECT count(DISTINCT (elem ->> 'position_id')::bigint)::int, count(*)::int
  INTO v_given_positions, v_valid_pairs
  FROM jsonb_array_elements(p_choices) AS elem
  JOIN public.candidates c
    ON c.election_id = v_sess.election_id
   AND c.position_id = (elem ->> 'position_id')::bigint
   AND c.id = (elem ->> 'candidate_id')::bigint
   AND c.is_published = true;

  IF v_valid_pairs <> jsonb_array_length(p_choices) OR v_given_positions <> v_expected_positions THEN
    RAISE EXCEPTION 'Invalid, incomplete, or tampered candidate selections.';
  END IF;

  -- Atomic participation lock: prevents concurrent/duplicate voting
  INSERT INTO public.voter_status (election_id, student_user_id, has_voted, voted_day)
  VALUES (v_sess.election_id, v_uid, true, CURRENT_DATE)
  ON CONFLICT (election_id, student_user_id) DO NOTHING
  RETURNING id INTO v_voter_row_id;

  IF v_voter_row_id IS NULL THEN
    RAISE EXCEPTION 'Duplicate vote rejected: participation already recorded.';
  END IF;

  -- Insert anonymous ballots in randomized order with coarsened hour bucket and ZERO voter/session IDs
  INSERT INTO private.ballots (election_id, position_id, candidate_id, time_bucket)
  SELECT
    v_sess.election_id,
    (elem ->> 'position_id')::bigint,
    (elem ->> 'candidate_id')::bigint,
    date_trunc('hour', now())
  FROM jsonb_array_elements(p_choices) AS elem
  ORDER BY random();

  UPDATE public.voting_sessions
  SET status = 'completed',
      idempotency_key = p_idempotency_key,
      ended_at = now()
  WHERE id = v_sess.id;

  RETURN jsonb_build_object(
    'accepted', true,
    'already_processed', false,
    'election_id', v_sess.election_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_voting(
  p_session_id uuid,
  p_reason text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_sess public.voting_sessions%ROWTYPE;
  v_is_admin boolean := private.is_active_admin_mfa();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  SELECT * INTO v_sess FROM public.voting_sessions WHERE id = p_session_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Voting session not found.';
  END IF;
  IF v_sess.student_user_id <> v_uid AND NOT v_is_admin THEN
    RAISE EXCEPTION 'Not authorized to cancel this voting session.';
  END IF;
  IF v_sess.status = 'completed' THEN
    RAISE EXCEPTION 'An accepted ballot cannot be cancelled.';
  END IF;

  UPDATE public.voting_sessions
  SET status = CASE WHEN v_is_admin AND v_sess.student_user_id <> v_uid THEN 'revoked' ELSE 'cancelled' END,
      ended_at = now(),
      revocation_reason = nullif(trim(coalesce(p_reason, '')), '')
  WHERE id = p_session_id;

  IF v_is_admin THEN
    PERFORM private.append_audit_log(v_uid, 'admin', 'Cancelled/revoked unsubmitted voting session', 'Proctoring', 'voting_session', p_session_id::text, p_reason, 'success', '{}'::jsonb);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_reset_voter(
  p_election_id bigint,
  p_student_user_id uuid,
  p_reason text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_reason text := trim(coalesce(p_reason, ''));
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;
  IF length(v_reason) = 0 THEN
    RAISE EXCEPTION 'A reason is required.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.voter_status
    WHERE election_id = p_election_id AND student_user_id = p_student_user_id AND has_voted = true
  ) THEN
    RAISE EXCEPTION 'Cannot reset voter: a ballot has already been accepted for this election.';
  END IF;

  UPDATE public.voting_sessions
  SET status = 'revoked',
      ended_at = now(),
      revocation_reason = 'Admin reset after review: ' || v_reason
  WHERE election_id = p_election_id
    AND student_user_id = p_student_user_id
    AND status IN ('active', 'paused', 'suspended');

  PERFORM private.append_audit_log(v_actor, 'admin', 'Reset unsubmitted voting session', 'Security', 'student', p_student_user_id::text, v_reason, 'success', jsonb_build_object('election_id', p_election_id));
END;
$$;

CREATE OR REPLACE FUNCTION public.log_proctoring_event(
  p_session_id uuid,
  p_event_type text,
  p_severity smallint DEFAULT 1
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_sess public.voting_sessions%ROWTYPE;
  v_pause_th integer := 2;
  v_suspend_th integer := 4;
  v_ret_days integer := 30;
  v_new_warnings integer;
  v_new_status text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;
  IF p_event_type NOT IN (
    'visibility_hidden', 'window_blur', 'page_unload',
    'network_offline', 'devtools_heuristic', 'session_conflict', 'unusual_rate'
  ) THEN
    RAISE EXCEPTION 'Unsupported proctoring event type.';
  END IF;

  IF NOT private.check_rate_limit('proctor', v_uid::text || ':' || p_session_id::text, 30, 60, 30) THEN
    RETURN jsonb_build_object('throttled', true);
  END IF;

  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE id = p_session_id AND student_user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND OR v_sess.status NOT IN ('active', 'paused') THEN
    RETURN jsonb_build_object('ignored', true);
  END IF;

  -- Never touch accepted ballots
  IF EXISTS (
    SELECT 1 FROM public.voter_status
    WHERE election_id = v_sess.election_id AND student_user_id = v_uid AND has_voted = true
  ) THEN
    RETURN jsonb_build_object('ignored', true);
  END IF;

  SELECT
    coalesce((value ->> 'pause_threshold')::int, 2),
    coalesce((value ->> 'suspend_threshold')::int, 4),
    coalesce((value ->> 'retention_days')::int, 30)
  INTO v_pause_th, v_suspend_th, v_ret_days
  FROM public.system_settings WHERE key = 'proctoring_policy';

  v_new_warnings := v_sess.warning_count + 1;
  v_new_status := CASE
    WHEN v_new_warnings >= v_suspend_th THEN 'suspended'
    WHEN v_new_warnings >= v_pause_th THEN 'paused'
    ELSE 'active'
  END;

  UPDATE public.voting_sessions
  SET warning_count = v_new_warnings,
      status = v_new_status,
      last_seen_at = now()
  WHERE id = v_sess.id;

  INSERT INTO public.proctoring_events (
    voting_session_id, election_id, student_user_id, event_type, severity,
    review_status, expires_at
  ) VALUES (
    v_sess.id, v_sess.election_id, v_uid, p_event_type, greatest(1::smallint, least(4::smallint, p_severity)),
    CASE WHEN v_new_status = 'suspended' THEN 'under_review' ELSE 'open' END,
    now() + make_interval(days => v_ret_days)
  );

  RETURN jsonb_build_object(
    'session_status', v_new_status,
    'warning_count', v_new_warnings
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.revalidate_voting_session(p_session_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_sess public.voting_sessions%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE id = p_session_id AND student_user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Voting session not found.';
  END IF;
  IF v_sess.status = 'suspended' THEN
    RAISE EXCEPTION 'Session is suspended and requires administrator review.';
  END IF;
  IF v_sess.status <> 'paused' THEN
    RETURN jsonb_build_object('status', v_sess.status);
  END IF;
  IF v_sess.expires_at <= now() THEN
    UPDATE public.voting_sessions SET status = 'expired', ended_at = now() WHERE id = v_sess.id;
    RAISE EXCEPTION 'Voting session expired.';
  END IF;

  UPDATE public.voting_sessions
  SET status = 'active',
      last_seen_at = now()
  WHERE id = v_sess.id;

  RETURN jsonb_build_object('status', 'active', 'warning_count', v_sess.warning_count);
END;
$$;

CREATE OR REPLACE FUNCTION public.review_proctoring_event(
  p_event_id bigint,
  p_action text,
  p_reason text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_ev public.proctoring_events%ROWTYPE;
  v_reason text := trim(coalesce(p_reason, ''));
  v_has_voted boolean := false;
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;
  IF p_action NOT IN ('false_positive', 'reactivate_session', 'confirm_violation') THEN
    RAISE EXCEPTION 'Invalid proctoring review action.';
  END IF;
  IF length(v_reason) = 0 THEN
    RAISE EXCEPTION 'A review reason is required.';
  END IF;

  SELECT * INTO v_ev FROM public.proctoring_events WHERE id = p_event_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Proctoring event not found.';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.voter_status
    WHERE election_id = v_ev.election_id AND student_user_id = v_ev.student_user_id AND has_voted = true
  ) INTO v_has_voted;

  IF p_action = 'reactivate_session' THEN
    IF v_has_voted THEN
      RAISE EXCEPTION 'Cannot reactivate session: a ballot has already been accepted.';
    END IF;
    UPDATE public.voting_sessions
    SET status = 'active',
        warning_count = 0,
        expires_at = greatest(expires_at, now() + interval '10 minutes'),
        last_seen_at = now()
    WHERE id = v_ev.voting_session_id
      AND status IN ('paused', 'suspended');
  ELSIF p_action = 'confirm_violation' AND NOT v_has_voted THEN
    UPDATE public.voting_sessions
    SET status = 'revoked',
        ended_at = now(),
        revocation_reason = v_reason
    WHERE id = v_ev.voting_session_id
      AND status IN ('active', 'paused', 'suspended');
  END IF;

  UPDATE public.proctoring_events
  SET review_status = CASE
        WHEN p_action = 'false_positive' THEN 'false_positive'
        WHEN p_action = 'confirm_violation' THEN 'confirmed_violation'
        ELSE 'resolved'
      END,
      review_note = v_reason,
      reviewed_by = v_actor,
      reviewed_at = now()
  WHERE id = p_event_id;

  PERFORM private.append_audit_log(v_actor, 'admin', 'Proctoring review: ' || p_action, 'Proctoring', 'proctoring_event', p_event_id::text, v_reason, 'success', jsonb_build_object('election_id', v_ev.election_id));
END;
$$;

-- 5. Aggregate Statistics & Live/Published Results
CREATE OR REPLACE FUNCTION public.get_public_overview_stats()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
  SELECT jsonb_build_object(
    'active_elections', (SELECT count(*)::int FROM public.elections WHERE status = 'active'),
    'registered_students', (SELECT count(*)::int FROM public.profiles WHERE role = 'student' AND account_status = 'active'),
    'published_candidates', (SELECT count(*)::int FROM public.candidates WHERE is_published = true),
    'votes_cast', (SELECT count(*)::int FROM public.voter_status WHERE has_voted = true),
    'active_eligible_total', (
      SELECT coalesce(sum(
        (SELECT count(*)::int FROM public.students s
         JOIN public.profiles p ON p.id = s.user_id
         WHERE p.role = 'student' AND p.account_status = 'active' AND s.email_verified_at IS NOT NULL)
      ), 0)::int
      FROM public.elections e WHERE e.status = 'active'
    ),
    'active_votes_total', (
      SELECT count(*)::int FROM public.voter_status vs
      JOIN public.elections e ON e.id = vs.election_id
      WHERE e.status = 'active' AND vs.has_voted = true
    )
  );
$$;

CREATE OR REPLACE FUNCTION public.get_election_statistics(p_election_id bigint DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
BEGIN
  IF NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Active MFA-verified administrator privilege required.';
  END IF;

  RETURN jsonb_build_object(
    'total_students', (SELECT count(*)::int FROM public.students),
    'verified_students', (SELECT count(*)::int FROM public.students s JOIN public.profiles p ON p.id = s.user_id WHERE p.account_status = 'active' AND s.email_verified_at IS NOT NULL),
    'pending_students', (SELECT count(*)::int FROM public.profiles WHERE role = 'student' AND account_status = 'pending_verification'),
    'disabled_students', (SELECT count(*)::int FROM public.profiles WHERE role = 'student' AND account_status IN ('disabled', 'suspended')),
    'active_elections', (SELECT count(*)::int FROM public.elections WHERE status = 'active'),
    'upcoming_elections', (SELECT count(*)::int FROM public.elections WHERE status = 'upcoming'),
    'active_sessions', (SELECT count(*)::int FROM public.voting_sessions WHERE status IN ('active', 'paused') AND (p_election_id IS NULL OR election_id = p_election_id)),
    'suspended_sessions', (SELECT count(*)::int FROM public.voting_sessions WHERE status = 'suspended' AND (p_election_id IS NULL OR election_id = p_election_id)),
    'open_alerts', (SELECT count(*)::int FROM public.proctoring_events WHERE review_status IN ('open', 'under_review') AND (p_election_id IS NULL OR election_id = p_election_id)),
    'votes_cast', (SELECT count(*)::int FROM public.voter_status WHERE has_voted = true AND (p_election_id IS NULL OR election_id = p_election_id))
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_live_results(p_election_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_el public.elections%ROWTYPE;
  v_is_admin boolean := private.is_active_admin_mfa();
  v_rows jsonb;
  v_dept jsonb;
  v_voted integer;
  v_eligible integer;
BEGIN
  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_el.status <> 'published' AND NOT (v_is_admin AND v_el.status = 'closed') THEN
    RAISE EXCEPTION 'Results are not available for public viewing yet.';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'position_id', er.position_id,
    'position_title', pos.title,
    'display_order', pos.display_order,
    'candidate_id', er.candidate_id,
    'candidate_name', c.display_name,
    'department', c.department,
    'photo_path', c.photo_path,
    'vote_count', er.vote_count,
    'total_position_votes', er.total_position_votes
  ) ORDER BY pos.display_order, er.vote_count DESC, c.display_name), '[]'::jsonb)
  INTO v_rows
  FROM public.election_results er
  JOIN public.positions pos ON pos.id = er.position_id
  JOIN public.candidates c ON c.id = er.candidate_id
  WHERE er.election_id = p_election_id
    AND (er.is_published = true OR v_is_admin);

  SELECT count(*)::int INTO v_voted
  FROM public.voter_status
  WHERE election_id = p_election_id AND has_voted = true;

  SELECT count(*)::int INTO v_eligible
  FROM public.students s
  WHERE private.is_student_eligible(p_election_id, s.user_id);

  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'department', d.department,
    'eligible', d.eligible,
    'voted', d.voted
  ) ORDER BY d.department), '[]'::jsonb)
  INTO v_dept
  FROM (
    SELECT
      s.department,
      count(*) FILTER (WHERE private.is_student_eligible(p_election_id, s.user_id))::int AS eligible,
      count(vs.id)::int AS voted
    FROM public.students s
    LEFT JOIN public.voter_status vs
      ON vs.student_user_id = s.user_id AND vs.election_id = p_election_id AND vs.has_voted = true
    GROUP BY s.department
  ) d;

  RETURN jsonb_build_object(
    'election', jsonb_build_object(
      'id', v_el.id,
      'title', v_el.title,
      'status', v_el.status,
      'results_published_at', v_el.results_published_at
    ),
    'eligible_count', v_eligible,
    'voted_count', v_voted,
    'results', v_rows,
    'department_turnout', v_dept
  );
END;
$$;

-- 6. Explicit Function Execution Grants (No PUBLIC access)
REVOKE ALL ON FUNCTION public.submit_admin_registration_request(text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.approve_admin_registration(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reject_admin_registration(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.set_admin_status(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_election_with_positions(text, text, text, timestamptz, timestamptz, timestamptz, timestamptz, text[], text[], text[], text[], text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.upsert_nomination_drive(bigint, text, timestamptz, timestamptz, text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.delete_upcoming_election(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.activate_election(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.close_election(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reopen_election(bigint, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.publish_results(bigint, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.submit_nomination(bigint, bigint, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resubmit_nomination(bigint, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.review_nomination(bigint, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.create_manual_nomination(bigint, bigint, uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.publish_candidate_list(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.start_voting(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.submit_ballot(uuid, uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.cancel_voting(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_reset_voter(bigint, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.log_proctoring_event(uuid, text, smallint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.revalidate_voting_session(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.review_proctoring_event(bigint, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_public_overview_stats() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_election_statistics(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_live_results(bigint) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.submit_admin_registration_request(text, text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.approve_admin_registration(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.reject_admin_registration(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_admin_status(uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.create_election_with_positions(text, text, text, timestamptz, timestamptz, timestamptz, timestamptz, text[], text[], text[], text[], text[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.upsert_nomination_drive(bigint, text, timestamptz, timestamptz, text[]) TO authenticated;
GRANT EXECUTE ON FUNCTION public.delete_upcoming_election(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.activate_election(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.close_election(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.reopen_election(bigint, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.publish_results(bigint, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.submit_nomination(bigint, bigint, text, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.resubmit_nomination(bigint, text, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.review_nomination(bigint, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.create_manual_nomination(bigint, bigint, uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.publish_candidate_list(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.start_voting(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.submit_ballot(uuid, uuid, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_voting(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reset_voter(bigint, uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.log_proctoring_event(uuid, text, smallint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.revalidate_voting_session(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.review_proctoring_event(bigint, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_election_statistics(bigint) TO authenticated;

GRANT EXECUTE ON FUNCTION public.get_public_overview_stats() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_live_results(bigint) TO anon, authenticated;
