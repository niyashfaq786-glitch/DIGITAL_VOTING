-- =====================================================================
-- Digital Vote - Migration 0015:
--   Fix public.start_voting: voting_sessions uses started_at (not created_at)
-- =====================================================================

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
  v_anytime boolean := true;
  v_expiry timestamptz;
  v_rl jsonb;
  v_policy jsonb;
  v_cancelled_reason text;
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Verified active student login required.';
  END IF;

  v_rl := private.check_rate_limit('start_voting', v_uid::text || ':' || p_election_id::text, 15, 60, 120);
  IF NOT (v_rl->>'allowed')::boolean THEN
    RAISE EXCEPTION 'Too many voting session attempts. Wait % seconds.', v_rl->>'retry_after_seconds';
  END IF;

  SELECT * INTO v_elec FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND OR v_elec.status <> 'active' THEN
    RAISE EXCEPTION 'This election is not active.';
  END IF;

  SELECT coalesce((value->>'anytime_lifecycle')::boolean, true)
  INTO v_anytime
  FROM public.system_settings WHERE key = 'academic_catalog';

  IF NOT coalesce(v_anytime, true) THEN
    IF (v_elec.voting_starts_at IS NOT NULL AND now() < v_elec.voting_starts_at)
       OR (v_elec.voting_ends_at IS NOT NULL AND now() > v_elec.voting_ends_at) THEN
      RAISE EXCEPTION 'Election is outside the voting window.';
    END IF;
  END IF;

  IF NOT private.is_student_eligible_for_election(p_election_id, v_uid) THEN
    RAISE EXCEPTION 'You are not eligible to vote in this election.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.voter_status WHERE election_id = p_election_id AND student_user_id = v_uid AND has_voted = true
  ) THEN
    RAISE EXCEPTION 'You have already voted in this election.';
  END IF;

  SELECT coalesce(suspension_reason, revocation_reason)
  INTO v_cancelled_reason
  FROM public.voting_sessions
  WHERE election_id = p_election_id
    AND student_user_id = v_uid
    AND status IN ('ACCESS_SUSPENDED', 'SUSPENDED_PENDING_REVIEW', 'suspended', 'revoked')
  ORDER BY started_at DESC
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'PROCTORING_CANCELLED: Your voting for this election was permanently cancelled (%). This has been reported to the administrator.',
      coalesce(NULLIF(trim(coalesce(v_cancelled_reason, '')), ''), 'proctoring violation');
  END IF;

  UPDATE public.voting_sessions
  SET status = 'expired',
      session_mode = 'ENDED',
      ended_at = now()
  WHERE election_id = p_election_id
    AND student_user_id = v_uid
    AND status IN ('active', 'paused')
    AND expires_at <= now();

  v_policy := public.get_election_proctoring_policy(p_election_id);

  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE election_id = p_election_id
    AND student_user_id = v_uid
    AND status IN ('active', 'paused')
  FOR UPDATE;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'session_id', v_sess.id,
      'status', v_sess.status,
      'session_mode', v_sess.session_mode,
      'expires_at', v_sess.expires_at,
      'warning_count', v_sess.warning_count,
      'policy', v_policy
    );
  END IF;

  SELECT coalesce((value->>'session_duration_minutes')::integer, 15)
  INTO v_dur_mins
  FROM public.system_settings WHERE key = 'proctoring_policy';

  v_expiry := now() + make_interval(mins => v_dur_mins);
  IF NOT coalesce(v_anytime, true) AND v_elec.voting_ends_at IS NOT NULL AND v_elec.voting_ends_at > now() THEN
    v_expiry := LEAST(v_elec.voting_ends_at, v_expiry);
  END IF;

  INSERT INTO public.voting_sessions (
    election_id,
    student_user_id,
    status,
    session_mode,
    expires_at
  ) VALUES (
    p_election_id,
    v_uid,
    'active',
    CASE WHEN coalesce((v_policy->>'camera_required')::boolean, true) THEN 'AWAITING_CONSENT' ELSE 'BROWSER_ONLY' END,
    v_expiry
  )
  RETURNING * INTO v_sess;

  RETURN jsonb_build_object(
    'session_id', v_sess.id,
    'status', v_sess.status,
    'session_mode', v_sess.session_mode,
    'expires_at', v_sess.expires_at,
    'warning_count', v_sess.warning_count,
    'policy', v_policy
  );
END;
$$;
