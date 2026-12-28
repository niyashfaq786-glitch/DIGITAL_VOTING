-- =====================================================================
-- Digital Vote - Migration 0014:
--   1. Fix election & student deletion with nomination_history append-only guard
--   2. Auto-enable all proctoring access by default on all elections
--   3. Permanently cancel user voting on ANY proctoring violation & report to admin
--   4. Single-round-trip RPC bundles for landing, student portal & admin dashboard
-- =====================================================================

-- 1. Allow cascaded purge inside SECURITY DEFINER admin delete RPCs only
CREATE OR REPLACE FUNCTION private.prevent_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_temp
AS $$
BEGIN
  IF current_setting('app.allow_admin_purge', true) = 'on' AND TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Table %.% is append-only; UPDATE and DELETE are forbidden.', TG_TABLE_SCHEMA, TG_TABLE_NAME;
END;
$$;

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

CREATE OR REPLACE FUNCTION public.dv_prepare_delete_student(
  p_student_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
BEGIN
  IF p_student_user_id IS NULL THEN
    RAISE EXCEPTION 'student_user_id is required.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.candidates c
    JOIN public.nominations n ON n.id = c.nomination_id
    WHERE n.student_user_id = p_student_user_id
  ) THEN
    RAISE EXCEPTION 'Cannot delete student: student is registered as an election candidate.';
  END IF;

  PERFORM set_config('app.allow_admin_purge', 'on', true);

  DELETE FROM public.nomination_documents
    WHERE uploaded_by = p_student_user_id
       OR nomination_id IN (SELECT id FROM public.nominations WHERE student_user_id = p_student_user_id);
  DELETE FROM public.nomination_history
    WHERE actor_user_id = p_student_user_id
       OR nomination_id IN (SELECT id FROM public.nominations WHERE student_user_id = p_student_user_id);
  DELETE FROM public.nominations WHERE student_user_id = p_student_user_id;
  DELETE FROM public.proctoring_recording_segments WHERE student_user_id = p_student_user_id;
  DELETE FROM public.proctoring_events WHERE student_user_id = p_student_user_id;
  DELETE FROM public.voting_sessions WHERE student_user_id = p_student_user_id;
  DELETE FROM public.voter_status WHERE student_user_id = p_student_user_id;

  RETURN jsonb_build_object('prepared', true, 'user_id', p_student_user_id);
END;
$$;

REVOKE ALL ON FUNCTION public.dv_prepare_delete_student(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dv_prepare_delete_student(uuid) TO service_role;

-- 2. Auto-enable all proctoring protections across defaults & existing elections
ALTER TABLE public.election_proctoring_policies
  DROP CONSTRAINT IF EXISTS election_proctoring_policies_tab_switch_high_threshold_check;

ALTER TABLE public.election_proctoring_policies
  ADD CONSTRAINT election_proctoring_policies_tab_switch_high_threshold_check
  CHECK (tab_switch_high_threshold BETWEEN 1 AND 100);

ALTER TABLE public.election_proctoring_policies
  ALTER COLUMN proctoring_enabled SET DEFAULT true,
  ALTER COLUMN camera_required SET DEFAULT true,
  ALTER COLUMN microphone_required SET DEFAULT true,
  ALTER COLUMN ai_face_monitoring_enabled SET DEFAULT true,
  ALTER COLUMN multiple_face_detection_enabled SET DEFAULT true,
  ALTER COLUMN gaze_advisory_enabled SET DEFAULT true,
  ALTER COLUMN background_noise_monitoring_enabled SET DEFAULT true,
  ALTER COLUMN browser_monitoring_enabled SET DEFAULT true,
  ALTER COLUMN fullscreen_monitoring_enabled SET DEFAULT true,
  ALTER COLUMN tab_switch_medium_threshold SET DEFAULT 1,
  ALTER COLUMN tab_switch_high_threshold SET DEFAULT 1;

UPDATE public.election_proctoring_policies
SET proctoring_enabled = true,
    camera_required = true,
    microphone_required = true,
    ai_face_monitoring_enabled = true,
    multiple_face_detection_enabled = true,
    gaze_advisory_enabled = true,
    background_noise_monitoring_enabled = true,
    browser_monitoring_enabled = true,
    fullscreen_monitoring_enabled = true,
    tab_switch_medium_threshold = 1,
    tab_switch_high_threshold = 1,
    updated_at = now();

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
  tab_switch_medium_threshold,
  tab_switch_high_threshold
)
SELECT
  e.id, true, true, true, true, true, true, true, true, true, 1, 1
FROM public.elections e
WHERE NOT EXISTS (
  SELECT 1 FROM public.election_proctoring_policies p WHERE p.election_id = e.id
);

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
      'camera_required', true,
      'microphone_required', true,
      'ai_face_monitoring_enabled', true,
      'multiple_face_detection_enabled', true,
      'gaze_advisory_enabled', true,
      'background_noise_monitoring_enabled', true,
      'browser_monitoring_enabled', true,
      'fullscreen_monitoring_enabled', true,
      'video_recording_enabled', false,
      'audio_recording_enabled', false,
      'recording_retention_days', 7,
      'tab_switch_medium_threshold', 1,
      'tab_switch_high_threshold', 1,
      'face_absence_medium_seconds', 5,
      'face_absence_high_seconds', 8
    );
  END IF;

  RETURN to_jsonb(v_pol);
END;
$$;

-- 3. Permanently cancel user voting on ANY proctoring breach & report immediately to admin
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
  ORDER BY created_at DESC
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

CREATE OR REPLACE FUNCTION public.log_proctoring_event(
  p_session_id uuid,
  p_event_type text,
  p_severity smallint DEFAULT 4,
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
  v_ret_days integer := 30;
  v_ev_clean text := trim(coalesce(p_event_type, 'Proctoring violation'));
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

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Voting session not found.';
  END IF;

  IF v_sess.status = 'completed' THEN
    RETURN jsonb_build_object('session_id', v_sess.id, 'status', v_sess.status, 'warning_count', v_sess.warning_count);
  END IF;

  IF v_sess.status IN ('revoked', 'expired', 'cancelled', 'WITHDRAWN', 'ACCESS_SUSPENDED') THEN
    RETURN jsonb_build_object('session_id', v_sess.id, 'status', v_sess.status, 'warning_count', v_sess.warning_count);
  END IF;

  v_pol := public.get_election_proctoring_policy(v_sess.election_id);
  IF NOT coalesce((v_pol->>'proctoring_enabled')::boolean, true) THEN
    RETURN jsonb_build_object(
      'session_id', v_sess.id,
      'status', v_sess.status,
      'warning_count', v_sess.warning_count
    );
  END IF;

  SELECT coalesce((value->>'retention_days')::integer, 30)
  INTO v_ret_days
  FROM public.system_settings WHERE key = 'proctoring_policy';

  IF v_ev_lower LIKE '%tab%' THEN v_tab_inc := 1;
  ELSIF v_ev_lower LIKE '%blur%' OR v_ev_lower LIKE '%focus%' THEN v_blur_inc := 1;
  ELSIF v_ev_lower LIKE '%fullscreen%' THEN v_fs_inc := 1;
  END IF;

  v_new_warnings := v_sess.warning_count + 1;

  -- Report directly to admin in proctoring_events and audit_logs
  INSERT INTO public.proctoring_events (
    voting_session_id, election_id, student_user_id, event_type, severity, expires_at
  ) VALUES (
    v_sess.id, v_sess.election_id, v_uid, v_ev_clean,
    LEAST(4::smallint, GREATEST(2::smallint, coalesce(p_severity, 4::smallint))),
    now() + make_interval(days => v_ret_days)
  );

  -- Immediately and permanently cancel voting for this user on this election
  UPDATE public.voting_sessions
  SET warning_count = v_new_warnings,
      tab_switch_count = tab_switch_count + v_tab_inc,
      window_blur_count = window_blur_count + v_blur_inc,
      fullscreen_exit_count = fullscreen_exit_count + v_fs_inc,
      interruption_count = interruption_count + 1,
      status = 'ACCESS_SUSPENDED',
      session_mode = 'ENDED',
      ended_at = now(),
      revocation_reason = 'Voting permanently cancelled: ' || v_ev_clean,
      suspension_reason = 'Voting permanently cancelled: ' || v_ev_clean,
      suspension_event_type = v_ev_clean,
      suspended_at = coalesce(suspended_at, now()),
      last_seen_at = now()
  WHERE id = v_sess.id;

  PERFORM private.append_audit_log(
    v_uid, 'student', 'Voting cancelled by proctoring: ' || v_ev_clean, 'Security',
    'voting_session', v_sess.id::text, v_ev_clean, 'denied',
    jsonb_build_object('election_id', v_sess.election_id)
  );

  RETURN jsonb_build_object(
    'session_id', v_sess.id,
    'status', 'ACCESS_SUSPENDED',
    'warning_count', v_new_warnings,
    'reported_to_admin', true
  );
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

  -- Never overwrite a proctoring cancellation with a voluntary exit
  IF v_sess.status IN ('ACCESS_SUSPENDED', 'SUSPENDED_PENDING_REVIEW', 'suspended', 'revoked') THEN
    RETURN jsonb_build_object('session_id', v_sess.id, 'status', v_sess.status);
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

-- 4. Single-Round-Trip Fast RPC Bundles
CREATE OR REPLACE FUNCTION public.get_public_bootstrap_bundle()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'stats', public.get_public_landing_stats(),
    'settings', coalesce((
      SELECT jsonb_object_agg(key, value)
      FROM public.system_settings
      WHERE is_public = true
    ), '{}'::jsonb),
    'elections', coalesce((
      SELECT jsonb_agg(e_obj ORDER BY created_at DESC)
      FROM (
        SELECT
          e.created_at,
          jsonb_build_object(
            'id', e.id,
            'title', e.title,
            'description', e.description,
            'election_type', e.election_type,
            'status', e.status,
            'voting_starts_at', e.voting_starts_at,
            'voting_ends_at', e.voting_ends_at,
            'nomination_starts_at', e.nomination_starts_at,
            'nomination_ends_at', e.nomination_ends_at,
            'candidate_list_published', e.candidate_list_published,
            'results_published_at', e.results_published_at,
            'created_at', e.created_at,
            'positions', coalesce((
              SELECT jsonb_agg(to_jsonb(p) ORDER BY p.display_order ASC, p.id ASC)
              FROM public.positions p
              WHERE p.election_id = e.id
            ), '[]'::jsonb),
            'candidates', coalesce((
              SELECT jsonb_agg(jsonb_build_object(
                'id', c.id,
                'election_id', c.election_id,
                'position_id', c.position_id,
                'display_name', c.display_name,
                'department', c.department,
                'academic_year', c.academic_year,
                'manifesto', c.manifesto,
                'photo_path', c.photo_path,
                'is_published', c.is_published
              ))
              FROM public.candidates c
              WHERE c.election_id = e.id AND c.is_published = true
            ), '[]'::jsonb)
          ) AS e_obj
        FROM public.elections e
        WHERE e.election_type <> 'NominationDrive'
      ) sub
    ), '[]'::jsonb)
  );
$$;

CREATE OR REPLACE FUNCTION public.get_student_portal_bundle()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private, auth, pg_temp
AS $$
DECLARE
  v_uid uuid := (SELECT auth.uid());
  v_prof jsonb;
  v_stu jsonb;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Not signed in.';
  END IF;

  SELECT jsonb_build_object(
    'id', p.id, 'full_name', p.full_name, 'role', p.role,
    'account_status', p.account_status, 'avatar_url', p.avatar_url, 'department', p.department
  )
  INTO v_prof
  FROM public.profiles p WHERE p.id = v_uid;

  SELECT jsonb_build_object(
    'user_id', s.user_id, 'student_id', s.student_id, 'registered_email', s.registered_email,
    'department', s.department, 'programme', s.programme, 'academic_year', s.academic_year,
    'semester', s.semester, 'batch', s.batch, 'email_verified_at', s.email_verified_at
  )
  INTO v_stu
  FROM public.students s WHERE s.user_id = v_uid;

  RETURN jsonb_build_object(
    'profile', v_prof,
    'student', v_stu,
    'settings', coalesce((
      SELECT jsonb_object_agg(key, value) FROM public.system_settings WHERE is_public = true
    ), '{}'::jsonb),
    'elections', coalesce((
      SELECT jsonb_agg(e_obj ORDER BY created_at DESC)
      FROM (
        SELECT
          e.created_at,
          jsonb_build_object(
            'id', e.id,
            'title', e.title,
            'description', e.description,
            'election_type', e.election_type,
            'status', e.status,
            'voting_starts_at', e.voting_starts_at,
            'voting_ends_at', e.voting_ends_at,
            'nomination_starts_at', e.nomination_starts_at,
            'nomination_ends_at', e.nomination_ends_at,
            'candidate_list_published', e.candidate_list_published,
            'results_published_at', e.results_published_at,
            'created_at', e.created_at,
            'is_eligible', private.is_student_eligible_for_election(e.id, v_uid),
            'positions', coalesce((
              SELECT jsonb_agg(jsonb_build_object('id', p.id, 'election_id', p.election_id, 'title', p.title, 'display_order', p.display_order) ORDER BY p.display_order ASC)
              FROM public.positions p WHERE p.election_id = e.id
            ), '[]'::jsonb),
            'candidates', coalesce((
              SELECT jsonb_agg(jsonb_build_object(
                'id', c.id, 'election_id', c.election_id, 'position_id', c.position_id,
                'display_name', c.display_name, 'department', c.department,
                'academic_year', c.academic_year, 'manifesto', c.manifesto,
                'photo_path', c.photo_path, 'is_published', c.is_published
              ))
              FROM public.candidates c WHERE c.election_id = e.id AND c.is_published = true
            ), '[]'::jsonb)
          ) AS e_obj
        FROM public.elections e
      ) sub
    ), '[]'::jsonb),
    'voted_rows', coalesce((
      SELECT jsonb_agg(jsonb_build_object('election_id', vs.election_id, 'has_voted', vs.has_voted, 'voted_day', vs.voted_day))
      FROM public.voter_status vs
      WHERE vs.student_user_id = v_uid AND vs.has_voted = true
    ), '[]'::jsonb),
    'nominations', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', n.id, 'election_id', n.election_id, 'position_id', n.position_id,
        'manifesto', n.manifesto, 'status', n.status, 'review_reason', n.review_reason,
        'is_manual_exceptional', n.is_manual_exceptional, 'created_at', n.created_at, 'updated_at', n.updated_at,
        'election_title', e.title, 'position_title', pos.title
      ) ORDER BY n.created_at DESC)
      FROM public.nominations n
      LEFT JOIN public.elections e ON e.id = n.election_id
      LEFT JOIN public.positions pos ON pos.id = n.position_id
      WHERE n.student_user_id = v_uid
    ), '[]'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_admin_dashboard_bundle()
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
    'totalStudents', (SELECT count(*) FROM public.students),
    'verifiedStudents', (
      SELECT count(*) FROM public.students s
      JOIN public.profiles p ON p.id = s.user_id
      WHERE p.role = 'student' AND p.account_status <> 'disabled'
    ),
    'pendingStudents', (
      SELECT count(*) FROM public.students s
      JOIN public.profiles p ON p.id = s.user_id
      WHERE p.role = 'student' AND p.account_status = 'disabled'
    ),
    'activeOrUpcomingElections', (
      SELECT count(*) FROM public.elections
      WHERE election_type <> 'NominationDrive' AND status IN ('active', 'upcoming')
    ),
    'nominationsCount', (SELECT count(*) FROM public.nominations),
    'totalVotesCast', (SELECT count(*) FROM public.voter_status WHERE has_voted = true),
    'activeSessions', (
      SELECT count(*) FROM public.voting_sessions
      WHERE status = 'active' AND expires_at > now()
    ),
    'suspendedSessions', (
      SELECT count(*) FROM public.voting_sessions
      WHERE status IN ('suspended', 'SUSPENDED_PENDING_REVIEW', 'ACCESS_SUSPENDED')
    ),
    'openAlerts', (
      SELECT count(*) FROM public.proctoring_events
      WHERE review_status IN ('open', 'under_review')
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_public_bootstrap_bundle() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_student_portal_bundle() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_admin_dashboard_bundle() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.get_public_bootstrap_bundle() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_student_portal_bundle() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_admin_dashboard_bundle() TO authenticated, service_role;
