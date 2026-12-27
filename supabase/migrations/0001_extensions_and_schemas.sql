-- =====================================================================
-- Digital Vote - Migration 0001: Extensions, Private Schema & Rate Limits
-- =====================================================================

-- Ensure extensions schema and pgcrypto exist
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- Private schema for internal tables never exposed via PostgREST Data API
CREATE SCHEMA IF NOT EXISTS private;

REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA private TO service_role;

-- Ensure private.rate_limits exists and has RLS enabled (default-deny for API roles)
CREATE TABLE IF NOT EXISTS private.rate_limits (
  scope text NOT NULL,
  subject_key text NOT NULL,
  window_started_at timestamptz NOT NULL DEFAULT now(),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  locked_until timestamptz,
  PRIMARY KEY (scope, subject_key)
);

ALTER TABLE private.rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.rate_limits FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE private.rate_limits TO service_role;

CREATE INDEX IF NOT EXISTS idx_rate_limits_locked_until
  ON private.rate_limits (locked_until)
  WHERE locked_until IS NOT NULL;
