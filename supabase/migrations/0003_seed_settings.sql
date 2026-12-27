-- =====================================================================
-- Digital Vote - Migration 0003: Configurable System Settings Defaults
-- Non-sensitive configuration only (no dummy users, no hardcoded demo votes)
-- =====================================================================

INSERT INTO public.system_settings (key, value, description, is_public)
VALUES
  (
    'college_identity',
    '{"college_name": "GPTC Palakkad", "contact_domain": "gptcpalakkad.ac.in", "contact_phone": "+91 0491 257 2640", "student_id_regex": "^[A-Za-z0-9_-]{4,32}$", "allowed_student_email_domains": [], "allowed_admin_email_domains": []}'::jsonb,
    'Configurable college identity, ID format pattern, and optional allowed email domains.',
    true
  ),
  (
    'academic_catalog',
    '{"departments": ["Computer Science and Technology", "Electronics Engineering", "Mechanical Engineering", "Civil Engineering", "Electrical and Electronics Engineering"], "programmes": ["Diploma"], "years": ["1st", "2nd", "3rd"], "default_positions": ["Chairman", "Vice Chairman", "Lady Vice Chairman", "General Secretary", "Arts Club Secretary", "Magazine Editor", "PUC"]}'::jsonb,
    'Configurable departments, programmes, years, and suggested positions.',
    true
  ),
  (
    'security_policies',
    '{"min_student_numeric_password_length": 10, "require_admin_totp_mfa": true, "require_two_person_publish": false, "require_two_person_reopen": false, "verification_resend_cooldown_seconds": 60, "login_max_attempts": 5, "login_lockout_seconds": 300}'::jsonb,
    'Authentication, password policy, MFA, and rate-limit settings.',
    false
  ),
  (
    'proctoring_policy',
    '{"voting_only": true, "webcam_enabled": false, "av_recording_enabled": false, "warn_threshold": 1, "pause_threshold": 2, "suspend_threshold": 4, "retention_days": 30, "session_duration_minutes": 15}'::jsonb,
    'Voting-only proctoring thresholds and privacy controls (webcam strictly OFF by default).',
    true
  ),
  (
    'nomination_policy',
    '{"max_document_bytes": 2097152, "allowed_mime_types": ["application/pdf", "image/png", "image/jpeg"], "max_documents_per_nomination": 3, "require_published_candidate_list_to_activate": false}'::jsonb,
    'Nomination upload rules and candidate publication requirements.',
    true
  )
ON CONFLICT (key) DO NOTHING;
