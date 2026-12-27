-- =====================================================================
-- Digital Vote - Migration 0007: Edge Function Auth Helpers (Rate Limit,
-- Student Lookup, Session Revocation & Audit RPCs for service_role)
-- =====================================================================

-- 1. Enforce active session check in private.is_active_admin_mfa() and private.is_verified_active_student()
--    so revoking sessions in auth.sessions takes effect immediately even before JWT expiry!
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
        NULLIF(current_setting('request.jwt.claims', true)::jsonb->>'session_id', '') IS NULL
        OR EXISTS (
          SELECT 1 FROM auth.sessions s
          WHERE s.id = (current_setting('request.jwt.claims', true)::jsonb->>'session_id')::uuid
            AND s.user_id = p.id
            AND (s.not_after IS NULL OR s.not_after > now())
        )
      )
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
      AND (
        NULLIF(current_setting('request.jwt.claims', true)::jsonb->>'session_id', '') IS NULL
        OR EXISTS (
          SELECT 1 FROM auth.sessions se
          WHERE se.id = (current_setting('request.jwt.claims', true)::jsonb->>'session_id')::uuid
            AND se.user_id = p.id
            AND (se.not_after IS NULL OR se.not_after > now())
        )
      )
  );
$$;

-- 2. Service-role helper: check & increment rate limit (with progressive delay metadata)
CREATE OR REPLACE FUNCTION private.edge_check_rate_limit(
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
  v_res jsonb;
  v_attempts integer;
BEGIN
  v_res := private.check_rate_limit(p_scope, p_subject_key, p_max_attempts, p_window_seconds, p_lockout_seconds);
  v_attempts := COALESCE((v_res->>'attempts')::integer, p_max_attempts);
  RETURN v_res || jsonb_build_object(
    'progressive_delay_ms',
    CASE
      WHEN NOT (v_res->>'allowed')::boolean THEN 0
      WHEN v_attempts <= 1 THEN 0
      ELSE LEAST(4000, (v_attempts - 1) * 750)
    END
  );
END;
$$;

-- 3. Service-role helper: reset rate limit on successful authentication
CREATE OR REPLACE FUNCTION private.edge_reset_rate_limit(
  p_scope text,
  p_subject_key text
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = private, pg_temp
AS $$
  DELETE FROM private.rate_limits WHERE scope = p_scope AND subject_key = p_subject_key;
$$;

-- 4. Service-role helper: revoke all auth.sessions & refresh tokens for a disabled/suspended user
CREATE OR REPLACE FUNCTION private.edge_revoke_user_sessions(p_user_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = auth, pg_temp
AS $$
DECLARE
  v_count integer := 0;
BEGIN
  DELETE FROM auth.sessions WHERE user_id = p_user_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- 5. Service-role helper: write sanitized audit log from Edge Functions
CREATE OR REPLACE FUNCTION private.edge_write_audit_log(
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
LANGUAGE sql
SECURITY DEFINER
SET search_path = private, public, pg_temp
AS $$
  SELECT private.append_audit_log(
    p_actor_user_id, p_actor_role, p_action, p_module,
    p_target_type, p_target_id, p_reason, p_outcome, p_metadata
  );
$$;

REVOKE ALL ON FUNCTION private.edge_check_rate_limit(text, text, integer, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.edge_reset_rate_limit(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.edge_revoke_user_sessions(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.edge_write_audit_log(uuid, text, text, text, text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION private.edge_check_rate_limit(text, text, integer, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION private.edge_reset_rate_limit(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION private.edge_revoke_user_sessions(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION private.edge_write_audit_log(uuid, text, text, text, text, text, text, text, jsonb) TO service_role;
