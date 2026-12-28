-- =====================================================================
-- Digital Vote - Migration 0013:
--   Align admin_reset_voter, cancel_voting, and log_proctoring_event
--   with the extended voting_sessions proctoring states and policy toggle.
-- =====================================================================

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
      session_mode = 'ENDED',
      ended_at = now(),
      revocation_reason = v_reason
  WHERE election_id = p_election_id
    AND student_user_id = p_student_user_id
    AND status IN ('active', 'paused', 'suspended', 'SUSPENDED_PENDING_REVIEW', 'ACCESS_SUSPENDED');

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Reset unsubmitted voter session', 'Security',
    'student', p_student_user_id::text, v_reason, 'success',
    jsonb_build_object('election_id', p_election_id)
  );

  RETURN jsonb_build_object('election_id', p_election_id, 'student_user_id', p_student_user_id, 'reset', true);
END;
$$;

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
      session_mode = 'ENDED',
      ended_at = now(),
      revocation_reason = NULLIF(trim(coalesce(p_reason, '')), '')
  WHERE id = v_sess.id;

  RETURN jsonb_build_object('session_id', v_sess.id, 'status', 'cancelled');
END;
$$;

CREATE OR REPLACE FUNCTION public.log_proctoring_event(
  p_session_id uuid,
  p_event_type text,
  p_severity smallint DEFAULT 1,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_sess public.voting_sessions%ROWTYPE;
  v_pol jsonb;
  v_new_warnings integer;
  v_new_status text;
  v_pause_th integer := 2;
  v_susp_th integer := 5;
  v_ret_days integer := 30;
  v_ev_lower text := lower(trim(coalesce(p_event_type, '')));
  v_tab_inc integer := 0;
  v_blur_inc integer := 0;
  v_fs_inc integer := 0;
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE id = p_session_id AND student_user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND OR v_sess.status IN ('completed', 'revoked', 'expired', 'cancelled', 'WITHDRAWN') THEN
    RAISE EXCEPTION 'Proctoring only runs during an active voting session.';
  END IF;

  v_pol := public.get_election_proctoring_policy(v_sess.election_id);
  IF NOT coalesce((v_pol->>'proctoring_enabled')::boolean, true) THEN
    RETURN jsonb_build_object(
      'session_id', v_sess.id,
      'status', v_sess.status,
      'warning_count', v_sess.warning_count
    );
  END IF;

  SELECT
    coalesce((value->>'pause_threshold')::integer, coalesce((v_pol->>'tab_switch_medium_threshold')::integer, 2)),
    coalesce((v_pol->>'tab_switch_high_threshold')::integer, coalesce((value->>'suspend_threshold')::integer, 4)),
    coalesce((value->>'retention_days')::integer, 30)
  INTO v_pause_th, v_susp_th, v_ret_days
  FROM public.system_settings WHERE key = 'proctoring_policy';

  IF v_ev_lower LIKE '%tab%' THEN v_tab_inc := 1;
  ELSIF v_ev_lower LIKE '%blur%' OR v_ev_lower LIKE '%focus%' THEN v_blur_inc := 1;
  ELSIF v_ev_lower LIKE '%fullscreen%' THEN v_fs_inc := 1;
  END IF;

  v_new_warnings := v_sess.warning_count + 1;
  v_new_status := CASE
    WHEN v_new_warnings >= v_susp_th THEN 'SUSPENDED_PENDING_REVIEW'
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
      tab_switch_count = tab_switch_count + v_tab_inc,
      window_blur_count = window_blur_count + v_blur_inc,
      fullscreen_exit_count = fullscreen_exit_count + v_fs_inc,
      interruption_count = interruption_count + 1,
      status = v_new_status,
      suspension_reason = CASE WHEN v_new_status = 'SUSPENDED_PENDING_REVIEW' THEN 'Automated integrity threshold reached: ' || trim(p_event_type) ELSE suspension_reason END,
      suspension_event_type = CASE WHEN v_new_status = 'SUSPENDED_PENDING_REVIEW' THEN trim(p_event_type) ELSE suspension_event_type END,
      suspended_at = CASE WHEN v_new_status = 'SUSPENDED_PENDING_REVIEW' AND suspended_at IS NULL THEN now() ELSE suspended_at END,
      last_seen_at = now()
  WHERE id = v_sess.id;

  RETURN jsonb_build_object(
    'session_id', v_sess.id,
    'status', v_new_status,
    'warning_count', v_new_warnings
  );
END;
$$;
