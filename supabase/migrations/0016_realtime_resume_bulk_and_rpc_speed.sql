-- =====================================================================
-- Digital Vote - Migration 0016:
--   1. Fix review_proctoring_event resume from ACCESS_SUSPENDED / revoked
--      & heal already-resolved ACCESS_SUSPENDED unvoted sessions
--   2. Bulk student deletion purge helper (dv_prepare_delete_students_bulk)
--   3. Single-round-trip Admin RPC bundles (elections, students, nominations,
--      monitor, proctoring) for instant UI response
--   4. Enable Supabase Realtime publication for live updates without reload
-- =====================================================================

-- 1. Heal any unvoted voting_sessions whose latest proctoring alert was already resolved
UPDATE public.voting_sessions vs
SET status = 'active',
    session_mode = CASE
      WHEN EXISTS (
        SELECT 1 FROM public.election_proctoring_policies ep
        WHERE ep.election_id = vs.election_id AND ep.proctoring_enabled = true AND ep.camera_required = true
      ) THEN 'AWAITING_CONSENT'
      ELSE 'BROWSER_ONLY'
    END,
    ended_at = NULL,
    revocation_reason = NULL,
    suspension_reason = NULL,
    suspension_event_type = NULL,
    suspended_at = NULL,
    warning_count = 0,
    expires_at = GREATEST(vs.expires_at, now() + interval '15 minutes'),
    admin_decision = coalesce(vs.admin_decision, 'APPROVE_RESUME'),
    admin_decided_at = coalesce(vs.admin_decided_at, now()),
    last_seen_at = now()
WHERE vs.status IN ('ACCESS_SUSPENDED', 'SUSPENDED_PENDING_REVIEW', 'suspended', 'revoked')
  AND NOT EXISTS (
    SELECT 1 FROM public.voter_status v
    WHERE v.election_id = vs.election_id AND v.student_user_id = vs.student_user_id AND v.has_voted = true
  )
  AND EXISTS (
    SELECT 1 FROM public.proctoring_events pe
    WHERE pe.voting_session_id = vs.id AND pe.review_status = 'resolved'
  );

-- 2. Fix review_proctoring_event so APPROVE_RESUME / reactivate properly unlocks ACCESS_SUSPENDED sessions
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
  v_cam_req boolean := true;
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

    SELECT coalesce(ep.proctoring_enabled AND ep.camera_required, true)
    INTO v_cam_req
    FROM public.election_proctoring_policies ep
    WHERE ep.election_id = v_ev.election_id;

    -- Unlock ALL suspended/cancelled unvoted sessions for this student+election so start_voting succeeds cleanly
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
        admin_decision = CASE WHEN upper(trim(p_action)) = 'AUTHORIZE_REVOTE' THEN 'AUTHORIZE_REVOTE' ELSE 'APPROVE_RESUME' END,
        admin_decision_reason = v_note,
        admin_decided_by = v_actor,
        admin_decided_at = now(),
        last_seen_at = now()
    WHERE election_id = v_ev.election_id
      AND student_user_id = v_ev.student_user_id
      AND status IN ('paused', 'suspended', 'SUSPENDED_PENDING_REVIEW', 'ACCESS_SUSPENDED', 'revoked');

    UPDATE public.proctoring_events
    SET review_status = 'resolved',
        review_note = v_note,
        reviewed_by = v_actor,
        reviewed_at = now()
    WHERE voting_session_id = v_ev.voting_session_id
      AND review_status IN ('open', 'under_review')
      AND id <> p_event_id;
  ELSIF v_norm = 'confirm_violation' THEN
    UPDATE public.voting_sessions
    SET status = CASE WHEN upper(trim(p_action)) = 'SUSPEND_ACCESS' THEN 'ACCESS_SUSPENDED' ELSE 'revoked' END,
        session_mode = 'ENDED',
        ended_at = coalesce(ended_at, now()),
        revocation_reason = v_note,
        suspension_reason = v_note,
        admin_decision = CASE WHEN upper(trim(p_action)) = 'SUSPEND_ACCESS' THEN 'SUSPEND_ACCESS' ELSE 'KEEP_SUSPENDED' END,
        admin_decision_reason = v_note,
        admin_decided_by = v_actor,
        admin_decided_at = now()
    WHERE id = v_ev.voting_session_id
      AND status IN ('active', 'paused', 'suspended', 'SUSPENDED_PENDING_REVIEW', 'ACCESS_SUSPENDED');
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
    'proctoring_event', p_event_id::text, v_note, 'success',
    jsonb_build_object('election_id', v_ev.election_id, 'session_id', v_ev.voting_session_id)
  );

  RETURN jsonb_build_object('event_id', p_event_id, 'action', p_action, 'resumed', v_norm = 'reactivate');
END;
$$;

-- 3. Bulk student purge helper (service_role only)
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

-- 4. Single-Round-Trip Fast Admin RPC Bundles
CREATE OR REPLACE FUNCTION public.get_admin_elections_bundle()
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
    SELECT jsonb_agg(e_obj ORDER BY created_at DESC)
    FROM (
      SELECT
        e.created_at,
        jsonb_build_object(
          'id', e.id,
          'title', e.title,
          'description', coalesce(e.description, ''),
          'type', e.election_type,
          'status', e.status,
          'startDate', coalesce(e.voting_starts_at::text, 'TBD'),
          'endDate', coalesce(e.voting_ends_at::text, 'TBD'),
          'nomStart', coalesce(e.nomination_starts_at::text, ''),
          'nomEnd', coalesce(e.nomination_ends_at::text, ''),
          'candidateListPublished', e.candidate_list_published,
          'positions', coalesce((
            SELECT jsonb_agg(jsonb_build_object('id', p.id, 'election_id', p.election_id, 'title', p.title, 'display_order', p.display_order) ORDER BY p.display_order ASC)
            FROM public.positions p WHERE p.election_id = e.id
          ), '[]'::jsonb),
          'candidates', (SELECT count(*) FROM public.candidates c WHERE c.election_id = e.id AND c.is_published = true),
          'votes', (SELECT count(*) FROM public.voter_status vs WHERE vs.election_id = e.id AND vs.has_voted = true)
        ) AS e_obj
      FROM public.elections e
    ) sub
  ), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.get_admin_students_bundle()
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
    'students', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'userId', s.user_id,
        'studentId', s.student_id,
        'fullName', coalesce(p.full_name, '—'),
        'email', coalesce(s.registered_email, ''),
        'department', coalesce(s.department, ''),
        'programme', coalesce(s.programme, ''),
        'academicYear', coalesce(s.academic_year, ''),
        'semester', coalesce(s.semester, ''),
        'batch', coalesce(s.batch, ''),
        'accountStatus', CASE WHEN p.account_status = 'disabled' THEN 'disabled' ELSE 'active' END,
        'emailVerifiedAt', s.email_verified_at,
        'lastVerificationSentAt', s.last_verification_sent_at,
        'votedCount', (SELECT count(*) FROM public.voter_status vs WHERE vs.student_user_id = s.user_id AND vs.has_voted = true)
      ) ORDER BY s.student_id ASC)
      FROM public.students s
      LEFT JOIN public.profiles p ON p.id = s.user_id
    ), '[]'::jsonb),
    'catalog', coalesce((SELECT value FROM public.system_settings WHERE key = 'academic_catalog'), '{}'::jsonb),
    'collegeIdentity', coalesce((SELECT value FROM public.system_settings WHERE key = 'college_identity'), '{}'::jsonb)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_admin_nominations_bundle()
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
    'pools', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', e.id,
        'title', e.title,
        'type', e.election_type,
        'status', e.status,
        'nomStart', coalesce(e.nomination_starts_at::text, ''),
        'nomEnd', coalesce(e.nomination_ends_at::text, ''),
        'candidateListPublished', e.candidate_list_published,
        'positions', coalesce((
          SELECT jsonb_agg(jsonb_build_object('id', p.id, 'election_id', p.election_id, 'title', p.title, 'display_order', p.display_order) ORDER BY p.display_order ASC)
          FROM public.positions p WHERE p.election_id = e.id
        ), '[]'::jsonb)
      ) ORDER BY e.created_at DESC)
      FROM public.elections e
    ), '[]'::jsonb),
    'nominations', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id', n.id,
        'election_id', n.election_id,
        'position_id', n.position_id,
        'student_user_id', n.student_user_id,
        'manifesto', n.manifesto,
        'status', n.status,
        'review_reason', n.review_reason,
        'is_manual_exceptional', n.is_manual_exceptional,
        'reviewed_at', n.reviewed_at,
        'created_at', n.created_at,
        'studentId', coalesce(s.student_id, '—'),
        'name', coalesce(pr.full_name, 'Student'),
        'dept', coalesce(s.department, ''),
        'year', coalesce(s.academic_year, ''),
        'electionTitle', coalesce(e.title, '—'),
        'position', coalesce(pos.title, '—'),
        'docs', coalesce((
          SELECT jsonb_agg(jsonb_build_object('id', d.id, 'nomination_id', d.nomination_id, 'storage_path', d.storage_path, 'file_name', d.file_name, 'mime_type', d.mime_type, 'byte_size', d.byte_size))
          FROM public.nomination_documents d WHERE d.nomination_id = n.id
        ), '[]'::jsonb),
        'history', coalesce((
          SELECT jsonb_agg(jsonb_build_object('nomination_id', h.nomination_id, 'actor_user_id', h.actor_user_id, 'action', h.action, 'reason', h.reason, 'created_at', h.created_at, 'actorName', coalesce(ap.full_name, 'System')) ORDER BY h.created_at ASC)
          FROM public.nomination_history h LEFT JOIN public.profiles ap ON ap.id = h.actor_user_id
          WHERE h.nomination_id = n.id
        ), '[]'::jsonb)
      ) ORDER BY n.created_at DESC)
      FROM public.nominations n
      LEFT JOIN public.students s ON s.user_id = n.student_user_id
      LEFT JOIN public.profiles pr ON pr.id = n.student_user_id
      LEFT JOIN public.elections e ON e.id = n.election_id
      LEFT JOIN public.positions pos ON pos.id = n.position_id
    ), '[]'::jsonb)
  );
END;
$$;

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
        'status', vs.status,
        'sessionMode', coalesce(vs.session_mode, 'BROWSER_ONLY'),
        'startedAt', vs.started_at,
        'expiresAt', vs.expires_at,
        'lastSeenAt', vs.last_seen_at,
        'endedAt', vs.ended_at,
        'warningCount', coalesce(vs.warning_count, 0),
        'tabSwitchCount', coalesce(vs.tab_switch_count, 0),
        'windowBlurCount', coalesce(vs.window_blur_count, 0),
        'fullscreenExitCount', coalesce(vs.fullscreen_exit_count, 0),
        'interruptionCount', coalesce(vs.interruption_count, 0),
        'revocationReason', coalesce(vs.revocation_reason, vs.suspension_reason, ''),
        'ballotAccepted', EXISTS (
          SELECT 1 FROM public.voter_status v
          WHERE v.election_id = vs.election_id AND v.student_user_id = vs.student_user_id AND v.has_voted = true
        )
      ) ORDER BY vs.last_seen_at DESC)
      FROM (SELECT * FROM public.voting_sessions ORDER BY last_seen_at DESC LIMIT 100) vs
      LEFT JOIN public.students st ON st.user_id = vs.student_user_id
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
      'tabSwitchCount', coalesce(vs.tab_switch_count, 0),
      'windowBlurCount', coalesce(vs.window_blur_count, 0),
      'fullscreenExitCount', coalesce(vs.fullscreen_exit_count, 0),
      'interruptionCount', coalesce(vs.interruption_count, 0),
      'suspensionReason', coalesce(vs.suspension_reason, ''),
      'adminDecision', coalesce(vs.admin_decision, ''),
      'electionId', pe.election_id,
      'electionTitle', coalesce(e.title, '—'),
      'studentUserId', pe.student_user_id,
      'studentId', coalesce(st.student_id, '—'),
      'eventType', pe.event_type,
      'severity', coalesce(pe.severity, 1),
      'reviewStatus', pe.review_status,
      'reviewNote', coalesce(pe.review_note, ''),
      'reviewedAt', pe.reviewed_at,
      'createdAt', pe.created_at,
      'ballotAccepted', EXISTS (
        SELECT 1 FROM public.voter_status v
        WHERE v.election_id = pe.election_id AND v.student_user_id = pe.student_user_id AND v.has_voted = true
      )
    ) ORDER BY pe.created_at DESC)
    FROM (SELECT * FROM public.proctoring_events ORDER BY created_at DESC LIMIT 200) pe
    LEFT JOIN public.voting_sessions vs ON vs.id = pe.voting_session_id
    LEFT JOIN public.students st ON st.user_id = pe.student_user_id
    LEFT JOIN public.elections e ON e.id = pe.election_id
  ), '[]'::jsonb);
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_elections_bundle() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_admin_students_bundle() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_admin_nominations_bundle() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_admin_monitor_bundle() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_admin_proctoring_bundle() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.get_admin_elections_bundle() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_admin_students_bundle() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_admin_nominations_bundle() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_admin_monitor_bundle() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_admin_proctoring_bundle() TO authenticated, service_role;

-- 5. Enable Supabase Realtime Publication on public tables (ballots remain strictly isolated)
DO $$
DECLARE
  v_tbl text;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY[
    'elections',
    'positions',
    'candidates',
    'nominations',
    'voter_status',
    'voting_sessions',
    'proctoring_events',
    'election_results',
    'students',
    'admin_registration_requests',
    'system_settings'
  ]
  LOOP
    BEGIN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', v_tbl);
    EXCEPTION WHEN duplicate_object THEN
      NULL;
    END;
  END LOOP;
END $$;
