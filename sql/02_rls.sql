-- =====================================================================
-- Digital Vote - Phase 1: TEST DATA Seed File
-- File: sql/02_seed_test_data.sql
-- WARNING: THIS IS TEST DATA ONLY. Delete test rows before a real election.
-- =====================================================================

-- Default system settings (kept for production too)
INSERT INTO public.system_settings (key, value)
VALUES
  ('election_defaults', '{"type": "General", "durationDays": 7}'::jsonb),
  ('proctoring_config', '{"webcamEnabled": false, "strictCancelMode": false, "requireInvigilatedOnDecline": false, "retentionDays": 30}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- TEST DATA: Sample Election + Positions + Candidates (NO symbols)
DO $$
DECLARE
  v_election_id bigint;
  v_pos_chair bigint;
  v_pos_sec bigint;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.elections WHERE title = '[TEST DATA] College Union Election'
  ) THEN
    INSERT INTO public.elections (title, description, election_type, start_at, end_at, status)
    VALUES (
      '[TEST DATA] College Union Election',
      'TEST DATA: Sample election used to verify database setup and voting flow.',
      'General',
      now() - interval '1 hour',
      now() + interval '14 days',
      'active'
    )
    RETURNING id INTO v_election_id;

    INSERT INTO public.positions (election_id, title, sort_order)
    VALUES (v_election_id, 'Chairperson', 1)
    RETURNING id INTO v_pos_chair;

    INSERT INTO public.positions (election_id, title, sort_order)
    VALUES (v_election_id, 'General Secretary', 2)
    RETURNING id INTO v_pos_sec;

    INSERT INTO public.candidates (election_id, position_id, full_name, department_or_class, academic_year, photo_url, description)
    VALUES
      (v_election_id, v_pos_chair, 'TEST Candidate A', 'Computer Science', '3rd Year', NULL, 'TEST DATA: Platform focused on student services.'),
      (v_election_id, v_pos_chair, 'TEST Candidate B', 'Electronics', '3rd Year', NULL, 'TEST DATA: Platform focused on campus facilities.'),
      (v_election_id, v_pos_sec,   'TEST Candidate C', 'Mechanical', '2nd Year', NULL, 'TEST DATA: Platform focused on transparent events.'),
      (v_election_id, v_pos_sec,   'TEST Candidate D', 'Civil Engineering', '3rd Year', NULL, 'TEST DATA: Platform focused on student clubs.');

    -- TEST DATA: Sample Student Roster rows (Auth accounts are created later in Phase 3)
    INSERT INTO public.students (student_id, full_name, department, year, email, active)
    VALUES
      ('TEST2026001', 'TEST Student One', 'Computer Science', '3rd Year', 'test2026001@students.example.edu', true),
      ('TEST2026002', 'TEST Student Two', 'Electronics', '2nd Year', 'test2026002@students.example.edu', true)
    ON CONFLICT (student_id) DO NOTHING;

    INSERT INTO public.election_eligibility (election_id, student_id)
    VALUES
      (v_election_id, 'TEST2026001'),
      (v_election_id, 'TEST2026002')
    ON CONFLICT DO NOTHING;
  END IF;
END $$;
