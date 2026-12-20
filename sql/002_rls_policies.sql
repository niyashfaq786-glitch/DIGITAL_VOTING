-- =====================================================================
-- Digital Vote - Phase 2: Row Level Security (RLS), Privileges & Storage
-- File: sql/002_rls_policies.sql
--
-- Run AFTER sql/001_initial_schema.sql and sql/004_indexes_and_constraints.sql.
-- Review and obtain confirmation before applying to Supabase.
--
-- Security Design:
--   - Internal security predicates live in the non-exposed `private` schema.
--   - `private.is_admin()` enforces enabled admin role AND verified TOTP MFA
--     (`aal2` + verified factor in auth.mfa_factors) when requireAdminMfa=true.
--   - `private.is_verified_active_student()` enforces confirmed email,
--     active roster status, enabled profile, non-banned, non-anonymous auth.
--   - `public.ballots` has ZERO RLS policies and ALL privileges revoked.
--   - `nominations`, `candidates`, `voting_sessions`, `voter_status`, `results`,
--     `audit_logs`, `proctoring_events`, `system_settings`, `approval_requests`
--     deny direct browser writes; mutations go through SECURITY DEFINER RPCs.
-- =====================================================================

-- 1. Remove legacy / unsafe policies & public helper if present
DROP POLICY IF EXISTS "Authenticated users can read student roster" ON public.students;
DROP POLICY IF EXISTS "Users can read own profile" ON public.profiles;
DROP POLICY IF EXISTS profiles_select_own ON public.profiles;
DROP POLICY IF EXISTS profiles_update_own ON public.profiles;
DROP POLICY IF EXISTS profiles_admin_insert ON public.profiles;
DROP POLICY IF EXISTS profiles_admin_delete ON public.profiles;
DROP POLICY IF EXISTS students_select_own_or_admin ON public.students;
DROP POLICY IF EXISTS students_admin_insert ON public.students;
DROP POLICY IF EXISTS students_admin_update ON public.students;
DROP POLICY IF EXISTS students_admin_delete ON public.students;
DROP POLICY IF EXISTS elections_public_select ON public.elections;
DROP POLICY IF EXISTS elections_admin_insert ON public.elections;
DROP POLICY IF EXISTS elections_admin_update ON public.elections;
DROP POLICY IF EXISTS elections_admin_delete ON public.elections;
DROP POLICY IF EXISTS positions_public_select ON public.positions;
DROP POLICY IF EXISTS positions_admin_write ON public.positions;
DROP POLICY IF EXISTS candidates_public_select ON public.candidates;
DROP POLICY IF EXISTS candidates_admin_write ON public.candidates;
DROP POLICY IF EXISTS eligibility_select_own_or_admin ON public.election_eligibility;
DROP POLICY IF EXISTS eligibility_admin_write ON public.election_eligibility;
DROP POLICY IF EXISTS voter_status_select_own_or_admin ON public.voter_status;
DROP POLICY IF EXISTS results_public_published_select ON public.results;
DROP POLICY IF EXISTS audit_logs_admin_select ON public.audit_logs;
DROP POLICY IF EXISTS proctoring_admin_select ON public.proctoring_events;
DROP POLICY IF EXISTS system_settings_read ON public.system_settings;
DROP POLICY IF EXISTS system_settings_admin_write ON public.system_settings;

DROP FUNCTION IF EXISTS public.is_admin() CASCADE;

-- =====================================================================
-- 2. Private Security Helper Functions (Non-exposed schema)
-- =====================================================================

CREATE OR REPLACE FUNCTION private.current_student_id()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
  SELECT p.student_id
  FROM public.profiles p
  WHERE p.id = (SELECT auth.uid())
    AND p.role = 'student'
    AND p.is_enabled = true;
$$;

CREATE OR REPLACE FUNCTION private.is_verified_active_student()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    JOIN public.students s ON s.student_id = p.student_id
    JOIN auth.users u ON u.id = p.id
    WHERE p.id = (SELECT auth.uid())
      AND p.role = 'student'
      AND p.is_enabled = true
      AND s.active = true
      AND u.email_confirmed_at IS NOT NULL
      AND u.deleted_at IS NULL
      AND (u.banned_until IS NULL OR u.banned_until <= now())
      AND u.is_anonymous = false
  );
$$;

CREATE OR REPLACE FUNCTION private.mfa_required_for_admins()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    (SELECT (ss.value ->> 'requireAdminMfa')::boolean
     FROM public.system_settings ss
     WHERE ss.key = 'auth_policy'),
    true
  );
$$;

CREATE OR REPLACE FUNCTION private.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth, private, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    JOIN auth.users u ON u.id = p.id
    WHERE p.id = (SELECT auth.uid())
      AND p.role = 'admin'
      AND p.is_enabled = true
      AND u.deleted_at IS NULL
      AND (u.banned_until IS NULL OR u.banned_until <= now())
      AND u.is_anonymous = false
      AND (
        NOT private.mfa_required_for_admins()
        OR (
          COALESCE((SELECT auth.jwt() ->> 'aal'), 'aal1') = 'aal2'
          AND EXISTS (
            SELECT 1
            FROM auth.mfa_factors mf
            WHERE mf.user_id = p.id
              AND mf.status = 'verified'
          )
        )
      )
  );
$$;

CREATE OR REPLACE FUNCTION private.is_election_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
  SELECT private.is_admin() AND EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.admin_tier IN ('super_admin', 'election_officer')
  );
$$;

CREATE OR REPLACE FUNCTION private.is_super_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, private, pg_temp
AS $$
  SELECT private.is_admin() AND EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = (SELECT auth.uid())
      AND p.admin_tier = 'super_admin'
  );
$$;

-- Restrict private schema: anon gets NOTHING; authenticated can evaluate RLS helpers ONLY.
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA private TO authenticated;

REVOKE ALL ON ALL TABLES IN SCHEMA private FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA private FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION private.current_student_id() TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_verified_active_student() TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_election_admin() TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_super_admin() TO authenticated;

-- =====================================================================
-- 3. Enable RLS & Apply Least-Privilege Table Privileges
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

-- Revoke broad default privileges first
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;

-- Public read-only tables (strictly filtered by RLS)
GRANT SELECT ON public.elections, public.positions, public.nomination_periods,
  public.candidates, public.results, public.system_settings
  TO anon, authenticated;

-- Authenticated read-only tables (strictly filtered by RLS)
GRANT SELECT ON public.students, public.profiles, public.eligibility_rules,
  public.election_eligibility, public.nominations, public.nomination_history,
  public.nomination_documents, public.voting_sessions, public.voter_status,
  public.audit_logs, public.proctoring_events, public.approval_requests
  TO authenticated;

-- Controlled write grants (still gated by RLS + triggers + admin MFA)
GRANT UPDATE ON public.profiles TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.students, public.elections, public.positions,
  public.nomination_periods, public.eligibility_rules, public.election_eligibility
  TO authenticated;

-- Sequence usage needed only for admin-insertable identity tables
GRANT USAGE, SELECT ON SEQUENCE public.students_id_seq, public.elections_id_seq,
  public.positions_id_seq, public.nomination_periods_id_seq, public.eligibility_rules_id_seq
  TO authenticated;

-- Public/authenticated have ZERO privileges on ballots; NO direct writes on RPC-managed tables
REVOKE ALL ON public.ballots FROM PUBLIC, anon, authenticated;

-- =====================================================================
-- 4. RLS Policies
-- =====================================================================

-- PROFILES
CREATE POLICY profiles_select_own_or_admin ON public.profiles
  FOR SELECT TO authenticated
  USING (id = (SELECT auth.uid()) OR (SELECT private.is_admin()));

CREATE POLICY profiles_update_own_or_super_admin ON public.profiles
  FOR UPDATE TO authenticated
  USING (
    (id = (SELECT auth.uid()) AND ((SELECT private.is_verified_active_student()) OR (SELECT private.is_admin())))
    OR (SELECT private.is_super_admin())
  )
  WITH CHECK (
    (id = (SELECT auth.uid()) AND ((SELECT private.is_verified_active_student()) OR (SELECT private.is_admin())))
    OR (SELECT private.is_super_admin())
  );

CREATE POLICY profiles_super_admin_insert ON public.profiles
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.is_super_admin()));

CREATE POLICY profiles_super_admin_delete ON public.profiles
  FOR DELETE TO authenticated
  USING ((SELECT private.is_super_admin()));

-- STUDENTS (never expose full roster to students or unverified users)
CREATE POLICY students_select_own_verified_or_admin ON public.students
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_admin())
    OR (
      (SELECT private.is_verified_active_student())
      AND student_id = (SELECT private.current_student_id())
    )
  );

CREATE POLICY students_election_admin_insert ON public.students
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.is_election_admin()));

CREATE POLICY students_election_admin_update ON public.students
  FOR UPDATE TO authenticated
  USING ((SELECT private.is_election_admin()))
  WITH CHECK ((SELECT private.is_election_admin()));

CREATE POLICY students_election_admin_delete ON public.students
  FOR DELETE TO authenticated
  USING ((SELECT private.is_election_admin()));

-- ELECTIONS (public metadata read; election admins write, guarded by lifecycle trigger)
CREATE POLICY elections_public_select_anon ON public.elections
  FOR SELECT TO anon
  USING (true);

CREATE POLICY elections_public_select_auth ON public.elections
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY elections_admin_insert ON public.elections
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.is_election_admin()) AND status = 'upcoming');

CREATE POLICY elections_admin_update ON public.elections
  FOR UPDATE TO authenticated
  USING ((SELECT private.is_election_admin()))
  WITH CHECK ((SELECT private.is_election_admin()));

CREATE POLICY elections_admin_delete ON public.elections
  FOR DELETE TO authenticated
  USING ((SELECT private.is_election_admin()) AND status = 'upcoming');

-- POSITIONS
CREATE POLICY positions_public_select_anon ON public.positions
  FOR SELECT TO anon
  USING (true);

CREATE POLICY positions_public_select_auth ON public.positions
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY positions_admin_insert ON public.positions
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.is_election_admin()));

CREATE POLICY positions_admin_update ON public.positions
  FOR UPDATE TO authenticated
  USING ((SELECT private.is_election_admin()))
  WITH CHECK ((SELECT private.is_election_admin()));

CREATE POLICY positions_admin_delete ON public.positions
  FOR DELETE TO authenticated
  USING ((SELECT private.is_election_admin()));

-- NOMINATION_PERIODS
CREATE POLICY nomination_periods_select_anon ON public.nomination_periods
  FOR SELECT TO anon
  USING (true);

CREATE POLICY nomination_periods_select_auth ON public.nomination_periods
  FOR SELECT TO authenticated
  USING (true);

CREATE POLICY nomination_periods_admin_insert ON public.nomination_periods
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.is_election_admin()));

CREATE POLICY nomination_periods_admin_update ON public.nomination_periods
  FOR UPDATE TO authenticated
  USING ((SELECT private.is_election_admin()))
  WITH CHECK ((SELECT private.is_election_admin()));

CREATE POLICY nomination_periods_admin_delete ON public.nomination_periods
  FOR DELETE TO authenticated
  USING ((SELECT private.is_election_admin()));

-- ELIGIBILITY_RULES (admin-only visibility & writes)
CREATE POLICY eligibility_rules_admin_select ON public.eligibility_rules
  FOR SELECT TO authenticated
  USING ((SELECT private.is_admin()));

CREATE POLICY eligibility_rules_admin_insert ON public.eligibility_rules
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.is_election_admin()));

CREATE POLICY eligibility_rules_admin_update ON public.eligibility_rules
  FOR UPDATE TO authenticated
  USING ((SELECT private.is_election_admin()))
  WITH CHECK ((SELECT private.is_election_admin()));

CREATE POLICY eligibility_rules_admin_delete ON public.eligibility_rules
  FOR DELETE TO authenticated
  USING ((SELECT private.is_election_admin()));

-- ELECTION_ELIGIBILITY
CREATE POLICY eligibility_select_own_verified_or_admin ON public.election_eligibility
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_admin())
    OR (
      (SELECT private.is_verified_active_student())
      AND student_id = (SELECT private.current_student_id())
    )
  );

CREATE POLICY eligibility_admin_insert ON public.election_eligibility
  FOR INSERT TO authenticated
  WITH CHECK ((SELECT private.is_election_admin()));

CREATE POLICY eligibility_admin_update ON public.election_eligibility
  FOR UPDATE TO authenticated
  USING ((SELECT private.is_election_admin()))
  WITH CHECK ((SELECT private.is_election_admin()));

CREATE POLICY eligibility_admin_delete ON public.election_eligibility
  FOR DELETE TO authenticated
  USING ((SELECT private.is_election_admin()));

-- NOMINATIONS (read own or admin; writes ONLY via RPCs)
CREATE POLICY nominations_select_own_or_admin ON public.nominations
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_admin())
    OR (
      (SELECT private.is_verified_active_student())
      AND student_id = (SELECT private.current_student_id())
    )
  );

-- NOMINATION_HISTORY (read own nomination history or admin; writes ONLY via RPCs)
CREATE POLICY nomination_history_select_own_or_admin ON public.nomination_history
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_admin())
    OR (
      (SELECT private.is_verified_active_student())
      AND EXISTS (
        SELECT 1
        FROM public.nominations n
        WHERE n.id = nomination_history.nomination_id
          AND n.student_id = (SELECT private.current_student_id())
      )
    )
  );

-- NOMINATION_DOCUMENTS (read own nomination docs or admin; writes ONLY via RPCs)
CREATE POLICY nomination_documents_select_own_or_admin ON public.nomination_documents
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_admin())
    OR (
      (SELECT private.is_verified_active_student())
      AND EXISTS (
        SELECT 1
        FROM public.nominations n
        WHERE n.id = nomination_documents.nomination_id
          AND n.student_id = (SELECT private.current_student_id())
      )
    )
  );

-- CANDIDATES (public/students see ONLY published candidate list; admins see all; writes via RPCs)
CREATE POLICY candidates_select_published_anon ON public.candidates
  FOR SELECT TO anon
  USING (publication_status = 'published');

CREATE POLICY candidates_select_published_or_admin_auth ON public.candidates
  FOR SELECT TO authenticated
  USING (publication_status = 'published' OR (SELECT private.is_admin()));

-- VOTING_SESSIONS (read own verified or admin; writes ONLY via RPCs)
CREATE POLICY voting_sessions_select_own_or_admin ON public.voting_sessions
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_admin())
    OR (
      (SELECT private.is_verified_active_student())
      AND user_id = (SELECT auth.uid())
    )
  );

-- VOTER_STATUS (read own verified or admin; writes ONLY via RPCs)
CREATE POLICY voter_status_select_own_or_admin ON public.voter_status
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_admin())
    OR (
      (SELECT private.is_verified_active_student())
      AND user_id = (SELECT auth.uid())
    )
  );

-- BALLOTS: ZERO policies + ALL privileges revoked -> no direct read/write by anon, students, or admins.

-- RESULTS (public read ONLY when election is published; admins may read snapshot)
CREATE POLICY results_select_published_anon ON public.results
  FOR SELECT TO anon
  USING (
    EXISTS (
      SELECT 1
      FROM public.elections e
      WHERE e.id = results.election_id
        AND e.status = 'published'
    )
  );

CREATE POLICY results_select_published_or_admin_auth ON public.results
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_admin())
    OR EXISTS (
      SELECT 1
      FROM public.elections e
      WHERE e.id = results.election_id
        AND e.status = 'published'
    )
  );

-- AUDIT_LOGS (admin read only; append-only via SECURITY DEFINER functions)
CREATE POLICY audit_logs_admin_select ON public.audit_logs
  FOR SELECT TO authenticated
  USING ((SELECT private.is_admin()));

-- PROCTORING_EVENTS (own verified student summary or admin read; writes ONLY via RPCs)
CREATE POLICY proctoring_events_select_own_or_admin ON public.proctoring_events
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_admin())
    OR (
      (SELECT private.is_verified_active_student())
      AND user_id = (SELECT auth.uid())
    )
  );

-- SYSTEM_SETTINGS (public config keys only for anon/students; all keys for admins; writes via RPC)
CREATE POLICY system_settings_select_anon ON public.system_settings
  FOR SELECT TO anon
  USING (is_public = true);

CREATE POLICY system_settings_select_auth ON public.system_settings
  FOR SELECT TO authenticated
  USING (is_public = true OR (SELECT private.is_admin()));

-- APPROVAL_REQUESTS (admin read only; writes via approval RPCs)
CREATE POLICY approval_requests_admin_select ON public.approval_requests
  FOR SELECT TO authenticated
  USING ((SELECT private.is_admin()));

-- =====================================================================
-- 5. Storage Object Policies (candidate-photos, avatars, nomination-docs)
-- =====================================================================
DROP POLICY IF EXISTS "Public read candidate photos" ON storage.objects;
DROP POLICY IF EXISTS "Admin upload candidate photos" ON storage.objects;
DROP POLICY IF EXISTS "Admin update candidate photos" ON storage.objects;
DROP POLICY IF EXISTS "Admin delete candidate photos" ON storage.objects;
DROP POLICY IF EXISTS "Users read own avatar or admin" ON storage.objects;
DROP POLICY IF EXISTS "Users upload own avatar" ON storage.objects;
DROP POLICY IF EXISTS "Users update own avatar" ON storage.objects;
DROP POLICY IF EXISTS "Users delete own avatar" ON storage.objects;
DROP POLICY IF EXISTS "Nomination docs select own or admin" ON storage.objects;
DROP POLICY IF EXISTS "Nomination docs insert own" ON storage.objects;
DROP POLICY IF EXISTS "Nomination docs update own or admin" ON storage.objects;
DROP POLICY IF EXISTS "Nomination docs delete own or admin" ON storage.objects;

-- Bucket 1: candidate-photos (public read; election admin write)
CREATE POLICY "Public read candidate photos" ON storage.objects
  FOR SELECT TO anon, authenticated
  USING (bucket_id = 'candidate-photos');

CREATE POLICY "Admin upload candidate photos" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'candidate-photos' AND (SELECT private.is_election_admin()));

CREATE POLICY "Admin update candidate photos" ON storage.objects
  FOR UPDATE TO authenticated
  USING (bucket_id = 'candidate-photos' AND (SELECT private.is_election_admin()))
  WITH CHECK (bucket_id = 'candidate-photos' AND (SELECT private.is_election_admin()));

CREATE POLICY "Admin delete candidate photos" ON storage.objects
  FOR DELETE TO authenticated
  USING (bucket_id = 'candidate-photos' AND (SELECT private.is_election_admin()));

-- Bucket 2: avatars (private; folder {auth.uid()}/...; upsert requires SELECT + INSERT + UPDATE)
CREATE POLICY "Users read own avatar or admin" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'avatars'
    AND (
      (SELECT private.is_admin())
      OR (
        (SELECT private.is_verified_active_student())
        AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
      )
    )
  );

CREATE POLICY "Users upload own avatar" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'avatars'
    AND ((SELECT private.is_verified_active_student()) OR (SELECT private.is_admin()))
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );

CREATE POLICY "Users update own avatar" ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'avatars'
    AND ((SELECT private.is_verified_active_student()) OR (SELECT private.is_admin()))
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  )
  WITH CHECK (
    bucket_id = 'avatars'
    AND ((SELECT private.is_verified_active_student()) OR (SELECT private.is_admin()))
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );

CREATE POLICY "Users delete own avatar" ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'avatars'
    AND ((SELECT private.is_verified_active_student()) OR (SELECT private.is_admin()))
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  );

-- Bucket 3: nomination-docs (private; path {election_id}/{auth.uid()}/...; verified student or admin)
CREATE POLICY "Nomination docs select own or admin" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'nomination-docs'
    AND (
      (SELECT private.is_admin())
      OR (
        (SELECT private.is_verified_active_student())
        AND (storage.foldername(name))[2] = (SELECT auth.uid())::text
      )
    )
  );

CREATE POLICY "Nomination docs insert own" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'nomination-docs'
    AND (SELECT private.is_verified_active_student())
    AND (storage.foldername(name))[1] ~ '^[0-9]+$'
    AND (storage.foldername(name))[2] = (SELECT auth.uid())::text
  );

CREATE POLICY "Nomination docs update own or admin" ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'nomination-docs'
    AND (
      (SELECT private.is_election_admin())
      OR (
        (SELECT private.is_verified_active_student())
        AND (storage.foldername(name))[2] = (SELECT auth.uid())::text
      )
    )
  )
  WITH CHECK (
    bucket_id = 'nomination-docs'
    AND (
      (SELECT private.is_election_admin())
      OR (
        (SELECT private.is_verified_active_student())
        AND (storage.foldername(name))[2] = (SELECT auth.uid())::text
      )
    )
  );

CREATE POLICY "Nomination docs delete own or admin" ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'nomination-docs'
    AND (
      (SELECT private.is_election_admin())
      OR (
        (SELECT private.is_verified_active_student())
        AND (storage.foldername(name))[2] = (SELECT auth.uid())::text
      )
    )
  );
