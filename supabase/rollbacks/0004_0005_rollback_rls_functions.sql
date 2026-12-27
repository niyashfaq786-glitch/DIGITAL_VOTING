-- =====================================================================
-- Digital Vote - Rollback for Migrations 0004 & 0005
-- =====================================================================

DROP FUNCTION IF EXISTS public.admin_update_student_identity(uuid, text, text, text, text, text, text) CASCADE;
DROP FUNCTION IF EXISTS public.admin_set_student_status(uuid, text, text) CASCADE;
DROP FUNCTION IF EXISTS public.get_live_results(bigint) CASCADE;
DROP FUNCTION IF EXISTS public.get_election_statistics(bigint) CASCADE;
DROP FUNCTION IF EXISTS public.review_proctoring_event(bigint, text, text) CASCADE;
DROP FUNCTION IF EXISTS public.revalidate_voting_session(uuid) CASCADE;
DROP FUNCTION IF EXISTS public.log_proctoring_event(uuid, text, smallint) CASCADE;
DROP FUNCTION IF EXISTS public.admin_reset_voter(bigint, uuid, text) CASCADE;
DROP FUNCTION IF EXISTS public.cancel_voting(uuid, text) CASCADE;
DROP FUNCTION IF EXISTS public.submit_ballot(uuid, uuid, jsonb) CASCADE;
DROP FUNCTION IF EXISTS public.start_voting(bigint) CASCADE;
DROP FUNCTION IF EXISTS public.publish_results(bigint, uuid) CASCADE;
DROP FUNCTION IF EXISTS public.reopen_election(bigint, text) CASCADE;
DROP FUNCTION IF EXISTS public.close_election(bigint) CASCADE;
DROP FUNCTION IF EXISTS public.activate_election(bigint) CASCADE;
DROP FUNCTION IF EXISTS public.publish_candidate_list(bigint) CASCADE;
DROP FUNCTION IF EXISTS public.admin_create_manual_nomination(bigint, bigint, uuid, text, text) CASCADE;
DROP FUNCTION IF EXISTS public.review_nomination(bigint, text, text) CASCADE;
DROP FUNCTION IF EXISTS public.submit_nomination(bigint, bigint, text, jsonb) CASCADE;
DROP FUNCTION IF EXISTS public.configure_nomination_drive(bigint, text, timestamptz, timestamptz, text[]) CASCADE;
DROP FUNCTION IF EXISTS public.create_election_with_positions(text, text, text, timestamptz, timestamptz, timestamptz, timestamptz, text[], text[], text[]) CASCADE;
DROP FUNCTION IF EXISTS public.set_admin_account_status(uuid, text, text) CASCADE;
DROP FUNCTION IF EXISTS public.reject_admin_registration(uuid, text) CASCADE;
DROP FUNCTION IF EXISTS public.approve_admin_registration(uuid, text) CASCADE;
DROP FUNCTION IF EXISTS public.get_public_landing_stats() CASCADE;

DROP TRIGGER IF EXISTS trg_auth_email_verified ON auth.users;
DROP FUNCTION IF EXISTS private.sync_auth_email_verified() CASCADE;
DROP FUNCTION IF EXISTS private.guard_profile_update() CASCADE;
DROP FUNCTION IF EXISTS private.prevent_append_only_mutation() CASCADE;
DROP FUNCTION IF EXISTS private.touch_updated_at() CASCADE;
DROP FUNCTION IF EXISTS private.check_rate_limit(text, text, integer, integer, integer) CASCADE;
DROP FUNCTION IF EXISTS private.append_audit_log(uuid, text, text, text, text, text, text, text, jsonb) CASCADE;
DROP FUNCTION IF EXISTS private.sanitize_audit_metadata(jsonb) CASCADE;
DROP FUNCTION IF EXISTS private.is_student_eligible_for_election(bigint, uuid) CASCADE;
DROP FUNCTION IF EXISTS private.is_verified_active_student() CASCADE;
DROP FUNCTION IF EXISTS private.is_active_admin_mfa() CASCADE;
DROP FUNCTION IF EXISTS private.is_active_admin() CASCADE;
