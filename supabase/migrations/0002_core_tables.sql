-- =====================================================================
-- Digital Vote - Migration 0002: Core Tables, Constraints & Indexes
-- Phase 2: Schema only (RLS enabled default-deny; policies & RPCs in Phase 3)
-- =====================================================================

-- 1. User Profiles (Single authoritative source for role & account_status)
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name text NOT NULL CHECK (length(trim(full_name)) > 0),
  role text NOT NULL CHECK (role IN ('student', 'admin_applicant', 'admin')),
  account_status text NOT NULL CHECK (
    account_status IN (
      'pending_verification',
      'pending_approval',
      'active',
      'rejected',
      'suspended',
      'disabled'
    )
  ),
  avatar_url text,
  department text,
  staff_id text,
  phone text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_profiles_role_status
  ON public.profiles (role, account_status);

-- 2. Students Roster (Managed by active admins via trusted provisioning)
CREATE TABLE IF NOT EXISTS public.students (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  student_id text NOT NULL UNIQUE CHECK (length(trim(student_id)) > 0),
  registered_email text NOT NULL UNIQUE CHECK (
    registered_email = lower(trim(registered_email)) AND position('@' IN registered_email) > 1
  ),
  department text NOT NULL CHECK (length(trim(department)) > 0),
  programme text,
  academic_year text NOT NULL CHECK (length(trim(academic_year)) > 0),
  semester text,
  batch text,
  email_verified_at timestamptz,
  last_verification_sent_at timestamptz,
  imported_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_students_dept_year
  ON public.students (department, academic_year);
CREATE INDEX IF NOT EXISTS idx_students_imported_by
  ON public.students (imported_by)
  WHERE imported_by IS NOT NULL;

-- 3. Admin Registration Requests (Mandatory active-admin approval workflow)
CREATE TABLE IF NOT EXISTS public.admin_registration_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  full_name text NOT NULL CHECK (length(trim(full_name)) > 0),
  official_email text NOT NULL CHECK (
    official_email = lower(trim(official_email)) AND position('@' IN official_email) > 1
  ),
  staff_identifier text,
  department text,
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'approved', 'rejected', 'suspended', 'disabled')
  ),
  email_verified_at timestamptz,
  is_bootstrap boolean NOT NULL DEFAULT false,
  decision_reason text,
  decided_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT admin_req_no_self_approval CHECK (decided_by IS NULL OR decided_by <> user_id),
  CONSTRAINT admin_req_rejection_reason CHECK (
    status <> 'rejected' OR length(trim(coalesce(decision_reason, ''))) > 0
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_req_active_user
  ON public.admin_registration_requests (user_id)
  WHERE status IN ('pending', 'approved');
CREATE INDEX IF NOT EXISTS idx_admin_req_status_created
  ON public.admin_registration_requests (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_req_email
  ON public.admin_registration_requests (official_email);
CREATE INDEX IF NOT EXISTS idx_admin_req_decided_by
  ON public.admin_registration_requests (decided_by)
  WHERE decided_by IS NOT NULL;

-- 4. Admin Approval Decision History (Append-only)
CREATE TABLE IF NOT EXISTS public.admin_approval_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES public.admin_registration_requests(id) ON DELETE CASCADE,
  actor_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  action text NOT NULL CHECK (length(trim(action)) > 0),
  previous_status text,
  new_status text NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_admin_hist_req
  ON public.admin_approval_history (request_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_hist_actor
  ON public.admin_approval_history (actor_user_id)
  WHERE actor_user_id IS NOT NULL;

-- 5. Elections (Supports standalone nomination drives prior to voting schedule)
CREATE TABLE IF NOT EXISTS public.elections (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title text NOT NULL CHECK (length(trim(title)) > 0),
  description text NOT NULL DEFAULT '',
  election_type text NOT NULL DEFAULT 'General' CHECK (
    election_type IN ('General', 'Department', 'Committee', 'Referendum', 'NominationDrive')
  ),
  status text NOT NULL DEFAULT 'upcoming' CHECK (
    status IN ('upcoming', 'active', 'closed', 'published')
  ),
  voting_starts_at timestamptz,
  voting_ends_at timestamptz,
  nomination_starts_at timestamptz,
  nomination_ends_at timestamptz,
  candidate_list_published boolean NOT NULL DEFAULT false,
  candidate_list_published_at timestamptz,
  results_published_at timestamptz,
  published_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  second_approver_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT elections_valid_voting_window CHECK (
    voting_starts_at IS NULL OR voting_ends_at IS NULL OR voting_ends_at > voting_starts_at
  ),
  CONSTRAINT elections_valid_nomination_window CHECK (
    nomination_starts_at IS NULL OR nomination_ends_at IS NULL OR nomination_ends_at > nomination_starts_at
  )
);

CREATE INDEX IF NOT EXISTS idx_elections_status_dates
  ON public.elections (status, voting_starts_at, voting_ends_at);
CREATE INDEX IF NOT EXISTS idx_elections_created_by
  ON public.elections (created_by);
CREATE INDEX IF NOT EXISTS idx_elections_published_by
  ON public.elections (published_by)
  WHERE published_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_elections_second_approver
  ON public.elections (second_approver_id)
  WHERE second_approver_id IS NOT NULL;

-- 6. Positions per Election
CREATE TABLE IF NOT EXISTS public.positions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (length(trim(title)) > 0),
  description text NOT NULL DEFAULT '',
  display_order integer NOT NULL DEFAULT 1 CHECK (display_order >= 0),
  max_selections integer NOT NULL DEFAULT 1 CHECK (max_selections >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT positions_unique_title UNIQUE (election_id, title),
  CONSTRAINT positions_election_id_pair UNIQUE (election_id, id)
);

CREATE INDEX IF NOT EXISTS idx_positions_election_order
  ON public.positions (election_id, display_order);

-- 7. Election Eligibility Rules (Configurable; empty arrays mean all allowed)
CREATE TABLE IF NOT EXISTS public.election_eligibility (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id bigint NOT NULL UNIQUE REFERENCES public.elections(id) ON DELETE CASCADE,
  departments text[] NOT NULL DEFAULT '{}'::text[],
  programmes text[] NOT NULL DEFAULT '{}'::text[],
  academic_years text[] NOT NULL DEFAULT '{}'::text[],
  semesters text[] NOT NULL DEFAULT '{}'::text[],
  require_all_active_verified boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 8. Nominations
CREATE TABLE IF NOT EXISTS public.nominations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id bigint NOT NULL,
  position_id bigint NOT NULL,
  student_user_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE CASCADE,
  manifesto text NOT NULL CHECK (length(trim(manifesto)) > 0 AND length(manifesto) <= 2000),
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'approved', 'rejected', 'correction_required')
  ),
  review_reason text,
  is_manual_exceptional boolean NOT NULL DEFAULT false,
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT nominations_position_fk
    FOREIGN KEY (election_id, position_id)
    REFERENCES public.positions(election_id, id)
    ON DELETE CASCADE,
  CONSTRAINT nominations_unique_student_pos UNIQUE (election_id, position_id, student_user_id),
  CONSTRAINT nominations_reason_required CHECK (
    status NOT IN ('rejected', 'correction_required')
    OR length(trim(coalesce(review_reason, ''))) > 0
  )
);

CREATE INDEX IF NOT EXISTS idx_nom_election_status
  ON public.nominations (election_id, status);
CREATE INDEX IF NOT EXISTS idx_nom_election_pos
  ON public.nominations (election_id, position_id);
CREATE INDEX IF NOT EXISTS idx_nom_student
  ON public.nominations (student_user_id);
CREATE INDEX IF NOT EXISTS idx_nom_reviewed_by
  ON public.nominations (reviewed_by)
  WHERE reviewed_by IS NOT NULL;

-- 9. Nomination Decision History (Append-only)
CREATE TABLE IF NOT EXISTS public.nomination_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  nomination_id bigint NOT NULL REFERENCES public.nominations(id) ON DELETE CASCADE,
  actor_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (length(trim(action)) > 0),
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_nom_hist_nom
  ON public.nomination_history (nomination_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nom_hist_actor
  ON public.nomination_history (actor_user_id);

-- 10. Nomination Supporting Documents (Stored in private Storage bucket)
CREATE TABLE IF NOT EXISTS public.nomination_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  nomination_id bigint NOT NULL REFERENCES public.nominations(id) ON DELETE CASCADE,
  storage_path text NOT NULL CHECK (length(trim(storage_path)) > 0),
  file_name text NOT NULL CHECK (length(trim(file_name)) > 0),
  mime_type text NOT NULL CHECK (mime_type IN ('application/pdf', 'image/png', 'image/jpeg')),
  byte_size integer NOT NULL CHECK (byte_size > 0 AND byte_size <= 2097152),
  uploaded_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_nom_docs_nom
  ON public.nomination_documents (nomination_id);
CREATE INDEX IF NOT EXISTS idx_nom_docs_uploaded_by
  ON public.nomination_documents (uploaded_by);

-- 11. Official Candidates (Derived from approved nominations; NO candidate symbol column)
CREATE TABLE IF NOT EXISTS public.candidates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id bigint NOT NULL,
  position_id bigint NOT NULL,
  nomination_id bigint NOT NULL UNIQUE REFERENCES public.nominations(id) ON DELETE RESTRICT,
  display_name text NOT NULL CHECK (length(trim(display_name)) > 0),
  department text NOT NULL DEFAULT '',
  academic_year text NOT NULL DEFAULT '',
  manifesto text NOT NULL DEFAULT '',
  photo_path text,
  is_published boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT candidates_position_fk
    FOREIGN KEY (election_id, position_id)
    REFERENCES public.positions(election_id, id)
    ON DELETE CASCADE,
  CONSTRAINT candidates_election_pos_id_triple UNIQUE (election_id, position_id, id)
);

CREATE INDEX IF NOT EXISTS idx_candidates_elec_pos_all
  ON public.candidates (election_id, position_id);
CREATE INDEX IF NOT EXISTS idx_candidates_elec_pos_pub
  ON public.candidates (election_id, position_id)
  WHERE is_published = true;

-- 12. Voter Participation Status (Tracks ONLY whether a student voted; NEVER choices or exact timestamps)
CREATE TABLE IF NOT EXISTS public.voter_status (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  student_user_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE CASCADE,
  has_voted boolean NOT NULL DEFAULT true,
  voted_day date NOT NULL DEFAULT CURRENT_DATE,
  CONSTRAINT voter_status_unique UNIQUE (election_id, student_user_id)
);

CREATE INDEX IF NOT EXISTS idx_voter_status_student
  ON public.voter_status (student_user_id);

-- 13. Server-Controlled Voting Sessions (1 active/paused/suspended session per student per election)
CREATE TABLE IF NOT EXISTS public.voting_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  student_user_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'active' CHECK (
    status IN ('active', 'paused', 'suspended', 'completed', 'revoked', 'expired', 'cancelled')
  ),
  idempotency_key uuid,
  started_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  warning_count integer NOT NULL DEFAULT 0 CHECK (warning_count >= 0),
  revocation_reason text,
  CONSTRAINT voting_sessions_valid_expiry CHECK (expires_at > started_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_vsess_live_student_election
  ON public.voting_sessions (election_id, student_user_id)
  WHERE status IN ('active', 'paused', 'suspended');
CREATE UNIQUE INDEX IF NOT EXISTS uq_vsess_idempotency_key
  ON public.voting_sessions (idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_vsess_student_elec
  ON public.voting_sessions (student_user_id, election_id);
CREATE INDEX IF NOT EXISTS idx_vsess_status_exp
  ON public.voting_sessions (status, expires_at);

-- 14. Anonymous Ballots (Private schema ONLY — NO voter ID, NO user ID, NO session ID, NO sequential ID)
CREATE TABLE IF NOT EXISTS private.ballots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id bigint NOT NULL,
  position_id bigint NOT NULL,
  candidate_id bigint NOT NULL,
  time_bucket timestamptz NOT NULL DEFAULT date_trunc('hour', now()),
  CONSTRAINT ballots_candidate_fk
    FOREIGN KEY (election_id, position_id, candidate_id)
    REFERENCES public.candidates(election_id, position_id, id)
    ON DELETE RESTRICT
);

ALTER TABLE private.ballots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.ballots FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE private.ballots TO service_role;

CREATE INDEX IF NOT EXISTS idx_ballots_tally
  ON private.ballots (election_id, position_id, candidate_id);

-- 15. Aggregate Election Results (Computed from private.ballots by DB function)
CREATE TABLE IF NOT EXISTS public.election_results (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id bigint NOT NULL,
  position_id bigint NOT NULL,
  candidate_id bigint NOT NULL,
  vote_count integer NOT NULL DEFAULT 0 CHECK (vote_count >= 0),
  total_position_votes integer NOT NULL DEFAULT 0 CHECK (total_position_votes >= 0),
  is_published boolean NOT NULL DEFAULT false,
  computed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT results_unique UNIQUE (election_id, position_id, candidate_id),
  CONSTRAINT results_candidate_fk
    FOREIGN KEY (election_id, position_id, candidate_id)
    REFERENCES public.candidates(election_id, position_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_results_elec_pub
  ON public.election_results (election_id, is_published);

-- 16. Voting-Only Proctoring Events (No choices, no passwords, 30-day default retention)
CREATE TABLE IF NOT EXISTS public.proctoring_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  voting_session_id uuid NOT NULL REFERENCES public.voting_sessions(id) ON DELETE CASCADE,
  election_id bigint NOT NULL REFERENCES public.elections(id) ON DELETE CASCADE,
  student_user_id uuid NOT NULL REFERENCES public.students(user_id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (length(trim(event_type)) > 0),
  severity smallint NOT NULL CHECK (severity BETWEEN 1 AND 4),
  review_status text NOT NULL DEFAULT 'open' CHECK (
    review_status IN ('open', 'under_review', 'resolved', 'false_positive', 'confirmed_violation')
  ),
  review_note text,
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days'),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_proc_session
  ON public.proctoring_events (voting_session_id);
CREATE INDEX IF NOT EXISTS idx_proc_elec_status
  ON public.proctoring_events (election_id, review_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_proc_student
  ON public.proctoring_events (student_user_id);
CREATE INDEX IF NOT EXISTS idx_proc_reviewed_by
  ON public.proctoring_events (reviewed_by)
  WHERE reviewed_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_proc_expires
  ON public.proctoring_events (expires_at);

-- 17. Audit Logs (Append-only enforced in Phase 3)
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  actor_role text,
  action text NOT NULL CHECK (length(trim(action)) > 0),
  module text NOT NULL CHECK (length(trim(module)) > 0),
  target_type text,
  target_id text,
  reason text,
  outcome text NOT NULL DEFAULT 'success' CHECK (outcome IN ('success', 'failure', 'denied')),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_created
  ON public.audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_module
  ON public.audit_logs (module, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor
  ON public.audit_logs (actor_user_id)
  WHERE actor_user_id IS NOT NULL;

-- 18. System Settings (Configurable college rules; never secrets)
CREATE TABLE IF NOT EXISTS public.system_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL DEFAULT '{}'::jsonb,
  description text NOT NULL DEFAULT '',
  is_public boolean NOT NULL DEFAULT false,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_settings_updated_by
  ON public.system_settings (updated_by)
  WHERE updated_by IS NOT NULL;

-- =====================================================================
-- Enable RLS on ALL exposed public tables immediately (default-deny)
-- Explicit RLS policies & SECURITY DEFINER functions follow in Phase 3.
-- =====================================================================
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.students ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_registration_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_approval_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.elections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.positions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.election_eligibility ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nominations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nomination_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.nomination_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.voter_status ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.voting_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.election_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.proctoring_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_settings ENABLE ROW LEVEL SECURITY;
