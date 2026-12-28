-- =====================================================================
-- Digital Vote - Migration 0011: Admin-Only Gmail Verification,
-- Email-Free 5-Column Student Roster, & Full Departments + Years 1st-6th
-- =====================================================================

-- 1. Students do not require personal emails (eliminates transactional email bounces)
ALTER TABLE public.students
  ALTER COLUMN registered_email DROP NOT NULL;

ALTER TABLE public.students
  DROP CONSTRAINT IF EXISTS students_registered_email_check;

ALTER TABLE public.students
  ADD CONSTRAINT students_registered_email_check CHECK (
    registered_email IS NULL
    OR (registered_email = lower(TRIM(BOTH FROM registered_email)) AND POSITION('@' IN registered_email) > 1)
  );

-- 2. Students are active as soon as provisioned by admin (no email confirmation gate for students)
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
    JOIN public.students s ON s.user_id = p.id
    WHERE p.id = (SELECT auth.uid())
      AND p.role = 'student'
      AND p.account_status = 'active'
  );
$$;

-- Activate any previously imported students waiting on bounced emails
UPDATE public.profiles
SET account_status = 'active',
    updated_at = now()
WHERE role = 'student'
  AND account_status = 'pending_verification';

UPDATE auth.users u
SET email_confirmed_at = COALESCE(u.email_confirmed_at, now())
FROM public.profiles p
WHERE p.id = u.id
  AND p.role = 'student'
  AND u.email_confirmed_at IS NULL;

-- 3. Populate ALL college departments and 1st to 6th academic years
UPDATE public.system_settings
SET value = value || jsonb_build_object(
      'departments',
      jsonb_build_array(
        'Computer Science and Technology',
        'Electronics Engineering',
        'Mechanical Engineering',
        'Civil Engineering',
        'Electrical and Electronics Engineering',
        'Information Technology',
        'Instrumentation Engineering',
        'Computer Hardware Engineering',
        'Automobile Engineering'
      ),
      'years',
      jsonb_build_array('1st', '2nd', '3rd', '4th', '5th', '6th'),
      'default_start_time', COALESCE(NULLIF(value->>'default_start_time', ''), '09:00'),
      'default_end_time', COALESCE(NULLIF(value->>'default_end_time', ''), '16:00'),
      'anytime_lifecycle', COALESCE((value->>'anytime_lifecycle')::boolean, true)
    ),
    updated_at = now()
WHERE key = 'academic_catalog';

-- 4. Restrict admin registration transactional emails to verified Gmail addresses by default
UPDATE public.system_settings
SET value = jsonb_set(value, '{allowed_admin_email_domains}', '["gmail.com"]'::jsonb, true),
    updated_at = now()
WHERE key = 'college_identity';
