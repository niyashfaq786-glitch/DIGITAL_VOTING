-- =====================================================================
-- Digital Vote - Phase 2: Secure Database Functions & Triggers
-- File: sql/003_database_functions.sql
--
-- Run AFTER sql/001_initial_schema.sql, sql/004_indexes_and_constraints.sql,
-- and sql/002_rls_policies.sql. Review and confirm before applying.
--
-- Security Principles:
--   - Every SECURITY DEFINER function sets a fixed safe search_path.
--   - Public/anon EXECUTE is revoked on all sensitive RPCs.
--   - Caller role, MFA assurance (aal2), email verification, active roster,
--     eligibility, election lifecycle, and voting session state are enforced
--     inside PostgreSQL transactions.
--   - Ballots remain strictly anonymous (no user/student/session/timestamp).
-- =====================================================================

-- =====================================================================
-- 1. Private Internal Helpers & Triggers
-- =====================================================================

CREATE OR REPLACE FUNCTION private.sanitize_audit_details(p_details jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE(p_details, '{}'::jsonb)
    - 'password'
    - 'temp_password'
    - 'temporary_password'
    - 'token'
    - 'access_token'
    - 'refresh_token'
    - 'secret'
    - 'choices'
    - 'ballot'
    - 'ballots'
    - 'candidate_id'
    - 'votedFor'
    - 'voted_for'
    - 'session_nonce';
$$;

CREATE OR REPLACE FUNCTION private.append_audit_log(
  p_actor_id uuid,
  p_actor_role text,
  p_action text,
  p_module text,
  p_related_record text DEFAULT NULL,
  p_details jsonb DEFAULT '{}'::jsonb,
  p_status text DEFAULT 'success'
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_at timestamptz := clock_timestamp();
  v_prev_hash text;
  v_clean_action text := left(btrim(coalesce(p_action, 'Unknown Action')), 200);
  v_clean_module text := left(btrim(coalesce(p_module, 'System')), 100);
  v_clean_record text := left(p_related_record, 120);
  v_clean_details jsonb := private.sanitize_audit_details(p_details);
  v_clean_status text := CASE WHEN p_status IN ('success', 'failure', 'blocked') THEN p_status ELSE 'success' END;
  v_clean_role text := CASE WHEN p_actor_role IN ('student', 'admin', 'system') THEN p_actor_role ELSE 'system' END;
  v_payload text;
  v_entry_hash text;
  v_log_id bigint;
BEGIN
  -- Serialize audit-chain appends inside transaction to maintain linear prev_hash
  PERFORM pg_advisory_xact_lock(918273645);

  SELECT COALESCE(a.entry_hash, 'GENESIS')
  INTO v_prev_hash
  FROM public.audit_logs a
  ORDER BY a.id DESC
  LIMIT 1;

  v_prev_hash := COALESCE(v_prev_hash, 'GENESIS');

  v_payload := concat_ws(
    '|',
    v_prev_hash,
    to_char(v_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    COALESCE(p_actor_id::text, ''),
    v_clean_role,
    v_clean_action,
    v_clean_module,
    COALESCE(v_clean_record, ''),
    v_clean_details::text,
    v_clean_status
  );

  v_entry_hash := encode(digest(v_payload, 'sha256'), 'hex');

  INSERT INTO public.audit_logs (
    at, actor_id, actor_role, action, module, related_record, details, status, prev_hash, entry_hash
  )
  VALUES (
    v_at, p_actor_id, v_clean_role, v_clean_action, v_clean_module,
    v_clean_record, v_clean_details, v_clean_status, v_prev_hash, v_entry_hash
  )
  RETURNING id INTO v_log_id;

  RETURN v_log_id;
END;
$$;

CREATE OR REPLACE FUNCTION private.check_rate_limit(
  p_scope text,
  p_subject_key text,
  p_max_attempts integer,
  p_window_seconds integer,
  p_lockout_seconds integer DEFAULT 60
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = private, pg_temp
AS $$
DECLARE
  v_rl private.rate_limits%ROWTYPE;
  v_now timestamptz := now();
BEGIN
  INSERT INTO private.rate_limits (scope, subject_key, window_started_at, attempt_count, locked_until)
  VALUES (p_scope, p_subject_key, v_now, 0, NULL)
  ON CONFLICT (scope, subject_key) DO NOTHING;

  SELECT * INTO v_rl
  FROM private.rate_limits
  WHERE scope = p_scope AND subject_key = p_subject_key
  FOR UPDATE;

  IF v_rl.locked_until IS NOT NULL AND v_rl.locked_until > v_now THEN
    RAISE EXCEPTION 'Too many attempts. Please wait until % before trying again.',
      to_char(v_rl.locked_until AT TIME ZONE 'UTC', 'HH24:MI:SS "UTC"');
  END IF;

  IF v_rl.window_started_at + make_interval(secs => p_window_seconds) <= v_now THEN
    UPDATE private.rate_limits
    SET window_started_at = v_now, attempt_count = 1, locked_until = NULL
    WHERE scope = p_scope AND subject_key = p_subject_key;
  ELSIF v_rl.attempt_count + 1 > p_max_attempts THEN
    UPDATE private.rate_limits
    SET attempt_count = v_rl.attempt_count + 1,
        locked_until = v_now + make_interval(secs => p_lockout_seconds)
    WHERE scope = p_scope AND subject_key = p_subject_key;
    RAISE EXCEPTION 'Rate limit exceeded for this operation. Please wait % seconds.', p_lockout_seconds;
  ELSE
    UPDATE private.rate_limits
    SET attempt_count = v_rl.attempt_count + 1
    WHERE scope = p_scope AND subject_key = p_subject_key;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION private.consume_two_person_approval(
  p_approval_request_id bigint,
  p_action_type text,
  p_target_table text,
  p_target_id text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_req public.approval_requests%ROWTYPE;
BEGIN
  IF p_approval_request_id IS NULL THEN
    RAISE EXCEPTION 'Two-person approval is required for this action.';
  END IF;

  SELECT * INTO v_req
  FROM public.approval_requests
  WHERE id = p_approval_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approval request not found.';
  END IF;

  IF v_req.status <> 'approved' OR v_req.expires_at <= now() THEN
    RAISE EXCEPTION 'Approval request is not approved or has expired.';
  END IF;

  IF v_req.action_type <> p_action_type
     OR v_req.target_table <> p_target_table
     OR v_req.target_id <> p_target_id THEN
    RAISE EXCEPTION 'Approval request does not match the target operation.';
  END IF;

  IF v_req.approved_by IS NULL OR v_req.approved_by = v_req.requested_by THEN
    RAISE EXCEPTION 'A second distinct administrator must approve this request.';
  END IF;

  UPDATE public.approval_requests
  SET status = 'executed'
  WHERE id = p_approval_request_id;

  RETURN v_req.approved_by;
END;
$$;

-- =====================================================================
-- 2. Integrity & Immutability Triggers
-- =====================================================================

CREATE OR REPLACE FUNCTION private.guard_profile_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_is_super boolean := (current_user IN ('postgres', 'service_role', 'supabase_admin')) OR private.is_super_admin();
  v_is_admin boolean := (current_user IN ('postgres', 'service_role', 'supabase_admin')) OR private.is_admin();
  v_active_super_count integer;
BEGIN
  IF NOT v_is_super THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.role IS DISTINCT FROM OLD.role
       OR NEW.admin_tier IS DISTINCT FROM OLD.admin_tier
       OR NEW.student_id IS DISTINCT FROM OLD.student_id
       OR NEW.email IS DISTINCT FROM OLD.email
       OR NEW.is_enabled IS DISTINCT FROM OLD.is_enabled
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'You are not allowed to modify protected profile fields.';
    END IF;

    IF NOT v_is_admin AND NEW.full_name IS DISTINCT FROM OLD.full_name THEN
      RAISE EXCEPTION 'Students cannot modify official identity details. Contact an administrator.';
    END IF;
  END IF;

  -- Prevent disabling or demoting the last active super_admin
  IF OLD.role = 'admin' AND OLD.admin_tier = 'super_admin' AND OLD.is_enabled = true THEN
    IF NEW.role <> 'admin' OR NEW.admin_tier <> 'super_admin' OR NEW.is_enabled = false THEN
      SELECT count(*) INTO v_active_super_count
      FROM public.profiles
      WHERE role = 'admin' AND admin_tier = 'super_admin' AND is_enabled = true AND id <> OLD.id;

      IF v_active_super_count = 0 THEN
        RAISE EXCEPTION 'Cannot disable or demote the last active super administrator.';
      END IF;
    END IF;
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_profile_update ON public.profiles;
CREATE TRIGGER trg_guard_profile_update
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_profile_update();

CREATE OR REPLACE FUNCTION private.prevent_audit_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Audit logs are append-only and cannot be modified or deleted.';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_audit_log_mutation ON public.audit_logs;
CREATE TRIGGER trg_prevent_audit_log_mutation
  BEFORE UPDATE OR DELETE ON public.audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_audit_log_mutation();

CREATE OR REPLACE FUNCTION private.prevent_nomination_history_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Nomination history is append-only and cannot be modified or deleted.';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_nomination_history_mutation ON public.nomination_history;
CREATE TRIGGER trg_prevent_nomination_history_mutation
  BEFORE UPDATE OR DELETE ON public.nomination_history
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_nomination_history_mutation();

CREATE OR REPLACE FUNCTION private.guard_election_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_allow_rpc boolean := (current_setting('dv.allow_lifecycle_rpc', true) = 'on')
    OR (current_user IN ('postgres', 'supabase_admin'));
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'upcoming' THEN
      RAISE EXCEPTION 'Only upcoming elections can be deleted.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.ballots WHERE election_id = OLD.id) THEN
      RAISE EXCEPTION 'Cannot delete an election with recorded ballots.';
    END IF;
    IF EXISTS (SELECT 1 FROM public.nominations WHERE election_id = OLD.id) THEN
      RAISE EXCEPTION 'Cannot delete an election that already has submitted nominations.';
    END IF;
    RETURN OLD;
  END IF;

  IF NOT v_allow_rpc THEN
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'Election lifecycle transitions must use the approved database functions.';
    END IF;
    IF OLD.status <> 'upcoming' THEN
      RAISE EXCEPTION 'Elections cannot be edited directly after activation.';
    END IF;
  END IF;

  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_election_mutation ON public.elections;
CREATE TRIGGER trg_guard_election_mutation
  BEFORE UPDATE OR DELETE ON public.elections
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_election_mutation();

CREATE OR REPLACE FUNCTION private.guard_position_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_el_id bigint := COALESCE(NEW.election_id, OLD.election_id);
  v_status text;
BEGIN
  SELECT status INTO v_status FROM public.elections WHERE id = v_el_id;
  IF v_status IS DISTINCT FROM 'upcoming' AND current_user NOT IN ('postgres', 'supabase_admin') THEN
    RAISE EXCEPTION 'Positions can only be modified while the election is upcoming.';
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    IF EXISTS (SELECT 1 FROM public.nominations WHERE position_id = OLD.id) THEN
      IF TG_OP = 'DELETE' OR NEW.election_id IS DISTINCT FROM OLD.election_id THEN
        RAISE EXCEPTION 'Cannot remove or move a position that already has nominations.';
      END IF;
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_position_mutation ON public.positions;
CREATE TRIGGER trg_guard_position_mutation
  BEFORE INSERT OR UPDATE OR DELETE ON public.positions
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_position_mutation();

CREATE OR REPLACE FUNCTION private.guard_student_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.student_id := btrim(NEW.student_id);
  NEW.full_name := btrim(NEW.full_name);
  NEW.email := lower(btrim(NEW.email));
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_student_mutation ON public.students;
CREATE TRIGGER trg_guard_student_mutation
  BEFORE INSERT OR UPDATE ON public.students
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_student_mutation();

-- Revoke direct execution of internal private triggers/helpers from non-definer roles
REVOKE ALL ON FUNCTION private.sanitize_audit_details(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.append_audit_log(uuid, text, text, text, text, jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.check_rate_limit(text, text, integer, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.consume_two_person_approval(bigint, text, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.guard_profile_update() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.prevent_audit_log_mutation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.prevent_nomination_history_mutation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.guard_election_mutation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.guard_position_mutation() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.guard_student_mutation() FROM PUBLIC, anon, authenticated;

-- =====================================================================
-- 3. Election Lifecycle & Eligibility RPCs
-- =====================================================================

CREATE OR REPLACE FUNCTION public.admin_create_election(
  p_title text,
  p_description text DEFAULT '',
  p_election_type text DEFAULT 'General',
  p_start_at timestamptz DEFAULT NULL,
  p_end_at timestamptz DEFAULT NULL,
  p_nomination_start_at timestamptz DEFAULT NULL,
  p_nomination_end_at timestamptz DEFAULT NULL,
  p_positions jsonb DEFAULT '[]'::jsonb,
  p_allow_multi_position boolean DEFAULT false,
  p_require_two_person boolean DEFAULT false
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_election_id bigint;
  v_pos jsonb;
  v_idx integer := 0;
  v_pos_title text;
  v_pos_desc text;
BEGIN
  IF NOT private.is_election_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  IF btrim(COALESCE(p_title, '')) = '' OR p_start_at IS NULL OR p_end_at IS NULL THEN
    RAISE EXCEPTION 'Election title, start time, and end time are required.';
  END IF;

  IF p_end_at <= p_start_at THEN
    RAISE EXCEPTION 'Election end time must be after start time.';
  END IF;

  IF p_positions IS NULL OR jsonb_typeof(p_positions) <> 'array' OR jsonb_array_length(p_positions) < 1 THEN
    RAISE EXCEPTION 'At least one position is required.';
  END IF;

  INSERT INTO public.elections (
    title, description, election_type, start_at, end_at,
    nomination_start_at, nomination_end_at, status,
    allow_multi_position_nomination, require_two_person_approval, created_by
  )
  VALUES (
    btrim(p_title), COALESCE(p_description, ''), COALESCE(NULLIF(btrim(p_election_type), ''), 'General'),
    p_start_at, p_end_at, p_nomination_start_at, p_nomination_end_at, 'upcoming',
    COALESCE(p_allow_multi_position, false), COALESCE(p_require_two_person, false), v_admin_id
  )
  RETURNING id INTO v_election_id;

  FOR v_pos IN SELECT * FROM jsonb_array_elements(p_positions)
  LOOP
    v_idx := v_idx + 1;
    IF jsonb_typeof(v_pos) = 'string' THEN
      v_pos_title := btrim(v_pos #>> '{}');
      v_pos_desc := '';
    ELSE
      v_pos_title := btrim(COALESCE(v_pos ->> 'title', ''));
      v_pos_desc := COALESCE(v_pos ->> 'description', '');
    END IF;

    IF v_pos_title = '' THEN
      RAISE EXCEPTION 'Position title cannot be empty.';
    END IF;

    INSERT INTO public.positions (election_id, title, description, sort_order)
    VALUES (v_election_id, v_pos_title, v_pos_desc, v_idx);
  END LOOP;

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Created Election: ' || btrim(p_title), 'Elections',
    'election:' || v_election_id, jsonb_build_object('position_count', v_idx), 'success'
  );

  RETURN v_election_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_sync_eligibility_from_rules(p_election_id bigint)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_el public.elections%ROWTYPE;
  v_inserted integer := 0;
BEGIN
  IF NOT private.is_election_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.eligibility_rules WHERE election_id = p_election_id) THEN
    RAISE EXCEPTION 'No eligibility rules defined for this election.';
  END IF;

  INSERT INTO public.election_eligibility (election_id, student_id, source, granted_by)
  SELECT DISTINCT p_election_id, s.student_id, 'rule_sync', v_admin_id
  FROM public.students s
  JOIN public.eligibility_rules r ON r.election_id = p_election_id
  WHERE s.active = true
    AND (r.department IS NULL OR r.department = '' OR lower(s.department) = lower(r.department))
    AND (r.programme IS NULL OR r.programme = '' OR lower(s.programme) = lower(r.programme))
    AND (r.academic_year IS NULL OR r.academic_year = '' OR lower(s.year) = lower(r.academic_year))
    AND (r.semester IS NULL OR r.semester = '' OR lower(s.semester) = lower(r.semester))
  ON CONFLICT (election_id, student_id) DO NOTHING;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Synced Eligibility From Rules', 'Elections',
    'election:' || p_election_id, jsonb_build_object('added_count', v_inserted), 'success'
  );

  RETURN v_inserted;
END;
$$;

CREATE OR REPLACE FUNCTION public.activate_election(p_election_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_el public.elections%ROWTYPE;
BEGIN
  IF NOT private.is_election_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_el.status <> 'upcoming' THEN
    RAISE EXCEPTION 'Only upcoming elections can be activated.';
  END IF;

  IF v_el.end_at <= now() THEN
    RAISE EXCEPTION 'Cannot activate an election whose end time has already passed.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.positions WHERE election_id = p_election_id) THEN
    RAISE EXCEPTION 'Add at least one position before activating.';
  END IF;

  IF v_el.candidates_published_at IS NULL THEN
    RAISE EXCEPTION 'Publish the approved candidate list before activating the election.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.positions p
    WHERE p.election_id = p_election_id
      AND NOT EXISTS (
        SELECT 1 FROM public.candidates c
        WHERE c.position_id = p.id
          AND c.publication_status = 'published'
      )
  ) THEN
    RAISE EXCEPTION 'Every position must have at least one published candidate before activating.';
  END IF;

  PERFORM set_config('dv.allow_lifecycle_rpc', 'on', true);

  UPDATE public.elections
  SET status = 'active',
      activated_at = now(),
      activated_by = v_admin_id
  WHERE id = p_election_id;

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Activated Election: ' || v_el.title, 'Elections',
    'election:' || p_election_id, '{}'::jsonb, 'success'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.close_election(p_election_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_el public.elections%ROWTYPE;
  v_expired_count integer := 0;
BEGIN
  IF NOT private.is_election_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_el.status <> 'active' THEN
    RAISE EXCEPTION 'Only active elections can be closed.';
  END IF;

  PERFORM set_config('dv.allow_lifecycle_rpc', 'on', true);

  UPDATE public.elections
  SET status = 'closed',
      closed_at = now(),
      closed_by = v_admin_id
  WHERE id = p_election_id;

  -- Close any lingering unsubmitted voting sessions atomically
  UPDATE public.voting_sessions
  SET status = 'expired',
      ended_at = now(),
      updated_at = now()
  WHERE election_id = p_election_id
    AND status IN ('active', 'paused');

  GET DIAGNOSTICS v_expired_count = ROW_COUNT;

  UPDATE public.voter_status
  SET state = 'cancelled',
      cancel_reason = 'Election closed before ballot submission.',
      updated_at = now()
  WHERE election_id = p_election_id
    AND state IN ('voting', 'paused');

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Closed Election: ' || v_el.title, 'Elections',
    'election:' || p_election_id, jsonb_build_object('expired_sessions', v_expired_count), 'success'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.reopen_election(
  p_election_id bigint,
  p_new_end_at timestamptz,
  p_reason text,
  p_approval_request_id bigint DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_el public.elections%ROWTYPE;
  v_clean_reason text := left(btrim(COALESCE(p_reason, '')), 500);
  v_approver uuid := NULL;
BEGIN
  IF NOT private.is_super_admin() THEN
    RAISE EXCEPTION 'Super administrator access is required to reopen a closed election.';
  END IF;

  IF length(v_clean_reason) < 10 THEN
    RAISE EXCEPTION 'A detailed reason (minimum 10 characters) is required to reopen an election.';
  END IF;

  IF p_new_end_at IS NULL OR p_new_end_at <= now() THEN
    RAISE EXCEPTION 'New end time must be in the future.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_el.status <> 'closed' THEN
    RAISE EXCEPTION 'Only closed elections may be reopened.';
  END IF;

  IF v_el.require_two_person_approval THEN
    v_approver := private.consume_two_person_approval(
      p_approval_request_id, 'reopen_election', 'elections', p_election_id::text
    );
  END IF;

  PERFORM set_config('dv.allow_lifecycle_rpc', 'on', true);

  UPDATE public.elections
  SET status = 'active',
      end_at = p_new_end_at,
      reopened_at = now(),
      reopened_by = v_admin_id,
      reopen_reason = v_clean_reason
  WHERE id = p_election_id;

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Reopened Election: ' || v_el.title, 'Elections',
    'election:' || p_election_id,
    jsonb_build_object('reason', v_clean_reason, 'new_end_at', p_new_end_at, 'second_approver_id', v_approver),
    'success'
  );
END;
$$;

-- =====================================================================
-- 4. Nomination Management RPCs (Standard path to Candidates)
-- =====================================================================

CREATE OR REPLACE FUNCTION public.submit_nomination(
  p_election_id bigint,
  p_position_id bigint,
  p_manifesto text,
  p_documents jsonb DEFAULT '[]'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_student_id text;
  v_el public.elections%ROWTYPE;
  v_np public.nomination_periods%ROWTYPE;
  v_opens_at timestamptz;
  v_closes_at timestamptz;
  v_clean_manifesto text := btrim(COALESCE(p_manifesto, ''));
  v_nom_id bigint;
  v_doc jsonb;
  v_path text;
  v_expected_prefix text;
  v_mime text;
  v_size integer;
  v_fname text;
BEGIN
  IF NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Only verified, active students may submit nominations.';
  END IF;

  v_student_id := private.current_student_id();
  PERFORM private.check_rate_limit('submit_nomination', v_uid::text, 10, 3600, 300);

  IF length(v_clean_manifesto) < 10 OR length(v_clean_manifesto) > 4000 THEN
    RAISE EXCEPTION 'Manifesto must be between 10 and 4000 characters.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_el.status <> 'upcoming' THEN
    RAISE EXCEPTION 'Nominations are only accepted while the election is upcoming.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.positions
    WHERE id = p_position_id AND election_id = p_election_id
  ) THEN
    RAISE EXCEPTION 'Selected position does not belong to this election.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.election_eligibility
    WHERE election_id = p_election_id AND student_id = v_student_id
  ) THEN
    RAISE EXCEPTION 'You are not eligible to nominate in this election.';
  END IF;

  SELECT * INTO v_np FROM public.nomination_periods WHERE position_id = p_position_id;
  v_opens_at := COALESCE(v_np.opens_at, v_el.nomination_start_at);
  v_closes_at := COALESCE(v_np.closes_at, v_el.nomination_end_at);

  IF v_opens_at IS NULL OR v_closes_at IS NULL OR now() < v_opens_at OR now() > v_closes_at THEN
    RAISE EXCEPTION 'Nominations are not currently open for this position.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.nominations
    WHERE election_id = p_election_id AND position_id = p_position_id AND student_id = v_student_id
  ) THEN
    RAISE EXCEPTION 'You have already submitted a nomination for this position.';
  END IF;

  IF NOT v_el.allow_multi_position_nomination AND EXISTS (
    SELECT 1 FROM public.nominations
    WHERE election_id = p_election_id
      AND student_id = v_student_id
      AND status IN ('pending', 'approved', 'correction_required')
  ) THEN
    RAISE EXCEPTION 'This election allows nomination for only one position per student.';
  END IF;

  INSERT INTO public.nominations (
    election_id, position_id, student_id, nominated_by_user_id, manifesto, status
  )
  VALUES (
    p_election_id, p_position_id, v_student_id, v_uid, v_clean_manifesto, 'pending'
  )
  RETURNING id INTO v_nom_id;

  IF p_documents IS NOT NULL AND jsonb_typeof(p_documents) = 'array' THEN
    IF jsonb_array_length(p_documents) > 5 THEN
      RAISE EXCEPTION 'A maximum of 5 supporting documents is allowed per nomination.';
    END IF;

    v_expected_prefix := p_election_id::text || '/' || v_uid::text || '/';

    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_documents)
    LOOP
      v_path := btrim(COALESCE(v_doc ->> 'storage_path', ''));
      v_fname := left(btrim(COALESCE(v_doc ->> 'file_name', 'document')), 180);
      v_mime := lower(btrim(COALESCE(v_doc ->> 'mime_type', '')));
      v_size := COALESCE((v_doc ->> 'file_size_bytes')::integer, 0);

      IF left(v_path, length(v_expected_prefix)) <> v_expected_prefix OR strpos(v_path, '..') > 0 THEN
        RAISE EXCEPTION 'Invalid document storage path.';
      END IF;

      INSERT INTO public.nomination_documents (
        nomination_id, file_name, storage_path, mime_type, file_size_bytes, sha256_hex, uploaded_by
      )
      VALUES (
        v_nom_id, v_fname, v_path, v_mime, v_size, NULLIF(btrim(COALESCE(v_doc ->> 'sha256_hex', '')), ''), v_uid
      );
    END LOOP;
  END IF;

  INSERT INTO public.nomination_history (nomination_id, actor_id, actor_role, previous_status, new_status, reason)
  VALUES (v_nom_id, v_uid, 'student', NULL, 'pending', 'Nomination submitted');

  PERFORM private.append_audit_log(
    v_uid, 'student', 'Submitted Nomination', 'Nominations',
    'nomination:' || v_nom_id, jsonb_build_object('election_id', p_election_id, 'position_id', p_position_id), 'success'
  );

  RETURN jsonb_build_object('nomination_id', v_nom_id, 'status', 'pending');
END;
$$;

CREATE OR REPLACE FUNCTION public.resubmit_nomination(
  p_nomination_id bigint,
  p_manifesto text,
  p_documents jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_student_id text;
  v_nom public.nominations%ROWTYPE;
  v_el public.elections%ROWTYPE;
  v_clean_manifesto text := btrim(COALESCE(p_manifesto, ''));
  v_doc jsonb;
  v_path text;
  v_expected_prefix text;
BEGIN
  IF NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Only verified, active students may update nominations.';
  END IF;

  v_student_id := private.current_student_id();

  IF length(v_clean_manifesto) < 10 OR length(v_clean_manifesto) > 4000 THEN
    RAISE EXCEPTION 'Manifesto must be between 10 and 4000 characters.';
  END IF;

  SELECT * INTO v_nom FROM public.nominations WHERE id = p_nomination_id FOR UPDATE;
  IF NOT FOUND OR v_nom.student_id <> v_student_id THEN
    RAISE EXCEPTION 'Nomination not found.';
  END IF;

  IF v_nom.status <> 'correction_required' THEN
    RAISE EXCEPTION 'Only nominations marked for correction may be resubmitted.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = v_nom.election_id;
  IF v_el.status <> 'upcoming' OR v_el.candidates_published_at IS NOT NULL THEN
    RAISE EXCEPTION 'Nomination corrections are closed for this election.';
  END IF;

  UPDATE public.nominations
  SET manifesto = v_clean_manifesto,
      status = 'pending',
      updated_at = now()
  WHERE id = p_nomination_id;

  IF p_documents IS NOT NULL AND jsonb_typeof(p_documents) = 'array' THEN
    IF jsonb_array_length(p_documents) > 5 THEN
      RAISE EXCEPTION 'A maximum of 5 supporting documents is allowed per nomination.';
    END IF;
    DELETE FROM public.nomination_documents WHERE nomination_id = p_nomination_id;

    v_expected_prefix := v_nom.election_id::text || '/' || v_uid::text || '/';
    FOR v_doc IN SELECT * FROM jsonb_array_elements(p_documents)
    LOOP
      v_path := btrim(COALESCE(v_doc ->> 'storage_path', ''));
      IF left(v_path, length(v_expected_prefix)) <> v_expected_prefix OR strpos(v_path, '..') > 0 THEN
        RAISE EXCEPTION 'Invalid document storage path.';
      END IF;
      INSERT INTO public.nomination_documents (
        nomination_id, file_name, storage_path, mime_type, file_size_bytes, sha256_hex, uploaded_by
      )
      VALUES (
        p_nomination_id,
        left(btrim(COALESCE(v_doc ->> 'file_name', 'document')), 180),
        v_path,
        lower(btrim(COALESCE(v_doc ->> 'mime_type', ''))),
        COALESCE((v_doc ->> 'file_size_bytes')::integer, 0),
        NULLIF(btrim(COALESCE(v_doc ->> 'sha256_hex', '')), ''),
        v_uid
      );
    END LOOP;
  END IF;

  INSERT INTO public.nomination_history (nomination_id, actor_id, actor_role, previous_status, new_status, reason)
  VALUES (p_nomination_id, v_uid, 'student', 'correction_required', 'pending', 'Resubmitted after correction request');

  PERFORM private.append_audit_log(
    v_uid, 'student', 'Resubmitted Nomination', 'Nominations', 'nomination:' || p_nomination_id, '{}'::jsonb, 'success'
  );

  RETURN jsonb_build_object('nomination_id', p_nomination_id, 'status', 'pending');
END;
$$;

CREATE OR REPLACE FUNCTION public.withdraw_nomination(
  p_nomination_id bigint,
  p_reason text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_student_id text;
  v_nom public.nominations%ROWTYPE;
  v_el public.elections%ROWTYPE;
  v_prev text;
BEGIN
  IF NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Only verified, active students may withdraw nominations.';
  END IF;

  v_student_id := private.current_student_id();

  SELECT * INTO v_nom FROM public.nominations WHERE id = p_nomination_id FOR UPDATE;
  IF NOT FOUND OR v_nom.student_id <> v_student_id THEN
    RAISE EXCEPTION 'Nomination not found.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = v_nom.election_id;
  IF v_el.status <> 'upcoming' OR v_el.candidates_published_at IS NOT NULL THEN
    RAISE EXCEPTION 'Nominations cannot be withdrawn after candidate publication.';
  END IF;

  IF v_nom.status NOT IN ('pending', 'correction_required', 'approved') THEN
    RAISE EXCEPTION 'Nomination cannot be withdrawn in its current status.';
  END IF;

  v_prev := v_nom.status;

  IF v_prev = 'approved' THEN
    DELETE FROM public.candidates WHERE nomination_id = p_nomination_id;
  END IF;

  UPDATE public.nominations
  SET status = 'withdrawn',
      review_reason = COALESCE(NULLIF(btrim(p_reason), ''), review_reason),
      updated_at = now()
  WHERE id = p_nomination_id;

  INSERT INTO public.nomination_history (nomination_id, actor_id, actor_role, previous_status, new_status, reason)
  VALUES (p_nomination_id, v_uid, 'student', v_prev, 'withdrawn', COALESCE(NULLIF(btrim(p_reason), ''), 'Withdrawn by student'));

  PERFORM private.append_audit_log(
    v_uid, 'student', 'Withdrew Nomination', 'Nominations', 'nomination:' || p_nomination_id, '{}'::jsonb, 'success'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.review_nomination(
  p_nomination_id bigint,
  p_decision text,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_nom public.nominations%ROWTYPE;
  v_el public.elections%ROWTYPE;
  v_stu public.students%ROWTYPE;
  v_clean_reason text := left(btrim(COALESCE(p_reason, '')), 500);
  v_dept_label text;
  v_cand_id bigint := NULL;
BEGIN
  IF NOT private.is_election_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  IF p_decision NOT IN ('approved', 'rejected', 'correction_required') THEN
    RAISE EXCEPTION 'Invalid nomination decision.';
  END IF;

  IF p_decision IN ('rejected', 'correction_required') AND length(v_clean_reason) < 3 THEN
    RAISE EXCEPTION 'A reason (at least 3 characters) is required when rejecting or requesting corrections.';
  END IF;

  SELECT * INTO v_nom FROM public.nominations WHERE id = p_nomination_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Nomination not found.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = v_nom.election_id;
  IF v_el.status <> 'upcoming' THEN
    RAISE EXCEPTION 'Nominations can only be reviewed while the election is upcoming.';
  END IF;

  IF v_el.candidates_published_at IS NOT NULL THEN
    RAISE EXCEPTION 'Final candidate list has already been published.';
  END IF;

  IF v_nom.status = 'withdrawn' THEN
    RAISE EXCEPTION 'Withdrawn nominations cannot be reviewed.';
  END IF;

  SELECT * INTO v_stu FROM public.students WHERE student_id = v_nom.student_id;
  IF NOT FOUND OR v_stu.active <> true THEN
    RAISE EXCEPTION 'Student record is inactive or missing.';
  END IF;

  UPDATE public.nominations
  SET status = p_decision,
      reviewed_by = v_admin_id,
      reviewed_at = now(),
      review_reason = NULLIF(v_clean_reason, ''),
      updated_at = now()
  WHERE id = p_nomination_id;

  IF p_decision = 'approved' THEN
    v_dept_label := CASE
      WHEN COALESCE(v_stu.programme, '') <> '' THEN v_stu.department || ' — ' || v_stu.programme
      ELSE v_stu.department
    END;

    INSERT INTO public.candidates (
      election_id, position_id, nomination_id, student_id, full_name,
      department_or_class, academic_year, description, is_manual_exception, publication_status
    )
    VALUES (
      v_nom.election_id, v_nom.position_id, v_nom.id, v_nom.student_id, v_stu.full_name,
      v_dept_label, v_stu.year, v_nom.manifesto, v_nom.is_manual_exception, 'unpublished'
    )
    ON CONFLICT (nomination_id) DO UPDATE
      SET full_name = EXCLUDED.full_name,
          department_or_class = EXCLUDED.department_or_class,
          academic_year = EXCLUDED.academic_year,
          description = EXCLUDED.description
    RETURNING id INTO v_cand_id;
  ELSE
    DELETE FROM public.candidates WHERE nomination_id = p_nomination_id;
  END IF;

  INSERT INTO public.nomination_history (nomination_id, actor_id, actor_role, previous_status, new_status, reason)
  VALUES (p_nomination_id, v_admin_id, 'admin', v_nom.status, p_decision, NULLIF(v_clean_reason, ''));

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Nomination ' || initcap(replace(p_decision, '_', ' ')), 'Nominations',
    'nomination:' || p_nomination_id,
    jsonb_build_object('student_id', v_nom.student_id, 'decision', p_decision, 'candidate_id', v_cand_id),
    'success'
  );

  RETURN jsonb_build_object('nomination_id', p_nomination_id, 'status', p_decision, 'candidate_id', v_cand_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.publish_candidates(p_election_id bigint)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_el public.elections%ROWTYPE;
  v_pub_count integer := 0;
BEGIN
  IF NOT private.is_election_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_el.status <> 'upcoming' THEN
    RAISE EXCEPTION 'Candidate list can only be published while election is upcoming.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.positions WHERE election_id = p_election_id) THEN
    RAISE EXCEPTION 'Election has no positions.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.positions p
    WHERE p.election_id = p_election_id
      AND NOT EXISTS (SELECT 1 FROM public.candidates c WHERE c.position_id = p.id)
  ) THEN
    RAISE EXCEPTION 'Every position must have at least one approved candidate before publishing.';
  END IF;

  PERFORM set_config('dv.allow_lifecycle_rpc', 'on', true);

  UPDATE public.candidates
  SET publication_status = 'published',
      published_at = now()
  WHERE election_id = p_election_id;

  GET DIAGNOSTICS v_pub_count = ROW_COUNT;

  UPDATE public.elections
  SET candidates_published_at = now(),
      candidates_published_by = v_admin_id
  WHERE id = p_election_id;

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Published Candidate List: ' || v_el.title, 'Nominations',
    'election:' || p_election_id, jsonb_build_object('candidate_count', v_pub_count), 'success'
  );

  RETURN v_pub_count;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_manual_nomination(
  p_election_id bigint,
  p_position_id bigint,
  p_student_id text,
  p_manifesto text,
  p_reason text,
  p_approval_request_id bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_el public.elections%ROWTYPE;
  v_stu public.students%ROWTYPE;
  v_clean_reason text := left(btrim(COALESCE(p_reason, '')), 500);
  v_nom_id bigint;
  v_cand_id bigint;
  v_approver uuid := NULL;
  v_dept_label text;
BEGIN
  IF NOT private.is_super_admin() THEN
    RAISE EXCEPTION 'Super administrator access is required for exceptional manual nominations.';
  END IF;

  IF length(v_clean_reason) < 10 THEN
    RAISE EXCEPTION 'A detailed reason (at least 10 characters) is required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND OR v_el.status <> 'upcoming' THEN
    RAISE EXCEPTION 'Election not found or no longer upcoming.';
  END IF;

  IF NOT v_el.allow_manual_nomination THEN
    RAISE EXCEPTION 'Exceptional manual nominations are disabled for this election.';
  END IF;

  IF v_el.require_two_person_approval THEN
    v_approver := private.consume_two_person_approval(
      p_approval_request_id, 'manual_nomination', 'elections', p_election_id::text
    );
  END IF;

  SELECT * INTO v_stu FROM public.students WHERE student_id = btrim(p_student_id);
  IF NOT FOUND OR v_stu.active <> true THEN
    RAISE EXCEPTION 'Active student not found.';
  END IF;

  INSERT INTO public.nominations (
    election_id, position_id, student_id, nominated_by_user_id, manifesto,
    status, is_manual_exception, manual_exception_reason, reviewed_by, reviewed_at, review_reason
  )
  VALUES (
    p_election_id, p_position_id, v_stu.student_id, v_admin_id, btrim(COALESCE(p_manifesto, '')),
    'approved', true, v_clean_reason, v_admin_id, now(), v_clean_reason
  )
  RETURNING id INTO v_nom_id;

  v_dept_label := CASE
    WHEN COALESCE(v_stu.programme, '') <> '' THEN v_stu.department || ' — ' || v_stu.programme
    ELSE v_stu.department
  END;

  INSERT INTO public.candidates (
    election_id, position_id, nomination_id, student_id, full_name,
    department_or_class, academic_year, description, is_manual_exception, publication_status
  )
  VALUES (
    p_election_id, p_position_id, v_nom_id, v_stu.student_id, v_stu.full_name,
    v_dept_label, v_stu.year, btrim(COALESCE(p_manifesto, '')), true, 'unpublished'
  )
  RETURNING id INTO v_cand_id;

  INSERT INTO public.nomination_history (nomination_id, actor_id, actor_role, previous_status, new_status, reason)
  VALUES (v_nom_id, v_admin_id, 'admin', NULL, 'approved', 'Manual exception: ' || v_clean_reason);

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Created Manual Nomination', 'Nominations',
    'nomination:' || v_nom_id,
    jsonb_build_object('student_id', v_stu.student_id, 'reason', v_clean_reason, 'second_approver_id', v_approver),
    'success'
  );

  RETURN jsonb_build_object('nomination_id', v_nom_id, 'candidate_id', v_cand_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_set_candidate_photo(
  p_candidate_id bigint,
  p_photo_url text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_cand public.candidates%ROWTYPE;
  v_el_status text;
  v_clean_url text := btrim(COALESCE(p_photo_url, ''));
BEGIN
  IF NOT private.is_election_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  IF v_clean_url <> '' AND v_clean_url !~ '^https://' THEN
    RAISE EXCEPTION 'Photo URL must use HTTPS.';
  END IF;

  SELECT * INTO v_cand FROM public.candidates WHERE id = p_candidate_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Candidate not found.';
  END IF;

  SELECT status INTO v_el_status FROM public.elections WHERE id = v_cand.election_id;
  IF v_el_status <> 'upcoming' THEN
    RAISE EXCEPTION 'Candidate photos can only be changed while the election is upcoming.';
  END IF;

  UPDATE public.candidates
  SET photo_url = NULLIF(v_clean_url, '')
  WHERE id = p_candidate_id;

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Updated Candidate Photo', 'Candidates', 'candidate:' || p_candidate_id, '{}'::jsonb, 'success'
  );
END;
$$;

-- =====================================================================
-- 5. Secure Online Voting & Voting-Only Proctoring RPCs
-- =====================================================================

CREATE OR REPLACE FUNCTION public.start_voting(
  p_election_id bigint,
  p_webcam_consent boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_student_id text;
  v_el public.elections%ROWTYPE;
  v_vs public.voter_status%ROWTYPE;
  v_sess public.voting_sessions%ROWTYPE;
  v_resumed boolean := false;
  v_new_nonce uuid := gen_random_uuid();
  v_expires_at timestamptz;
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Only verified, active student accounts may vote.';
  END IF;

  v_student_id := private.current_student_id();
  PERFORM private.check_rate_limit('start_voting', v_uid::text || ':' || p_election_id, 15, 300, 60);

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_el.status <> 'active' OR now() < v_el.start_at OR now() > v_el.end_at THEN
    RAISE EXCEPTION 'Voting is not currently open for this election.';
  END IF;

  IF v_el.candidates_published_at IS NULL THEN
    RAISE EXCEPTION 'Candidate list is not published for this election.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.election_eligibility
    WHERE election_id = p_election_id AND student_id = v_student_id
  ) THEN
    RAISE EXCEPTION 'You are not eligible to vote in this election.';
  END IF;

  INSERT INTO public.voter_status (election_id, user_id, state, updated_at)
  VALUES (p_election_id, v_uid, 'not_started', now())
  ON CONFLICT (election_id, user_id) DO NOTHING;

  SELECT * INTO v_vs
  FROM public.voter_status
  WHERE election_id = p_election_id AND user_id = v_uid
  FOR UPDATE;

  IF v_vs.state = 'voted' THEN
    RAISE EXCEPTION 'You have already voted in this election.';
  ELSIF v_vs.state = 'cancelled' THEN
    RAISE EXCEPTION 'Your voting session was cancelled. Contact an administrator.';
  ELSIF v_vs.state = 'suspended' THEN
    RAISE EXCEPTION 'Your voting session is suspended pending administrator review.';
  ELSIF v_vs.state = 'paused' THEN
    RAISE EXCEPTION 'Your voting session is paused. Please complete revalidation first.';
  END IF;

  v_expires_at := LEAST(now() + interval '20 minutes', v_el.end_at);

  -- Inspect existing open session (if any) under row lock
  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE election_id = p_election_id
    AND user_id = v_uid
    AND status IN ('active', 'paused', 'suspended')
  FOR UPDATE;

  IF FOUND THEN
    IF v_sess.status = 'suspended' THEN
      RAISE EXCEPTION 'Your voting session is suspended pending administrator review.';
    ELSIF v_sess.status = 'paused' THEN
      RAISE EXCEPTION 'Your voting session is paused. Complete session revalidation to continue.';
    ELSIF v_sess.expires_at <= now() THEN
      UPDATE public.voting_sessions
      SET status = 'expired', ended_at = now(), updated_at = now()
      WHERE id = v_sess.id;

      INSERT INTO public.proctoring_events (election_id, user_id, session_id, event_type, severity, action_taken)
      VALUES (p_election_id, v_uid, v_sess.id, 'session_expired', 'info', 'expired_and_reissued');

      v_sess.id := NULL;
    ELSE
      -- Active non-expired session re-entered: rotate nonce to enforce single active tab
      v_resumed := true;
      UPDATE public.voting_sessions
      SET session_nonce = v_new_nonce,
          expires_at = v_expires_at,
          updated_at = now()
      WHERE id = v_sess.id
      RETURNING * INTO v_sess;

      INSERT INTO public.proctoring_events (election_id, user_id, session_id, event_type, severity, action_taken, details)
      VALUES (p_election_id, v_uid, v_sess.id, 'multiple_active_sessions', 'level_1_warning', 'rotated_session_nonce', '{"source":"start_voting"}'::jsonb);
    END IF;
  END IF;

  IF v_sess.id IS NULL THEN
    INSERT INTO public.voting_sessions (
      election_id, user_id, session_nonce, status, webcam_consent,
      webcam_consent_at, expires_at
    )
    VALUES (
      p_election_id, v_uid, v_new_nonce, 'active', COALESCE(p_webcam_consent, false),
      CASE WHEN p_webcam_consent THEN now() ELSE NULL END, v_expires_at
    )
    RETURNING * INTO v_sess;

    INSERT INTO public.proctoring_events (election_id, user_id, session_id, event_type, severity, action_taken)
    VALUES (p_election_id, v_uid, v_sess.id, 'voting_started', 'info', 'started');
  END IF;

  UPDATE public.voter_status
  SET state = 'voting', updated_at = now()
  WHERE election_id = p_election_id AND user_id = v_uid;

  RETURN jsonb_build_object(
    'election_id', p_election_id,
    'session_id', v_sess.id,
    'session_nonce', v_sess.session_nonce,
    'expires_at', v_sess.expires_at,
    'state', 'voting',
    'warning_count', v_sess.warning_count,
    'pause_count', v_sess.pause_count,
    'resumed', v_resumed
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.submit_ballot(
  p_election_id bigint,
  p_choices jsonb,
  p_session_nonce uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_student_id text;
  v_el public.elections%ROWTYPE;
  v_vs public.voter_status%ROWTYPE;
  v_sess public.voting_sessions%ROWTYPE;
  v_expected_positions integer;
  v_choice_count integer;
  v_key text;
  v_val text;
  v_pos_id bigint;
  v_cand_id bigint;
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Only verified, active student accounts may submit a ballot.';
  END IF;

  v_student_id := private.current_student_id();
  PERFORM private.check_rate_limit('submit_ballot', v_uid::text || ':' || p_election_id, 10, 300, 120);

  IF p_choices IS NULL OR jsonb_typeof(p_choices) <> 'object' THEN
    RAISE EXCEPTION 'Invalid ballot format.';
  END IF;

  IF p_session_nonce IS NULL THEN
    RAISE EXCEPTION 'Missing voting session token.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND OR v_el.status <> 'active' OR now() < v_el.start_at OR now() > v_el.end_at THEN
    RAISE EXCEPTION 'Voting is closed or outside the election window.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.election_eligibility
    WHERE election_id = p_election_id AND student_id = v_student_id
  ) THEN
    RAISE EXCEPTION 'You are not eligible for this election.';
  END IF;

  -- Lock participation row atomically
  SELECT * INTO v_vs
  FROM public.voter_status
  WHERE election_id = p_election_id AND user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND OR v_vs.state <> 'voting' THEN
    RAISE EXCEPTION 'No active voting session found, or ballot already submitted.';
  END IF;

  -- Lock server-controlled voting session and validate nonce + expiry
  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE election_id = p_election_id
    AND user_id = v_uid
    AND status = 'active'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active voting session not found.';
  END IF;

  IF v_sess.expires_at <= now() THEN
    UPDATE public.voting_sessions
    SET status = 'expired', ended_at = now(), updated_at = now()
    WHERE id = v_sess.id;
    RAISE EXCEPTION 'Your voting session has expired. Please restart voting if the election is still open.';
  END IF;

  IF v_sess.session_nonce <> p_session_nonce THEN
    -- Note: raising an exception rolls back the transaction; caller/Edge layer logs replay attempts via log_proctoring_event.
    RAISE EXCEPTION 'Invalid or replayed voting session token.';
  END IF;

  SELECT count(*) INTO v_expected_positions
  FROM public.positions
  WHERE election_id = p_election_id;

  SELECT count(*) INTO v_choice_count
  FROM jsonb_object_keys(p_choices);

  IF v_expected_positions < 1 OR v_choice_count <> v_expected_positions THEN
    RAISE EXCEPTION 'Incomplete or invalid ballot: you must select one candidate for every position.';
  END IF;

  -- Validate every position & published candidate, inserting ballots in randomized order (NO user/session/timestamp)
  FOR v_key, v_val IN
    SELECT key, value FROM jsonb_each_text(p_choices) ORDER BY random()
  LOOP
    IF v_key !~ '^[0-9]+$' OR v_val !~ '^[0-9]+$' THEN
      RAISE EXCEPTION 'Invalid position or candidate identifier.';
    END IF;

    v_pos_id := v_key::bigint;
    v_cand_id := v_val::bigint;

    IF NOT EXISTS (
      SELECT 1 FROM public.candidates c
      WHERE c.id = v_cand_id
        AND c.election_id = p_election_id
        AND c.position_id = v_pos_id
        AND c.publication_status = 'published'
    ) THEN
      RAISE EXCEPTION 'Selected candidate does not belong to this published election position.';
    END IF;

    INSERT INTO public.ballots (election_id, position_id, candidate_id)
    VALUES (p_election_id, v_pos_id, v_cand_id);
  END LOOP;

  -- Close session and record participation separately from ballots
  UPDATE public.voting_sessions
  SET status = 'submitted',
      ended_at = now(),
      updated_at = now()
  WHERE id = v_sess.id;

  UPDATE public.voter_status
  SET state = 'voted', updated_at = now()
  WHERE election_id = p_election_id AND user_id = v_uid;

  INSERT INTO public.proctoring_events (election_id, user_id, session_id, event_type, severity, action_taken, review_status)
  VALUES (p_election_id, v_uid, v_sess.id, 'voting_submitted', 'info', 'completed', 'resolved');

  PERFORM private.append_audit_log(
    v_uid, 'student', 'Ballot Submitted', 'Voting', 'election:' || p_election_id, '{}'::jsonb, 'success'
  );

  RETURN jsonb_build_object(
    'success', true,
    'election_id', p_election_id,
    'submitted_at', now()
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.log_proctoring_event(
  p_election_id bigint,
  p_session_id uuid,
  p_event_type text,
  p_details jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_sess public.voting_sessions%ROWTYPE;
  v_vs_state text;
  v_cfg jsonb;
  v_warn_thr integer := 1;
  v_pause_thr integer := 2;
  v_susp_thr integer := 3;
  v_clean_type text := left(btrim(COALESCE(p_event_type, 'unknown')), 60);
  v_clean_details jsonb := private.sanitize_audit_details(p_details);
  v_recent_count integer;
  v_severity text := 'info';
  v_action text := 'logged';
  v_next_status text;
  v_retention_days integer := 30;
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Only verified, active student sessions may log proctoring events.';
  END IF;

  IF length(v_clean_details::text) > 1000 THEN
    RAISE EXCEPTION 'Proctoring details payload too large.';
  END IF;

  IF COALESCE(p_details, '{}'::jsonb) ?| ARRAY['choices', 'ballot', 'ballots', 'candidate_id', 'votedFor', 'password', 'secret'] THEN
    RAISE EXCEPTION 'Proctoring payload contains forbidden fields.';
  END IF;

  -- Verify active/paused voting session strictly (voting-only proctoring!)
  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE id = p_session_id
    AND election_id = p_election_id
    AND user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND OR v_sess.status NOT IN ('active', 'paused') OR v_sess.expires_at <= now() THEN
    RAISE EXCEPTION 'Proctoring is only active during an open voting session.';
  END IF;

  SELECT state INTO v_vs_state
  FROM public.voter_status
  WHERE election_id = p_election_id AND user_id = v_uid;

  IF v_vs_state = 'voted' THEN
    RAISE EXCEPTION 'Cannot modify or log against an already submitted ballot.';
  END IF;

  SELECT count(*) INTO v_recent_count
  FROM public.proctoring_events
  WHERE user_id = v_uid
    AND election_id = p_election_id
    AND at >= now() - interval '1 minute';

  IF v_recent_count >= 20 THEN
    RAISE EXCEPTION 'Proctoring event rate limit exceeded.';
  END IF;

  SELECT value INTO v_cfg FROM public.system_settings WHERE key = 'proctoring_config';
  IF v_cfg IS NOT NULL THEN
    v_warn_thr := GREATEST(1, COALESCE((v_cfg ->> 'warningThreshold')::integer, 1));
    v_pause_thr := GREATEST(v_warn_thr + 1, COALESCE((v_cfg ->> 'pauseThreshold')::integer, 2));
    v_susp_thr := GREATEST(v_pause_thr + 1, COALESCE((v_cfg ->> 'suspendThreshold')::integer, 3));
    v_retention_days := GREATEST(1, LEAST(365, COALESCE((v_cfg ->> 'retentionDays')::integer, 30)));
  END IF;

  v_next_status := v_sess.status;

  -- Graduated response: weak signals (devtools / webcam heuristics) NEVER auto-suspend or auto-revoke
  IF v_clean_type IN ('devtools_heuristic', 'webcam_face_absent', 'webcam_multi_face', 'webcam_audio_noise', 'webcam_denied', 'webcam_error') THEN
    v_severity := 'level_1_warning';
    v_action := 'weak_signal_noted';
  ELSIF v_clean_type IN ('tab_hidden', 'window_blur', 'page_departure_attempt', 'refresh_attempt', 'network_lost', 'navigation_attempt') THEN
    v_sess.warning_count := v_sess.warning_count + 1;
    IF v_sess.warning_count >= v_susp_thr THEN
      v_severity := 'level_3_suspend';
      v_action := 'suspended';
      v_next_status := 'suspended';
      UPDATE public.voting_sessions
      SET status = 'suspended',
          warning_count = v_sess.warning_count,
          suspension_reason = 'Repeated voting-window focus/navigation anomalies (' || v_clean_type || ')',
          updated_at = now()
      WHERE id = v_sess.id;
      UPDATE public.voter_status
      SET state = 'suspended', updated_at = now()
      WHERE election_id = p_election_id AND user_id = v_uid;
    ELSIF v_sess.warning_count >= v_pause_thr THEN
      v_severity := 'level_2_pause';
      v_action := 'paused';
      v_next_status := 'paused';
      v_sess.pause_count := v_sess.pause_count + 1;
      UPDATE public.voting_sessions
      SET status = 'paused',
          warning_count = v_sess.warning_count,
          pause_count = v_sess.pause_count,
          updated_at = now()
      WHERE id = v_sess.id;
      UPDATE public.voter_status
      SET state = 'paused', updated_at = now()
      WHERE election_id = p_election_id AND user_id = v_uid;
    ELSE
      v_severity := 'level_1_warning';
      v_action := 'warned';
      UPDATE public.voting_sessions
      SET warning_count = v_sess.warning_count,
          updated_at = now()
      WHERE id = v_sess.id;
    END IF;
  ELSIF v_clean_type IN ('replay_attempt', 'tampered_payload', 'concurrent_session_violation', 'session_hijack_suspected') THEN
    v_severity := 'level_3_suspend';
    v_action := 'suspended_security';
    v_next_status := 'suspended';
    UPDATE public.voting_sessions
    SET status = 'suspended',
        suspension_reason = 'Security anomaly detected (' || v_clean_type || ')',
        updated_at = now()
    WHERE id = v_sess.id;
    UPDATE public.voter_status
    SET state = 'suspended', updated_at = now()
    WHERE election_id = p_election_id AND user_id = v_uid;
  END IF;

  INSERT INTO public.proctoring_events (
    election_id, user_id, session_id, event_type, severity, action_taken, expires_at, details
  )
  VALUES (
    p_election_id, v_uid, v_sess.id, v_clean_type, v_severity, v_action,
    now() + make_interval(days => v_retention_days), v_clean_details
  );

  RETURN jsonb_build_object(
    'session_status', v_next_status,
    'severity', v_severity,
    'action_taken', v_action,
    'warning_count', v_sess.warning_count,
    'pause_count', v_sess.pause_count
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.resume_paused_voting_session(
  p_election_id bigint,
  p_session_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_el public.elections%ROWTYPE;
  v_sess public.voting_sessions%ROWTYPE;
  v_vs public.voter_status%ROWTYPE;
  v_new_nonce uuid := gen_random_uuid();
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Verified active student account required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND OR v_el.status <> 'active' OR now() < v_el.start_at OR now() > v_el.end_at THEN
    RAISE EXCEPTION 'Election is no longer open for voting.';
  END IF;

  SELECT * INTO v_vs
  FROM public.voter_status
  WHERE election_id = p_election_id AND user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND OR v_vs.state = 'voted' THEN
    RAISE EXCEPTION 'Ballot already submitted or session unavailable.';
  END IF;

  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE id = p_session_id AND election_id = p_election_id AND user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND OR v_sess.status <> 'paused' OR v_sess.expires_at <= now() THEN
    RAISE EXCEPTION 'Session is not paused or has expired.';
  END IF;

  UPDATE public.voting_sessions
  SET status = 'active',
      session_nonce = v_new_nonce,
      updated_at = now()
  WHERE id = v_sess.id;

  UPDATE public.voter_status
  SET state = 'voting', updated_at = now()
  WHERE election_id = p_election_id AND user_id = v_uid;

  INSERT INTO public.proctoring_events (election_id, user_id, session_id, event_type, severity, action_taken)
  VALUES (p_election_id, v_uid, v_sess.id, 'session_revalidated', 'info', 'resumed');

  RETURN jsonb_build_object(
    'session_id', v_sess.id,
    'session_nonce', v_new_nonce,
    'state', 'voting'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_voting(
  p_election_id bigint,
  p_reason text,
  p_session_id uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_vs public.voter_status%ROWTYPE;
  v_clean_reason text := left(btrim(COALESCE(p_reason, '')), 300);
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Verified active student authentication required.';
  END IF;

  IF length(v_clean_reason) < 3 THEN
    RAISE EXCEPTION 'A cancellation reason is required.';
  END IF;

  SELECT * INTO v_vs
  FROM public.voter_status
  WHERE election_id = p_election_id AND user_id = v_uid
  FOR UPDATE;

  IF FOUND AND v_vs.state = 'voted' THEN
    RAISE EXCEPTION 'Cannot cancel after an accepted vote has been submitted.';
  END IF;

  IF NOT FOUND THEN
    INSERT INTO public.voter_status (election_id, user_id, state, cancel_reason, updated_at)
    VALUES (p_election_id, v_uid, 'cancelled', v_clean_reason, now());
  ELSE
    UPDATE public.voter_status
    SET state = 'cancelled', cancel_reason = v_clean_reason, updated_at = now()
    WHERE election_id = p_election_id AND user_id = v_uid;
  END IF;

  UPDATE public.voting_sessions
  SET status = 'cancelled',
      ended_at = now(),
      updated_at = now()
  WHERE election_id = p_election_id
    AND user_id = v_uid
    AND (p_session_id IS NULL OR id = p_session_id)
    AND status IN ('active', 'paused', 'suspended');

  INSERT INTO public.proctoring_events (election_id, user_id, session_id, event_type, severity, action_taken, details)
  VALUES (p_election_id, v_uid, p_session_id, 'voting_cancelled', 'level_4_revoke', 'cancelled', jsonb_build_object('reason', v_clean_reason));

  PERFORM private.append_audit_log(
    v_uid, 'student', 'Voting Session Cancelled', 'Proctoring',
    'election:' || p_election_id, jsonb_build_object('reason', v_clean_reason), 'blocked'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.appeal_suspended_session(
  p_session_id uuid,
  p_appeal_note text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_sess public.voting_sessions%ROWTYPE;
  v_clean_note text := left(btrim(COALESCE(p_appeal_note, '')), 500);
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Verified student authentication required.';
  END IF;

  IF length(v_clean_note) < 5 THEN
    RAISE EXCEPTION 'Appeal explanation must be at least 5 characters.';
  END IF;

  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE id = p_session_id AND user_id = v_uid;

  IF NOT FOUND OR v_sess.status NOT IN ('suspended', 'cancelled', 'revoked') THEN
    RAISE EXCEPTION 'Only suspended or cancelled sessions can be appealed.';
  END IF;

  UPDATE public.proctoring_events
  SET review_status = 'appealed',
      resolution_notes = v_clean_note
  WHERE session_id = p_session_id
    AND user_id = v_uid
    AND review_status = 'open';

  INSERT INTO public.proctoring_events (election_id, user_id, session_id, event_type, severity, action_taken, review_status, resolution_notes)
  VALUES (v_sess.election_id, v_uid, p_session_id, 'student_appeal_submitted', 'info', 'appealed', 'appealed', v_clean_note);

  PERFORM private.append_audit_log(
    v_uid, 'student', 'Submitted Proctoring Appeal', 'Proctoring',
    'session:' || p_session_id, jsonb_build_object('election_id', v_sess.election_id), 'success'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.review_proctoring_event(
  p_event_id bigint,
  p_review_status text,
  p_notes text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_ev public.proctoring_events%ROWTYPE;
BEGIN
  IF NOT private.is_election_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  IF p_review_status NOT IN ('acknowledged', 'resolved', 'false_positive') THEN
    RAISE EXCEPTION 'Invalid review status.';
  END IF;

  SELECT * INTO v_ev FROM public.proctoring_events WHERE id = p_event_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Proctoring event not found.';
  END IF;

  UPDATE public.proctoring_events
  SET review_status = p_review_status,
      reviewed_by = v_admin_id,
      reviewed_at = now(),
      resolution_notes = NULLIF(left(btrim(COALESCE(p_notes, '')), 500), '')
  WHERE id = p_event_id;

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Reviewed Proctoring Event', 'Proctoring',
    'proctoring_event:' || p_event_id, jsonb_build_object('review_status', p_review_status), 'success'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.reactivate_voting_session(
  p_session_id uuid,
  p_decision text,
  p_reason text,
  p_approval_request_id bigint DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_sess public.voting_sessions%ROWTYPE;
  v_vs public.voter_status%ROWTYPE;
  v_el public.elections%ROWTYPE;
  v_clean_reason text := left(btrim(COALESCE(p_reason, '')), 500);
  v_approver uuid := NULL;
BEGIN
  IF NOT private.is_election_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  IF p_decision NOT IN ('reactivate', 'revoke') THEN
    RAISE EXCEPTION 'Decision must be reactivate or revoke.';
  END IF;

  IF length(v_clean_reason) < 5 THEN
    RAISE EXCEPTION 'A detailed reason (minimum 5 characters) is required.';
  END IF;

  SELECT * INTO v_sess FROM public.voting_sessions WHERE id = p_session_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Voting session not found.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = v_sess.election_id;
  IF v_el.require_two_person_approval AND p_decision = 'reactivate' THEN
    v_approver := private.consume_two_person_approval(
      p_approval_request_id, 'reset_voter', 'voting_sessions', p_session_id::text
    );
  END IF;

  SELECT * INTO v_vs
  FROM public.voter_status
  WHERE election_id = v_sess.election_id AND user_id = v_sess.user_id
  FOR UPDATE;

  -- CRITICAL: Never allow reactivation if a ballot was already accepted
  IF (FOUND AND v_vs.state = 'voted') OR EXISTS (
    SELECT 1 FROM public.voting_sessions s2
    WHERE s2.election_id = v_sess.election_id
      AND s2.user_id = v_sess.user_id
      AND s2.status = 'submitted'
  ) THEN
    RAISE EXCEPTION 'Cannot reactivate: a ballot has already been accepted for this student in this election.';
  END IF;

  IF v_sess.status NOT IN ('suspended', 'paused', 'cancelled') THEN
    RAISE EXCEPTION 'Session status (%) cannot be resolved here.', v_sess.status;
  END IF;

  UPDATE public.voting_sessions
  SET status = 'revoked',
      ended_at = COALESCE(ended_at, now()),
      reviewed_by = v_admin_id,
      reviewed_at = now(),
      resolution_decision = p_decision,
      resolution_reason = v_clean_reason,
      updated_at = now()
  WHERE id = p_session_id;

  IF p_decision = 'reactivate' THEN
    UPDATE public.voter_status
    SET state = 'not_started',
        cancel_reason = NULL,
        updated_at = now()
    WHERE election_id = v_sess.election_id AND user_id = v_sess.user_id;
  ELSE
    UPDATE public.voter_status
    SET state = 'cancelled',
        cancel_reason = v_clean_reason,
        updated_at = now()
    WHERE election_id = v_sess.election_id AND user_id = v_sess.user_id;
  END IF;

  UPDATE public.proctoring_events
  SET review_status = CASE WHEN p_decision = 'reactivate' THEN 'resolved' ELSE 'acknowledged' END,
      reviewed_by = v_admin_id,
      reviewed_at = now(),
      resolution_notes = v_clean_reason
  WHERE session_id = p_session_id AND review_status IN ('open', 'appealed');

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Resolved Voting Session (' || p_decision || ')', 'Proctoring',
    'session:' || p_session_id,
    jsonb_build_object('election_id', v_sess.election_id, 'target_user_id', v_sess.user_id, 'reason', v_clean_reason, 'second_approver_id', v_approver),
    'success'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_reset_voter(
  p_election_id bigint,
  p_user_id uuid,
  p_reason text,
  p_approval_request_id bigint DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_vs public.voter_status%ROWTYPE;
  v_el public.elections%ROWTYPE;
  v_clean_reason text := left(btrim(COALESCE(p_reason, '')), 300);
  v_approver uuid := NULL;
BEGIN
  IF NOT private.is_election_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  IF length(v_clean_reason) < 5 THEN
    RAISE EXCEPTION 'A clear reason (at least 5 characters) is required to reset a voter.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_el.require_two_person_approval THEN
    v_approver := private.consume_two_person_approval(
      p_approval_request_id, 'reset_voter', 'voter_status', p_election_id::text || ':' || p_user_id::text
    );
  END IF;

  SELECT * INTO v_vs
  FROM public.voter_status
  WHERE election_id = p_election_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Voter status record not found.';
  END IF;

  IF v_vs.state = 'voted' OR EXISTS (
    SELECT 1 FROM public.voting_sessions
    WHERE election_id = p_election_id AND user_id = p_user_id AND status = 'submitted'
  ) THEN
    RAISE EXCEPTION 'Cannot reset a student who has already voted.';
  END IF;

  UPDATE public.voting_sessions
  SET status = 'revoked',
      ended_at = COALESCE(ended_at, now()),
      reviewed_by = v_admin_id,
      reviewed_at = now(),
      resolution_decision = 'admin_reset',
      resolution_reason = v_clean_reason,
      updated_at = now()
  WHERE election_id = p_election_id
    AND user_id = p_user_id
    AND status IN ('active', 'paused', 'suspended');

  UPDATE public.voter_status
  SET state = 'not_started', cancel_reason = NULL, updated_at = now()
  WHERE election_id = p_election_id AND user_id = p_user_id;

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Reset Voter Status', 'Voting Monitor',
    'election:' || p_election_id,
    jsonb_build_object('target_user_id', p_user_id, 'previous_state', v_vs.state, 'reason', v_clean_reason, 'second_approver_id', v_approver),
    'success'
  );
END;
$$;

-- =====================================================================
-- 6. Results & Public Statistics RPCs
-- =====================================================================

DROP FUNCTION IF EXISTS public.get_election_stats();

CREATE OR REPLACE FUNCTION public.get_election_stats()
RETURNS TABLE (
  election_id bigint,
  title text,
  description text,
  election_type text,
  status text,
  start_at timestamptz,
  end_at timestamptz,
  position_count bigint,
  candidate_count bigint,
  eligible_count bigint,
  voted_count bigint,
  turnout_pct numeric
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
  SELECT
    e.id AS election_id,
    e.title,
    e.description,
    e.election_type,
    e.status,
    e.start_at,
    e.end_at,
    (SELECT count(*) FROM public.positions p WHERE p.election_id = e.id) AS position_count,
    (
      SELECT count(*)
      FROM public.candidates c
      WHERE c.election_id = e.id
        AND (c.publication_status = 'published' OR (auth.uid() IS NOT NULL AND private.is_admin()))
    ) AS candidate_count,
    (
      SELECT count(*)
      FROM public.election_eligibility ee
      JOIN public.students s ON s.student_id = ee.student_id
      WHERE ee.election_id = e.id AND s.active = true
    ) AS eligible_count,
    (
      SELECT count(*)
      FROM public.voter_status vs
      WHERE vs.election_id = e.id AND vs.state = 'voted'
    ) AS voted_count,
    CASE
      WHEN (
        SELECT count(*)
        FROM public.election_eligibility ee
        JOIN public.students s ON s.student_id = ee.student_id
        WHERE ee.election_id = e.id AND s.active = true
      ) = 0 THEN 0
      ELSE round(
        (
          (SELECT count(*) FROM public.voter_status vs WHERE vs.election_id = e.id AND vs.state = 'voted')::numeric
          /
          (
            SELECT count(*)
            FROM public.election_eligibility ee
            JOIN public.students s ON s.student_id = ee.student_id
            WHERE ee.election_id = e.id AND s.active = true
          )::numeric
        ) * 100,
        1
      )
    END AS turnout_pct
  FROM public.elections e
  ORDER BY e.start_at DESC, e.id DESC;
$$;

CREATE OR REPLACE FUNCTION public.get_live_results(p_election_id bigint)
RETURNS TABLE (
  position_id bigint,
  position_title text,
  sort_order integer,
  candidate_id bigint,
  full_name text,
  department_or_class text,
  academic_year text,
  photo_url text,
  vote_count bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
DECLARE
  v_el public.elections%ROWTYPE;
BEGIN
  IF NOT private.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  -- Prevent timing-based voter-to-candidate correlation during active voting
  IF v_el.status NOT IN ('closed', 'published') THEN
    RAISE EXCEPTION 'Candidate vote tallies are sealed until the election is closed.';
  END IF;

  RETURN QUERY
  SELECT
    p.id AS position_id,
    p.title AS position_title,
    p.sort_order,
    c.id AS candidate_id,
    c.full_name,
    c.department_or_class,
    c.academic_year,
    c.photo_url,
    count(b.id) AS vote_count
  FROM public.positions p
  JOIN public.candidates c ON c.position_id = p.id
  LEFT JOIN public.ballots b
    ON b.election_id = c.election_id
   AND b.position_id = c.position_id
   AND b.candidate_id = c.id
  WHERE p.election_id = p_election_id
    AND c.publication_status = 'published'
  GROUP BY p.id, p.title, p.sort_order, c.id, c.full_name, c.department_or_class, c.academic_year, c.photo_url
  ORDER BY p.sort_order ASC, vote_count DESC, c.id ASC;
END;
$$;

CREATE OR REPLACE FUNCTION public.publish_results(
  p_election_id bigint,
  p_approval_request_id bigint DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_el public.elections%ROWTYPE;
  v_approver uuid := NULL;
  v_digest text;
  v_now timestamptz := now();
BEGIN
  IF NOT private.is_election_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_el.status <> 'closed' THEN
    RAISE EXCEPTION 'Election must be closed before publishing results.';
  END IF;

  IF v_now < v_el.end_at THEN
    RAISE EXCEPTION 'Results cannot be published before the election end time.';
  END IF;

  IF v_el.require_two_person_approval THEN
    v_approver := private.consume_two_person_approval(
      p_approval_request_id, 'publish_results', 'elections', p_election_id::text
    );
  END IF;

  DELETE FROM public.results WHERE election_id = p_election_id;

  INSERT INTO public.results (
    election_id, position_id, candidate_id, vote_count, published_at, published_by, second_approver_id
  )
  SELECT
    c.election_id,
    c.position_id,
    c.id AS candidate_id,
    count(b.id)::integer AS vote_count,
    v_now,
    v_admin_id,
    v_approver
  FROM public.candidates c
  LEFT JOIN public.ballots b
    ON b.election_id = c.election_id
   AND b.position_id = c.position_id
   AND b.candidate_id = c.id
  WHERE c.election_id = p_election_id
    AND c.publication_status = 'published'
  GROUP BY c.election_id, c.position_id, c.id;

  SELECT encode(
    digest(
      COALESCE(
        string_agg(
          format('%s:%s:%s', r.position_id, r.candidate_id, r.vote_count),
          '|' ORDER BY r.position_id, r.candidate_id
        ),
        'empty'
      ),
      'sha256'
    ),
    'hex'
  )
  INTO v_digest
  FROM public.results r
  WHERE r.election_id = p_election_id;

  UPDATE public.results
  SET verification_digest = v_digest
  WHERE election_id = p_election_id;

  PERFORM set_config('dv.allow_lifecycle_rpc', 'on', true);

  UPDATE public.elections
  SET status = 'published',
      published_at = v_now,
      published_by = v_admin_id
  WHERE id = p_election_id;

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Published Results: ' || v_el.title, 'Results',
    'election:' || p_election_id,
    jsonb_build_object('verification_digest', v_digest, 'second_approver_id', v_approver),
    'success'
  );
END;
$$;

-- =====================================================================
-- 7. Governance, Audit, Settings & Retention RPCs
-- =====================================================================

CREATE OR REPLACE FUNCTION public.request_sensitive_action(
  p_action_type text,
  p_target_table text,
  p_target_id text,
  p_payload jsonb DEFAULT '{}'::jsonb,
  p_reason text DEFAULT ''
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_clean_reason text := left(btrim(COALESCE(p_reason, '')), 500);
  v_req_id bigint;
BEGIN
  IF NOT private.is_election_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  IF length(v_clean_reason) < 5 THEN
    RAISE EXCEPTION 'Reason must be at least 5 characters.';
  END IF;

  INSERT INTO public.approval_requests (
    action_type, target_table, target_id, payload, reason, requested_by
  )
  VALUES (
    p_action_type, p_target_table, p_target_id, COALESCE(p_payload, '{}'::jsonb), v_clean_reason, v_admin_id
  )
  RETURNING id INTO v_req_id;

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Requested Two-Person Approval: ' || p_action_type, 'Governance',
    'approval_request:' || v_req_id, jsonb_build_object('target_table', p_target_table, 'target_id', p_target_id), 'success'
  );

  RETURN v_req_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.decide_approval_request(
  p_request_id bigint,
  p_decision text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_req public.approval_requests%ROWTYPE;
BEGIN
  IF NOT private.is_election_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  IF p_decision NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'Decision must be approved or rejected.';
  END IF;

  SELECT * INTO v_req FROM public.approval_requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approval request not found.';
  END IF;

  IF v_req.status <> 'pending' OR v_req.expires_at <= now() THEN
    RAISE EXCEPTION 'Approval request is no longer pending.';
  END IF;

  IF v_req.requested_by = v_admin_id THEN
    RAISE EXCEPTION 'A second distinct administrator must approve or reject this request.';
  END IF;

  UPDATE public.approval_requests
  SET status = p_decision,
      approved_by = v_admin_id,
      decided_at = now()
  WHERE id = p_request_id;

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Approval Request ' || initcap(p_decision), 'Governance',
    'approval_request:' || p_request_id, jsonb_build_object('action_type', v_req.action_type), 'success'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_update_system_setting(
  p_key text,
  p_value jsonb,
  p_approval_request_id bigint DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_is_public boolean;
BEGIN
  IF NOT private.is_super_admin() THEN
    RAISE EXCEPTION 'Super administrator access is required to modify system settings.';
  END IF;

  IF p_key NOT IN ('election_defaults', 'proctoring_config', 'auth_policy', 'backup_policy', 'notif_prefs') THEN
    RAISE EXCEPTION 'Unsupported system setting key.';
  END IF;

  IF p_value IS NULL OR jsonb_typeof(p_value) <> 'object' THEN
    RAISE EXCEPTION 'Setting value must be a JSON object.';
  END IF;

  IF p_key = 'proctoring_config' THEN
    IF COALESCE((p_value ->> 'retentionDays')::integer, 30) < 1 OR COALESCE((p_value ->> 'retentionDays')::integer, 30) > 365 THEN
      RAISE EXCEPTION 'Retention days must be between 1 and 365.';
    END IF;
  END IF;

  IF p_key = 'auth_policy' THEN
    IF COALESCE((p_value ->> 'minNumericPasswordLength')::integer, 10) < 10 THEN
      RAISE EXCEPTION 'Minimum numeric password length must be at least 10 digits.';
    END IF;
  END IF;

  v_is_public := p_key IN ('election_defaults', 'proctoring_config');

  INSERT INTO public.system_settings (key, value, is_public, updated_by, updated_at)
  VALUES (p_key, p_value, v_is_public, v_admin_id, now())
  ON CONFLICT (key) DO UPDATE
    SET value = EXCLUDED.value,
        is_public = EXCLUDED.is_public,
        updated_by = EXCLUDED.updated_by,
        updated_at = EXCLUDED.updated_at;

  PERFORM private.append_audit_log(
    v_admin_id, 'admin', 'Updated System Setting: ' || p_key, 'Settings',
    p_key, p_value, 'success'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.log_admin_action(
  p_action text,
  p_module text,
  p_related_record text DEFAULT NULL,
  p_details jsonb DEFAULT '{}'::jsonb,
  p_status text DEFAULT 'success'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
BEGIN
  IF NOT private.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  PERFORM private.append_audit_log(
    auth.uid(), 'admin', p_action, p_module, p_related_record, p_details, p_status
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.verify_audit_log_chain()
RETURNS TABLE (
  is_valid boolean,
  total_rows bigint,
  first_broken_id bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_row public.audit_logs%ROWTYPE;
  v_expected_prev text := 'GENESIS';
  v_expected_hash text;
  v_payload text;
  v_count bigint := 0;
BEGIN
  IF NOT private.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  FOR v_row IN SELECT * FROM public.audit_logs ORDER BY id ASC
  LOOP
    v_count := v_count + 1;
    IF v_row.prev_hash IS DISTINCT FROM v_expected_prev THEN
      RETURN QUERY SELECT false, v_count, v_row.id;
      RETURN;
    END IF;

    v_payload := concat_ws(
      '|',
      v_expected_prev,
      to_char(v_row.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      COALESCE(v_row.actor_id::text, ''),
      v_row.actor_role,
      v_row.action,
      v_row.module,
      COALESCE(v_row.related_record, ''),
      COALESCE(v_row.details, '{}'::jsonb)::text,
      v_row.status
    );
    v_expected_hash := encode(digest(v_payload, 'sha256'), 'hex');

    IF v_row.entry_hash IS DISTINCT FROM v_expected_hash THEN
      RETURN QUERY SELECT false, v_count, v_row.id;
      RETURN;
    END IF;

    v_expected_prev := v_row.entry_hash;
  END LOOP;

  RETURN QUERY SELECT true, v_count, NULL::bigint;
END;
$$;

CREATE OR REPLACE FUNCTION public.purge_expired_proctoring_events()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, extensions, pg_temp
AS $$
DECLARE
  v_deleted integer := 0;
  v_actor uuid := auth.uid();
  v_role text := CASE WHEN v_actor IS NULL THEN 'system' ELSE 'admin' END;
BEGIN
  IF current_user NOT IN ('postgres', 'supabase_admin') AND NOT private.is_super_admin() THEN
    RAISE EXCEPTION 'Super administrator access required to purge expired proctoring logs.';
  END IF;

  DELETE FROM public.proctoring_events
  WHERE expires_at < now();

  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  PERFORM private.append_audit_log(
    v_actor, v_role, 'Purged Expired Proctoring Events', 'Proctoring',
    'retention_cleanup', jsonb_build_object('deleted_count', v_deleted), 'success'
  );

  RETURN v_deleted;
END;
$$;

-- =====================================================================
-- 8. Least-Privilege Function Execution Grants
-- =====================================================================

-- Revoke default PUBLIC / anon grants on ALL public functions
REVOKE ALL ON FUNCTION public.admin_create_election(text, text, text, timestamptz, timestamptz, timestamptz, timestamptz, jsonb, boolean, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_sync_eligibility_from_rules(bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.activate_election(bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.close_election(bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.reopen_election(bigint, timestamptz, text, bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.submit_nomination(bigint, bigint, text, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.resubmit_nomination(bigint, text, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.withdraw_nomination(bigint, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.review_nomination(bigint, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.publish_candidates(bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.create_manual_nomination(bigint, bigint, text, text, text, bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_set_candidate_photo(bigint, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.start_voting(bigint, boolean) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.submit_ballot(bigint, jsonb, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.log_proctoring_event(bigint, uuid, text, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.resume_paused_voting_session(bigint, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.cancel_voting(bigint, text, uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.appeal_suspended_session(uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.review_proctoring_event(bigint, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.reactivate_voting_session(uuid, text, text, bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_reset_voter(bigint, uuid, text, bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_election_stats() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_live_results(bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.publish_results(bigint, bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.request_sensitive_action(text, text, text, jsonb, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.decide_approval_request(bigint, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_update_system_setting(text, jsonb, bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.log_admin_action(text, text, text, jsonb, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.verify_audit_log_chain() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.purge_expired_proctoring_events() FROM PUBLIC, anon;

-- Grant execution strictly to required roles
GRANT EXECUTE ON FUNCTION public.get_election_stats() TO anon, authenticated;

GRANT EXECUTE ON FUNCTION public.admin_create_election(text, text, text, timestamptz, timestamptz, timestamptz, timestamptz, jsonb, boolean, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_sync_eligibility_from_rules(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.activate_election(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.close_election(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.reopen_election(bigint, timestamptz, text, bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.submit_nomination(bigint, bigint, text, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.resubmit_nomination(bigint, text, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.withdraw_nomination(bigint, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.review_nomination(bigint, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.publish_candidates(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.create_manual_nomination(bigint, bigint, text, text, text, bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_candidate_photo(bigint, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.start_voting(bigint, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.submit_ballot(bigint, jsonb, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.log_proctoring_event(bigint, uuid, text, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.resume_paused_voting_session(bigint, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_voting(bigint, text, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.appeal_suspended_session(uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.review_proctoring_event(bigint, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.reactivate_voting_session(uuid, text, text, bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reset_voter(bigint, uuid, text, bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_live_results(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.publish_results(bigint, bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.request_sensitive_action(text, text, text, jsonb, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.decide_approval_request(bigint, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_update_system_setting(text, jsonb, bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.log_admin_action(text, text, text, jsonb, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.verify_audit_log_chain() TO authenticated;
GRANT EXECUTE ON FUNCTION public.purge_expired_proctoring_events() TO authenticated;
