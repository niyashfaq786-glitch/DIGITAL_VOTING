-- =====================================================================
-- Digital Vote - Phase 1: Constraints & Indexes (Idempotent)
-- File: sql/004_indexes_and_constraints.sql
--
-- Scope:
--   - Enforces data integrity (CHECK, UNIQUE, and composite FOREIGN KEYs)
--   - Upgrades voter_status state check to support pause/suspend states
--   - Creates covering indexes on EVERY foreign key column (per Supabase
--     Postgres Best Practices) and hot query paths
--   - Enforces one open voting session per student per election
-- =====================================================================

-- =====================================================================
-- 1. Students Constraints
-- =====================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'students_student_id_not_blank'
      AND conrelid = 'public.students'::regclass
  ) THEN
    ALTER TABLE public.students
      ADD CONSTRAINT students_student_id_not_blank CHECK (btrim(student_id) <> '');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'students_full_name_not_blank'
      AND conrelid = 'public.students'::regclass
  ) THEN
    ALTER TABLE public.students
      ADD CONSTRAINT students_full_name_not_blank CHECK (btrim(full_name) <> '');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'students_email_normalized'
      AND conrelid = 'public.students'::regclass
  ) THEN
    ALTER TABLE public.students
      ADD CONSTRAINT students_email_normalized
      CHECK (email = lower(btrim(email)) AND email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'students_resend_count_nonneg'
      AND conrelid = 'public.students'::regclass
  ) THEN
    ALTER TABLE public.students
      ADD CONSTRAINT students_resend_count_nonneg CHECK (verification_resend_count >= 0);
  END IF;
END $$;

-- =====================================================================
-- 2. Profiles Constraints
-- =====================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'profiles_role_check'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_role_check CHECK (role IN ('student', 'admin'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'profiles_student_requires_id'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_student_requires_id CHECK (role = 'admin' OR student_id IS NOT NULL);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'profiles_admin_tier_check'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_admin_tier_check CHECK (
        (role = 'student' AND admin_tier IS NULL)
        OR (role = 'admin' AND admin_tier IN ('super_admin', 'election_officer', 'auditor'))
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'profiles_email_normalized'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_email_normalized
      CHECK (email = lower(btrim(email)) AND email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$');
  END IF;
END $$;

-- =====================================================================
-- 3. Elections Constraints & Actor Foreign Keys
-- =====================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'elections_status_check'
      AND conrelid = 'public.elections'::regclass
  ) THEN
    ALTER TABLE public.elections
      ADD CONSTRAINT elections_status_check
      CHECK (status IN ('upcoming', 'active', 'closed', 'published'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'elections_valid_window'
      AND conrelid = 'public.elections'::regclass
  ) THEN
    ALTER TABLE public.elections
      ADD CONSTRAINT elections_valid_window CHECK (end_at > start_at);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'elections_valid_nomination_window'
      AND conrelid = 'public.elections'::regclass
  ) THEN
    ALTER TABLE public.elections
      ADD CONSTRAINT elections_valid_nomination_window CHECK (
        (nomination_start_at IS NULL AND nomination_end_at IS NULL)
        OR (
          nomination_start_at IS NOT NULL
          AND nomination_end_at IS NOT NULL
          AND nomination_end_at > nomination_start_at
          AND nomination_end_at <= end_at
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'elections_candidates_published_by_fkey'
      AND conrelid = 'public.elections'::regclass
  ) THEN
    ALTER TABLE public.elections
      ADD CONSTRAINT elections_candidates_published_by_fkey
      FOREIGN KEY (candidates_published_by) REFERENCES public.profiles(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'elections_activated_by_fkey'
      AND conrelid = 'public.elections'::regclass
  ) THEN
    ALTER TABLE public.elections
      ADD CONSTRAINT elections_activated_by_fkey
      FOREIGN KEY (activated_by) REFERENCES public.profiles(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'elections_closed_by_fkey'
      AND conrelid = 'public.elections'::regclass
  ) THEN
    ALTER TABLE public.elections
      ADD CONSTRAINT elections_closed_by_fkey
      FOREIGN KEY (closed_by) REFERENCES public.profiles(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'elections_published_by_fkey'
      AND conrelid = 'public.elections'::regclass
  ) THEN
    ALTER TABLE public.elections
      ADD CONSTRAINT elections_published_by_fkey
      FOREIGN KEY (published_by) REFERENCES public.profiles(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'elections_reopened_by_fkey'
      AND conrelid = 'public.elections'::regclass
  ) THEN
    ALTER TABLE public.elections
      ADD CONSTRAINT elections_reopened_by_fkey
      FOREIGN KEY (reopened_by) REFERENCES public.profiles(id) ON DELETE SET NULL;
  END IF;
END $$;

-- =====================================================================
-- 4. Positions & Nomination Periods Constraints
-- =====================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'positions_sort_order_check'
      AND conrelid = 'public.positions'::regclass
  ) THEN
    ALTER TABLE public.positions
      ADD CONSTRAINT positions_sort_order_check CHECK (sort_order >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'positions_max_selections_check'
      AND conrelid = 'public.positions'::regclass
  ) THEN
    ALTER TABLE public.positions
      ADD CONSTRAINT positions_max_selections_check CHECK (max_selections >= 1);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'nomination_periods_valid_window'
      AND conrelid = 'public.nomination_periods'::regclass
  ) THEN
    ALTER TABLE public.nomination_periods
      ADD CONSTRAINT nomination_periods_valid_window CHECK (closes_at > opens_at);
  END IF;
END $$;

-- =====================================================================
-- 5. Eligibility Constraints
-- =====================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'election_eligibility_source_check'
      AND conrelid = 'public.election_eligibility'::regclass
  ) THEN
    ALTER TABLE public.election_eligibility
      ADD CONSTRAINT election_eligibility_source_check
      CHECK (source IN ('manual', 'rule_sync'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'election_eligibility_granted_by_fkey'
      AND conrelid = 'public.election_eligibility'::regclass
  ) THEN
    ALTER TABLE public.election_eligibility
      ADD CONSTRAINT election_eligibility_granted_by_fkey
      FOREIGN KEY (granted_by) REFERENCES public.profiles(id) ON DELETE SET NULL;
  END IF;
END $$;

-- =====================================================================
-- 6. Nominations, History & Documents Constraints
-- =====================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'nominations_status_check'
      AND conrelid = 'public.nominations'::regclass
  ) THEN
    ALTER TABLE public.nominations
      ADD CONSTRAINT nominations_status_check
      CHECK (status IN ('pending', 'approved', 'rejected', 'correction_required', 'withdrawn'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'nominations_review_reason_required'
      AND conrelid = 'public.nominations'::regclass
  ) THEN
    ALTER TABLE public.nominations
      ADD CONSTRAINT nominations_review_reason_required CHECK (
        status NOT IN ('rejected', 'correction_required')
        OR (review_reason IS NOT NULL AND length(btrim(review_reason)) >= 3)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'nominations_manual_reason_required'
      AND conrelid = 'public.nominations'::regclass
  ) THEN
    ALTER TABLE public.nominations
      ADD CONSTRAINT nominations_manual_reason_required CHECK (
        is_manual_exception = false
        OR (manual_exception_reason IS NOT NULL AND length(btrim(manual_exception_reason)) >= 3)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'nomination_history_actor_role_check'
      AND conrelid = 'public.nomination_history'::regclass
  ) THEN
    ALTER TABLE public.nomination_history
      ADD CONSTRAINT nomination_history_actor_role_check
      CHECK (actor_role IN ('student', 'admin', 'system'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'nomination_history_new_status_check'
      AND conrelid = 'public.nomination_history'::regclass
  ) THEN
    ALTER TABLE public.nomination_history
      ADD CONSTRAINT nomination_history_new_status_check
      CHECK (new_status IN ('pending', 'approved', 'rejected', 'correction_required', 'withdrawn'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'nomination_documents_mime_check'
      AND conrelid = 'public.nomination_documents'::regclass
  ) THEN
    ALTER TABLE public.nomination_documents
      ADD CONSTRAINT nomination_documents_mime_check
      CHECK (mime_type IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'nomination_documents_size_check'
      AND conrelid = 'public.nomination_documents'::regclass
  ) THEN
    ALTER TABLE public.nomination_documents
      ADD CONSTRAINT nomination_documents_size_check
      CHECK (file_size_bytes > 0 AND file_size_bytes <= 5242880);
  END IF;
END $$;

-- =====================================================================
-- 7. Candidates Constraints (Nomination linkage; NO symbol fields)
-- =====================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'candidates_nomination_id_key'
      AND conrelid = 'public.candidates'::regclass
  ) THEN
    ALTER TABLE public.candidates
      ADD CONSTRAINT candidates_nomination_id_key UNIQUE (nomination_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'candidates_nomination_matches_position'
      AND conrelid = 'public.candidates'::regclass
  ) THEN
    ALTER TABLE public.candidates
      ADD CONSTRAINT candidates_nomination_matches_position
      FOREIGN KEY (nomination_id, election_id, position_id)
      REFERENCES public.nominations(id, election_id, position_id)
      ON DELETE RESTRICT;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'candidates_student_id_fkey'
      AND conrelid = 'public.candidates'::regclass
  ) THEN
    ALTER TABLE public.candidates
      ADD CONSTRAINT candidates_student_id_fkey
      FOREIGN KEY (student_id)
      REFERENCES public.students(student_id)
      ON UPDATE CASCADE
      ON DELETE RESTRICT;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'candidates_nomination_or_manual_check'
      AND conrelid = 'public.candidates'::regclass
  ) THEN
    -- Preserve pre-Phase-1 legacy candidate rows that predate the nominations workflow
    UPDATE public.candidates
    SET is_manual_exception = true
    WHERE nomination_id IS NULL
      AND is_manual_exception = false;

    ALTER TABLE public.candidates
      ADD CONSTRAINT candidates_nomination_or_manual_check
      CHECK (nomination_id IS NOT NULL OR is_manual_exception = true);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'candidates_publication_status_check'
      AND conrelid = 'public.candidates'::regclass
  ) THEN
    ALTER TABLE public.candidates
      ADD CONSTRAINT candidates_publication_status_check
      CHECK (publication_status IN ('unpublished', 'published'));
  END IF;
END $$;

-- =====================================================================
-- 8. Voting Sessions & Voter Status Constraints
-- =====================================================================
DO $$
DECLARE
  v_def text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'voting_sessions_status_check'
      AND conrelid = 'public.voting_sessions'::regclass
  ) THEN
    ALTER TABLE public.voting_sessions
      ADD CONSTRAINT voting_sessions_status_check
      CHECK (status IN ('active', 'paused', 'suspended', 'submitted', 'revoked', 'expired', 'cancelled'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'voting_sessions_counts_check'
      AND conrelid = 'public.voting_sessions'::regclass
  ) THEN
    ALTER TABLE public.voting_sessions
      ADD CONSTRAINT voting_sessions_counts_check
      CHECK (warning_count >= 0 AND pause_count >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'voting_sessions_valid_expiry'
      AND conrelid = 'public.voting_sessions'::regclass
  ) THEN
    ALTER TABLE public.voting_sessions
      ADD CONSTRAINT voting_sessions_valid_expiry CHECK (expires_at > created_at);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'voting_sessions_nonce_unique'
      AND conrelid = 'public.voting_sessions'::regclass
  ) THEN
    ALTER TABLE public.voting_sessions
      ADD CONSTRAINT voting_sessions_nonce_unique UNIQUE (session_nonce);
  END IF;

  SELECT pg_get_constraintdef(oid) INTO v_def
  FROM pg_constraint
  WHERE conname = 'voter_status_state_check'
    AND conrelid = 'public.voter_status'::regclass;

  IF v_def IS NOT NULL AND v_def NOT LIKE '%suspended%' THEN
    ALTER TABLE public.voter_status DROP CONSTRAINT voter_status_state_check;
    v_def := NULL;
  END IF;

  IF v_def IS NULL THEN
    ALTER TABLE public.voter_status
      ADD CONSTRAINT voter_status_state_check
      CHECK (state IN ('not_started', 'voting', 'paused', 'suspended', 'voted', 'cancelled'));
  END IF;
END $$;

-- =====================================================================
-- 9. Results, Audit Logs, Proctoring, Settings & Approvals Constraints
-- =====================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'results_vote_count_check'
      AND conrelid = 'public.results'::regclass
  ) THEN
    ALTER TABLE public.results
      ADD CONSTRAINT results_vote_count_check CHECK (vote_count >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'results_published_by_fkey'
      AND conrelid = 'public.results'::regclass
  ) THEN
    ALTER TABLE public.results
      ADD CONSTRAINT results_published_by_fkey
      FOREIGN KEY (published_by) REFERENCES public.profiles(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'results_second_approver_id_fkey'
      AND conrelid = 'public.results'::regclass
  ) THEN
    ALTER TABLE public.results
      ADD CONSTRAINT results_second_approver_id_fkey
      FOREIGN KEY (second_approver_id) REFERENCES public.profiles(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'audit_logs_actor_role_check'
      AND conrelid = 'public.audit_logs'::regclass
  ) THEN
    ALTER TABLE public.audit_logs
      ADD CONSTRAINT audit_logs_actor_role_check
      CHECK (actor_role IN ('student', 'admin', 'system'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'audit_logs_status_check'
      AND conrelid = 'public.audit_logs'::regclass
  ) THEN
    ALTER TABLE public.audit_logs
      ADD CONSTRAINT audit_logs_status_check
      CHECK (status IN ('success', 'failure', 'blocked'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'proctoring_events_session_id_fkey'
      AND conrelid = 'public.proctoring_events'::regclass
  ) THEN
    ALTER TABLE public.proctoring_events
      ADD CONSTRAINT proctoring_events_session_id_fkey
      FOREIGN KEY (session_id) REFERENCES public.voting_sessions(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'proctoring_events_reviewed_by_fkey'
      AND conrelid = 'public.proctoring_events'::regclass
  ) THEN
    ALTER TABLE public.proctoring_events
      ADD CONSTRAINT proctoring_events_reviewed_by_fkey
      FOREIGN KEY (reviewed_by) REFERENCES public.profiles(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'proctoring_events_severity_check'
      AND conrelid = 'public.proctoring_events'::regclass
  ) THEN
    ALTER TABLE public.proctoring_events
      ADD CONSTRAINT proctoring_events_severity_check
      CHECK (severity IN ('info', 'level_1_warning', 'level_2_pause', 'level_3_suspend', 'level_4_revoke'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'proctoring_events_review_status_check'
      AND conrelid = 'public.proctoring_events'::regclass
  ) THEN
    ALTER TABLE public.proctoring_events
      ADD CONSTRAINT proctoring_events_review_status_check
      CHECK (review_status IN ('open', 'acknowledged', 'resolved', 'false_positive', 'appealed'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'system_settings_updated_by_fkey'
      AND conrelid = 'public.system_settings'::regclass
  ) THEN
    ALTER TABLE public.system_settings
      ADD CONSTRAINT system_settings_updated_by_fkey
      FOREIGN KEY (updated_by) REFERENCES public.profiles(id) ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'approval_requests_action_check'
      AND conrelid = 'public.approval_requests'::regclass
  ) THEN
    ALTER TABLE public.approval_requests
      ADD CONSTRAINT approval_requests_action_check
      CHECK (action_type IN ('reopen_election', 'reset_voter', 'publish_results', 'update_security_setting', 'manual_nomination'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'approval_requests_status_check'
      AND conrelid = 'public.approval_requests'::regclass
  ) THEN
    ALTER TABLE public.approval_requests
      ADD CONSTRAINT approval_requests_status_check
      CHECK (status IN ('pending', 'approved', 'rejected', 'executed', 'expired'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'approval_requests_distinct_approver_check'
      AND conrelid = 'public.approval_requests'::regclass
  ) THEN
    ALTER TABLE public.approval_requests
      ADD CONSTRAINT approval_requests_distinct_approver_check
      CHECK (approved_by IS NULL OR approved_by <> requested_by);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'approval_requests_reason_check'
      AND conrelid = 'public.approval_requests'::regclass
  ) THEN
    ALTER TABLE public.approval_requests
      ADD CONSTRAINT approval_requests_reason_check
      CHECK (length(btrim(reason)) >= 5);
  END IF;
END $$;

-- =====================================================================
-- 10. Indexes (Covering EVERY Foreign Key + Core Query Paths)
-- =====================================================================

-- Students & Profiles
CREATE INDEX IF NOT EXISTS idx_students_dept_year_active
  ON public.students (department, year, active);
CREATE INDEX IF NOT EXISTS idx_students_verification_state
  ON public.students (active, email_verified_at, verification_sent_at);
CREATE INDEX IF NOT EXISTS idx_profiles_role
  ON public.profiles (role);

-- Elections (all actor FKs + status/window)
CREATE INDEX IF NOT EXISTS idx_elections_status_window
  ON public.elections (status, start_at, end_at);
CREATE INDEX IF NOT EXISTS idx_elections_created_by
  ON public.elections (created_by);
CREATE INDEX IF NOT EXISTS idx_elections_candidates_published_by
  ON public.elections (candidates_published_by);
CREATE INDEX IF NOT EXISTS idx_elections_activated_by
  ON public.elections (activated_by);
CREATE INDEX IF NOT EXISTS idx_elections_closed_by
  ON public.elections (closed_by);
CREATE INDEX IF NOT EXISTS idx_elections_published_by
  ON public.elections (published_by);
CREATE INDEX IF NOT EXISTS idx_elections_reopened_by
  ON public.elections (reopened_by);

-- Positions & Nomination Periods
CREATE INDEX IF NOT EXISTS idx_positions_election_order
  ON public.positions (election_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_nomination_periods_election
  ON public.nomination_periods (election_id);
CREATE INDEX IF NOT EXISTS idx_nomination_periods_election_pos
  ON public.nomination_periods (election_id, position_id);
CREATE INDEX IF NOT EXISTS idx_nomination_periods_created_by
  ON public.nomination_periods (created_by);

-- Eligibility Rules & Resolved Eligibility
CREATE INDEX IF NOT EXISTS idx_eligibility_rules_election
  ON public.eligibility_rules (election_id);
CREATE INDEX IF NOT EXISTS idx_eligibility_rules_created_by
  ON public.eligibility_rules (created_by);
CREATE INDEX IF NOT EXISTS idx_eligibility_student
  ON public.election_eligibility (student_id);
CREATE INDEX IF NOT EXISTS idx_eligibility_granted_by
  ON public.election_eligibility (granted_by);

-- Nominations, History & Documents
CREATE INDEX IF NOT EXISTS idx_nominations_election_pos
  ON public.nominations (election_id, position_id);
CREATE INDEX IF NOT EXISTS idx_nominations_pos_status
  ON public.nominations (position_id, status);
CREATE INDEX IF NOT EXISTS idx_nominations_student
  ON public.nominations (student_id);
CREATE INDEX IF NOT EXISTS idx_nominations_nominated_by
  ON public.nominations (nominated_by_user_id);
CREATE INDEX IF NOT EXISTS idx_nominations_reviewed_by
  ON public.nominations (reviewed_by);
CREATE INDEX IF NOT EXISTS idx_nomination_history_nomination
  ON public.nomination_history (nomination_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_nomination_history_actor
  ON public.nomination_history (actor_id);
CREATE INDEX IF NOT EXISTS idx_nomination_documents_nomination
  ON public.nomination_documents (nomination_id);
CREATE INDEX IF NOT EXISTS idx_nomination_documents_uploaded_by
  ON public.nomination_documents (uploaded_by);

-- Candidates
CREATE INDEX IF NOT EXISTS idx_candidates_election_pos
  ON public.candidates (election_id, position_id);
CREATE INDEX IF NOT EXISTS idx_candidates_nomination_election_pos
  ON public.candidates (nomination_id, election_id, position_id);
CREATE INDEX IF NOT EXISTS idx_candidates_student
  ON public.candidates (student_id);
CREATE INDEX IF NOT EXISTS idx_candidates_pub_status
  ON public.candidates (election_id, publication_status);

-- Voting Sessions & Voter Status
CREATE UNIQUE INDEX IF NOT EXISTS uq_voting_sessions_open_per_voter
  ON public.voting_sessions (election_id, user_id)
  WHERE status IN ('active', 'paused', 'suspended');
CREATE INDEX IF NOT EXISTS idx_voting_sessions_user
  ON public.voting_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_voting_sessions_status_expiry
  ON public.voting_sessions (election_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_voting_sessions_reviewed_by
  ON public.voting_sessions (reviewed_by);
CREATE INDEX IF NOT EXISTS idx_voter_status_user
  ON public.voter_status (user_id);
CREATE INDEX IF NOT EXISTS idx_voter_status_election_state
  ON public.voter_status (election_id, state);

-- Anonymous Ballots & Published Results
CREATE INDEX IF NOT EXISTS idx_ballots_tally
  ON public.ballots (election_id, position_id, candidate_id);
CREATE INDEX IF NOT EXISTS idx_results_election
  ON public.results (election_id);
CREATE INDEX IF NOT EXISTS idx_results_published_by
  ON public.results (published_by);
CREATE INDEX IF NOT EXISTS idx_results_second_approver
  ON public.results (second_approver_id);

-- Audit Logs, Proctoring Events, Settings & Approvals
CREATE INDEX IF NOT EXISTS idx_audit_logs_at
  ON public.audit_logs (at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_module
  ON public.audit_logs (module, at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor
  ON public.audit_logs (actor_id);
CREATE INDEX IF NOT EXISTS idx_proctoring_election_at
  ON public.proctoring_events (election_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_proctoring_user_election_at
  ON public.proctoring_events (user_id, election_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_proctoring_session
  ON public.proctoring_events (session_id);
CREATE INDEX IF NOT EXISTS idx_proctoring_reviewed_by
  ON public.proctoring_events (reviewed_by);
CREATE INDEX IF NOT EXISTS idx_proctoring_expires_at
  ON public.proctoring_events (expires_at);
CREATE INDEX IF NOT EXISTS idx_system_settings_updated_by
  ON public.system_settings (updated_by);
CREATE INDEX IF NOT EXISTS idx_approval_requests_status
  ON public.approval_requests (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_approval_requests_requested_by
  ON public.approval_requests (requested_by);
CREATE INDEX IF NOT EXISTS idx_approval_requests_approved_by
  ON public.approval_requests (approved_by);
