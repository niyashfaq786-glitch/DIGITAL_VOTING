-- =====================================================================
-- Digital Vote - Migration 0005: RLS Policies, Privileges & Storage Rules
-- =====================================================================

-- 1. Least-privilege table grants (no direct writes on sensitive/immutable tables)
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;

-- Public read tables (filtered by RLS)
GRANT SELECT ON public.elections, public.positions, public.candidates, public.election_results, public.system_settings TO anon, authenticated;

-- Authenticated read tables (filtered by RLS)
GRANT SELECT ON
  public.profiles,
  public.students,
  public.admin_registration_requests,
  public.admin_approval_history,
  public.election_eligibility,
  public.nominations,
  public.nomination_history,
  public.nomination_documents,
  public.voter_status,
  public.voting_sessions,
  public.proctoring_events,
  public.audit_logs
TO authenticated;

-- Explicit limited direct updates (guarded by RLS + triggers)
GRANT UPDATE (avatar_url, full_name, phone, department) ON public.profiles TO authenticated;
GRANT UPDATE (department, programme, academic_year, semester, batch) ON public.students TO authenticated;
GRANT UPDATE (value, updated_by, updated_at) ON public.system_settings TO authenticated;

-- 2. RLS Policies: public.profiles
DROP POLICY IF EXISTS "profiles_select_own_or_admin" ON public.profiles;
CREATE POLICY "profiles_select_own_or_admin" ON public.profiles
  FOR SELECT TO authenticated
  USING (
    id = (SELECT auth.uid())
    OR (SELECT private.is_active_admin_mfa())
  );

DROP POLICY IF EXISTS "profiles_update_own" ON public.profiles;
CREATE POLICY "profiles_update_own" ON public.profiles
  FOR UPDATE TO authenticated
  USING (
    id = (SELECT auth.uid())
    AND account_status IN ('active', 'pending_approval')
  )
  WITH CHECK (
    id = (SELECT auth.uid())
    AND account_status IN ('active', 'pending_approval')
  );

-- 3. RLS Policies: public.students
DROP POLICY IF EXISTS "students_select_own_or_admin" ON public.students;
CREATE POLICY "students_select_own_or_admin" ON public.students
  FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR (SELECT private.is_active_admin_mfa())
  );

DROP POLICY IF EXISTS "students_update_admin" ON public.students;
CREATE POLICY "students_update_admin" ON public.students
  FOR UPDATE TO authenticated
  USING ((SELECT private.is_active_admin_mfa()))
  WITH CHECK ((SELECT private.is_active_admin_mfa()));

-- 4. RLS Policies: public.admin_registration_requests & admin_approval_history
DROP POLICY IF EXISTS "admin_req_select_own_or_active_admin" ON public.admin_registration_requests;
CREATE POLICY "admin_req_select_own_or_active_admin" ON public.admin_registration_requests
  FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR (SELECT private.is_active_admin_mfa())
  );

DROP POLICY IF EXISTS "admin_hist_select_active_admin" ON public.admin_approval_history;
CREATE POLICY "admin_hist_select_active_admin" ON public.admin_approval_history
  FOR SELECT TO authenticated
  USING ((SELECT private.is_active_admin_mfa()));

-- 5. RLS Policies: public.elections, public.positions, public.election_eligibility
DROP POLICY IF EXISTS "elections_select_public" ON public.elections;
CREATE POLICY "elections_select_public" ON public.elections
  FOR SELECT TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "positions_select_public" ON public.positions;
CREATE POLICY "positions_select_public" ON public.positions
  FOR SELECT TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "eligibility_select_authenticated" ON public.election_eligibility;
CREATE POLICY "eligibility_select_authenticated" ON public.election_eligibility
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_active_admin_mfa())
    OR (SELECT private.is_verified_active_student())
  );

-- 6. RLS Policies: nominations, nomination_history, nomination_documents, candidates
DROP POLICY IF EXISTS "nominations_select_own_or_admin" ON public.nominations;
CREATE POLICY "nominations_select_own_or_admin" ON public.nominations
  FOR SELECT TO authenticated
  USING (
    student_user_id = (SELECT auth.uid())
    OR (SELECT private.is_active_admin_mfa())
  );

DROP POLICY IF EXISTS "nom_hist_select_own_or_admin" ON public.nomination_history;
CREATE POLICY "nom_hist_select_own_or_admin" ON public.nomination_history
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_active_admin_mfa())
    OR EXISTS (
      SELECT 1 FROM public.nominations n
      WHERE n.id = nomination_id AND n.student_user_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "nom_docs_select_own_or_admin" ON public.nomination_documents;
CREATE POLICY "nom_docs_select_own_or_admin" ON public.nomination_documents
  FOR SELECT TO authenticated
  USING (
    (SELECT private.is_active_admin_mfa())
    OR EXISTS (
      SELECT 1 FROM public.nominations n
      WHERE n.id = nomination_id AND n.student_user_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS "candidates_select_published_or_admin" ON public.candidates;
CREATE POLICY "candidates_select_published_or_admin" ON public.candidates
  FOR SELECT TO anon, authenticated
  USING (
    is_published = true
    OR (SELECT private.is_active_admin_mfa())
  );

-- 7. RLS Policies: voter_status, voting_sessions, proctoring_events
DROP POLICY IF EXISTS "voter_status_select_own_or_admin" ON public.voter_status;
CREATE POLICY "voter_status_select_own_or_admin" ON public.voter_status
  FOR SELECT TO authenticated
  USING (
    student_user_id = (SELECT auth.uid())
    OR (SELECT private.is_active_admin_mfa())
  );

DROP POLICY IF EXISTS "voting_sessions_select_own_or_admin" ON public.voting_sessions;
CREATE POLICY "voting_sessions_select_own_or_admin" ON public.voting_sessions
  FOR SELECT TO authenticated
  USING (
    student_user_id = (SELECT auth.uid())
    OR (SELECT private.is_active_admin_mfa())
  );

DROP POLICY IF EXISTS "proctoring_select_own_or_admin" ON public.proctoring_events;
CREATE POLICY "proctoring_select_own_or_admin" ON public.proctoring_events
  FOR SELECT TO authenticated
  USING (
    student_user_id = (SELECT auth.uid())
    OR (SELECT private.is_active_admin_mfa())
  );

-- 8. RLS Policies: election_results, audit_logs, system_settings
DROP POLICY IF EXISTS "results_select_published_or_admin" ON public.election_results;
CREATE POLICY "results_select_published_or_admin" ON public.election_results
  FOR SELECT TO anon, authenticated
  USING (
    is_published = true
    OR (SELECT private.is_active_admin_mfa())
  );

DROP POLICY IF EXISTS "audit_logs_select_admin" ON public.audit_logs;
CREATE POLICY "audit_logs_select_admin" ON public.audit_logs
  FOR SELECT TO authenticated
  USING ((SELECT private.is_active_admin_mfa()));

DROP POLICY IF EXISTS "settings_select_public_or_admin" ON public.system_settings;
CREATE POLICY "settings_select_public_or_admin" ON public.system_settings
  FOR SELECT TO anon, authenticated
  USING (
    is_public = true
    OR (SELECT private.is_active_admin_mfa())
  );

DROP POLICY IF EXISTS "settings_update_admin" ON public.system_settings;
CREATE POLICY "settings_update_admin" ON public.system_settings
  FOR UPDATE TO authenticated
  USING ((SELECT private.is_active_admin_mfa()))
  WITH CHECK ((SELECT private.is_active_admin_mfa()));

-- 9. Storage Buckets & Object Policies
UPDATE storage.buckets
SET public = false,
    file_size_limit = 2097152,
    allowed_mime_types = ARRAY['application/pdf', 'image/png', 'image/jpeg']
WHERE id = 'nomination-docs';

UPDATE storage.buckets
SET public = true,
    file_size_limit = 2097152,
    allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp']
WHERE id = 'candidate-photos';

UPDATE storage.buckets
SET public = true,
    file_size_limit = 1048576,
    allowed_mime_types = ARRAY['image/jpeg', 'image/png', 'image/webp']
WHERE id = 'avatars';

-- Nomination docs: private bucket, path = <election_id>/<user_id>/<filename>
CREATE POLICY "nomination_docs_select" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'nomination-docs'
    AND (
      (SELECT private.is_active_admin_mfa())
      OR (
        (SELECT private.is_verified_active_student())
        AND (storage.foldername(name))[2] = (SELECT auth.uid()::text)
      )
    )
  );

CREATE POLICY "nomination_docs_insert" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'nomination-docs'
    AND (SELECT private.is_verified_active_student())
    AND (storage.foldername(name))[1] ~ '^[0-9]+$'
    AND (storage.foldername(name))[2] = (SELECT auth.uid()::text)
  );

CREATE POLICY "nomination_docs_update" ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'nomination-docs'
    AND (
      (SELECT private.is_active_admin_mfa())
      OR (
        (SELECT private.is_verified_active_student())
        AND (storage.foldername(name))[2] = (SELECT auth.uid()::text)
      )
    )
  )
  WITH CHECK (
    bucket_id = 'nomination-docs'
    AND (
      (SELECT private.is_active_admin_mfa())
      OR (
        (SELECT private.is_verified_active_student())
        AND (storage.foldername(name))[1] ~ '^[0-9]+$'
        AND (storage.foldername(name))[2] = (SELECT auth.uid()::text)
      )
    )
  );

CREATE POLICY "nomination_docs_delete" ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'nomination-docs'
    AND (
      (SELECT private.is_active_admin_mfa())
      OR (
        (SELECT private.is_verified_active_student())
        AND (storage.foldername(name))[2] = (SELECT auth.uid()::text)
      )
    )
  );

-- Candidate photos: public read, active MFA admin write
CREATE POLICY "candidate_photos_select" ON storage.objects
  FOR SELECT TO anon, authenticated
  USING (bucket_id = 'candidate-photos');

CREATE POLICY "candidate_photos_insert" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (bucket_id = 'candidate-photos' AND (SELECT private.is_active_admin_mfa()));

CREATE POLICY "candidate_photos_update" ON storage.objects
  FOR UPDATE TO authenticated
  USING (bucket_id = 'candidate-photos' AND (SELECT private.is_active_admin_mfa()))
  WITH CHECK (bucket_id = 'candidate-photos' AND (SELECT private.is_active_admin_mfa()));

CREATE POLICY "candidate_photos_delete" ON storage.objects
  FOR DELETE TO authenticated
  USING (bucket_id = 'candidate-photos' AND (SELECT private.is_active_admin_mfa()));

-- Avatars: path = <user_id>/<filename>, active verified student or active admin
CREATE POLICY "avatars_select" ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'avatars'
    AND (
      (SELECT private.is_active_admin_mfa())
      OR (storage.foldername(name))[1] = (SELECT auth.uid()::text)
    )
  );

CREATE POLICY "avatars_insert" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'avatars'
    AND (
      (SELECT private.is_active_admin())
      OR (SELECT private.is_verified_active_student())
    )
    AND (storage.foldername(name))[1] = (SELECT auth.uid()::text)
  );

CREATE POLICY "avatars_update" ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'avatars'
    AND (
      (SELECT private.is_active_admin())
      OR (SELECT private.is_verified_active_student())
    )
    AND (storage.foldername(name))[1] = (SELECT auth.uid()::text)
  )
  WITH CHECK (
    bucket_id = 'avatars'
    AND (
      (SELECT private.is_active_admin())
      OR (SELECT private.is_verified_active_student())
    )
    AND (storage.foldername(name))[1] = (SELECT auth.uid()::text)
  );

CREATE POLICY "avatars_delete" ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'avatars'
    AND (
      (SELECT private.is_active_admin())
      OR (SELECT private.is_verified_active_student())
    )
    AND (storage.foldername(name))[1] = (SELECT auth.uid()::text)
  );
