-- =====================================================================
-- Digital Vote - Migration 0007: service_role-only RPC helpers for Edge Functions
-- =====================================================================

CREATE OR REPLACE FUNCTION public.dv_rate_limit_check(
  p_scope text,
  p_subject_key text,
  p_max_attempts integer,
  p_window_seconds integer,
  p_lockout_seconds integer
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = private, pg_temp
AS $$
  SELECT private.check_rate_limit(
    p_scope, p_subject_key, p_max_attempts, p_window_seconds, p_lockout_seconds
  );
$$;

CREATE OR REPLACE FUNCTION public.dv_reset_rate_limit(
  p_scope text,
  p_subject_key text
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = private, pg_temp
AS $$
  DELETE FROM private.rate_limits
  WHERE scope = p_scope AND subject_key = p_subject_key;
$$;

CREATE OR REPLACE FUNCTION public.dv_service_audit_log(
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

CREATE OR REPLACE FUNCTION public.dv_mark_student_verified(
  p_user_id uuid,
  p_verified_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.trusted_profile_write', 'on', true);

  UPDATE public.students
  SET email_verified_at = coalesce(email_verified_at, p_verified_at),
      updated_at = now()
  WHERE user_id = p_user_id;

  UPDATE public.profiles
  SET account_status = 'active',
      updated_at = now()
  WHERE id = p_user_id
    AND role = 'student'
    AND account_status = 'pending_verification';
END;
$$;

REVOKE ALL ON FUNCTION public.dv_rate_limit_check(text, text, integer, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.dv_reset_rate_limit(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.dv_service_audit_log(uuid, text, text, text, text, text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.dv_mark_student_verified(uuid, timestamptz) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.dv_rate_limit_check(text, text, integer, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.dv_reset_rate_limit(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.dv_service_audit_log(uuid, text, text, text, text, text, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.dv_mark_student_verified(uuid, timestamptz) TO service_role;
