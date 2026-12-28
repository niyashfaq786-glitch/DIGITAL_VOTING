-- =====================================================================
-- Digital Vote - Migration 0012:
--   1. AI-Assisted Election Proctoring Policies, Sessions & Recording Segments
--      (Strictly advisory, ZERO ballot/choice references, private storage bucket)
--   2. Server-side Proctoring Suspension Enforcement inside submit_ballot
--   3. Fast single-round-trip student-login lookup bundle
--   4. Admin delete for ANY created election (admin_delete_election)
--   5. Bulletproof avatar storage bucket + update_own_avatar RPC
-- =====================================================================

-- 1. Election-Level Proctoring Policies (Zero ballot references)
CREATE TABLE IF NOT EXISTS public.election_proctoring_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id bigint NOT NULL UNIQUE REFERENCES public.elections(id) ON DELETE CASCADE,
  proctoring_enabled boolean NOT NULL DEFAULT true,
  camera_required boolean NOT NULL DEFAULT false,
  microphone_required boolean NOT NULL DEFAULT false,
  ai_face_monitoring_enabled boolean NOT NULL DEFAULT true,
  multiple_face_detection_enabled boolean NOT NULL DEFAULT true,
  gaze_advisory_enabled boolean NOT NULL DEFAULT false,
  background_noise_monitoring_enabled boolean NOT NULL DEFAULT true,
  browser_monitoring_enabled boolean NOT NULL DEFAULT true,
  fullscreen_monitoring_enabled boolean NOT NULL DEFAULT true,
  video_recording_enabled boolean NOT NULL DEFAULT false,
  audio_recording_enabled boolean NOT NULL DEFAULT false,
  recording_retention_days integer NOT NULL DEFAULT 7
    CHECK (recording_retention_days BETWEEN 1 AND 30),
  tab_switch_medium_threshold integer NOT NULL DEFAULT 2
    CHECK (tab_switch_medium_threshold BETWEEN 1 AND 50),
  tab_switch_high_threshold integer NOT NULL DEFAULT 5
    CHECK (tab_switch_high_threshold BETWEEN 2 AND 100),
  face_absence_medium_seconds integer NOT NULL DEFAULT 10
    CHECK (face_absence_medium_seconds BETWEEN 3 AND 120),
  face_absence_high_seconds integer NOT NULL DEFAULT 25
    CHECK (face_absence_high_seconds BETWEEN 5 AND 300),
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_dv_proctoring_tab_thresholds
    CHECK (tab_switch_high_threshold >= tab_switch_medium_threshold),
  CONSTRAINT chk_dv_proctoring_face_thresholds
    CHECK (face_absence_high_seconds >= face_absence_medium_seconds)
);

DROP TRIGGER IF EXISTS trg_election_proctoring_policies_updated_at ON public.election_proctoring_policies;
CREATE TRIGGER trg_election_proctoring_policies_updated_at
  BEFORE UPDATE ON public.election_proctoring_policies
  FOR EACH ROW EXECUTE FUNCTION private.touch_updated_at();

CREATE INDEX IF NOT EXISTS idx_election_proctoring_policies_elec
  ON public.election_proctoring_policies (election_id);

-- 2. Extend voting_sessions for consent, device readiness, counters & admin suspension review
ALTER TABLE public.voting_sessions
  DROP CONSTRAINT IF EXISTS voting_sessions_status_check;

ALTER TABLE public.voting_sessions
  ADD CONSTRAINT voting_sessions_status_check CHECK (
    status IN (
      'active',
      'paused',
      'suspended',
      'SUSPENDED_PENDING_REVIEW',
      'ACCESS_SUSPENDED',
      'REVOTE_AUTHORIZED',
      'completed',
      'revoked',
      'expired',
      'cancelled',
      'WITHDRAWN'
    )
  );

ALTER TABLE public.voting_sessions
  ADD COLUMN IF NOT EXISTS session_mode text NOT NULL DEFAULT 'AWAITING_CONSENT',
  ADD COLUMN IF NOT EXISTS camera_consent_granted boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS mic_consent_granted boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS recording_consent_granted boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS audio_recording_consent_granted boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS camera_state text NOT NULL DEFAULT 'NOT_REQUESTED',
  ADD COLUMN IF NOT EXISTS mic_state text NOT NULL DEFAULT 'NOT_REQUESTED',
  ADD COLUMN IF NOT EXISTS ai_model_status text NOT NULL DEFAULT 'IDLE',
  ADD COLUMN IF NOT EXISTS recording_status text NOT NULL DEFAULT 'DISABLED',
  ADD COLUMN IF NOT EXISTS tab_switch_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS window_blur_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fullscreen_exit_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS interruption_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS suspension_reason text,
  ADD COLUMN IF NOT EXISTS suspension_event_type text,
  ADD COLUMN IF NOT EXISTS suspended_at timestamptz,
  ADD COLUMN IF NOT EXISTS admin_decision text,
  ADD COLUMN IF NOT EXISTS admin_decision_reason text,
  ADD COLUMN IF NOT EXISTS admin_decided_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS admin_decided_at timestamptz;

ALTER TABLE public.voting_sessions
  DROP CONSTRAINT IF EXISTS chk_vsess_session_mode,
  DROP CONSTRAINT IF EXISTS chk_vsess_camera_state,
  DROP CONSTRAINT IF EXISTS chk_vsess_mic_state,
  DROP CONSTRAINT IF EXISTS chk_vsess_ai_model_status,
  DROP CONSTRAINT IF EXISTS chk_vsess_recording_status,
  DROP CONSTRAINT IF EXISTS chk_vsess_admin_decision;

ALTER TABLE public.voting_sessions
  ADD CONSTRAINT chk_vsess_session_mode CHECK (
    session_mode IN ('AWAITING_CONSENT', 'BROWSER_ONLY', 'CAMERA_MIC_ADVISORY', 'ACCESSIBLE_FALLBACK', 'WITHDRAWN', 'ENDED')
  ),
  ADD CONSTRAINT chk_vsess_camera_state CHECK (
    camera_state IN ('NOT_REQUESTED', 'GRANTED', 'DENIED', 'UNAVAILABLE', 'ERROR')
  ),
  ADD CONSTRAINT chk_vsess_mic_state CHECK (
    mic_state IN ('NOT_REQUESTED', 'GRANTED', 'DENIED', 'UNAVAILABLE', 'ERROR')
  ),
  ADD CONSTRAINT chk_vsess_ai_model_status CHECK (
    ai_model_status IN ('IDLE', 'LOADING', 'READY', 'UNSUPPORTED', 'ERROR', 'DISABLED')
  ),
  ADD CONSTRAINT chk_vsess_recording_status CHECK (
    recording_status IN ('DISABLED', 'RECORDING', 'STOPPED', 'BLOCKED_NO_KMS', 'ERROR')
  ),
  ADD CONSTRAINT chk_vsess_admin_decision CHECK (
    admin_decision IS NULL OR admin_decision IN ('APPROVE_RESUME', 'KEEP_SUSPENDED', 'AUTHORIZE_REVOTE', 'SUSPEND_ACCESS')
  );

DROP INDEX IF EXISTS uq_vsess_live_student_election;
CREATE UNIQUE INDEX uq_vsess_live_student_election
  ON public.voting_sessions (election_id, student_user_id)
  WHERE status IN ('active', 'paused', 'suspended', 'SUSPENDED_PENDING_REVIEW', 'ACCESS_SUSPENDED');

CREATE INDEX IF NOT EXISTS idx_vsess_suspicious_queue
  ON public.voting_sessions (election_id, suspended_at DESC, started_at DESC)
  WHERE status IN ('suspended', 'SUSPENDED_PENDING_REVIEW', 'ACCESS_SUSPENDED', 'REVOTE_AUTHORIZED')
     OR warning_count > 0;

-- 3. Private Proctoring Recording Segments Table + Private Storage Bucket
CREATE TABLE IF NOT EXISTS public.proctoring_recording_segments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  voting_session_id uuid NOT NULL REFERENCES public.voting_sessions(id) ON DELETE CASCADE,
  student_user_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE CASCADE,
  segment_index integer NOT NULL CHECK (segment_index >= 0),
  storage_path text NOT NULL UNIQUE CHECK (
    length(trim(storage_path)) BETWEEN 5 AND 500
    AND storage_path !~* '^https?://'
    AND position('..' IN storage_path) = 0
    AND position(chr(92) IN storage_path) = 0
    AND left(storage_path, 1) <> '/'
  ),
  mime_type text NOT NULL CHECK (mime_type IN ('video/webm', 'video/mp4', 'application/octet-stream')),
  byte_size bigint NOT NULL CHECK (byte_size > 0 AND byte_size <= 52428800),
  duration_ms integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  sha256_checksum text NOT NULL CHECK (sha256_checksum ~ '^[0-9a-f]{64}$'),
  includes_audio boolean NOT NULL DEFAULT false,
  encryption_mode text NOT NULL DEFAULT 'AES_256_GCM_SERVER_KEY'
    CHECK (encryption_mode IN ('AES_256_GCM_SERVER_KEY')),
  retention_expires_at timestamptz NOT NULL,
  cleanup_attempts integer NOT NULL DEFAULT 0 CHECK (cleanup_attempts >= 0),
  last_cleanup_error text,
  last_cleanup_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_dv_proc_rec_segment_order UNIQUE (voting_session_id, segment_index)
);

CREATE INDEX IF NOT EXISTS idx_dv_proc_rec_session
  ON public.proctoring_recording_segments (voting_session_id, segment_index ASC);
CREATE INDEX IF NOT EXISTS idx_dv_proc_rec_retention
  ON public.proctoring_recording_segments (retention_expires_at)
  WHERE deleted_at IS NULL;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'proctoring-recordings',
  'proctoring-recordings',
  false,
  52428800,
  ARRAY['application/octet-stream']
)
ON CONFLICT (id) DO UPDATE SET
  public = false,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Expand avatars bucket limit cleanly (5 MB + common image MIME types)
UPDATE storage.buckets
SET file_size_limit = 5242880,
    allowed_mime_types = ARRAY['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif']
WHERE id = 'avatars';

-- RLS on new tables
REVOKE ALL ON public.election_proctoring_policies, public.proctoring_recording_segments FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.election_proctoring_policies, public.proctoring_recording_segments TO authenticated;
GRANT ALL ON public.election_proctoring_policies, public.proctoring_recording_segments TO service_role;

ALTER TABLE public.election_proctoring_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.proctoring_recording_segments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "proc_policy_admin_or_student_read" ON public.election_proctoring_policies;
CREATE POLICY "proc_policy_admin_or_student_read" ON public.election_proctoring_policies
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_active_admin_mfa())
    OR (
      (SELECT private.is_verified_active_student())
      AND EXISTS (
        SELECT 1 FROM public.elections e
        WHERE e.id = election_proctoring_policies.election_id
          AND e.status IN ('active', 'upcoming')
      )
    )
  );

DROP POLICY IF EXISTS "proc_rec_admin_read" ON public.proctoring_recording_segments;
CREATE POLICY "proc_rec_admin_read" ON public.proctoring_recording_segments
  FOR SELECT TO authenticated
  USING ((SELECT private.is_active_admin_mfa()));

-- 4. Expired Segment & Stale Session Maintenance Helpers (service_role only)
CREATE OR REPLACE FUNCTION public.list_expired_proctoring_segments(
  p_limit integer DEFAULT 200
)
RETURNS TABLE (
  id uuid,
  election_id bigint,
  voting_session_id uuid,
  storage_path text,
  cleanup_attempts integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    seg.id,
    seg.election_id,
    seg.voting_session_id,
    seg.storage_path,
    seg.cleanup_attempts
  FROM public.proctoring_recording_segments seg
  JOIN public.voting_sessions sess ON sess.id = seg.voting_session_id
  WHERE seg.deleted_at IS NULL
    AND seg.retention_expires_at <= now()
    AND sess.status <> 'active'
  ORDER BY seg.retention_expires_at ASC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500));
$$;

REVOKE ALL ON FUNCTION public.list_expired_proctoring_segments(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_expired_proctoring_segments(integer) TO service_role;

CREATE OR REPLACE FUNCTION public.finalize_stale_proctoring_sessions(
  p_stale_after_minutes integer DEFAULT 30,
  p_limit integer DEFAULT 200
)
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH stale AS (
    SELECT sess.id
    FROM public.voting_sessions sess
    JOIN public.elections e ON e.id = sess.election_id
    WHERE sess.status = 'active'
      AND (
        e.status <> 'active'
        OR sess.last_seen_at <= now() - make_interval(mins => GREATEST(10, LEAST(COALESCE(p_stale_after_minutes, 30), 1440)))
      )
    ORDER BY sess.last_seen_at ASC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500))
    FOR UPDATE OF sess SKIP LOCKED
  ),
  upd AS (
    UPDATE public.voting_sessions sess
    SET status = 'expired',
        session_mode = 'ENDED',
        recording_status = CASE WHEN sess.recording_status = 'RECORDING' THEN 'STOPPED' ELSE sess.recording_status END,
        recording_consent_granted = false,
        audio_recording_consent_granted = false,
        ended_at = now()
    FROM stale
    WHERE sess.id = stale.id
    RETURNING sess.id
  )
  SELECT count(*)::integer FROM upd;
$$;

REVOKE ALL ON FUNCTION public.finalize_stale_proctoring_sessions(integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_stale_proctoring_sessions(integer, integer) TO service_role;

-- 5. Fast Student Login Single-Round-Trip Lookup (service_role only)
CREATE OR REPLACE FUNCTION private.dv_student_login_bundle(
  p_student_id text,
  p_ip text,
  p_max_attempts integer DEFAULT 5,
  p_lockout_seconds integer DEFAULT 300
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_ip_rl jsonb;
  v_id_rl jsonb;
  v_rec record;
BEGIN
  v_ip_rl := private.check_rate_limit('student_login_ip', coalesce(p_ip, 'unknown'), GREATEST(15, p_max_attempts * 3), 300, p_lockout_seconds);
  IF NOT (v_ip_rl->>'allowed')::boolean THEN
    RETURN jsonb_build_object('rate_limited', true, 'retry_after_seconds', (v_ip_rl->>'retry_after_seconds')::integer);
  END IF;

  v_id_rl := private.check_rate_limit('student_login_id', coalesce(p_ip, 'unknown') || ':' || lower(trim(coalesce(p_student_id, ''))), p_max_attempts, 300, p_lockout_seconds);
  IF NOT (v_id_rl->>'allowed')::boolean THEN
    RETURN jsonb_build_object('rate_limited', true, 'retry_after_seconds', (v_id_rl->>'retry_after_seconds')::integer);
  END IF;

  SELECT
    s.user_id,
    s.student_id,
    s.department,
    s.programme,
    s.academic_year,
    s.semester,
    s.batch,
    s.email_verified_at,
    p.full_name,
    p.role,
    p.account_status,
    p.avatar_url,
    u.email AS auth_email,
    (u.email_confirmed_at IS NOT NULL) AS auth_confirmed
  INTO v_rec
  FROM public.students s
  JOIN public.profiles p ON p.id = s.user_id
  JOIN auth.users u ON u.id = s.user_id
  WHERE s.student_id = trim(p_student_id);

  IF NOT FOUND OR v_rec.role <> 'student' THEN
    RETURN jsonb_build_object('found', false, 'attempts', coalesce((v_id_rl->>'attempts')::integer, 1));
  END IF;

  IF NOT v_rec.auth_confirmed THEN
    UPDATE auth.users SET email_confirmed_at = now() WHERE id = v_rec.user_id AND email_confirmed_at IS NULL;
  END IF;

  IF v_rec.account_status = 'pending_verification' OR v_rec.email_verified_at IS NULL THEN
    PERFORM set_config('app.trusted_profile_write', 'on', true);
    UPDATE public.students SET email_verified_at = coalesce(email_verified_at, now()) WHERE user_id = v_rec.user_id;
    UPDATE public.profiles SET account_status = 'active' WHERE id = v_rec.user_id AND account_status = 'pending_verification';
    v_rec.account_status := 'active';
  END IF;

  RETURN jsonb_build_object(
    'found', true,
    'rate_limited', false,
    'attempts', coalesce((v_id_rl->>'attempts')::integer, 1),
    'user_id', v_rec.user_id,
    'student_id', v_rec.student_id,
    'auth_email', v_rec.auth_email,
    'full_name', v_rec.full_name,
    'account_status', v_rec.account_status,
    'department', v_rec.department,
    'programme', v_rec.programme,
    'academic_year', v_rec.academic_year,
    'semester', v_rec.semester,
    'batch', v_rec.batch,
    'avatar_url', v_rec.avatar_url
  );
END;
$$;

REVOKE ALL ON FUNCTION private.dv_student_login_bundle(text, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.dv_student_login_bundle(text, text, integer, integer) TO service_role;

-- 6. Election Proctoring Policy RPCs
CREATE OR REPLACE FUNCTION public.get_election_proctoring_policy(p_election_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_pol public.election_proctoring_policies%ROWTYPE;
BEGIN
  IF v_uid IS NULL OR (NOT private.is_verified_active_student() AND NOT private.is_active_admin_mfa()) THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  SELECT * INTO v_pol FROM public.election_proctoring_policies WHERE election_id = p_election_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'election_id', p_election_id,
      'proctoring_enabled', true,
      'camera_required', false,
      'microphone_required', false,
      'ai_face_monitoring_enabled', true,
      'multiple_face_detection_enabled', true,
      'gaze_advisory_enabled', false,
      'background_noise_monitoring_enabled', true,
      'browser_monitoring_enabled', true,
      'fullscreen_monitoring_enabled', true,
      'video_recording_enabled', false,
      'audio_recording_enabled', false,
      'recording_retention_days', 7,
      'tab_switch_medium_threshold', 2,
      'tab_switch_high_threshold', 5,
      'face_absence_medium_seconds', 10,
      'face_absence_high_seconds', 25
    );
  END IF;

  RETURN to_jsonb(v_pol);
END;
$$;

CREATE OR REPLACE FUNCTION public.upsert_election_proctoring_policy(
  p_election_id bigint,
  p_policy jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_actor uuid := (SELECT auth.uid());
  v_row public.election_proctoring_policies%ROWTYPE;
  v_tab_med integer := LEAST(50, GREATEST(1, coalesce((p_policy->>'tab_switch_medium_threshold')::integer, 2)));
  v_tab_high integer := LEAST(100, GREATEST(2, coalesce((p_policy->>'tab_switch_high_threshold')::integer, 5)));
  v_face_med integer := LEAST(120, GREATEST(3, coalesce((p_policy->>'face_absence_medium_seconds')::integer, 10)));
  v_face_high integer := LEAST(300, GREATEST(5, coalesce((p_policy->>'face_absence_high_seconds')::integer, 25)));
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.elections WHERE id = p_election_id) THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_tab_high < v_tab_med THEN v_tab_high := v_tab_med; END IF;
  IF v_face_high < v_face_med THEN v_face_high := v_face_med; END IF;

  INSERT INTO public.election_proctoring_policies (
    election_id,
    proctoring_enabled,
    camera_required,
    microphone_required,
    ai_face_monitoring_enabled,
    multiple_face_detection_enabled,
    gaze_advisory_enabled,
    background_noise_monitoring_enabled,
    browser_monitoring_enabled,
    fullscreen_monitoring_enabled,
    video_recording_enabled,
    audio_recording_enabled,
    recording_retention_days,
    tab_switch_medium_threshold,
    tab_switch_high_threshold,
    face_absence_medium_seconds,
    face_absence_high_seconds,
    updated_by
  ) VALUES (
    p_election_id,
    coalesce((p_policy->>'proctoring_enabled')::boolean, true),
    coalesce((p_policy->>'camera_required')::boolean, false),
    coalesce((p_policy->>'microphone_required')::boolean, false),
    coalesce((p_policy->>'ai_face_monitoring_enabled')::boolean, true),
    coalesce((p_policy->>'multiple_face_detection_enabled')::boolean, true),
    coalesce((p_policy->>'gaze_advisory_enabled')::boolean, false),
    coalesce((p_policy->>'background_noise_monitoring_enabled')::boolean, true),
    coalesce((p_policy->>'browser_monitoring_enabled')::boolean, true),
    coalesce((p_policy->>'fullscreen_monitoring_enabled')::boolean, true),
    coalesce((p_policy->>'video_recording_enabled')::boolean, false),
    coalesce((p_policy->>'audio_recording_enabled')::boolean, false),
    LEAST(30, GREATEST(1, coalesce((p_policy->>'recording_retention_days')::integer, 7))),
    v_tab_med,
    v_tab_high,
    v_face_med,
    v_face_high,
    v_actor
  )
  ON CONFLICT (election_id) DO UPDATE SET
    proctoring_enabled = EXCLUDED.proctoring_enabled,
    camera_required = EXCLUDED.camera_required,
    microphone_required = EXCLUDED.microphone_required,
    ai_face_monitoring_enabled = EXCLUDED.ai_face_monitoring_enabled,
    multiple_face_detection_enabled = EXCLUDED.multiple_face_detection_enabled,
    gaze_advisory_enabled = EXCLUDED.gaze_advisory_enabled,
    background_noise_monitoring_enabled = EXCLUDED.background_noise_monitoring_enabled,
    browser_monitoring_enabled = EXCLUDED.browser_monitoring_enabled,
    fullscreen_monitoring_enabled = EXCLUDED.fullscreen_monitoring_enabled,
    video_recording_enabled = EXCLUDED.video_recording_enabled,
    audio_recording_enabled = EXCLUDED.audio_recording_enabled,
    recording_retention_days = EXCLUDED.recording_retention_days,
    tab_switch_medium_threshold = EXCLUDED.tab_switch_medium_threshold,
    tab_switch_high_threshold = EXCLUDED.tab_switch_high_threshold,
    face_absence_medium_seconds = EXCLUDED.face_absence_medium_seconds,
    face_absence_high_seconds = EXCLUDED.face_absence_high_seconds,
    updated_by = v_actor,
    updated_at = now()
  RETURNING * INTO v_row;

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Updated election proctoring policy', 'Security',
    'election', p_election_id::text, NULL, 'success'
  );

  RETURN to_jsonb(v_row);
END;
$$;

-- 7. Student Proctoring Session Consent & State Update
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

  IF NOT FOUND OR v_sess.status IN ('completed', 'revoked', 'expired', 'cancelled', 'WITHDRAWN') THEN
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
    'mic_consent_granted', v_sess.mic_consent_granted
  );
END;
$$;

-- 8. Upgrade start_voting to return election proctoring policy + enforce suspended lock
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
    AND status IN ('active', 'paused', 'suspended', 'SUSPENDED_PENDING_REVIEW', 'ACCESS_SUSPENDED')
  FOR UPDATE;

  IF FOUND THEN
    IF v_sess.status IN ('suspended', 'SUSPENDED_PENDING_REVIEW', 'ACCESS_SUSPENDED') THEN
      RAISE EXCEPTION 'PROCTORING_SUSPENDED: Your voting session is suspended pending administrator review.';
    END IF;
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
    CASE WHEN coalesce((v_policy->>'camera_required')::boolean, false) THEN 'AWAITING_CONSENT' ELSE 'BROWSER_ONLY' END,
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

-- 9. Upgrade log_proctoring_event to track tab/blur/fullscreen/face counters & thresholds
DROP FUNCTION IF EXISTS public.log_proctoring_event(uuid, text, smallint);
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

-- 10. Upgrade review_proctoring_event to support TRUSTVOTE decisions + legacy actions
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
  v_norm text;
BEGIN
  IF v_actor IS NULL OR NOT private.is_active_admin_mfa() THEN
    RAISE EXCEPTION 'Unauthorised.';
  END IF;

  IF length(v_note) = 0 THEN
    RAISE EXCEPTION 'A review note is required.';
  END IF;

  v_norm := CASE upper(trim(p_action))
    WHEN 'APPROVE_RESUME' THEN 'reactivate'
    WHEN 'REACTIVATE' THEN 'reactivate'
    WHEN 'FALSE_POSITIVE' THEN 'false_positive'
    WHEN 'KEEP_SUSPENDED' THEN 'confirm_violation'
    WHEN 'SUSPEND_ACCESS' THEN 'confirm_violation'
    WHEN 'CONFIRM_VIOLATION' THEN 'confirm_violation'
    WHEN 'AUTHORIZE_REVOTE' THEN 'reactivate'
    ELSE ''
  END;

  IF v_norm = '' THEN
    RAISE EXCEPTION 'Invalid action.';
  END IF;

  SELECT * INTO v_ev FROM public.proctoring_events WHERE id = p_event_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Proctoring event not found.';
  END IF;

  IF v_norm = 'reactivate' THEN
    IF EXISTS (
      SELECT 1 FROM public.voter_status
      WHERE election_id = v_ev.election_id AND student_user_id = v_ev.student_user_id AND has_voted = true
    ) THEN
      RAISE EXCEPTION 'Cannot reactivate: ballot already accepted.';
    END IF;

    UPDATE public.voting_sessions
    SET status = 'active',
        warning_count = 1,
        admin_decision = CASE WHEN upper(trim(p_action)) = 'AUTHORIZE_REVOTE' THEN 'AUTHORIZE_REVOTE' ELSE 'APPROVE_RESUME' END,
        admin_decision_reason = v_note,
        admin_decided_by = v_actor,
        admin_decided_at = now(),
        last_seen_at = now()
    WHERE id = v_ev.voting_session_id
      AND status IN ('paused', 'suspended', 'SUSPENDED_PENDING_REVIEW')
      AND expires_at > now();
  ELSIF v_norm = 'confirm_violation' THEN
    UPDATE public.voting_sessions
    SET status = CASE WHEN upper(trim(p_action)) = 'SUSPEND_ACCESS' THEN 'ACCESS_SUSPENDED' ELSE 'revoked' END,
        ended_at = now(),
        revocation_reason = v_note,
        admin_decision = CASE WHEN upper(trim(p_action)) = 'SUSPEND_ACCESS' THEN 'SUSPEND_ACCESS' ELSE 'KEEP_SUSPENDED' END,
        admin_decision_reason = v_note,
        admin_decided_by = v_actor,
        admin_decided_at = now()
    WHERE id = v_ev.voting_session_id
      AND status IN ('active', 'paused', 'suspended', 'SUSPENDED_PENDING_REVIEW');
  END IF;

  UPDATE public.proctoring_events
  SET review_status = CASE
        WHEN v_norm = 'reactivate' THEN 'resolved'
        WHEN v_norm = 'false_positive' THEN 'false_positive'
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

-- 11. Upgrade submit_ballot with Migration 028 FOR SHARE Proctoring Enforcement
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

  -- Lock all proctoring/voting sessions for (election_id, student_user_id) FOR SHARE
  -- so concurrent admin/automated suspension cannot race past ballot acceptance.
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
  IF v_has_pol AND v_pol.proctoring_enabled AND v_pol.camera_required THEN
    IF v_sess.session_mode <> 'ACCESSIBLE_FALLBACK' AND (
      NOT v_sess.camera_consent_granted
      OR (v_pol.microphone_required AND NOT v_sess.mic_consent_granted)
    ) THEN
      RAISE EXCEPTION 'PROCTORING_REQUIRED: Required camera/microphone proctoring consent or accessible fallback is missing.'
        USING ERRCODE = '42501';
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

-- 12. Admin Delete Any Created Election (upcoming, active, closed, or published)
DROP POLICY IF EXISTS "elections_admin_delete_upcoming" ON public.elections;
CREATE POLICY "elections_admin_delete" ON public.elections FOR DELETE TO authenticated
  USING ((SELECT private.is_active_admin_mfa()));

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

  DELETE FROM private.ballots WHERE election_id = p_election_id;
  DELETE FROM public.election_results WHERE election_id = p_election_id;
  DELETE FROM public.candidates WHERE election_id = p_election_id;
  DELETE FROM public.elections WHERE id = p_election_id;

  PERFORM private.append_audit_log(
    v_actor, 'admin', 'Deleted election: ' || v_elec.title, 'Elections',
    'election', p_election_id::text, NULLIF(trim(coalesce(p_reason, '')), ''), 'success'
  );

  RETURN jsonb_build_object('deleted', true, 'election_id', p_election_id, 'title', v_elec.title);
END;
$$;

-- 13. Reliable Avatar Path Saver (for both students & active admins)
CREATE OR REPLACE FUNCTION public.update_own_avatar(p_avatar_path text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_path text := trim(coalesce(p_avatar_path, ''));
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in.';
  END IF;

  IF length(v_path) = 0 OR position('..' IN v_path) > 0 OR split_part(v_path, '/', 1) <> v_uid::text THEN
    RAISE EXCEPTION 'Invalid avatar storage path.';
  END IF;

  PERFORM set_config('app.trusted_profile_write', 'on', true);

  UPDATE public.profiles
  SET avatar_url = v_path,
      updated_at = now()
  WHERE id = v_uid;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Profile not found.';
  END IF;

  RETURN jsonb_build_object('avatar_url', v_path);
END;
$$;

-- Privileges for new/updated RPCs
REVOKE ALL ON FUNCTION public.get_election_proctoring_policy(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.upsert_election_proctoring_policy(bigint, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.update_proctoring_session_consent(uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.start_voting(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.log_proctoring_event(uuid, text, smallint, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.review_proctoring_event(bigint, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.submit_ballot(uuid, uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_delete_election(bigint, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.update_own_avatar(text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.get_election_proctoring_policy(bigint) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.upsert_election_proctoring_policy(bigint, jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.update_proctoring_session_consent(uuid, jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.start_voting(bigint) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.log_proctoring_event(uuid, text, smallint, jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.review_proctoring_event(bigint, text, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.submit_ballot(uuid, uuid, jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_delete_election(bigint, text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.update_own_avatar(text) TO authenticated, service_role;
