-- =====================================================================
-- Digital Vote - Phase 2: Secure Database Functions (SECURITY DEFINER)
-- File: sql/04_functions.sql
-- Run AFTER sql/03_rls.sql. Ask user confirmation before running.
-- =====================================================================

-- 1. start_voting(election_id)
CREATE OR REPLACE FUNCTION public.start_voting(p_election_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_student_id text;
  v_active boolean;
  v_el public.elections%ROWTYPE;
  v_vs public.voter_status%ROWTYPE;
  v_resumed boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  SELECT p.student_id, s.active
  INTO v_student_id, v_active
  FROM public.profiles p
  JOIN public.students s ON s.student_id = p.student_id
  WHERE p.id = v_uid
    AND p.role = 'student';

  IF v_student_id IS NULL OR v_active IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Only active students may vote.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_el.status <> 'active' OR now() < v_el.start_at OR now() > v_el.end_at THEN
    RAISE EXCEPTION 'Voting is not currently open for this election.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.election_eligibility
    WHERE election_id = p_election_id AND student_id = v_student_id
  ) THEN
    RAISE EXCEPTION 'You are not eligible to vote in this election.';
  END IF;

  SELECT * INTO v_vs
  FROM public.voter_status
  WHERE election_id = p_election_id AND user_id = v_uid
  FOR UPDATE;

  IF FOUND THEN
    IF v_vs.state = 'voted' THEN
      RAISE EXCEPTION 'You have already voted in this election.';
    ELSIF v_vs.state = 'cancelled' THEN
      RAISE EXCEPTION 'Your voting session was cancelled. Contact an administrator.';
    ELSIF v_vs.state = 'voting' THEN
      v_resumed := true;
      UPDATE public.voter_status
      SET updated_at = now()
      WHERE election_id = p_election_id AND user_id = v_uid;

      INSERT INTO public.proctoring_events (election_id, user_id, event_type, details)
      VALUES (p_election_id, v_uid, 'multiple_active_sessions', '{"source":"start_voting"}'::jsonb);
    ELSE
      UPDATE public.voter_status
      SET state = 'voting', updated_at = now()
      WHERE election_id = p_election_id AND user_id = v_uid;

      INSERT INTO public.proctoring_events (election_id, user_id, event_type, details)
      VALUES (p_election_id, v_uid, 'voting_started', '{}'::jsonb);
    END IF;
  ELSE
    INSERT INTO public.voter_status (election_id, user_id, state, updated_at)
    VALUES (p_election_id, v_uid, 'voting', now());

    INSERT INTO public.proctoring_events (election_id, user_id, event_type, details)
    VALUES (p_election_id, v_uid, 'voting_started', '{}'::jsonb);
  END IF;

  RETURN jsonb_build_object(
    'election_id', p_election_id,
    'state', 'voting',
    'resumed', v_resumed
  );
END;
$$;

-- 2. submit_ballot(election_id, choices jsonb)
-- Expects choices as {"<position_id>": <candidate_id>, ...}
CREATE OR REPLACE FUNCTION public.submit_ballot(p_election_id bigint, p_choices jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_student_id text;
  v_active boolean;
  v_el public.elections%ROWTYPE;
  v_vs public.voter_status%ROWTYPE;
  v_expected_positions integer;
  v_choice_count integer;
  v_key text;
  v_val text;
  v_pos_id bigint;
  v_cand_id bigint;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF p_choices IS NULL OR jsonb_typeof(p_choices) <> 'object' THEN
    RAISE EXCEPTION 'Invalid ballot format.';
  END IF;

  SELECT p.student_id, s.active
  INTO v_student_id, v_active
  FROM public.profiles p
  JOIN public.students s ON s.student_id = p.student_id
  WHERE p.id = v_uid
    AND p.role = 'student';

  IF v_student_id IS NULL OR v_active IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Only active students may submit a ballot.';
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

  -- Lock voter_status row for the duration of this transaction
  SELECT * INTO v_vs
  FROM public.voter_status
  WHERE election_id = p_election_id AND user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND OR v_vs.state <> 'voting' THEN
    RAISE EXCEPTION 'No active voting session found, or ballot already submitted.';
  END IF;

  SELECT count(*) INTO v_expected_positions
  FROM public.positions
  WHERE election_id = p_election_id;

  SELECT count(*) INTO v_choice_count
  FROM jsonb_object_keys(p_choices);

  IF v_expected_positions < 1 OR v_choice_count <> v_expected_positions THEN
    RAISE EXCEPTION 'Incomplete or invalid ballot: you must select one candidate for every position.';
  END IF;

  -- Validate every position and candidate belongs to THIS election, then insert anonymous ballots
  FOR v_key, v_val IN SELECT key, value FROM jsonb_each_text(p_choices)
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
    ) THEN
      RAISE EXCEPTION 'Selected candidate does not belong to this election position.';
    END IF;

    INSERT INTO public.ballots (election_id, position_id, candidate_id)
    VALUES (p_election_id, v_pos_id, v_cand_id);
  END LOOP;

  -- Mark voter as voted (no choice data stored anywhere on voter_status)
  UPDATE public.voter_status
  SET state = 'voted', updated_at = now()
  WHERE election_id = p_election_id AND user_id = v_uid;

  INSERT INTO public.proctoring_events (election_id, user_id, event_type, details)
  VALUES (p_election_id, v_uid, 'voting_submitted', '{}'::jsonb);

  INSERT INTO public.audit_logs (actor_id, actor_role, action, module, related_record, status)
  VALUES (v_uid, 'student', 'Ballot Submitted', 'Voting', 'election:' || p_election_id, 'success');

  RETURN jsonb_build_object(
    'success', true,
    'election_id', p_election_id,
    'submitted_at', now()
  );
END;
$$;

-- 3. cancel_voting(election_id, reason)
CREATE OR REPLACE FUNCTION public.cancel_voting(p_election_id bigint, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_vs public.voter_status%ROWTYPE;
  v_clean_reason text := left(trim(coalesce(p_reason, '')), 300);
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF length(v_clean_reason) < 3 THEN
    RAISE EXCEPTION 'A cancellation reason is required.';
  END IF;

  SELECT * INTO v_vs
  FROM public.voter_status
  WHERE election_id = p_election_id AND user_id = v_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.voter_status (election_id, user_id, state, cancel_reason, updated_at)
    VALUES (p_election_id, v_uid, 'cancelled', v_clean_reason, now());
  ELSIF v_vs.state = 'voted' THEN
    RAISE EXCEPTION 'Cannot cancel after vote submission.';
  ELSE
    UPDATE public.voter_status
    SET state = 'cancelled', cancel_reason = v_clean_reason, updated_at = now()
    WHERE election_id = p_election_id AND user_id = v_uid;
  END IF;

  INSERT INTO public.proctoring_events (election_id, user_id, event_type, details)
  VALUES (p_election_id, v_uid, 'voting_cancelled', jsonb_build_object('reason', v_clean_reason));

  INSERT INTO public.audit_logs (actor_id, actor_role, action, module, related_record, details, status)
  VALUES (v_uid, 'student', 'Voting Session Cancelled', 'Proctoring', 'election:' || p_election_id, jsonb_build_object('reason', v_clean_reason), 'blocked');
END;
$$;

-- 4. admin_reset_voter(election_id, user_id, reason)
CREATE OR REPLACE FUNCTION public.admin_reset_voter(p_election_id bigint, p_user_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_vs public.voter_status%ROWTYPE;
  v_clean_reason text := left(trim(coalesce(p_reason, '')), 300);
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  IF length(v_clean_reason) < 3 THEN
    RAISE EXCEPTION 'A non-empty reason is required to reset a voter.';
  END IF;

  SELECT * INTO v_vs
  FROM public.voter_status
  WHERE election_id = p_election_id AND user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Voter status record not found.';
  END IF;

  IF v_vs.state = 'voted' THEN
    RAISE EXCEPTION 'Cannot reset a student who has already voted.';
  END IF;

  UPDATE public.voter_status
  SET state = 'not_started', cancel_reason = NULL, updated_at = now()
  WHERE election_id = p_election_id AND user_id = p_user_id;

  INSERT INTO public.audit_logs (actor_id, actor_role, action, module, related_record, details, status)
  VALUES (
    v_admin_id,
    'admin',
    'Reset Voter Status',
    'Voting Monitor',
    'election:' || p_election_id,
    jsonb_build_object('target_user_id', p_user_id, 'previous_state', v_vs.state, 'reason', v_clean_reason),
    'success'
  );
END;
$$;

-- 5. activate_election(election_id)
CREATE OR REPLACE FUNCTION public.activate_election(p_election_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_el public.elections%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_el.status <> 'upcoming' THEN
    RAISE EXCEPTION 'Only upcoming elections can be activated.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.positions WHERE election_id = p_election_id) THEN
    RAISE EXCEPTION 'Add at least one position before activating.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.positions p
    WHERE p.election_id = p_election_id
      AND NOT EXISTS (SELECT 1 FROM public.candidates c WHERE c.position_id = p.id)
  ) THEN
    RAISE EXCEPTION 'Every position must have at least one candidate before activating.';
  END IF;

  UPDATE public.elections SET status = 'active' WHERE id = p_election_id;

  INSERT INTO public.audit_logs (actor_id, actor_role, action, module, related_record, status)
  VALUES (v_admin_id, 'admin', 'Activated Election: ' || v_el.title, 'Elections', 'election:' || p_election_id, 'success');
END;
$$;

-- 6. close_election(election_id)
CREATE OR REPLACE FUNCTION public.close_election(p_election_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_el public.elections%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_el.status <> 'active' THEN
    RAISE EXCEPTION 'Only active elections can be closed.';
  END IF;

  UPDATE public.elections SET status = 'closed' WHERE id = p_election_id;

  INSERT INTO public.audit_logs (actor_id, actor_role, action, module, related_record, status)
  VALUES (v_admin_id, 'admin', 'Closed Election: ' || v_el.title, 'Elections', 'election:' || p_election_id, 'success');
END;
$$;

-- 7. publish_results(election_id)
CREATE OR REPLACE FUNCTION public.publish_results(p_election_id bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_admin_id uuid := auth.uid();
  v_el public.elections%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  SELECT * INTO v_el FROM public.elections WHERE id = p_election_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Election not found.';
  END IF;

  IF v_el.status <> 'closed' THEN
    RAISE EXCEPTION 'Election must be closed before publishing results.';
  END IF;

  IF now() < v_el.end_at THEN
    RAISE EXCEPTION 'Results cannot be published before the election end time.';
  END IF;

  DELETE FROM public.results WHERE election_id = p_election_id;

  INSERT INTO public.results (election_id, position_id, candidate_id, vote_count, published_at)
  SELECT
    c.election_id,
    c.position_id,
    c.id AS candidate_id,
    count(b.id)::integer AS vote_count,
    now()
  FROM public.candidates c
  LEFT JOIN public.ballots b
    ON b.election_id = c.election_id
   AND b.position_id = c.position_id
   AND b.candidate_id = c.id
  WHERE c.election_id = p_election_id
  GROUP BY c.election_id, c.position_id, c.id;

  UPDATE public.elections SET status = 'published' WHERE id = p_election_id;

  INSERT INTO public.audit_logs (actor_id, actor_role, action, module, related_record, status)
  VALUES (v_admin_id, 'admin', 'Published Results: ' || v_el.title, 'Results', 'election:' || p_election_id, 'success');
END;
$$;

-- 8. get_election_stats() (public counts only, zero voter identities)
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
SET search_path = public, pg_temp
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
    (SELECT count(*) FROM public.candidates c WHERE c.election_id = e.id) AS candidate_count,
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

-- 9. get_live_results(election_id) (admin only, aggregated counts)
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
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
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
  GROUP BY p.id, p.title, p.sort_order, c.id, c.full_name, c.department_or_class, c.academic_year, c.photo_url
  ORDER BY p.sort_order ASC, vote_count DESC, c.id ASC;
END;
$$;

-- 10. log_admin_action(action, module, record, details, status)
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
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Administrator access required.';
  END IF;

  INSERT INTO public.audit_logs (actor_id, actor_role, action, module, related_record, details, status)
  VALUES (
    auth.uid(),
    'admin',
    left(trim(coalesce(p_action, '')), 200),
    left(trim(coalesce(p_module, '')), 100),
    left(p_related_record, 120),
    coalesce(p_details, '{}'::jsonb),
    CASE WHEN p_status IN ('success', 'failure', 'blocked') THEN p_status ELSE 'success' END
  );
END;
$$;

-- 11. log_proctoring_event(election_id, event_type, details) (rate limited)
CREATE OR REPLACE FUNCTION public.log_proctoring_event(
  p_election_id bigint,
  p_event_type text,
  p_details jsonb DEFAULT '{}'::jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_recent_count integer;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles WHERE id = v_uid AND role = 'student'
  ) THEN
    RAISE EXCEPTION 'Only student sessions may log proctoring events.';
  END IF;

  IF length(coalesce(p_details::text, '{}')) > 1000 THEN
    RAISE EXCEPTION 'Proctoring details payload too large.';
  END IF;

  SELECT count(*) INTO v_recent_count
  FROM public.proctoring_events
  WHERE user_id = v_uid
    AND election_id = p_election_id
    AND at >= now() - interval '1 minute';

  IF v_recent_count >= 20 THEN
    RAISE EXCEPTION 'Proctoring event rate limit exceeded.';
  END IF;

  INSERT INTO public.proctoring_events (election_id, user_id, event_type, details)
  VALUES (
    p_election_id,
    v_uid,
    left(trim(coalesce(p_event_type, 'unknown')), 60),
    coalesce(p_details, '{}'::jsonb)
  );
END;
$$;

-- =====================================================================
-- Function Permissions: revoke from PUBLIC/anon, grant to authenticated
-- =====================================================================
REVOKE ALL ON FUNCTION public.start_voting(bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.submit_ballot(bigint, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.cancel_voting(bigint, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.admin_reset_voter(bigint, uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.activate_election(bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.close_election(bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.publish_results(bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_election_stats() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_live_results(bigint) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.log_admin_action(text, text, text, jsonb, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.log_proctoring_event(bigint, text, jsonb) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.start_voting(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.submit_ballot(bigint, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_voting(bigint, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reset_voter(bigint, uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.activate_election(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.close_election(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.publish_results(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_election_stats() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_live_results(bigint) TO authenticated;
GRANT EXECUTE ON FUNCTION public.log_admin_action(text, text, text, jsonb, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.log_proctoring_event(bigint, text, jsonb) TO authenticated;
