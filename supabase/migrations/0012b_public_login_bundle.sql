-- =====================================================================
-- Digital Vote - Migration 0012b: Expose service_role-only login bundle RPC
-- =====================================================================

CREATE OR REPLACE FUNCTION public.dv_student_login_bundle(
  p_student_id text,
  p_ip text,
  p_max_attempts integer DEFAULT 5,
  p_lockout_seconds integer DEFAULT 300
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = private, pg_temp
AS $$
  SELECT private.dv_student_login_bundle(p_student_id, p_ip, p_max_attempts, p_lockout_seconds);
$$;

REVOKE ALL ON FUNCTION public.dv_student_login_bundle(text, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dv_student_login_bundle(text, text, integer, integer) TO service_role;
