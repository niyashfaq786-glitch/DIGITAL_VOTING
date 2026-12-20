# Digital Vote — SQL Migrations & Supabase Setup Guide

## Migration Files & Execution Order

Run these SQL scripts **in order** (only after reviewing and confirming each phase):

1. `sql/001_initial_schema.sql` — Phase 1: Creates the `private` security schema, creates/upgrades all 19 `public` tables + `private.rate_limits`, enables Row Level Security (RLS) on every public table, configures the 3 Storage buckets (`candidate-photos`, `avatars`, `nomination-docs`), and seeds default `system_settings`.
2. `sql/004_indexes_and_constraints.sql` — Phase 1: Adds idempotent `CHECK`, `UNIQUE`, and `FOREIGN KEY` constraints plus covering indexes for all foreign keys and hot query paths. (Also mirrored incrementally in `sql/006_covering_composite_fk_indexes.sql` for `candidates` and `nomination_periods` composite FK indexes.)
3. `sql/002_rls_policies.sql` — Phase 2: Removes legacy unsafe policies, defines `private` schema role/verification/MFA helpers (`private.is_admin()` with `aal2` enforcement, `private.is_verified_active_student()`), revokes direct table writes on sensitive tables, and applies least-privilege RLS + Storage policies.
4. `sql/003_database_functions.sql` — Phase 2: Implements immutability/lifecycle triggers and `SECURITY DEFINER` RPCs (election lifecycle, nomination workflow, candidate publication, server-controlled `voting_sessions`, atomic anonymous `submit_ballot`, graduated voting-only proctoring, two-person approvals, `publish_results`, hash-chained `audit_logs`, and 30-day retention purge).
5. `sql/005_security_tests.sql` — Phase 2: Non-destructive `BEGIN ... ROLLBACK` security and functional verification suite testing `anon`, unverified/inactive/ineligible/verified students, `aal1` vs `aal2` admins, nominations, voting replay/tampering, proctoring, two-person approvals, and audit hash-chain integrity.

> **Legacy files note:** Older files in `sql/` (`01_schema.sql`, `02_rls.sql`, `03_functions.sql`, `04_seed_test_data.sql`, `05_security_tests.sql`, `phase1_functional_draft.sql`) are retained temporarily for reference during transition and will be cleaned up once Phase 2 verification completes.

---

## Required Supabase Dashboard Configuration (Phase 1 Checklist)

In your Supabase Dashboard for project `digital-vote` (`adntyyuzaeegmxvpxmdr`):

1. **Disable Public Self-Signup**
   - Go to **Authentication → Sign In / Providers → Email**.
   - Turn **OFF** `Allow new users to sign up` (or verify signup is restricted so only trusted admin/service-role provisioning can create users).
2. **Require Email Confirmation**
   - Under **Authentication → Sign In / Providers → Email**, make sure **Confirm email** is **ON**.
3. **Configure Redirect Allowlist & Site URL**
   - Go to **Authentication → URL Configuration**.
   - Set **Site URL** to your approved HTTPS frontend URL (e.g., `https://<username>.github.io/<repo>/` or your college subdomain; use `http://localhost:8000` only during local testing).
   - Add exact allowed redirect URLs to **Redirect URLs** (no wildcard `*` open redirects).
4. **Enable Leaked Password Protection & Strong Password Rules**
   - Go to **Authentication → Settings / Password Security** (or **Attack Protection**).
   - Enable **Prevent the use of leaked passwords** (HaveIBeenPwned check flagged by Security Advisor).
   - Ensure minimum password length is at least **10** characters (matches numeric password policy).
5. **Enable TOTP MFA for Administrators**
   - Go to **Authentication → Multi-Factor Authentication**.
   - Ensure **TOTP (App Authenticator)** is enabled and verified factors are allowed.
6. **Configure Custom SMTP (Recommended Before Testing Verification Emails)**
   - Go to **Project Settings → Authentication → SMTP Settings**.
   - Supabase's built-in mailer is strictly rate-limited (typically ~2 emails/hour) and intended only for minimal testing. Configure your college's SMTP sender before importing/verifying students.
7. **Keep Privileges & Secrets Out of Frontend**
   - Frontend (`js/config.js`) may hold ONLY `SUPABASE_URL` and the public `anon` / `sb_publishable_...` key.
   - Never place `service_role` key, `sb_secret_...` key, database password, or SMTP password in `js/`, `index.html`, or git commits.

---

## Ballot Secrecy Design Summary

- `public.ballots` contains **only** `id (uuid default gen_random_uuid())`, `election_id`, `position_id`, and `candidate_id`.
- `public.ballots` has **no** `user_id`, `student_id`, `email`, `profile_id`, `voting_session_id`, sequential integer ID, or timestamp column.
- `public.voter_status` and `public.voting_sessions` track participation and active/paused/suspended session state **separately** from `public.ballots`.
- `public.ballots` will have **zero** RLS policies and `REVOKE ALL` from `PUBLIC`, `anon`, and `authenticated` (enforced in Phase 2).
