-- =====================================================================
-- Digital Vote - Phase 1: Database Schema (Tables, Constraints, Indexes)
-- File: sql/01_schema.sql
-- Run this in Supabase Dashboard -> SQL Editor AFTER confirming Phase 1.
-- =====================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Authorized Student Roster (created/managed by Admin)
CREATE TABLE IF NOT EXISTS public.students (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  student_id text NOT NULL UNIQUE,
  full_name text NOT NULL,
  department text NOT NULL,
  year text NOT NULL,
  email text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 2. Application Profiles (1-to-1 with Supabase Auth users)
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('student', 'admin')),
  student_id text UNIQUE REFERENCES public.students(student_id) ON UPDATE CASCADE ON DELETE RESTRICT,
  full_name text NOT NULL,
  email text NOT NULL UNIQUE,
  avatar_url text,
  preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT profiles_student_requires_id CHECK (role = 'admin' OR student_id IS NOT NULL)
);

-- 3. Elections
CREATE TABLE IF NOT EXISTS public.elections (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  election_type text NOT NULL DEFAULT 'General',
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'upcoming' CHECK (status IN ('upcoming', 'active', 'closed', 'published')),
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT elections_valid_window CHECK (end_at > start_at)
);

-- 4. Positions within each Election
CREATE TABLE IF NOT EXISTS public.positions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  title text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  CONSTRAINT positions_unique_title_per_election UNIQUE (election_id, title),
  CONSTRAINT positions_election_id_pair UNIQUE (election_id, id)
);

-- 5. Candidates (NO symbol column)
CREATE TABLE IF NOT EXISTS public.candidates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  position_id bigint NOT NULL,
  full_name text NOT NULL,
  department_or_class text NOT NULL,
  academic_year text NOT NULL DEFAULT '',
  photo_url text,
  description text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT candidates_position_matches_election
    FOREIGN KEY (election_id, position_id)
    REFERENCES public.positions(election_id, id)
    ON DELETE CASCADE,
  CONSTRAINT candidates_election_pos_id_triple UNIQUE (election_id, position_id, id)
);

-- 6. Election Eligibility (which students may vote in which election)
CREATE TABLE IF NOT EXISTS public.election_eligibility (
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  student_id text NOT NULL REFERENCES public.students(student_id) ON UPDATE CASCADE ON DELETE CASCADE,
  PRIMARY KEY (election_id, student_id)
);

-- 7. Voter Status (tracks WHO voted, NEVER what they chose)
CREATE TABLE IF NOT EXISTS public.voter_status (
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'not_started' CHECK (state IN ('not_started', 'voting', 'voted', 'cancelled')),
  cancel_reason text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (election_id, user_id)
);

-- 8. Anonymous Ballots (NO user_id, NO student_id, NO timestamp)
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

-- 9. Published Results Snapshot (public pages read ONLY this table)
CREATE TABLE IF NOT EXISTS public.results (
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  position_id bigint NOT NULL,
  candidate_id bigint NOT NULL,
  vote_count integer NOT NULL DEFAULT 0 CHECK (vote_count >= 0),
  published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (election_id, position_id, candidate_id),
  CONSTRAINT results_candidate_matches_election_and_position
    FOREIGN KEY (election_id, position_id, candidate_id)
    REFERENCES public.candidates(election_id, position_id, id)
    ON DELETE RESTRICT
);

-- 10. Audit Logs (server-written only; append-only)
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  actor_role text NOT NULL CHECK (actor_role IN ('student', 'admin', 'system')),
  action text NOT NULL,
  module text NOT NULL,
  related_record text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'success' CHECK (status IN ('success', 'failure', 'blocked'))
);

-- 11. Proctoring Events (session & optional on-device flags; no ballot choices)
CREATE TABLE IF NOT EXISTS public.proctoring_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb
);

-- 12. System Settings (admin settings & proctoring switches)
CREATE TABLE IF NOT EXISTS public.system_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- =====================================================================
-- Indexes
-- =====================================================================
CREATE INDEX IF NOT EXISTS idx_profiles_role ON public.profiles(role);
CREATE INDEX IF NOT EXISTS idx_students_dept_year_active ON public.students(department, year, active);
CREATE INDEX IF NOT EXISTS idx_elections_status_window ON public.elections(status, start_at, end_at);
CREATE INDEX IF NOT EXISTS idx_positions_election_order ON public.positions(election_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_candidates_election_pos ON public.candidates(election_id, position_id);
CREATE INDEX IF NOT EXISTS idx_eligibility_student ON public.election_eligibility(student_id);
CREATE INDEX IF NOT EXISTS idx_voter_status_user ON public.voter_status(user_id);
CREATE INDEX IF NOT EXISTS idx_voter_status_election_state ON public.voter_status(election_id, state);
CREATE INDEX IF NOT EXISTS idx_ballots_tally ON public.ballots(election_id, position_id, candidate_id);
CREATE INDEX IF NOT EXISTS idx_results_election ON public.results(election_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_at ON public.audit_logs(at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_module ON public.audit_logs(module, at DESC);
CREATE INDEX IF NOT EXISTS idx_proctoring_election_at ON public.proctoring_events(election_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_proctoring_user_election_at ON public.proctoring_events(user_id, election_id, at DESC);
