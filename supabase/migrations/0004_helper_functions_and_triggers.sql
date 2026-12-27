-- =====================================================================
-- Digital Vote - Migration 0004: Private Helper Functions & Triggers
-- =====================================================================

-- 1. Clean up any legacy private helper functions and dependent old storage policies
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

DROP FUNCTION IF EXISTS private.append_audit_log CASCADE;
DROP FUNCTION IF EXISTS private.check_rate_limit CASCADE;
DROP FUNCTION IF EXISTS private.consume_two_person_approval CASCADE;
DROP FUNCTION IF EXISTS private.current_student_id CASCADE;
DROP FUNCTION IF EXISTS private.guard_election_mutation CASCADE;
DROP FUNCTION IF EXISTS private.guard_position_mutation CASCADE;
DROP FUNCTION IF EXISTS private.guard_profile_update CASCADE;
DROP FUNCTION IF EXISTS private.guard_student_mutation CASCADE;
DROP FUNCTION IF EXISTS private.is_admin CASCADE;
DROP FUNCTION IF EXISTS private.is_election_admin CASCADE;
DROP FUNCTION IF EXISTS private.is_super_admin CASCADE;
DROP FUNCTION IF EXISTS private.is_verified_active_student CASCADE;
DROP FUNCTION IF EXISTS private.mfa_required_for_admins CASCADE;
DROP FUNCTION IF EXISTS private.prevent_audit_log_mutation CASCADE;
DROP FUNCTION IF EXISTS private.prevent_nomination_history_mutation CASCADE;
DROP FUNCTION IF EXISTS private.sanitize_audit_details CASCADE;

-- 2. Authoritative Role & Status Helpers (never read user_metadata!)
CREATE OR REPLACE FUNCTION private.is_active_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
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
SET search_path = public, pg_temp
AS $$
  SELECT
    private.is_active_admin()
    AND (
      coalesce((SELECT auth.jwt() ->> 'aal'), '') = 'aal2'
      OR NOT coalesce(
        (SELECT (value ->> 'require_admin_totp_mfa')::boolean
         FROM public.system_settings
         WHERE key = 'security_policies'),
        true
      )
    );
$$;

CREATE OR REPLACE FUNCTION private.is_verified_active_student()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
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

CREATE OR REPLACE FUNCTION private.is_student_eligible(
  p_election_id bigint,
  p_student_user_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    JOIN public.students s ON s.user_id = p.id
    LEFT JOIN public.election_eligibility ee ON ee.election_id = p_election_id
    WHERE p.id = p_student_user_id
      AND p.role = 'student'
      AND p.account_status = 'active'
      AND s.email_verified_at IS NOT NULL
      AND (
        ee.id IS NULL
        OR (
          (coalesce(array_length(ee.departments, 1), 0) = 0 OR s.department = ANY(ee.departments))
          AND (coalesce(array_length(ee.programmes, 1), 0) = 0 OR coalesce(s.programme, '') = ANY(ee.programmes))
          AND (coalesce(array_length(ee.academic_years, 1), 0) = 0 OR s.academic_year = ANY(ee.academic_years))
          AND (coalesce(array_length(ee.semesters, 1), 0) = 0 OR coalesce(s.semester, '') = ANY(ee.semesters))
        )
      )
  );
$$;

-- 3. Audit Log Helper & Sanitizer (never logs passwords, tokens, or ballot choices)
CREATE OR REPLACE FUNCTION private.sanitize_audit_metadata(p_meta jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
DECLARE
  v_clean jsonb := '{}'::jsonb;
  v_k text;
  v_v jsonb;
BEGIN
  IF p_meta IS NULL OR jsonb_typeof(p_meta) <> 'object' THEN
    RETURN '{}'::jsonb;
  END IF;

  FOR v_k, v_v IN SELECT key, value FROM jsonb_each(p_meta)
  LOOP
    IF lower(v_k) ~ '(password|pass|secret|token|choice|choices|ballot|candidate_id|selections|votedfor)' THEN
      v_clean := v_clean || jsonb_build_object(v_k, '[REDACTED]');
    ELSE
      v_clean := v_clean || jsonb_build_object(v_k, v_v);
    END IF;
  END LOOP;

  RETURN v_clean;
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
    actor_user_id,
    actor_role,
    action,
    module,
    target_type,
    target_id,
    reason,
    outcome,
    metadata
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

-- 4. Atomic Rate Limit Helper
CREATE OR REPLACE FUNCTION private.check_rate_limit(
  p_scope text,
  p_subject_key text,
  p_max_attempts integer,
  p_window_seconds integer,
  p_lockout_seconds integer
)
RETURNS boolean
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
    RETURN false;
  END IF;

  IF v_row.window_started_at + make_interval(secs => p_window_seconds) <= v_now THEN
    UPDATE private.rate_limits
    SET window_started_at = v_now,
        attempt_count = 1,
        locked_until = NULL
    WHERE scope = p_scope AND subject_key = p_subject_key;
    RETURN true;
  END IF;

  IF v_row.attempt_count + 1 > p_max_attempts THEN
    UPDATE private.rate_limits
    SET attempt_count = attempt_count + 1,
        locked_until = v_now + make_interval(secs => p_lockout_seconds)
    WHERE scope = p_scope AND subject_key = p_subject_key;
    RETURN false;
  END IF;

  UPDATE private.rate_limits
  SET attempt_count = attempt_count + 1
  WHERE scope = p_scope AND subject_key = p_subject_key;

  RETURN true;
END;
$$;

-- 5. Triggers for updated_at, append-only immutability, profile guard & auth sync
CREATE OR REPLACE FUNCTION private.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.prevent_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Table %.% is append-only; % is not allowed.', TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP;
END;
$$;

CREATE OR REPLACE FUNCTION private.guard_profile_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
BEGIN
  -- Allow trusted internal roles / SECURITY DEFINER context (current_user = postgres / service_role)
  IF current_user IN ('postgres', 'supabase_admin') OR coalesce(current_setting('request.jwt.claim.role', true), '') = 'service_role' THEN
    RETURN NEW;
  END IF;

  -- Authenticated users updating via PostgREST may NEVER alter role or account_status
  IF NEW.role IS DISTINCT FROM OLD.role OR NEW.account_status IS DISTINCT FROM OLD.account_status THEN
    RAISE EXCEPTION 'Role and account status cannot be modified directly.';
  END IF;

  -- Students cannot modify identity fields via direct profile updates
  IF OLD.role = 'student' AND (
    NEW.full_name IS DISTINCT FROM OLD.full_name
    OR NEW.department IS DISTINCT FROM OLD.department
    OR NEW.staff_id IS DISTINCT FROM OLD.staff_id
  ) THEN
    RAISE EXCEPTION 'Students may only update their profile photo.';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.sync_auth_email_confirmation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.email_confirmed_at IS NOT NULL AND (TG_OP = 'INSERT' OR OLD.email_confirmed_at IS NULL) THEN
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

    UPDATE public.admin_registration_requests
    SET email_verified_at = NEW.email_confirmed_at,
        updated_at = now()
    WHERE user_id = NEW.id
      AND email_verified_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;

-- Attach updated_at triggers
DROP TRIGGER IF EXISTS trg_profiles_updated_at ON public.profiles;
CREATE TRIGGER trg_profiles_updated_at BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

DROP TRIGGER IF EXISTS trg_students_updated_at ON public.students;
CREATE TRIGGER trg_students_updated_at BEFORE UPDATE ON public.students
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

DROP TRIGGER IF EXISTS trg_admin_req_updated_at ON public.admin_registration_requests;
CREATE TRIGGER trg_admin_req_updated_at BEFORE UPDATE ON public.admin_registration_requests
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

DROP TRIGGER IF EXISTS trg_elections_updated_at ON public.elections;
CREATE TRIGGER trg_elections_updated_at BEFORE UPDATE ON public.elections
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

DROP TRIGGER IF EXISTS trg_elig_updated_at ON public.election_eligibility;
CREATE TRIGGER trg_elig_updated_at BEFORE UPDATE ON public.election_eligibility
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

DROP TRIGGER IF EXISTS trg_nominations_updated_at ON public.nominations;
CREATE TRIGGER trg_nominations_updated_at BEFORE UPDATE ON public.nominations
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

DROP TRIGGER IF EXISTS trg_settings_updated_at ON public.system_settings;
CREATE TRIGGER trg_settings_updated_at BEFORE UPDATE ON public.system_settings
  FOR EACH ROW EXECUTE FUNCTION private.set_updated_at();

-- Attach append-only immutability triggers
DROP TRIGGER IF EXISTS trg_audit_immutable ON public.audit_logs;
CREATE TRIGGER trg_audit_immutable BEFORE UPDATE OR DELETE ON public.audit_logs
  FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

DROP TRIGGER IF EXISTS trg_admin_hist_immutable ON public.admin_approval_history;
CREATE TRIGGER trg_admin_hist_immutable BEFORE UPDATE OR DELETE ON public.admin_approval_history
  FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

DROP TRIGGER IF EXISTS trg_nom_hist_immutable ON public.nomination_history;
CREATE TRIGGER trg_nom_hist_immutable BEFORE UPDATE OR DELETE ON public.nomination_history
  FOR EACH ROW EXECUTE FUNCTION private.prevent_append_only_mutation();

-- Attach profile guard & auth confirmation sync
DROP TRIGGER IF EXISTS trg_guard_profile_update ON public.profiles;
CREATE TRIGGER trg_guard_profile_update BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION private.guard_profile_update();

DROP TRIGGER IF EXISTS trg_sync_auth_email_confirmation ON auth.users;
CREATE TRIGGER trg_sync_auth_email_confirmation
  AFTER INSERT OR UPDATE OF email_confirmed_at ON auth.users
  FOR EACH ROW EXECUTE FUNCTION private.sync_auth_email_confirmation();

-- Restrict execution of private helper functions strictly
REVOKE ALL ON FUNCTION private.is_active_admin() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.is_active_admin_mfa() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.is_verified_active_student() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.is_student_eligible(bigint, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.sanitize_audit_metadata(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.append_audit_log(uuid, text, text, text, text, text, text, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.check_rate_limit(text, text, integer, integer, integer) FROM PUBLIC;

GRANT USAGE ON SCHEMA private TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_active_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_active_admin_mfa() TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_verified_active_student() TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_student_eligible(bigint, uuid) TO authenticated;
