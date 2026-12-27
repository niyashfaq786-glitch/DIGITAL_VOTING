-- =====================================================================
-- Digital Vote - Migration 0009: Email-Only Admin Verification
-- Removes mandatory TOTP two-factor (aal2) enforcement while strictly
-- requiring verified email + active administrator role on all checks.
-- =====================================================================

UPDATE public.system_settings
SET value = jsonb_set(value, '{require_admin_totp_mfa}', 'false'::jsonb, true),
    updated_at = now()
WHERE key = 'security_policies';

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
    JOIN auth.users u ON u.id = p.id
    WHERE p.id = (SELECT auth.uid())
      AND p.role = 'admin'
      AND p.account_status = 'active'
      AND u.email_confirmed_at IS NOT NULL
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
    JOIN auth.users u ON u.id = p.id
    WHERE p.id = (SELECT auth.uid())
      AND p.role = 'admin'
      AND p.account_status = 'active'
      AND u.email_confirmed_at IS NOT NULL
  );
$$;
