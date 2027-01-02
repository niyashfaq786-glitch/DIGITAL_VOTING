-- =====================================================================
-- Digital Vote - Migration 0017:
--   Full 7-Section Proctoring Suite:
--   1. Granular proctoring telemetry counters & device status on voting_sessions
--   2. Rich metadata column on proctoring_events + append-only proctoring_review_history
--   3. Heartbeat RPC (proctoring_heartbeat) & threshold-aware event logging
--   4. Complete Admin review decisions (APPROVE_RESUME, KEEP_SUSPENDED,
--      AUTHORIZE_REVOTE, SUSPEND_ACCESS, FALSE_POSITIVE) + review history
--   5. Mandatory recording consent & suspension guards in submit_ballot
--   6. Detailed session + segment + history RPCs for Admin Monitor & Proctoring
-- =====================================================================

-- 1. Telemetry counters on voting_sessions & metadata on proctoring_events
ALTER TABLE public.voting_sessions
  ADD COLUMN IF NOT EXISTS face_absence_count integer NOT NULL DEFAULT 0 CHECK (face_absence_count >= 0),
  ADD COLUMN IF NOT EXISTS multi_face_count integer NOT NULL DEFAULT 0 CHECK (multi_face_count >= 0),
  ADD COLUMN IF NOT EXISTS gaze_advisory_count integer NOT NULL DEFAULT 0 CHECK (gaze_advisory_count >= 0),
  ADD COLUMN IF NOT EXISTS noise_alert_count integer NOT NULL DEFAULT 0 CHECK (noise_alert_count >= 0),
  ADD COLUMN IF NOT EXISTS device_status text NOT NULL DEFAULT 'ONLINE';

ALTER TABLE public.voting_sessions
  DROP CONSTRAINT IF EXISTS chk_vsess_device_status;

ALTER TABLE public.voting_sessions
  ADD CONSTRAINT chk_vsess_device_status CHECK (
    device_status IN ('ONLINE', 'OFFLINE', 'DEGRADED')
  );

ALTER TABLE public.proctoring_events
  ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

-- 2. Append-only Proctoring Admin Review History
CREATE TABLE IF NOT EXISTS public.proctoring_review_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  voting_session_id uuid NOT NULL REFERENCES public.voting_sessions(id) ON DELETE CASCADE,
  proctoring_event_id bigint REFERENCES public.proctoring_events(id) ON DELETE SET NULL,
  student_user_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE CASCADE,
  decision text NOT NULL CHECK (
    decision IN ('APPROVE_RESUME', 'KEEP_SUSPENDED', 'AUTHORIZE_REVOTE', 'SUSPEND_ACCESS', 'FALSE_POSITIVE')
  ),
  reason text NOT NULL CHECK (length(trim(reason)) > 0),
  decided_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_proc_rev_hist_session
  ON public.proctoring_review_history (voting_session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_proc_rev_hist_elec
  ON public.proctoring_review_history (election_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_proc_rev_hist_append_only ON public.proctoring_review_history;
CREATE TRIGGER trg_proc_rev_hist_append_only
  BEFORE UPDATE OR DELETE ON public.proctoring_review_history
  FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

REVOKE ALL ON public.proctoring_review_history FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.proctoring_review_history TO authenticated;
GRANT ALL ON public.proctoring_review_history TO service_role;

ALTER TABLE public.proctoring_review_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "proc_rev_hist_admin_read" ON public.proctoring_review_history;
CREATE POLICY "proc_rev_hist_admin_read" ON public.proctoring_review_history
  FOR SELECT TO authenticated
  USING ((SELECT private.is_active_admin_mfa()));

-- Ensure admin_delete_election & bulk student delete clean review history under app.allow_admin_purge
CREATE OR REPLACE FUNCTION public.admin_delete_election(
  p_election_id bigint,
  p_reason text DEFAULT NULL
)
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

  PERFORM set_config('app.allow_admin_purge', 'on', true);

  DELETE FROM private.ballots WHERE election_id = p_election_id;
  DELETE FROM public.election_results WHERE election_id = p_election_id;
  DELETE FROM public.candidates WHERE election_id = p_election_id;
  DELETE FROM public.nomination_documents
    WHERE nomination_id IN (SELECT id FROM public.nominations WHERE election_id = p_election_id);
  DELETE FROM public.nomination_history
    WHERE nomination_id IN (SELECT id FROM public.nominations WHERE election_id = p_election_id);
  DELETE FROM public.nominations WHERE election_id = p_election_id;
  DELETE FROM public.proctoring_review_history WHERE election_id = p_election_id;
  DELETE FROM public.proctoring_recording_segments WHERE election_id = p_election_id;
  DELETE FROM public.proctoring_events WHERE election_id = p_election_id;
  DELETE FROM public.voting_sessions WHERE election_id = p_election_id;
  DELETE FROM public.voter_status WHERE election_id = p_election_id;
  DELETE FROM public.election_eligibility WHERE election_id = p_election_id;
  DELETE FROM public.election_proctoring_policies WHERE election_id = p_election_id;
  DELETE FROM public.positions WHERE election_id = p_election_id;
  DELETE FROM public.elections WHERE id = p_election_id;

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Deleted election: ' || v_elec.title, 'Elections',
    'election', p_election_id::text, NULLIF(trim(coalesce(p_reason, '')), ''), 'success'
  );

  RETURN jsonb_build_object('deleted', true, 'election_id', p_election_id, 'title', v_elec.title);
END;
$$;

CREATE OR REPLACE FUNCTION public.dv_prepare_delete_students_bulk(
  p_student_user_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_eligible uuid[];
  v_blocked uuid[];
BEGIN
  IF p_student_user_ids IS NULL OR coalesce(array_length(p_student_user_ids, 1), 0) = 0 THEN
    RETURN jsonb_build_object('eligible_ids', '[]'::jsonb, 'blocked_ids', '[]'::jsonb);
  END IF;

  SELECT coalesce(array_agg(DISTINCT s.user_id), ARRAY[]::uuid[])
  INTO v_blocked
  FROM public.students s
  JOIN public.nominations n ON n.student_user_id = s.user_id
  JOIN public.candidates c ON c.nomination_id = n.id
  WHERE s.user_id = ANY(p_student_user_ids);

  SELECT coalesce(array_agg(DISTINCT s.user_id), ARRAY[]::uuid[])
  INTO v_eligible
  FROM public.students s
  WHERE s.user_id = ANY(p_student_user_ids)
    AND NOT (s.user_id = ANY(coalesce(v_blocked, ARRAY[]::uuid[])));

  IF coalesce(array_length(v_eligible, 1), 0) > 0 THEN
    PERFORM set_config('app.allow_admin_purge', 'on', true);

    DELETE FROM public.nomination_documents
      WHERE uploaded_by = ANY(v_eligible)
         OR nomination_id IN (SELECT id FROM public.nominations WHERE student_user_id = ANY(v_eligible));
    DELETE FROM public.nomination_history
      WHERE actor_user_id = ANY(v_eligible)
         OR nomination_id IN (SELECT id FROM public.nominations WHERE student_user_id = ANY(v_eligible));
    DELETE FROM public.nominations WHERE student_user_id = ANY(v_eligible);
    DELETE FROM public.proctoring_review_history WHERE student_user_id = ANY(v_eligible);
    DELETE FROM public.proctoring_recording_segments WHERE student_user_id = ANY(v_eligible);
    DELETE FROM public.proctoring_events WHERE student_user_id = ANY(v_eligible);
    DELETE FROM public.voting_sessions WHERE student_user_id = ANY(v_eligible);
    DELETE FROM public.voter_status WHERE student_user_id = ANY(v_eligible);
  END IF;

  RETURN jsonb_build_object(
    'eligible_ids', to_jsonb(coalesce(v_eligible, ARRAY[]::uuid[])),
    'blocked_ids', to_jsonb(coalesce(v_blocked, ARRAY[]::uuid[]))
  );
END;
$$;

REVOKE ALL ON FUNCTION public.dv_prepare_delete_students_bulk(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dv_prepare_delete_students_bulk(uuid[]) TO service_role;

-- 3. Update Consent & Live Telemetry RPCs
CREATE OR REPLACE FUNCTION public.update_proctoring_session_consent(
  p_session_id uuid,
  p_payload jsonb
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

  IF NOT FOUND OR v_sess.status IN ('completed', 'revoked', 'expired', 'cancelled', 'WITHDRAWN', 'ACCESS_SUSPENDED', 'REVOTE_AUTHORIZED') THEN
    RAISE EXCEPTION 'Voting session is not open for consent update.';
  END IF;

  UPDATE public.voting_sessions
  SET session_mode = coalesce(NULLIF(trim(coalesce(p_payload->>'session_mode', '')), ''), session_mode),
      camera_consent_granted = coalesce((p_payload->>'camera_consent_granted')::boolean, camera_consent_granted),
      mic_consent_granted = coalesce((p_payload->>'mic_consent_granted')::boolean, mic_consent_granted),
      recording_consent_granted = coalesce((p_payload->>'recording_consent_granted')::boolean, recording_consent_granted),
      audio_recording_consent_granted = coalesce((p_payload->>'audio_recording_consent_granted')::boolean, audio_recording_consent_granted),
      camera_state = coalesce(NULLIF(trim(coalesce(p_payload->>'camera_state', '')), ''), camera_state),
      mic_state = coalesce(NULLIF(trim(coalesce(p_payload->>'mic_state', '')), ''), mic_state),
      ai_model_status = coalesce(NULLIF(trim(coalesce(p_payload->>'ai_model_status', '')), ''), ai_model_status),
      recording_status = coalesce(NULLIF(trim(coalesce(p_payload->>'recording_status', '')), ''), recording_status),
      device_status = coalesce(NULLIF(trim(coalesce(p_payload->>'device_status', '')), ''), device_status),
      status = CASE WHEN (p_payload->>'session_mode') = 'WITHDRAWN' THEN 'WITHDRAWN' ELSE status END,
      ended_at = CASE WHEN (p_payload->>'session_mode') = 'WITHDRAWN' THEN now() ELSE ended_at END,
      last_seen_at = now()
  WHERE id = v_sess.id
  RETURNING * INTO v_sess;

  RETURN jsonb_build_object(
    'session_id', v_sess.id,
    'status', v_sess.status,
    'session_mode', v_sess.session_mode,
    'camera_consent_granted', v_sess.camera_consent_granted,
    'mic_consent_granted', v_sess.mic_consent_granted,
    'recording_consent_granted', v_sess.recording_consent_granted,
    'audio_recording_consent_granted', v_sess.audio_recording_consent_granted,
    'recording_status', v_sess.recording_status
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.proctoring_heartbeat(
  p_session_id uuid,
  p_telemetry jsonb DEFAULT '{}'::jsonb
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
    RAISE EXCEPTION 'Voting session not found.';
  END IF;

  IF v_sess.status IN ('active', 'paused') AND v_sess.expires_at <= now() THEN
    UPDATE public.voting_sessions
    SET status = 'expired',
        session_mode = 'ENDED',
        recording_status = CASE WHEN recording_status = 'RECORDING' THEN 'STOPPED' ELSE recording_status END,
        ended_at = now()
    WHERE id = v_sess.id
    RETURNING * INTO v_sess;
  ELSIF v_sess.status IN ('active', 'paused') THEN
    UPDATE public.voting_sessions
    SET camera_state = coalesce(NULLIF(trim(coalesce(p_telemetry->>'camera_state', '')), ''), camera_state),
        mic_state = coalesce(NULLIF(trim(coalesce(p_telemetry->>'mic_state', '')), ''), mic_state),
        ai_model_status = coalesce(NULLIF(trim(coalesce(p_telemetry->>'ai_model_status', '')), ''), ai_model_status),
        recording_status = coalesce(NULLIF(trim(coalesce(p_telemetry->>'recording_status', '')), ''), recording_status),
        device_status = coalesce(NULLIF(trim(coalesce(p_telemetry->>'device_status', '')), ''), device_status),
        last_seen_at = now()
    WHERE id = v_sess.id
    RETURNING * INTO v_sess;
  END IF;

  RETURN jsonb_build_object(
    'session_id', v_sess.id,
    'status', v_sess.status,
    'session_mode', v_sess.session_mode,
    'expires_at', v_sess.expires_at,
    'warning_count', v_sess.warning_count,
    'suspension_reason', coalesce(v_sess.suspension_reason, v_sess.revocation_reason, ''),
    'admin_decision', coalesce(v_sess.admin_decision, ''),
    'last_seen_at', v_sess.last_seen_at
  );
END;
$$;

-- 4. Start Voting & Log Proctoring Event (respects configured thresholds & revote workflow)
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
  v_blocked record;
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

  -- Clean up expired active/paused sessions before inspecting locks
  UPDATE public.voting_sessions
  SET status = 'expired',
      session_mode = 'ENDED',
      recording_status = CASE WHEN recording_status = 'RECORDING' THEN 'STOPPED' ELSE recording_status END,
      ended_at = now()
  WHERE election_id = p_election_id
    AND student_user_id = v_uid
    AND status IN ('active', 'paused')
    AND expires_at <= now();

  -- Reject if latest blocking session is suspended or revoked (unless explicitly REVOTE_AUTHORIZED)
  SELECT status, coalesce(suspension_reason, revocation_reason, 'proctoring violation') AS reason
  INTO v_blocked
  FROM public.voting_sessions
  WHERE election_id = p_election_id
    AND student_user_id = v_uid
    AND status IN ('ACCESS_SUSPENDED', 'SUSPENDED_PENDING_REVIEW', 'suspended', 'revoked')
  ORDER BY started_at DESC
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION 'PROCTORING_SUSPENDED: Voting is % pending administrator review (%).',
      CASE WHEN v_blocked.status = 'ACCESS_SUSPENDED' THEN 'suspended by administration' ELSE 'suspended' END,
      v_blocked.reason;
  END IF;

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
      'camera_consent_granted', v_sess.camera_consent_granted,
      'mic_consent_granted', v_sess.mic_consent_granted,
      'recording_consent_granted', v_sess.recording_consent_granted,
      'audio_recording_consent_granted', v_sess.audio_recording_consent_granted,
      'recording_status', v_sess.recording_status,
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
    CASE
      WHEN coalesce((v_policy->>'proctoring_enabled')::boolean, true)
       AND (
         coalesce((v_policy->>'camera_required')::boolean, true)
         OR coalesce((v_policy->>'microphone_required')::boolean, true)
       )
      THEN 'AWAITING_CONSENT'
      ELSE 'BROWSER_ONLY'
    END,
    v_expiry
  )
  RETURNING * INTO v_sess;

  RETURN jsonb_build_object(
    'session_id', v_sess.id,
    'status', v_sess.status,
    'session_mode', v_sess.session_mode,
    'expires_at', v_sess.expires_at,
    'warning_count', v_sess.warning_count,
    'camera_consent_granted', v_sess.camera_consent_granted,
    'mic_consent_granted', v_sess.mic_consent_granted,
    'recording_consent_granted', v_sess.recording_consent_granted,
    'audio_recording_consent_granted', v_sess.audio_recording_consent_granted,
    'recording_status', v_sess.recording_status,
    'policy', v_policy
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.log_proctoring_event(
  p_session_id uuid,
  p_event_type text,
  p_severity smallint DEFAULT 2,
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
  v_sev smallint := LEAST(4::smallint, GREATEST(1::smallint, coalesce(p_severity, 2::smallint)));
  v_med_th integer := 1;
  v_susp_th integer := 1;
  v_ret_days integer := 30;
  v_ev_clean text := trim(coalesce(p_event_type, 'Proctoring signal'));
  v_ev_lower text := lower(trim(coalesce(p_event_type, '')));
  v_tab_inc integer := 0;
  v_blur_inc integer := 0;
  v_fs_inc integer := 0;
  v_face_abs_inc integer := 0;
  v_multi_inc integer := 0;
  v_gaze_inc integer := 0;
  v_noise_inc integer := 0;
  v_suspend_now boolean := false;
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  SELECT * INTO v_sess
  FROM public.voting_sessions
  WHERE id = p_session_id AND student_user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Voting session not found.';
  END IF;

  IF v_sess.status IN ('completed', 'revoked', 'expired', 'cancelled', 'WITHDRAWN', 'ACCESS_SUSPENDED', 'SUSPENDED_PENDING_REVIEW', 'REVOTE_AUTHORIZED') THEN
    RETURN jsonb_build_object(
      'session_id', v_sess.id,
      'status', v_sess.status,
      'warning_count', v_sess.warning_count,
      'suspended', v_sess.status IN ('ACCESS_SUSPENDED', 'SUSPENDED_PENDING_REVIEW')
    );
  END IF;

  v_pol := public.get_election_proctoring_policy(v_sess.election_id);
  IF NOT coalesce((v_pol->>'proctoring_enabled')::boolean, true) THEN
    RETURN jsonb_build_object(
      'session_id', v_sess.id,
      'status', v_sess.status,
      'warning_count', v_sess.warning_count,
      'suspended', false
    );
  END IF;

  v_med_th := LEAST(50, GREATEST(1, coalesce((v_pol->>'tab_switch_medium_threshold')::integer, 1)));
  v_susp_th := LEAST(100, GREATEST(1, coalesce((v_pol->>'tab_switch_high_threshold')::integer, 1)));
  IF v_susp_th < v_med_th THEN v_susp_th := v_med_th; END IF;

  SELECT coalesce((value->>'retention_days')::integer, 30)
  INTO v_ret_days
  FROM public.system_settings WHERE key = 'proctoring_policy';

  IF v_ev_lower LIKE '%tab%' THEN v_tab_inc := 1;
  ELSIF v_ev_lower LIKE '%blur%' OR v_ev_lower LIKE '%focus%' THEN v_blur_inc := 1;
  ELSIF v_ev_lower LIKE '%fullscreen%' THEN v_fs_inc := 1;
  ELSIF v_ev_lower LIKE '%multiple face%' OR v_ev_lower LIKE '%multi_face%' THEN v_multi_inc := 1;
  ELSIF v_ev_lower LIKE '%face%' OR v_ev_lower LIKE '%obstruct%' THEN v_face_abs_inc := 1;
  ELSIF v_ev_lower LIKE '%gaze%' THEN v_gaze_inc := 1;
  ELSIF v_ev_lower LIKE '%noise%' OR v_ev_lower LIKE '%audio%' THEN v_noise_inc := 1;
  END IF;

  v_new_warnings := v_sess.warning_count + 1;
  -- High severity integrity breaches (4) or reaching the election suspension threshold trigger automatic SUSPENDED_PENDING_REVIEW
  v_suspend_now := (v_sev >= 4) OR (v_new_warnings >= v_susp_th);
  v_new_status := CASE WHEN v_suspend_now THEN 'SUSPENDED_PENDING_REVIEW' ELSE 'active' END;

  INSERT INTO public.proctoring_events (
    voting_session_id, election_id, student_user_id, event_type, severity, metadata, expires_at
  ) VALUES (
    v_sess.id, v_sess.election_id, v_uid, v_ev_clean, v_sev,
    coalesce(p_metadata, '{}'::jsonb),
    now() + make_interval(days => v_ret_days)
  );

  UPDATE public.voting_sessions
  SET warning_count = v_new_warnings,
      tab_switch_count = tab_switch_count + v_tab_inc,
      window_blur_count = window_blur_count + v_blur_inc,
      fullscreen_exit_count = fullscreen_exit_count + v_fs_inc,
      face_absence_count = face_absence_count + v_face_abs_inc,
      multi_face_count = multi_face_count + v_multi_inc,
      gaze_advisory_count = gaze_advisory_count + v_gaze_inc,
      noise_alert_count = noise_alert_count + v_noise_inc,
      interruption_count = interruption_count + 1,
      status = v_new_status,
      session_mode = CASE WHEN v_suspend_now THEN 'ENDED' ELSE session_mode END,
      recording_status = CASE WHEN v_suspend_now AND recording_status = 'RECORDING' THEN 'STOPPED' ELSE recording_status END,
      ended_at = CASE WHEN v_suspend_now THEN coalesce(ended_at, now()) ELSE ended_at END,
      suspension_reason = CASE WHEN v_suspend_now THEN v_ev_clean ELSE suspension_reason END,
      suspension_event_type = CASE WHEN v_suspend_now THEN v_ev_clean ELSE suspension_event_type END,
      suspended_at = CASE WHEN v_suspend_now AND suspended_at IS NULL THEN now() ELSE suspended_at END,
      last_seen_at = now()
  WHERE id = v_sess.id;

  IF v_suspend_now THEN
    PERFORM private.append_audit_log(
      v_uid, 'student', 'Session automatically suspended for review: ' || v_ev_clean, 'Security',
      'voting_session', v_sess.id::text, v_ev_clean, 'denied',
      jsonb_build_object('election_id', v_sess.election_id, 'warning_count', v_new_warnings)
    );
  END IF;

  RETURN jsonb_build_object(
    'session_id', v_sess.id,
    'status', v_new_status,
    'warning_count', v_new_warnings,
    'suspend_threshold', v_susp_th,
    'suspended', v_suspend_now,
    'reported_to_admin', true
  );
END;
$$;

-- 5. Complete Admin Review Workflow (APPROVE_RESUME, KEEP_SUSPENDED, AUTHORIZE_REVOTE, SUSPEND_ACCESS, FALSE_POSITIVE)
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
  v_act text := upper(trim(coalesce(p_action, '')));
  v_canon text;
  v_cam_req boolean := true;
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  IF length(v_note) = 0 THEN
    RAISE EXCEPTION 'A review reason is required.';
  END IF;

  v_canon := CASE v_act
    WHEN 'APPROVE_RESUME' THEN 'APPROVE_RESUME'
    WHEN 'REACTIVATE' THEN 'APPROVE_RESUME'
    WHEN 'KEEP_SUSPENDED' THEN 'KEEP_SUSPENDED'
    WHEN 'CONFIRM_VIOLATION' THEN 'KEEP_SUSPENDED'
    WHEN 'AUTHORIZE_REVOTE' THEN 'AUTHORIZE_REVOTE'
    WHEN 'SUSPEND_ACCESS' THEN 'SUSPEND_ACCESS'
    WHEN 'FALSE_POSITIVE' THEN 'FALSE_POSITIVE'
    ELSE ''
  END;

  IF v_canon = '' THEN
    RAISE EXCEPTION 'Invalid review decision.';
  END IF;

  SELECT * INTO v_ev FROM public.proctoring_events WHERE id = p_event_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Proctoring event not found.';
  END IF;

  IF v_canon IN ('APPROVE_RESUME', 'AUTHORIZE_REVOTE') AND EXISTS (
    SELECT 1 FROM public.voter_status
    WHERE election_id = v_ev.election_id AND student_user_id = v_ev.student_user_id AND has_voted = true
  ) THEN
    RAISE EXCEPTION 'Cannot approve resume or revote: ballot already accepted. Duplicate votes are strictly impossible.';
  END IF;

  SELECT coalesce(ep.proctoring_enabled AND (ep.camera_required OR ep.microphone_required), true)
  INTO v_cam_req
  FROM public.election_proctoring_policies ep
  WHERE ep.election_id = v_ev.election_id;

  IF v_canon = 'APPROVE_RESUME' THEN
    UPDATE public.voting_sessions
    SET status = 'active',
        session_mode = CASE WHEN coalesce(v_cam_req, true) THEN 'AWAITING_CONSENT' ELSE 'BROWSER_ONLY' END,
        warning_count = 0,
        ended_at = NULL,
        revocation_reason = NULL,
        suspension_reason = NULL,
        suspension_event_type = NULL,
        suspended_at = NULL,
        expires_at = GREATEST(expires_at, now() + interval '15 minutes'),
        admin_decision = 'APPROVE_RESUME',
        admin_decision_reason = v_note,
        admin_decided_by = v_actor,
        admin_decided_at = now(),
        last_seen_at = now()
    WHERE election_id = v_ev.election_id
      AND student_user_id = v_ev.student_user_id
      AND status IN ('paused', 'suspended', 'SUSPENDED_PENDING_REVIEW', 'ACCESS_SUSPENDED', 'revoked');

    UPDATE public.proctoring_events
    SET review_status = 'resolved', review_note = v_note, reviewed_by = v_actor, reviewed_at = now()
    WHERE voting_session_id = v_ev.voting_session_id AND review_status IN ('open', 'under_review') AND id <> p_event_id;

  ELSIF v_canon = 'AUTHORIZE_REVOTE' THEN
    -- Finalize previous unsubmitted suspended/cancelled session cleanly as REVOTE_AUTHORIZED so student gets a fresh session
    UPDATE public.voting_sessions
    SET status = 'REVOTE_AUTHORIZED',
        session_mode = 'ENDED',
        ended_at = coalesce(ended_at, now()),
        admin_decision = 'AUTHORIZE_REVOTE',
        admin_decision_reason = v_note,
        admin_decided_by = v_actor,
        admin_decided_at = now(),
        last_seen_at = now()
    WHERE election_id = v_ev.election_id
      AND student_user_id = v_ev.student_user_id
      AND status IN ('paused', 'suspended', 'SUSPENDED_PENDING_REVIEW', 'ACCESS_SUSPENDED', 'revoked');

    UPDATE public.proctoring_events
    SET review_status = 'resolved', review_note = v_note, reviewed_by = v_actor, reviewed_at = now()
    WHERE voting_session_id = v_ev.voting_session_id AND review_status IN ('open', 'under_review') AND id <> p_event_id;

  ELSIF v_canon IN ('KEEP_SUSPENDED', 'SUSPEND_ACCESS') THEN
    UPDATE public.voting_sessions
    SET status = CASE WHEN v_canon = 'SUSPEND_ACCESS' THEN 'ACCESS_SUSPENDED' ELSE 'SUSPENDED_PENDING_REVIEW' END,
        session_mode = 'ENDED',
        ended_at = coalesce(ended_at, now()),
        revocation_reason = v_note,
        suspension_reason = coalesce(suspension_reason, v_note),
        admin_decision = v_canon,
        admin_decision_reason = v_note,
        admin_decided_by = v_actor,
        admin_decided_at = now()
    WHERE id = v_ev.voting_session_id
      AND status IN ('active', 'paused', 'suspended', 'SUSPENDED_PENDING_REVIEW', 'ACCESS_SUSPENDED');
  END IF;

  UPDATE public.proctoring_events
  SET review_status = CASE
        WHEN v_canon IN ('APPROVE_RESUME', 'AUTHORIZE_REVOTE') THEN 'resolved'
        WHEN v_canon = 'FALSE_POSITIVE' THEN 'false_positive'
        ELSE 'confirmed_violation'
      END,
      review_note = v_note,
      reviewed_by = v_actor,
      reviewed_at = now()
  WHERE id = p_event_id;

  INSERT INTO public.proctoring_review_history (
    election_id, voting_session_id, proctoring_event_id, student_user_id, decision, reason, decided_by
  ) VALUES (
    v_ev.election_id, v_ev.voting_session_id, p_event_id, v_ev.student_user_id, v_canon, v_note, v_actor
  );

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Proctoring decision: ' || v_canon, 'Security',
    'proctoring_event', p_event_id::text, v_note, 'success',
    jsonb_build_object('election_id', v_ev.election_id, 'session_id', v_ev.voting_session_id)
  );

  RETURN jsonb_build_object(
    'event_id', p_event_id,
    'decision', v_canon,
    'resumed', v_canon IN ('APPROVE_RESUME', 'AUTHORIZE_REVOTE')
  );
END;
$$;

-- 6. Strengthen submit_ballot to verify recording consent when recording is enabled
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
  v_pol public.election_proctoring_policies%ROWTYPE;
  v_has_pol boolean := false;
  v_has_suspended boolean := false;
  v_rl jsonb;
  v_pos_count integer;
  v_choice_count integer;
  v_vs_id bigint;
  v_item jsonb;
  v_pos_id bigint;
  v_cand_id bigint;
  v_anytime boolean := true;
BEGIN
  IF v_uid IS NULL OR NOT private.is_verified_active_student() THEN
    RAISE EXCEPTION 'Unauthorised.' USING ERRCODE = '42501';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'Idempotency key is required.';
  END IF;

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

  PERFORM 1
  FROM public.voting_sessions vs
  WHERE vs.election_id = v_sess.election_id
    AND vs.student_user_id = v_uid
  FOR SHARE;

  SELECT EXISTS (
    SELECT 1 FROM public.voting_sessions vs
    WHERE vs.election_id = v_sess.election_id
      AND vs.student_user_id = v_uid
      AND vs.status IN ('suspended', 'SUSPENDED_PENDING_REVIEW', 'ACCESS_SUSPENDED')
  ) INTO v_has_suspended;

  IF v_has_suspended THEN
    RAISE EXCEPTION 'PROCTORING_SUSPENDED: Ballot submission is blocked while your proctoring session is suspended pending review.'
      USING ERRCODE = '42501';
  END IF;

  IF v_sess.status <> 'active' THEN
    RAISE EXCEPTION 'Voting session is not active (status: %).', v_sess.status
      USING ERRCODE = '42501';
  END IF;

  IF v_sess.expires_at <= now() THEN
    UPDATE public.voting_sessions SET status = 'expired', session_mode = 'ENDED', ended_at = now() WHERE id = v_sess.id;
    RAISE EXCEPTION 'Voting session has expired.';
  END IF;

  SELECT * INTO v_elec FROM public.elections WHERE id = v_sess.election_id FOR SHARE;
  IF NOT FOUND OR v_elec.status <> 'active' THEN
    RAISE EXCEPTION 'Election is no longer active.';
  END IF;

  SELECT coalesce((value->>'anytime_lifecycle')::boolean, true)
  INTO v_anytime
  FROM public.system_settings WHERE key = 'academic_catalog';

  IF NOT coalesce(v_anytime, true) THEN
    IF (v_elec.voting_starts_at IS NOT NULL AND now() < v_elec.voting_starts_at)
       OR (v_elec.voting_ends_at IS NOT NULL AND now() > v_elec.voting_ends_at) THEN
      RAISE EXCEPTION 'Election voting window is closed.';
    END IF;
  END IF;

  IF NOT private.is_student_eligible_for_election(v_sess.election_id, v_uid) THEN
    RAISE EXCEPTION 'Eligibility check failed.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_pol FROM public.election_proctoring_policies WHERE election_id = v_sess.election_id;
  v_has_pol := FOUND;
  IF v_has_pol AND v_pol.proctoring_enabled THEN
    IF v_pol.camera_required AND v_sess.session_mode <> 'ACCESSIBLE_FALLBACK' AND NOT v_sess.camera_consent_granted THEN
      RAISE EXCEPTION 'PROCTORING_REQUIRED: Camera proctoring permission is missing.' USING ERRCODE = '42501';
    END IF;
    IF v_pol.microphone_required AND v_sess.session_mode <> 'ACCESSIBLE_FALLBACK' AND NOT v_sess.mic_consent_granted THEN
      RAISE EXCEPTION 'PROCTORING_REQUIRED: Microphone proctoring permission is missing.' USING ERRCODE = '42501';
    END IF;
    IF v_pol.video_recording_enabled AND v_sess.session_mode <> 'ACCESSIBLE_FALLBACK' AND NOT v_sess.recording_consent_granted THEN
      RAISE EXCEPTION 'PROCTORING_REQUIRED: Video recording consent is required for this election.' USING ERRCODE = '42501';
    END IF;
    IF v_pol.audio_recording_enabled AND v_sess.session_mode <> 'ACCESSIBLE_FALLBACK' AND NOT v_sess.audio_recording_consent_granted THEN
      RAISE EXCEPTION 'PROCTORING_REQUIRED: Audio recording consent is required for this election.' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_choices IS NULL OR jsonb_typeof(p_choices) <> 'array' THEN
    RAISE EXCEPTION 'Malformed ballot payload.';
  END IF;

  SELECT count(*) INTO v_pos_count FROM public.positions WHERE election_id = v_sess.election_id;
  SELECT count(DISTINCT (item->>'position_id')::bigint)
  INTO v_choice_count
  FROM jsonb_array_elements(p_choices) item;

  IF v_pos_count = 0 OR jsonb_array_length(p_choices) <> v_pos_count OR v_choice_count <> v_pos_count THEN
    RAISE EXCEPTION 'Ballot must include exactly one choice per election position.';
  END IF;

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

  INSERT INTO public.voter_status (election_id, student_user_id, has_voted, voted_day)
  VALUES (v_sess.election_id, v_uid, true, CURRENT_DATE)
  ON CONFLICT (election_id, student_user_id) DO NOTHING
  RETURNING id INTO v_vs_id;

  IF v_vs_id IS NULL THEN
    RAISE EXCEPTION 'Duplicate vote prevented: participation already recorded.';
  END IF;

  INSERT INTO private.ballots (election_id, position_id, candidate_id, time_bucket)
  SELECT
    v_sess.election_id,
    (item->>'position_id')::bigint,
    (item->>'candidate_id')::bigint,
    date_trunc('hour', now())
  FROM jsonb_array_elements(p_choices) AS item
  ORDER BY random();

  UPDATE public.voting_sessions
  SET status = 'completed',
      session_mode = 'ENDED',
      recording_status = CASE WHEN recording_status = 'RECORDING' THEN 'STOPPED' ELSE recording_status END,
      idempotency_key = p_idempotency_key,
      ended_at = now(),
      last_seen_at = now()
  WHERE id = v_sess.id;

  RETURN jsonb_build_object(
    'status', 'accepted',
    'election_id', v_sess.election_id
  );
END;
$$;

-- 7. Rich Monitor, Alerts & Session Detail RPCs (Zero ballot data)
CREATE OR REPLACE FUNCTION public.get_admin_monitor_bundle()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  RETURN jsonb_build_object(
    'totalVotesCast', (SELECT count(*) FROM public.voter_status WHERE has_voted = true),
    'sessions', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', vs.id,
        'electionId', vs.election_id,
        'electionTitle', coalesce(e.title, '—'),
        'studentUserId', vs.student_user_id,
        'studentId', coalesce(st.student_id, '—'),
        'studentName', coalesce(pr.full_name, '—'),
        'status', vs.status,
        'sessionMode', coalesce(vs.session_mode, 'BROWSER_ONLY'),
        'cameraState', coalesce(vs.camera_state, 'NOT_REQUESTED'),
        'micState', coalesce(vs.mic_state, 'NOT_REQUESTED'),
        'aiModelStatus', coalesce(vs.ai_model_status, 'IDLE'),
        'recordingStatus', coalesce(vs.recording_status, 'DISABLED'),
        'deviceStatus', coalesce(vs.device_status, 'ONLINE'),
        'startedAt', vs.started_at,
        'expiresAt', vs.expires_at,
        'lastSeenAt', vs.last_seen_at,
        'endedAt', vs.ended_at,
        'warningCount', coalesce(vs.warning_count, 0),
        'tabSwitchCount', coalesce(vs.tab_switch_count, 0),
        'windowBlurCount', coalesce(vs.window_blur_count, 0),
        'fullscreenExitCount', coalesce(vs.fullscreen_exit_count, 0),
        'faceAbsenceCount', coalesce(vs.face_absence_count, 0),
        'multiFaceCount', coalesce(vs.multi_face_count, 0),
        'gazeAdvisoryCount', coalesce(vs.gaze_advisory_count, 0),
        'noiseAlertCount', coalesce(vs.noise_alert_count, 0),
        'interruptionCount', coalesce(vs.interruption_count, 0),
        'revocationReason', coalesce(vs.revocation_reason, vs.suspension_reason, ''),
        'adminDecision', coalesce(vs.admin_decision, ''),
        'adminDecidedAt', vs.admin_decided_at,
        'adminReviewerName', coalesce(adm.full_name, ''),
        'recordingCount', (SELECT count(*) FROM public.proctoring_recording_segments seg WHERE seg.voting_session_id = vs.id AND seg.deleted_at IS NULL),
        'ballotAccepted', EXISTS (
          SELECT 1 FROM public.voter_status v
          WHERE v.election_id = vs.election_id AND v.student_user_id = vs.student_user_id AND v.has_voted = true
        )
      ) ORDER BY vs.last_seen_at DESC)
      FROM (SELECT * FROM public.voting_sessions ORDER BY last_seen_at DESC LIMIT 150) vs
      LEFT JOIN public.students st ON st.user_id = vs.student_user_id
      LEFT JOIN public.profiles pr ON pr.id = vs.student_user_id
      LEFT JOIN public.profiles adm ON adm.id = vs.admin_decided_by
      LEFT JOIN public.elections e ON e.id = vs.election_id
    ), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_admin_proctoring_bundle()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'id', pe.id,
      'votingSessionId', pe.voting_session_id,
      'sessionStatus', coalesce(vs.status, 'unknown'),
      'sessionMode', coalesce(vs.session_mode, 'BROWSER_ONLY'),
      'cameraState', coalesce(vs.camera_state, 'NOT_REQUESTED'),
      'micState', coalesce(vs.mic_state, 'NOT_REQUESTED'),
      'recordingStatus', coalesce(vs.recording_status, 'DISABLED'),
      'deviceStatus', coalesce(vs.device_status, 'ONLINE'),
      'tabSwitchCount', coalesce(vs.tab_switch_count, 0),
      'windowBlurCount', coalesce(vs.window_blur_count, 0),
      'fullscreenExitCount', coalesce(vs.fullscreen_exit_count, 0),
      'faceAbsenceCount', coalesce(vs.face_absence_count, 0),
      'multiFaceCount', coalesce(vs.multi_face_count, 0),
      'gazeAdvisoryCount', coalesce(vs.gaze_advisory_count, 0),
      'noiseAlertCount', coalesce(vs.noise_alert_count, 0),
      'interruptionCount', coalesce(vs.interruption_count, 0),
      'suspensionReason', coalesce(vs.suspension_reason, ''),
      'adminDecision', coalesce(vs.admin_decision, ''),
      'adminDecidedAt', vs.admin_decided_at,
      'adminReviewerName', coalesce(revp.full_name, admp.full_name, ''),
      'electionId', pe.election_id,
      'electionTitle', coalesce(e.title, '—'),
      'studentUserId', pe.student_user_id,
      'studentId', coalesce(st.student_id, '—'),
      'studentName', coalesce(sp.full_name, '—'),
      'eventType', pe.event_type,
      'severity', coalesce(pe.severity, 1),
      'metadata', coalesce(pe.metadata, '{}'::jsonb),
      'reviewStatus', pe.review_status,
      'reviewNote', coalesce(pe.review_note, ''),
      'reviewedAt', pe.reviewed_at,
      'createdAt', pe.created_at,
      'recordingCount', (SELECT count(*) FROM public.proctoring_recording_segments seg WHERE seg.voting_session_id = pe.voting_session_id AND seg.deleted_at IS NULL),
      'ballotAccepted', EXISTS (
        SELECT 1 FROM public.voter_status v
        WHERE v.election_id = pe.election_id AND v.student_user_id = pe.student_user_id AND v.has_voted = true
      )
    ) ORDER BY pe.created_at DESC)
    FROM (SELECT * FROM public.proctoring_events ORDER BY created_at DESC LIMIT 250) pe
    LEFT JOIN public.voting_sessions vs ON vs.id = pe.voting_session_id
    LEFT JOIN public.students st ON st.user_id = pe.student_user_id
    LEFT JOIN public.profiles sp ON sp.id = pe.student_user_id
    LEFT JOIN public.profiles revp ON revp.id = pe.reviewed_by
    LEFT JOIN public.profiles admp ON admp.id = vs.admin_decided_by
    LEFT JOIN public.elections e ON e.id = pe.election_id
  ), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.get_admin_proctoring_session_detail(p_session_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_res jsonb;
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  SELECT jsonb_build_object(
    'session', jsonb_build_object(
      'id', vs.id,
      'electionId', vs.election_id,
      'electionTitle', coalesce(e.title, '—'),
      'studentUserId', vs.student_user_id,
      'studentId', coalesce(st.student_id, '—'),
      'studentName', coalesce(sp.full_name, '—'),
      'department', coalesce(st.department, ''),
      'academicYear', coalesce(st.academic_year, ''),
      'status', vs.status,
      'sessionMode', vs.session_mode,
      'cameraConsentGranted', vs.camera_consent_granted,
      'micConsentGranted', vs.mic_consent_granted,
      'recordingConsentGranted', vs.recording_consent_granted,
      'audioRecordingConsentGranted', vs.audio_recording_consent_granted,
      'cameraState', vs.camera_state,
      'micState', vs.mic_state,
      'aiModelStatus', vs.ai_model_status,
      'recordingStatus', vs.recording_status,
      'deviceStatus', vs.device_status,
      'warningCount', vs.warning_count,
      'tabSwitchCount', vs.tab_switch_count,
      'windowBlurCount', vs.window_blur_count,
      'fullscreenExitCount', vs.fullscreen_exit_count,
      'faceAbsenceCount', vs.face_absence_count,
      'multiFaceCount', vs.multi_face_count,
      'gazeAdvisoryCount', vs.gaze_advisory_count,
      'noiseAlertCount', vs.noise_alert_count,
      'interruptionCount', vs.interruption_count,
      'suspensionReason', coalesce(vs.suspension_reason, vs.revocation_reason, ''),
      'adminDecision', coalesce(vs.admin_decision, ''),
      'adminDecisionReason', coalesce(vs.admin_decision_reason, ''),
      'adminReviewerName', coalesce(ap.full_name, ''),
      'adminDecidedAt', vs.admin_decided_at,
      'startedAt', vs.started_at,
      'lastSeenAt', vs.last_seen_at,
      'endedAt', vs.ended_at,
      'expiresAt', vs.expires_at,
      'ballotAccepted', EXISTS (
        SELECT 1 FROM public.voter_status v
        WHERE v.election_id = vs.election_id AND v.student_user_id = vs.student_user_id AND v.has_voted = true
      )
    ),
    'events', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', pe.id,
        'eventType', pe.event_type,
        'severity', pe.severity,
        'metadata', coalesce(pe.metadata, '{}'::jsonb),
        'reviewStatus', pe.review_status,
        'reviewNote', coalesce(pe.review_note, ''),
        'reviewerName', coalesce(rp.full_name, ''),
        'reviewedAt', pe.reviewed_at,
        'createdAt', pe.created_at
      ) ORDER BY pe.created_at DESC)
      FROM public.proctoring_events pe
      LEFT JOIN public.profiles rp ON rp.id = pe.reviewed_by
      WHERE pe.voting_session_id = vs.id
    ), '[]'::jsonb),
    'reviewHistory', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', rh.id,
        'decision', rh.decision,
        'reason', rh.reason,
        'decidedByName', coalesce(dp.full_name, 'Administrator'),
        'createdAt', rh.created_at
      ) ORDER BY rh.created_at DESC)
      FROM public.proctoring_review_history rh
      LEFT JOIN public.profiles dp ON dp.id = rh.decided_by
      WHERE rh.voting_session_id = vs.id
    ), '[]'::jsonb),
    'recordingSegments', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', seg.id,
        'segmentIndex', seg.segment_index,
        'mimeType', seg.mime_type,
        'byteSize', seg.byte_size,
        'durationMs', seg.duration_ms,
        'sha256Checksum', seg.sha256_checksum,
        'includesAudio', seg.includes_audio,
        'encryptionMode', seg.encryption_mode,
        'retentionExpiresAt', seg.retention_expires_at,
        'deletedAt', seg.deleted_at,
        'createdAt', seg.created_at
      ) ORDER BY seg.segment_index ASC)
      FROM public.proctoring_recording_segments seg
      WHERE seg.voting_session_id = vs.id
    ), '[]'::jsonb)
  )
  INTO v_res
  FROM public.voting_sessions vs
  LEFT JOIN public.elections e ON e.id = vs.election_id
  LEFT JOIN public.students st ON st.user_id = vs.student_user_id
  LEFT JOIN public.profiles sp ON sp.id = vs.student_user_id
  LEFT JOIN public.profiles ap ON ap.id = vs.admin_decided_by
  WHERE vs.id = p_session_id;

  IF v_res IS NULL THEN
    RAISE EXCEPTION 'Voting session not found.';
  END IF;

  RETURN v_res;
END;
$$;

REVOKE ALL ON FUNCTION public.proctoring_heartbeat(uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_admin_proctoring_session_detail(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.proctoring_heartbeat(uuid, jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_admin_proctoring_session_detail(uuid) TO authenticated, service_role;

-- Add new tables to Supabase Realtime publication cleanly
DO $$
DECLARE
  v_tbl text;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY['proctoring_recording_segments', 'proctoring_review_history']
  LOOP
    BEGIN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', v_tbl);
    EXCEPTION WHEN duplicate_object THEN
      NULL;
    END;
  END LOOP;
END $$;
