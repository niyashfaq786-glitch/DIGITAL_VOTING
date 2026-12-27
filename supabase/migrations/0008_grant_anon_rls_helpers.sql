-- =====================================================================
-- Digital Vote - Migration 0008: Allow anon to evaluate boolean RLS predicates
-- Note: private schema is NOT exposed via PostgREST, and helper functions
-- safely return false when auth.uid() IS NULL.
-- =====================================================================

GRANT USAGE ON SCHEMA private TO anon;
GRANT EXECUTE ON FUNCTION private.is_active_admin_mfa() TO anon;
GRANT EXECUTE ON FUNCTION private.is_verified_active_student() TO anon;
