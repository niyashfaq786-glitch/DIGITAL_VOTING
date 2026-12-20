-- =====================================================================
-- Digital Vote - Phase 1: Initial Database Schema (Idempotent)
-- File: sql/001_initial_schema.sql
--
-- Scope:
--   - Creates private security schema and core extensions
--   - Creates or upgrades all SRS v2.0 relational tables
--   - Enables Row Level Security (RLS) on every public table
--   - Configures Storage buckets (candidate-photos, avatars, nomination-docs)
--   - Seeds safe non-test default system_settings
--
-- IMPORTANT:
--   - Review this script before applying to Supabase.
--   - Apply sql/002_rls_policies.sql, sql/003_database_functions.sql, and
--     sql/004_indexes_and_constraints.sql in order before opening portal access.
--   - Ballots intentionally omit user_id, student_id, email, session_id,
--     sequential integer IDs, and timestamps to preserve ballot secrecy.
-- =====================================================================

-- 1. Extensions & Private Schema
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;

-- Internal rate-limiting state (never exposed via PostgREST / Data API)
CREATE TABLE IF NOT EXISTS private.rate_limits (
  scope text NOT NULL,
  subject_key text NOT NULL,
  window_started_at timestamptz NOT NULL DEFAULT now(),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  locked_until timestamptz,
  PRIMARY KEY (scope, subject_key)
);

-- =====================================================================
-- 2. Students Roster (Admin-managed; public self-registration disabled)
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.students (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  student_id text NOT NULL UNIQUE,
  full_name text NOT NULL,
  department text NOT NULL,
  programme text NOT NULL DEFAULT '',
  year text NOT NULL,
  semester text NOT NULL DEFAULT '',
  email text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true,
  email_verified_at timestamptz,
  verification_sent_at timestamptz,
  verification_resend_count integer NOT NULL DEFAULT 0 CHECK (verification_resend_count >= 0),
  disabled_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.students ADD COLUMN IF NOT EXISTS programme text NOT NULL DEFAULT '';
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS semester text NOT NULL DEFAULT '';
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS verification_sent_at timestamptz;
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS verification_resend_count integer NOT NULL DEFAULT 0;
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS disabled_reason text;
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- =====================================================================
-- 3. Application Profiles (1-to-1 with auth.users)
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role text NOT NULL,
  admin_tier text,
  student_id text UNIQUE REFERENCES public.students(student_id) ON UPDATE CASCADE ON DELETE RESTRICT,
  full_name text NOT NULL,
  email text NOT NULL UNIQUE,
  avatar_url text,
  is_enabled boolean NOT NULL DEFAULT true,
  preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS admin_tier text;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS is_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- Backfill existing admin rows safely before Phase 1 constraint verification
UPDATE public.profiles
SET admin_tier = 'super_admin'
WHERE role = 'admin' AND admin_tier IS NULL;

-- Backfill existing confirmed student verification timestamps from auth.users
UPDATE public.students s
SET email_verified_at = u.email_confirmed_at
FROM public.profiles p
JOIN auth.users u ON u.id = p.id
WHERE p.student_id = s.student_id
  AND u.email_confirmed_at IS NOT NULL
  AND s.email_verified_at IS NULL;

-- =====================================================================
-- 4. Elections
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.elections (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  election_type text NOT NULL DEFAULT 'General',
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  nomination_start_at timestamptz,
  nomination_end_at timestamptz,
  status text NOT NULL DEFAULT 'upcoming',
  allow_multi_position_nomination boolean NOT NULL DEFAULT false,
  allow_manual_nomination boolean NOT NULL DEFAULT false,
  require_two_person_approval boolean NOT NULL DEFAULT false,
  candidates_published_at timestamptz,
  candidates_published_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  activated_at timestamptz,
  activated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  closed_at timestamptz,
  closed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  published_at timestamptz,
  published_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reopened_at timestamptz,
  reopened_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reopen_reason text,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS nomination_start_at timestamptz;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS nomination_end_at timestamptz;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS allow_multi_position_nomination boolean NOT NULL DEFAULT false;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS allow_manual_nomination boolean NOT NULL DEFAULT false;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS require_two_person_approval boolean NOT NULL DEFAULT false;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS candidates_published_at timestamptz;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS candidates_published_by uuid;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS activated_at timestamptz;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS activated_by uuid;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS closed_at timestamptz;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS closed_by uuid;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS published_at timestamptz;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS published_by uuid;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS reopened_at timestamptz;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS reopened_by uuid;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS reopen_reason text;
ALTER TABLE public.elections ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- =====================================================================
-- 5. Positions
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.positions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  sort_order integer NOT NULL DEFAULT 0,
  max_selections integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT positions_unique_title_per_election UNIQUE (election_id, title),
  CONSTRAINT positions_election_id_pair UNIQUE (election_id, id)
);

ALTER TABLE public.positions ADD COLUMN IF NOT EXISTS description text NOT NULL DEFAULT '';
ALTER TABLE public.positions ADD COLUMN IF NOT EXISTS max_selections integer NOT NULL DEFAULT 1;
ALTER TABLE public.positions ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

-- =====================================================================
-- 6. Nomination Periods (Per-position schedule overrides)
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.nomination_periods (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  position_id bigint NOT NULL UNIQUE,
  opens_at timestamptz NOT NULL,
  closes_at timestamptz NOT NULL,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT nomination_periods_position_matches_election
    FOREIGN KEY (election_id, position_id)
    REFERENCES public.positions(election_id, id)
    ON DELETE CASCADE
);

-- =====================================================================
-- 7. Eligibility Rules & Resolved Election Eligibility
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.eligibility_rules (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  department text,
  programme text,
  academic_year text,
  semester text,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.election_eligibility (
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  student_id text NOT NULL REFERENCES public.students(student_id) ON UPDATE CASCADE ON DELETE CASCADE,
  source text NOT NULL DEFAULT 'manual',
  granted_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (election_id, student_id)
);

ALTER TABLE public.election_eligibility ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual';
ALTER TABLE public.election_eligibility ADD COLUMN IF NOT EXISTS granted_by uuid;
ALTER TABLE public.election_eligibility ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

-- =====================================================================
-- 8. Nominations, Nomination History & Nomination Documents
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.nominations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  position_id bigint NOT NULL,
  student_id text NOT NULL REFERENCES public.students(student_id) ON UPDATE CASCADE ON DELETE RESTRICT,
  nominated_by_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  manifesto text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending',
  is_manual_exception boolean NOT NULL DEFAULT false,
  manual_exception_reason text,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  review_reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT nominations_position_matches_election
    FOREIGN KEY (election_id, position_id)
    REFERENCES public.positions(election_id, id)
    ON DELETE CASCADE,
  CONSTRAINT nominations_id_election_pos_triple UNIQUE (id, election_id, position_id),
  CONSTRAINT nominations_unique_student_position UNIQUE (election_id, position_id, student_id)
);

CREATE TABLE IF NOT EXISTS public.nomination_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  nomination_id bigint NOT NULL REFERENCES public.nominations(id) ON DELETE CASCADE,
  actor_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  actor_role text NOT NULL,
  previous_status text,
  new_status text NOT NULL,
  reason text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.nomination_documents (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  nomination_id bigint NOT NULL REFERENCES public.nominations(id) ON DELETE CASCADE,
  file_name text NOT NULL,
  storage_path text NOT NULL UNIQUE,
  mime_type text NOT NULL,
  file_size_bytes integer NOT NULL,
  sha256_hex text,
  uploaded_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now()
);

-- =====================================================================
-- 9. Candidates (Originate from approved nominations; NO symbol columns)
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.candidates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  position_id bigint NOT NULL,
  nomination_id bigint UNIQUE,
  student_id text REFERENCES public.students(student_id) ON UPDATE CASCADE ON DELETE RESTRICT,
  full_name text NOT NULL,
  department_or_class text NOT NULL,
  academic_year text NOT NULL DEFAULT '',
  photo_url text,
  description text NOT NULL DEFAULT '',
  is_manual_exception boolean NOT NULL DEFAULT false,
  publication_status text NOT NULL DEFAULT 'unpublished',
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT candidates_position_matches_election
    FOREIGN KEY (election_id, position_id)
    REFERENCES public.positions(election_id, id)
    ON DELETE CASCADE,
  CONSTRAINT candidates_election_pos_id_triple UNIQUE (election_id, position_id, id)
);

ALTER TABLE public.candidates ADD COLUMN IF NOT EXISTS nomination_id bigint;
ALTER TABLE public.candidates ADD COLUMN IF NOT EXISTS student_id text;
ALTER TABLE public.candidates ADD COLUMN IF NOT EXISTS is_manual_exception boolean NOT NULL DEFAULT false;
ALTER TABLE public.candidates ADD COLUMN IF NOT EXISTS publication_status text NOT NULL DEFAULT 'unpublished';
ALTER TABLE public.candidates ADD COLUMN IF NOT EXISTS published_at timestamptz;

-- =====================================================================
-- 10. Server-Controlled Voting Sessions (Separate from Ballots)
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.voting_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  session_nonce uuid NOT NULL DEFAULT gen_random_uuid(),
  status text NOT NULL DEFAULT 'active',
  warning_count integer NOT NULL DEFAULT 0,
  pause_count integer NOT NULL DEFAULT 0,
  suspension_reason text,
  webcam_consent boolean NOT NULL DEFAULT false,
  webcam_consent_at timestamptz,
  expires_at timestamptz NOT NULL,
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  resolution_decision text,
  resolution_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);

-- =====================================================================
-- 11. Voter Status (Participation state ONLY — NEVER stores choices)
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.voter_status (
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'not_started',
  cancel_reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (election_id, user_id)
);

-- =====================================================================
-- 12. Anonymous Ballots
--     CRITICAL ANONYMITY DESIGN:
--     - NO user_id, student_id, email, profile_id, or voting_session_id
--     - NO timestamps (created_at) or sequential integer primary key
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.ballots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id bigint NOT NULL,
  position_id bigint NOT NULL,
  candidate_id bigint NOT NULL,
  CONSTRAINT ballots_candidate_matches_election_and_position
    FOREIGN KEY (election_id, position_id, candidate_id)
    REFERENCES public.candidates(election_id, position_id, id)
    ON DELETE RESTRICT
);

-- =====================================================================
-- 13. Published Results Snapshot (Aggregates ONLY)
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.results (
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  position_id bigint NOT NULL,
  candidate_id bigint NOT NULL,
  vote_count integer NOT NULL DEFAULT 0,
  published_at timestamptz NOT NULL DEFAULT now(),
  published_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  second_approver_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  verification_digest text,
  PRIMARY KEY (election_id, position_id, candidate_id),
  CONSTRAINT results_candidate_matches_election_and_position
    FOREIGN KEY (election_id, position_id, candidate_id)
    REFERENCES public.candidates(election_id, position_id, id)
    ON DELETE RESTRICT
);

ALTER TABLE public.results ADD COLUMN IF NOT EXISTS published_by uuid;
ALTER TABLE public.results ADD COLUMN IF NOT EXISTS second_approver_id uuid;
ALTER TABLE public.results ADD COLUMN IF NOT EXISTS verification_digest text;

-- =====================================================================
-- 14. Audit Logs (Append-only, tamper-evident hash chain support)
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  actor_role text NOT NULL,
  action text NOT NULL,
  module text NOT NULL,
  related_record text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'success',
  prev_hash text,
  entry_hash text
);

ALTER TABLE public.audit_logs ADD COLUMN IF NOT EXISTS prev_hash text;
ALTER TABLE public.audit_logs ADD COLUMN IF NOT EXISTS entry_hash text;

-- =====================================================================
-- 15. Voting-Only Proctoring Events (30-day default retention)
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.proctoring_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  session_id uuid,
  event_type text NOT NULL,
  severity text NOT NULL DEFAULT 'info',
  action_taken text NOT NULL DEFAULT 'logged',
  review_status text NOT NULL DEFAULT 'open',
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  resolution_notes text,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days'),
  details jsonb NOT NULL DEFAULT '{}'::jsonb
);

ALTER TABLE public.proctoring_events ADD COLUMN IF NOT EXISTS session_id uuid;
ALTER TABLE public.proctoring_events ADD COLUMN IF NOT EXISTS severity text NOT NULL DEFAULT 'info';
ALTER TABLE public.proctoring_events ADD COLUMN IF NOT EXISTS action_taken text NOT NULL DEFAULT 'logged';
ALTER TABLE public.proctoring_events ADD COLUMN IF NOT EXISTS review_status text NOT NULL DEFAULT 'open';
ALTER TABLE public.proctoring_events ADD COLUMN IF NOT EXISTS reviewed_by uuid;
ALTER TABLE public.proctoring_events ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;
ALTER TABLE public.proctoring_events ADD COLUMN IF NOT EXISTS resolution_notes text;
ALTER TABLE public.proctoring_events ADD COLUMN IF NOT EXISTS expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days');

-- =====================================================================
-- 16. System Settings & Two-Person Approval Requests
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.system_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_public boolean NOT NULL DEFAULT false,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.system_settings ADD COLUMN IF NOT EXISTS is_public boolean NOT NULL DEFAULT false;
ALTER TABLE public.system_settings ADD COLUMN IF NOT EXISTS updated_by uuid;

CREATE TABLE IF NOT EXISTS public.approval_requests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  action_type text NOT NULL,
  target_table text NOT NULL,
  target_id text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason text NOT NULL,
  requested_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  approved_by uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours')
);

-- =====================================================================
-- 17. Enable Row Level Security Immediately on All Public Tables
--     (Policies and function grants are defined in Phase 2: 002_rls_policies.sql)
-- =====================================================================
ALTER TABLE public.students             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.elections            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.positions            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nomination_periods   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.eligibility_rules    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.election_eligibility ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nominations          ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nomination_history   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nomination_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.candidates           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.voting_sessions      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.voter_status         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ballots              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.results              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.proctoring_events    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_settings      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.approval_requests    ENABLE ROW LEVEL SECURITY;

-- =====================================================================
-- 18. Storage Buckets (Enforcing MIME types & file size limits)
-- =====================================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  ('candidate-photos', 'candidate-photos', true, 2097152, ARRAY['image/jpeg', 'image/png', 'image/webp']),
  ('avatars', 'avatars', false, 2097152, ARRAY['image/jpeg', 'image/png', 'image/webp']),
  ('nomination-docs', 'nomination-docs', false, 5242880, ARRAY['application/pdf', 'image/jpeg', 'image/png', 'image/webp'])
ON CONFLICT (id) DO UPDATE
SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- =====================================================================
-- 19. Default Configuration Rows (Non-test production defaults)
-- =====================================================================
INSERT INTO public.system_settings (key, value, is_public)
VALUES
  (
    'election_defaults',
    '{"type": "General", "durationDays": 7, "allowMultiPositionNomination": false, "allowManualNomination": false, "requireTwoPersonApproval": false}'::jsonb,
    true
  ),
  (
    'proctoring_config',
    '{"sessionProctoringEnabled": true, "webcamEnabled": false, "webcamRequiresConsent": true, "warningThreshold": 1, "pauseThreshold": 2, "suspendThreshold": 3, "retentionDays": 30}'::jsonb,
    true
  ),
  (
    'auth_policy',
    '{"minNumericPasswordLength": 10, "requireEmailVerification": true, "requireAdminMfa": true, "resendCooldownSeconds": 60, "maxVerificationResendsPerHour": 5}'::jsonb,
    false
  ),
  (
    'backup_policy',
    '{"lastVerifiedRestoreAt": null, "backupSchedule": "documented_encrypted_pg_dump", "notes": "Verify backup restoration before production election use."}'::jsonb,
    false
  )
ON CONFLICT (key) DO NOTHING;
