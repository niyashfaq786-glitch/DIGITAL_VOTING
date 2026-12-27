-- =====================================================================
-- Digital Vote - Migration 0004: Helper Functions, Triggers, RLS Policies & Storage
-- =====================================================================

-- 1. Drop legacy unused private functions if present from earlier drafts
DROP FUNCTION IF EXISTS private.append_audit_log(uuid, text, text, text, text, jsonb, text) CASCADE;
DROP FUNCTION IF EXISTS private.check_rate_limit(text, text, integer, integer, integer) CASCADE;
DROP FUNCTION IF EXISTS private.consume_two_person_approval(bigint, text, text, text) CASCADE;
DROP FUNCTION IF EXISTS private.current_student_id() CASCADE;
DROP FUNCTION IF EXISTS private.guard_election_mutation() CASCADE;
DROP FUNCTION IF EXISTS private.guard_position_mutation() CASCADE;
DROP FUNCTION IF EXISTS private.guard_profile_update() CASCADE;
DROP FUNCTION IF EXISTS private.guard_student_mutation() CASCADE;
DROP FUNCTION IF EXISTS private.is_admin() CASCADE;
DROP FUNCTION IF EXISTS private.is_election_admin() CASCADE;
DROP FUNCTION IF EXISTS private.is_super_admin() CASCADE;
DROP FUNCTION IF EXISTS private.is_verified_active_student() CASCADE;
DROP FUNCTION IF EXISTS private.mfa_required_for_admins() CASCADE;
DROP FUNCTION IF EXISTS private.prevent_audit_log_mutation() CASCADE;
DROP FUNCTION IF EXISTS private.prevent_nomination_history_mutation() CASCADE;
DROP FUNCTION IF EXISTS private.sanitize_audit_details(jsonb) CASCADE;

-- =====================================================================
-- 2. Private Security Helper Functions (NOT exposed via PostgREST)
-- =====================================================================

CREATE OR REPLACE FUNCTION private.is_active_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.role = 'admin'
      AND p.account_status = 'active'
  );
$$;

CREATE OR REPLACE FUNCTION private.is_active_admin_mfa()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.role = 'admin'
      AND p.account_status = 'active'
      AND (
        COALESCE(
          (SELECT (value->>'require_admin_totp_mfa')::boolean FROM public.system_settings WHERE key = 'security_policies'),
          true
        ) = false
        OR COALESCE((auth.jwt()->>'aal'), '') = 'aal2'
      )
  );
$$;

CREATE OR REPLACE FUNCTION private.is_verified_active_student()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    JOIN public.students s ON s.user_id = p.id
    WHERE p.id = (SELECT auth.uid())
      AND p.role = 'student'
      AND p.account_status = 'active'
      AND s.email_verified_at IS NOT NULL
  );
$$;

CREATE OR REPLACE FUNCTION private.is_student_eligible_for_election(
  p_election_id bigint,
  p_student_user_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_student record;
  v_elig record;
BEGIN
  SELECT p.role, p.account_status, s.department, s.programme, s.academic_year, s.semester, s.email_verified_at
  INTO v_student
  FROM public.profiles p
  JOIN public.students s ON s.user_id = p.id
  WHERE p.id = p_student_user_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_student.role <> 'student' OR v_student.account_status <> 'active' OR v_student.email_verified_at IS NULL THEN
    RETURN false;
  END IF;

  SELECT * INTO v_elig
  FROM public.election_eligibility ee
  WHERE ee.election_id = p_election_id;

  IF NOT FOUND THEN
    RETURN true;
  END IF;

  IF COALESCE(array_length(v_elig.departments, 1), 0) > 0
     AND NOT (v_student.department = ANY(v_elig.departments)) THEN
    RETURN false;
  END IF;

  IF COALESCE(array_length(v_elig.programmes, 1), 0) > 0
     AND (v_student.programme IS NULL OR NOT (v_student.programme = ANY(v_elig.programmes))) THEN
    RETURN false;
  END IF;

  IF COALESCE(array_length(v_elig.academic_years, 1), 0) > 0
     AND NOT (v_student.academic_year = ANY(v_elig.academic_years)) THEN
    RETURN false;
  END IF;

  IF COALESCE(array_length(v_elig.semesters, 1), 0) > 0
     AND (v_student.semester IS NULL OR NOT (v_student.semester = ANY(v_elig.semesters))) THEN
    RETURN false;
  END IF;

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION private.sanitize_audit_metadata(p_meta jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_temp
AS $$
DECLARE
  v_result jsonb := '{}'::jsonb;
  v_key text;
  v_val jsonb;
BEGIN
  IF p_meta IS NULL OR jsonb_typeof(p_meta) <> 'object' THEN
    RETURN '{}'::jsonb;
  END IF;

  FOR v_key, v_val IN SELECT key, value FROM jsonb_each(p_meta)
  LOOP
    IF lower(v_key) ~ '(password|pass|secret|token|apikey|service_role|choice|ballot|selections|candidate_id|voted_for)' THEN
      v_result := v_result || jsonb_build_object(v_key, '[REDACTED]');
    ELSIF jsonb_typeof(v_val) = 'object' THEN
      v_result := v_result || jsonb_build_object(v_key, private.sanitize_audit_metadata(v_val));
    ELSE
      v_result := v_result || jsonb_build_object(v_key, v_val);
    END IF;
  END LOOP;

  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION private.append_audit_log(
  p_actor_user_id uuid,
  p_actor_role text,
  p_action text,
  p_module text,
  p_target_type text DEFAULT NULL,
  p_target_id text DEFAULT NULL,
  p_reason text DEFAULT NULL,
  p_outcome text DEFAULT 'success',
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
BEGIN
  INSERT INTO public.audit_logs (
    actor_user_id, actor_role, action, module, target_type, target_id, reason, outcome, metadata
  ) VALUES (
    p_actor_user_id,
    p_actor_role,
    p_action,
    p_module,
    p_target_type,
    p_target_id,
    p_reason,
    p_outcome,
    private.sanitize_audit_metadata(p_metadata)
  );
END;
$$;

CREATE OR REPLACE FUNCTION private.check_rate_limit(
  p_scope text,
  p_subject_key text,
  p_max_attempts integer,
  p_window_seconds integer,
  p_lockout_seconds integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = private, pg_temp
AS $$
DECLARE
  v_row private.rate_limits%ROWTYPE;
  v_now timestamptz := now();
BEGIN
  INSERT INTO private.rate_limits (scope, subject_key, window_started_at, attempt_count, locked_until)
  VALUES (p_scope, p_subject_key, v_now, 0, NULL)
  ON CONFLICT (scope, subject_key) DO NOTHING;

  SELECT * INTO v_row
  FROM private.rate_limits
  WHERE scope = p_scope AND subject_key = p_subject_key
  FOR UPDATE;

  IF v_row.locked_until IS NOT NULL AND v_row.locked_until > v_now THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'retry_after_seconds', GREATEST(1, ceil(extract(epoch FROM (v_row.locked_until - v_now)))::integer)
    );
  END IF;

  IF v_row.window_started_at + make_interval(secs => p_window_seconds) <= v_now THEN
    UPDATE private.rate_limits
    SET window_started_at = v_now, attempt_count = 1, locked_until = NULL
    WHERE scope = p_scope AND subject_key = p_subject_key;
    RETURN jsonb_build_object('allowed', true, 'attempts', 1);
  END IF;

  IF v_row.attempt_count + 1 > p_max_attempts THEN
    UPDATE private.rate_limits
    SET attempt_count = v_row.attempt_count + 1,
        locked_until = v_now + make_interval(secs => p_lockout_seconds)
    WHERE scope = p_scope AND subject_key = p_subject_key;
    RETURN jsonb_build_object('allowed', false, 'retry_after_seconds', p_lockout_seconds);
  END IF;

  UPDATE private.rate_limits
  SET attempt_count = v_row.attempt_count + 1
  WHERE scope = p_scope AND subject_key = p_subject_key;

  RETURN jsonb_build_object('allowed', true, 'attempts', v_row.attempt_count + 1);
END;
$$;

REVOKE ALL ON FUNCTION private.is_active_admin() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.is_active_admin_mfa() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.is_verified_active_student() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.is_student_eligible_for_election(bigint, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.sanitize_audit_metadata(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.append_audit_log(uuid, text, text, text, text, text, text, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.check_rate_limit(text, text, integer, integer, integer) FROM PUBLIC;

GRANT USAGE ON SCHEMA private TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_active_admin() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.is_active_admin_mfa() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.is_verified_active_student() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.is_student_eligible_for_election(bigint, uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.sanitize_audit_metadata(jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION private.append_audit_log(uuid, text, text, text, text, text, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION private.check_rate_limit(text, text, integer, integer, integer) TO service_role;

-- =====================================================================
-- 3. Integrity & Sync Triggers
-- =====================================================================

CREATE OR REPLACE FUNCTION private.touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.prevent_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Table %.% is append-only; UPDATE and DELETE are forbidden.', TG_TABLE_SCHEMA, TG_TABLE_NAME;
END;
$$;

CREATE OR REPLACE FUNCTION private.guard_profile_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, auth, pg_temp
AS $$
DECLARE
  v_jwt_role text := COALESCE(current_setting('request.jwt.claim.role', true), '');
  v_trusted text := COALESCE(current_setting('app.trusted_profile_write', true), '');
BEGIN
  IF v_jwt_role IN ('anon', 'authenticated') AND v_trusted <> 'on' THEN
    IF NEW.role IS DISTINCT FROM OLD.role
       OR NEW.account_status IS DISTINCT FROM OLD.account_status
       OR NEW.staff_id IS DISTINCT FROM OLD.staff_id THEN
      RAISE EXCEPTION 'Privilege-sensitive profile columns cannot be modified directly.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.sync_auth_email_verified()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
BEGIN
  IF NEW.email_confirmed_at IS NOT NULL AND OLD.email_confirmed_at IS NULL THEN
    PERFORM set_config('app.trusted_profile_write', 'on', true);

    UPDATE public.students
    SET email_verified_at = NEW.email_confirmed_at,
        updated_at = now()
    WHERE user_id = NEW.id
      AND email_verified_at IS NULL;

    UPDATE public.profiles
    SET account_status = 'active',
        updated_at = now()
    WHERE id = NEW.id
      AND role = 'student'
      AND account_status = 'pending_verification';

    -- Admin applicants still require active-admin approval even after email confirmation
    UPDATE public.admin_registration_requests
    SET email_verified_at = NEW.email_confirmed_at,
        updated_at = now()
    WHERE user_id = NEW.id
      AND email_verified_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_profiles_updated_at ON public.profiles;
CREATE TRIGGER trg_profiles_updated_at BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION private.touch_updated_at();

DROP TRIGGER IF EXISTS trg_students_updated_at ON public.students;
CREATE TRIGGER trg_students_updated_at BEFORE UPDATE ON public.students FOR EACH ROW EXECUTE FUNCTION private.touch_updated_at();

DROP TRIGGER IF EXISTS trg_admin_req_updated_at ON public.admin_registration_requests;
CREATE TRIGGER trg_admin_req_updated_at BEFORE UPDATE ON public.admin_registration_requests FOR EACH ROW EXECUTE FUNCTION private.touch_updated_at();

DROP TRIGGER IF EXISTS trg_elections_updated_at ON public.elections;
CREATE TRIGGER trg_elections_updated_at BEFORE UPDATE ON public.elections FOR EACH ROW EXECUTE FUNCTION private.touch_updated_at();

DROP TRIGGER IF EXISTS trg_eligibility_updated_at ON public.election_eligibility;
CREATE TRIGGER trg_eligibility_updated_at BEFORE UPDATE ON public.election_eligibility FOR EACH ROW EXECUTE FUNCTION private.touch_updated_at();

DROP TRIGGER IF EXISTS trg_nominations_updated_at ON public.nominations;
CREATE TRIGGER trg_nominations_updated_at BEFORE UPDATE ON public.nominations FOR EACH ROW EXECUTE FUNCTION private.touch_updated_at();

DROP TRIGGER IF EXISTS trg_settings_updated_at ON public.system_settings;
CREATE TRIGGER trg_settings_updated_at BEFORE UPDATE ON public.system_settings FOR EACH ROW EXECUTE FUNCTION private.touch_updated_at();

DROP TRIGGER IF EXISTS trg_profiles_guard ON public.profiles;
CREATE TRIGGER trg_profiles_guard BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION private.guard_profile_update();

DROP TRIGGER IF EXISTS trg_audit_append_only ON public.audit_logs;
CREATE TRIGGER trg_audit_append_only BEFORE UPDATE OR DELETE ON public.audit_logs FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

DROP TRIGGER IF EXISTS trg_admin_hist_append_only ON public.admin_approval_history;
CREATE TRIGGER trg_admin_hist_append_only BEFORE UPDATE OR DELETE ON public.admin_approval_history FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

DROP TRIGGER IF EXISTS trg_nom_hist_append_only ON public.nomination_history;
CREATE TRIGGER trg_nom_hist_append_only BEFORE UPDATE OR DELETE ON public.nomination_history FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

DROP TRIGGER IF EXISTS trg_auth_email_verified ON auth.users;
CREATE TRIGGER trg_auth_email_verified AFTER UPDATE OF email_confirmed_at ON auth.users FOR EACH ROW EXECUTE FUNCTION private.sync_auth_email_verified();

-- =====================================================================
-- 4. Table Privileges & Row-Level Security Policies
-- =====================================================================

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT SELECT ON public.elections, public.positions, public.candidates, public.election_results, public.system_settings TO anon;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO authenticated;
GRANT UPDATE (full_name, avatar_url, department, phone) ON public.profiles TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.elections, public.positions, public.election_eligibility TO authenticated;
GRANT UPDATE ON public.system_settings TO authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated, service_role;

-- profiles
CREATE POLICY "profiles_select_own_or_admin" ON public.profiles FOR SELECT TO authenticated
  USING (id = (SELECT auth.uid()) OR (SELECT private.is_active_admin_mfa()));
CREATE POLICY "profiles_update_own" ON public.profiles FOR UPDATE TO authenticated
  USING (id = (SELECT auth.uid()))
  WITH CHECK (id = (SELECT auth.uid()));

-- students (students see only own row; active MFA admins see roster)
CREATE POLICY "students_select_own_or_admin" ON public.students FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()) OR (SELECT private.is_active_admin_mfa()));

-- admin_registration_requests (applicant sees own status; active MFA admins see queue)
CREATE POLICY "admin_req_select_own_or_admin" ON public.admin_registration_requests FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid()) OR (SELECT private.is_active_admin_mfa()));

-- admin_approval_history
CREATE POLICY "admin_hist_select_own_or_admin" ON public.admin_approval_history FOR SELECT TO authenticated
  USING (
    (SELECT private.is_active_admin_mfa())
    OR EXISTS (
      SELECT 1 FROM public.admin_registration_requests r
      WHERE r.id = request_id AND r.user_id = (SELECT auth.uid())
    )
  );

-- elections
CREATE POLICY "elections_select_public" ON public.elections FOR SELECT TO anon, authenticated
  USING (election_type <> 'NominationDrive' OR (SELECT private.is_verified_active_student()) OR (SELECT private.is_active_admin_mfa()));
CREATE POLICY "elections_admin_insert" ON public.elections FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.is_active_admin_mfa()));
CREATE POLICY "elections_admin_update" ON public.elections FOR UPDATE TO authenticated
  USING ((SELECT private.is_active_admin_mfa()))
  WITH CHECK ((SELECT private.is_active_admin_mfa()));
CREATE POLICY "elections_admin_delete_upcoming" ON public.elections FOR DELETE TO authenticated
  USING ((SELECT private.is_active_admin_mfa()) AND status = 'upcoming');

-- positions
CREATE POLICY "positions_select_all" ON public.positions FOR SELECT TO anon, authenticated
  USING (true);
CREATE POLICY "positions_admin_insert" ON public.positions FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.is_active_admin_mfa()));
CREATE POLICY "positions_admin_update" ON public.positions FOR UPDATE TO authenticated
  USING ((SELECT private.is_active_admin_mfa()))
  WITH CHECK ((SELECT private.is_active_admin_mfa()));
CREATE POLICY "positions_admin_delete" ON public.positions FOR DELETE TO authenticated
  USING ((SELECT private.is_active_admin_mfa()));

-- election_eligibility
CREATE POLICY "elig_select_verified_or_admin" ON public.election_eligibility FOR SELECT TO authenticated
  USING ((SELECT private.is_verified_active_student()) OR (SELECT private.is_active_admin_mfa()));
CREATE POLICY "elig_admin_insert" ON public.election_eligibility FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.is_active_admin_mfa()));
CREATE POLICY "elig_admin_update" ON public.election_eligibility FOR UPDATE TO authenticated
  USING ((SELECT private.is_active_admin_mfa()))
  WITH CHECK ((SELECT private.is_active_admin_mfa()));
CREATE POLICY "elig_admin_delete" ON public.election_eligibility FOR DELETE TO authenticated
  USING ((SELECT private.is_active_admin_mfa()));

-- nominations
CREATE POLICY "nominations_select_own_or_admin" ON public.nominations FOR SELECT TO authenticated
  USING (student_user_id = (SELECT auth.uid()) OR (SELECT private.is_active_admin_mfa()));

-- nomination_history
CREATE POLICY "nom_hist_select_own_or_admin" ON public.nomination_history FOR SELECT TO authenticated
  USING (
    (SELECT private.is_active_admin_mfa())
    OR EXISTS (
      SELECT 1 FROM public.nominations n
      WHERE n.id = nomination_id AND n.student_user_id = (SELECT auth.uid())
    )
  );

-- nomination_documents
CREATE POLICY "nom_docs_select_own_or_admin" ON public.nomination_documents FOR SELECT TO authenticated
  USING (
    (SELECT private.is_active_admin_mfa())
    OR EXISTS (
      SELECT 1 FROM public.nominations n
      WHERE n.id = nomination_id AND n.student_user_id = (SELECT auth.uid())
    )
  );

-- candidates
CREATE POLICY "candidates_select_published_or_admin" ON public.candidates FOR SELECT TO anon, authenticated
  USING (is_published = true OR (SELECT private.is_active_admin_mfa()));

-- voter_status (own participation only, or active MFA admin aggregate views)
CREATE POLICY "voter_status_select_own_or_admin" ON public.voter_status FOR SELECT TO authenticated
  USING (student_user_id = (SELECT auth.uid()) OR (SELECT private.is_active_admin_mfa()));

-- voting_sessions (own sessions or active MFA admin monitor; mutations via RPC only)
CREATE POLICY "vsess_select_own_or_admin" ON public.voting_sessions FOR SELECT TO authenticated
  USING (student_user_id = (SELECT auth.uid()) OR (SELECT private.is_active_admin_mfa()));

-- election_results (public only after publication; active MFA admins may review before publication)
CREATE POLICY "results_select_published_or_admin" ON public.election_results FOR SELECT TO anon, authenticated
  USING (is_published = true OR (SELECT private.is_active_admin_mfa()));

-- proctoring_events (own session alerts or active MFA admin monitor)
CREATE POLICY "proctor_select_own_or_admin" ON public.proctoring_events FOR SELECT TO authenticated
  USING (student_user_id = (SELECT auth.uid()) OR (SELECT private.is_active_admin_mfa()));

-- audit_logs (active MFA admins only; append via RPC/trigger only)
CREATE POLICY "audit_select_admin" ON public.audit_logs FOR SELECT TO authenticated
  USING ((SELECT private.is_active_admin_mfa()));

-- system_settings (public keys readable by all; private keys active MFA admins only)
CREATE POLICY "settings_select" ON public.system_settings FOR SELECT TO anon, authenticated
  USING (is_public = true OR (SELECT private.is_active_admin_mfa()));
CREATE POLICY "settings_admin_update" ON public.system_settings FOR UPDATE TO authenticated
  USING ((SELECT private.is_active_admin_mfa()))
  WITH CHECK ((SELECT private.is_active_admin_mfa()));

-- =====================================================================
-- 5. Storage Buckets & Clean Policies
-- =====================================================================

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  ('candidate-photos', 'candidate-photos', true, 2097152, ARRAY['image/jpeg', 'image/png', 'image/webp']),
  ('nomination-docs', 'nomination-docs', false, 2097152, ARRAY['application/pdf', 'image/png', 'image/jpeg']),
  ('avatars', 'avatars', false, 1048576, ARRAY['image/jpeg', 'image/png', 'image/webp'])
ON CONFLICT (id) DO UPDATE
  SET public = EXCLUDED.public,
      file_size_limit = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Drop legacy storage policies before creating canonical ones
DROP POLICY IF EXISTS "Admin delete candidate photos" ON storage.objects;
DROP POLICY IF EXISTS "Admin update candidate photos" ON storage.objects;
DROP POLICY IF EXISTS "Admin upload candidate photos" ON storage.objects;
DROP POLICY IF EXISTS "Nomination docs delete own or admin" ON storage.objects;
DROP POLICY IF EXISTS "Nomination docs insert own" ON storage.objects;
DROP POLICY IF EXISTS "Nomination docs select own or admin" ON storage.objects;
DROP POLICY IF EXISTS "Nomination docs update own or admin" ON storage.objects;
DROP POLICY IF EXISTS "Public read candidate photos" ON storage.objects;
DROP POLICY IF EXISTS "Users delete own avatar" ON storage.objects;
DROP POLICY IF EXISTS "Users read own avatar or admin" ON storage.objects;
DROP POLICY IF EXISTS "Users update own avatar" ON storage.objects;
DROP POLICY IF EXISTS "Users upload own avatar" ON storage.objects;
DROP POLICY IF EXISTS "avatars_delete_own" ON storage.objects;
DROP POLICY IF EXISTS "avatars_insert_own" ON storage.objects;
DROP POLICY IF EXISTS "avatars_select_own" ON storage.objects;

-- candidate-photos
CREATE POLICY "dv_candidate_photos_public_read" ON storage.objects FOR SELECT TO anon, authenticated
  USING (bucket_id = 'candidate-photos');
CREATE POLICY "dv_candidate_photos_admin_write" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'candidate-photos' AND (SELECT private.is_active_admin_mfa()));
CREATE POLICY "dv_candidate_photos_admin_update" ON storage.objects FOR UPDATE TO authenticated
  USING (bucket_id = 'candidate-photos' AND (SELECT private.is_active_admin_mfa()))
  WITH CHECK (bucket_id = 'candidate-photos' AND (SELECT private.is_active_admin_mfa()));
CREATE POLICY "dv_candidate_photos_admin_delete" ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id = 'candidate-photos' AND (SELECT private.is_active_admin_mfa()));

-- nomination-docs (private bucket: path format <election_id>/<student_user_id>/<filename>)
CREATE POLICY "dv_nom_docs_select" ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'nomination-docs'
    AND (
      (SELECT private.is_active_admin_mfa())
      OR ((SELECT private.is_verified_active_student()) AND (storage.foldername(name))[2] = (SELECT auth.uid())::text)
    )
  );
CREATE POLICY "dv_nom_docs_insert" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'nomination-docs'
    AND (SELECT private.is_verified_active_student())
    AND (storage.foldername(name))[1] ~ '^[0-9]+$'
    AND (storage.foldername(name))[2] = (SELECT auth.uid())::text
  );
CREATE POLICY "dv_nom_docs_update" ON storage.objects FOR UPDATE TO authenticated
  USING (
    bucket_id = 'nomination-docs'
    AND (
      (SELECT private.is_active_admin_mfa())
      OR ((SELECT private.is_verified_active_student()) AND (storage.foldername(name))[2] = (SELECT auth.uid())::text)
    )
  )
  WITH CHECK (
    bucket_id = 'nomination-docs'
    AND (
      (SELECT private.is_active_admin_mfa())
      OR ((SELECT private.is_verified_active_student()) AND (storage.foldername(name))[2] = (SELECT auth.uid())::text)
    )
  );
CREATE POLICY "dv_nom_docs_delete" ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id = 'nomination-docs'
    AND (
      (SELECT private.is_active_admin_mfa())
      OR ((SELECT private.is_verified_active_student()) AND (storage.foldername(name))[2] = (SELECT auth.uid())::text)
    )
  );

-- avatars (private bucket: path format <user_id>/<filename>)
CREATE POLICY "dv_avatars_select" ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'avatars'
    AND (
      (SELECT private.is_active_admin_mfa())
      OR (
        ((SELECT private.is_verified_active_student()) OR (SELECT private.is_active_admin()))
        AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
      )
    )
  );
CREATE POLICY "dv_avatars_insert" ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'avatars'
    AND ((SELECT private.is_verified_active_student()) OR (SELECT private.is_active_admin()))
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );
CREATE POLICY "dv_avatars_update" ON storage.objects FOR UPDATE TO authenticated
  USING (
    bucket_id = 'avatars'
    AND ((SELECT private.is_verified_active_student()) OR (SELECT private.is_active_admin()))
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  )
  WITH CHECK (
    bucket_id = 'avatars'
    AND ((SELECT private.is_verified_active_student()) OR (SELECT private.is_active_admin()))
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );
CREATE POLICY "dv_avatars_delete" ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id = 'avatars'
    AND ((SELECT private.is_verified_active_student()) OR (SELECT private.is_active_admin()))
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );
