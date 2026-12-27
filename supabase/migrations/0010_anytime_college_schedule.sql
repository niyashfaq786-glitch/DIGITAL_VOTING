-- =====================================================================
-- Digital Vote - Migration 0010: College 09:00-16:00 Defaults & Anytime Lifecycle
-- Allows admins to create, open, activate, and close nominations/elections
-- at any time, with configurable college window defaults (09:00 to 16:00).
-- =====================================================================

ALTER TABLE public.elections DROP CONSTRAINT IF EXISTS elections_valid_voting_window;
ALTER TABLE public.elections DROP CONSTRAINT IF EXISTS elections_valid_nomination_window;

UPDATE public.system_settings
SET value = value || jsonb_build_object(
      'default_start_time', COALESCE(NULLIF(value->>'default_start_time', ''), '09:00'),
      'default_end_time', COALESCE(NULLIF(value->>'default_end_time', ''), '16:00'),
      'anytime_lifecycle', COALESCE((value->>'anytime_lifecycle')::boolean, true)
    ),
    updated_at = now()
WHERE key = 'academic_catalog';
