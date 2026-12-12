-- =====================================================================
-- Digital Vote - Phase 2: Row Level Security (RLS) & Storage Policies
-- File: sql/03_rls.sql
-- Run AFTER sql/01_schema.sql. Ask user confirmation before running.
-- =====================================================================

-- 1. Helper function to check admin role without RLS recursion
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles
    WHERE id = auth.uid()
      AND role = 'admin'
  );
$$;

REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_admin() TO anon, authenticated;

-- 2. Enable RLS on EVERY table
ALTER TABLE public.profiles             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.students             ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.elections            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.positions            ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.candidates           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.election_eligibility ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.voter_status         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ballots              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.results              ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.proctoring_events    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_settings      ENABLE ROW LEVEL SECURITY;

-- 3. Revoke direct access on sensitive tables
REVOKE ALL ON public.ballots FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.voter_status FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.results FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.audit_logs FROM PUBLIC, anon, authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.proctoring_events FROM PUBLIC, anon, authenticated;

-- 4. Protect profiles from self-privilege escalation (non-admins cannot change role/student_id/email)
CREATE OR REPLACE FUNCTION public.guard_profile_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user IN ('postgres', 'service_role', 'supabase_admin') OR public.is_admin() THEN
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.role IS DISTINCT FROM OLD.role
     OR NEW.student_id IS DISTINCT FROM OLD.student_id
     OR NEW.email IS DISTINCT FROM OLD.email
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'You are not allowed to modify protected profile fields.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_profile_update ON public.profiles;
CREATE TRIGGER trg_guard_profile_update
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_profile_update();

-- 5. Protect audit_logs against ANY update or delete (append-only)
CREATE OR REPLACE FUNCTION public.prevent_audit_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Audit logs are append-only and cannot be modified or deleted.';
END;
$$;

DROP TRIGGER IF EXISTS trg_prevent_audit_log_mutation ON public.audit_logs;
CREATE TRIGGER trg_prevent_audit_log_mutation
  BEFORE UPDATE OR DELETE ON public.audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_audit_log_mutation();

-- =====================================================================
-- RLS Policies
-- =====================================================================

-- PROFILES
DROP POLICY IF EXISTS profiles_select_own ON public.profiles;
CREATE POLICY profiles_select_own ON public.profiles
  FOR SELECT TO authenticated
  USING (id = auth.uid() OR public.is_admin());

DROP POLICY IF EXISTS profiles_update_own ON public.profiles;
CREATE POLICY profiles_update_own ON public.profiles
  FOR UPDATE TO authenticated
  USING (id = auth.uid() OR public.is_admin())
  WITH CHECK (id = auth.uid() OR public.is_admin());

DROP POLICY IF EXISTS profiles_admin_insert ON public.profiles;
CREATE POLICY profiles_admin_insert ON public.profiles
  FOR INSERT TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS profiles_admin_delete ON public.profiles;
CREATE POLICY profiles_admin_delete ON public.profiles
  FOR DELETE TO authenticated
  USING (public.is_admin());

-- STUDENTS (authorized roster)
DROP POLICY IF EXISTS students_select_own_or_admin ON public.students;
CREATE POLICY students_select_own_or_admin ON public.students
  FOR SELECT TO authenticated
  USING (
    public.is_admin()
    OR student_id = (SELECT p.student_id FROM public.profiles p WHERE p.id = auth.uid())
  );

DROP POLICY IF EXISTS students_admin_insert ON public.students;
CREATE POLICY students_admin_insert ON public.students
  FOR INSERT TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS students_admin_update ON public.students;
CREATE POLICY students_admin_update ON public.students
  FOR UPDATE TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS students_admin_delete ON public.students;
CREATE POLICY students_admin_delete ON public.students
  FOR DELETE TO authenticated
  USING (public.is_admin());

-- ELECTIONS (public read, admin write)
DROP POLICY IF EXISTS elections_public_select ON public.elections;
CREATE POLICY elections_public_select ON public.elections
  FOR SELECT TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS elections_admin_insert ON public.elections;
CREATE POLICY elections_admin_insert ON public.elections
  FOR INSERT TO authenticated
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS elections_admin_update ON public.elections;
CREATE POLICY elections_admin_update ON public.elections
  FOR UPDATE TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS elections_admin_delete ON public.elections;
CREATE POLICY elections_admin_delete ON public.elections
  FOR DELETE TO authenticated
  USING (public.is_admin());

-- POSITIONS (public read, admin write)
DROP POLICY IF EXISTS positions_public_select ON public.positions;
CREATE POLICY positions_public_select ON public.positions
  FOR SELECT TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS positions_admin_write ON public.positions;
CREATE POLICY positions_admin_write ON public.positions
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- CANDIDATES (public read, admin write)
DROP POLICY IF EXISTS candidates_public_select ON public.candidates;
CREATE POLICY candidates_public_select ON public.candidates
  FOR SELECT TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS candidates_admin_write ON public.candidates;
CREATE POLICY candidates_admin_write ON public.candidates
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- ELECTION_ELIGIBILITY (student reads own row, admin full access)
DROP POLICY IF EXISTS eligibility_select_own_or_admin ON public.election_eligibility;
CREATE POLICY eligibility_select_own_or_admin ON public.election_eligibility
  FOR SELECT TO authenticated
  USING (
    public.is_admin()
    OR student_id = (SELECT p.student_id FROM public.profiles p WHERE p.id = auth.uid())
  );

DROP POLICY IF EXISTS eligibility_admin_write ON public.election_eligibility;
CREATE POLICY eligibility_admin_write ON public.election_eligibility
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- VOTER_STATUS (user reads own rows, admin reads all; writes ONLY via SECURITY DEFINER functions)
DROP POLICY IF EXISTS voter_status_select_own_or_admin ON public.voter_status;
CREATE POLICY voter_status_select_own_or_admin ON public.voter_status
  FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR public.is_admin());

-- BALLOTS: intentionally NO policies and privileges revoked -> 0 direct access for anon/authenticated

-- RESULTS (public read ONLY for published elections; written ONLY by publish_results function)
DROP POLICY IF EXISTS results_public_published_select ON public.results;
CREATE POLICY results_public_published_select ON public.results
  FOR SELECT TO anon, authenticated
  USING (
    public.is_admin()
    OR EXISTS (
      SELECT 1 FROM public.elections e
      WHERE e.id = results.election_id
        AND e.status = 'published'
    )
  );

-- AUDIT_LOGS (admin read only; written ONLY via functions; updates/deletes blocked)
DROP POLICY IF EXISTS audit_logs_admin_select ON public.audit_logs;
CREATE POLICY audit_logs_admin_select ON public.audit_logs
  FOR SELECT TO authenticated
  USING (public.is_admin());

-- PROCTORING_EVENTS (admin read only; inserted ONLY via log_proctoring_event / voting functions)
DROP POLICY IF EXISTS proctoring_admin_select ON public.proctoring_events;
CREATE POLICY proctoring_admin_select ON public.proctoring_events
  FOR SELECT TO authenticated
  USING (public.is_admin());

-- SYSTEM_SETTINGS (authenticated/anon can read public config keys; only admin writes)
DROP POLICY IF EXISTS system_settings_read ON public.system_settings;
CREATE POLICY system_settings_read ON public.system_settings
  FOR SELECT TO anon, authenticated
  USING (key IN ('election_defaults', 'proctoring_config') OR public.is_admin());

DROP POLICY IF EXISTS system_settings_admin_write ON public.system_settings;
CREATE POLICY system_settings_admin_write ON public.system_settings
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

-- =====================================================================
-- Storage Bucket Policies (candidate-photos & avatars)
-- =====================================================================
DROP POLICY IF EXISTS "Public read candidate photos" ON storage.objects;
CREATE POLICY "Public read candidate photos" ON storage.objects
  FOR SELECT TO anon, authenticated
  USING (bucket_id = 'candidate-photos');

DROP POLICY IF EXISTS "Admin upload candidate photos" ON storage.objects;
CREATE POLICY "Admin upload candidate photos" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'candidate-photos' AND public.is_admin());

DROP POLICY IF EXISTS "Admin update candidate photos" ON storage.objects;
CREATE POLICY "Admin update candidate photos" ON storage.objects
  FOR UPDATE TO authenticated
  USING (bucket_id = 'candidate-photos' AND public.is_admin())
  WITH CHECK (bucket_id = 'candidate-photos' AND public.is_admin());

DROP POLICY IF EXISTS "Admin delete candidate photos" ON storage.objects;
CREATE POLICY "Admin delete candidate photos" ON storage.objects
  FOR DELETE TO authenticated
  USING (bucket_id = 'candidate-photos' AND public.is_admin());

DROP POLICY IF EXISTS "Users read own avatar or admin" ON storage.objects;
CREATE POLICY "Users read own avatar or admin" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'avatars'
    AND ((storage.foldername(name))[1] = auth.uid()::text OR public.is_admin())
  );

DROP POLICY IF EXISTS "Users upload own avatar" ON storage.objects;
CREATE POLICY "Users upload own avatar" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'avatars'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS "Users update own avatar" ON storage.objects;
CREATE POLICY "Users update own avatar" ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'avatars'
    AND (storage.foldername(name))[1] = auth.uid()::text
  )
  WITH CHECK (
    bucket_id = 'avatars'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

DROP POLICY IF EXISTS "Users delete own avatar" ON storage.objects;
CREATE POLICY "Users delete own avatar" ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'avatars'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );
