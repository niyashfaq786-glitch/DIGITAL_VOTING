-- =====================================================================
-- Digital Vote - Migration 0006: Remove Multiple Permissive SELECT Overlaps
-- =====================================================================

DROP POLICY IF EXISTS "positions_admin_all" ON public.positions;
CREATE POLICY "positions_admin_insert" ON public.positions FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.is_active_admin_mfa()));
CREATE POLICY "positions_admin_update" ON public.positions FOR UPDATE TO authenticated
  USING ((SELECT private.is_active_admin_mfa()))
  WITH CHECK ((SELECT private.is_active_admin_mfa()));
CREATE POLICY "positions_admin_delete" ON public.positions FOR DELETE TO authenticated
  USING ((SELECT private.is_active_admin_mfa()));

DROP POLICY IF EXISTS "elig_admin_write" ON public.election_eligibility;
CREATE POLICY "elig_admin_insert" ON public.election_eligibility FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.is_active_admin_mfa()));
CREATE POLICY "elig_admin_update" ON public.election_eligibility FOR UPDATE TO authenticated
  USING ((SELECT private.is_active_admin_mfa()))
  WITH CHECK ((SELECT private.is_active_admin_mfa()));
CREATE POLICY "elig_admin_delete" ON public.election_eligibility FOR DELETE TO authenticated
  USING ((SELECT private.is_active_admin_mfa()));

ALTER FUNCTION public.get_live_results(bigint) SECURITY INVOKER;
