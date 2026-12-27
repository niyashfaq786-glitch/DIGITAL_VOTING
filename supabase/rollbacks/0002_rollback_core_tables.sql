-- =====================================================================
-- Digital Vote - Rollback for Migration 0002 & 0003
-- WARNING: Destructive rollback — ONLY run after verifying a tested backup.
-- =====================================================================

DROP TABLE IF EXISTS public.system_settings CASCADE;
DROP TABLE IF EXISTS public.audit_logs CASCADE;
DROP TABLE IF EXISTS public.proctoring_events CASCADE;
DROP TABLE IF EXISTS public.election_results CASCADE;
DROP TABLE IF EXISTS private.ballots CASCADE;
DROP TABLE IF EXISTS public.voting_sessions CASCADE;
DROP TABLE IF EXISTS public.voter_status CASCADE;
DROP TABLE IF EXISTS public.candidates CASCADE;
DROP TABLE IF EXISTS public.nomination_documents CASCADE;
DROP TABLE IF EXISTS public.nomination_history CASCADE;
DROP TABLE IF EXISTS public.nominations CASCADE;
DROP TABLE IF EXISTS public.election_eligibility CASCADE;
DROP TABLE IF EXISTS public.positions CASCADE;
DROP TABLE IF EXISTS public.elections CASCADE;
DROP TABLE IF EXISTS public.admin_approval_history CASCADE;
DROP TABLE IF EXISTS public.admin_registration_requests CASCADE;
DROP TABLE IF EXISTS public.students CASCADE;
DROP TABLE IF EXISTS public.profiles CASCADE;
