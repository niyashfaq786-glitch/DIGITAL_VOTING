# Changelog

## Phase 1 & 2 - Database Schema, RLS, Functions & Tests
- Established in `sql/01_schema.sql`, `sql/02_rls.sql`, `sql/03_functions.sql`, `sql/04_seed_test_data.sql`, and `sql/05_security_tests.sql`.

## Phase 3 - Data Layer, Authentication & Student Import Script
- Added `.gitignore` to exclude `.env`, `node_modules/`, and generated credential CSV files.
- Implemented `js/config.js` (`window.DV_CONFIG`), `js/supabase-client.js` (pinned UMD singleton), `js/ui-helpers.js` (`esc()`, safe `textContent` toasts, `friendlyError()`, button loading helpers), and `js/api.js` (`window.dvApi` auth, roster verification, TOTP MFA, session restore, and password updates).
- Extracted `index.html` inline script into `js/app.js`, wired real student & admin login/logout, session restore on load, role-based page guards, admin TOTP verification/enrollment modals, and removed leftover `.cvc-symbol` / `symbol` / `Voted For` prototype items.
- Pinned Lucide (`0.475.0`), Chart.js (`4.4.8`), SheetJS (`0.20.3`), and `@supabase/supabase-js` (`2.49.4` UMD) in `index.html`.
- Added local admin-only `scripts/import-students.mjs` using `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` environment variables.

## Phase 4 - Public Pages Connected to Supabase
- Added `fetchPublicElectionsData()` and `fetchPublishedResults()` in `js/api.js` calling `get_election_stats()`, `positions`, `candidates`, and `results`.
- Removed hardcoded demo arrays (`elections`, `candidates`, `resultData`) and hardcoded landing counter numbers (`4`, `1250`, `38`, `2840`, `78%`) from `index.html` and `js/app.js`.
- Added loading, empty, and retryable error states for Landing, Elections (with `Published` filter pill), and Public Results.
- Added SVG initials fallback (`initialsAvatar()`) for candidates without uploaded photos and full `esc()` escaping on all rendered DB fields.

## Phase 5 - Student Portal & Voting Flow
- Added `fetchMyEligibility()`, `fetchMyVoterStatuses()`, and `uploadMyAvatar()` (Supabase Storage `avatars` bucket with JPG/PNG/WebP and 2 MB validation + signed URL resolution) in `js/api.js`.
- Connected `#page-dashboard`, `#page-election-detail`, `#page-voting`, `#page-vote-review`, `#page-vote-success`, `#page-results`, and `#page-profile` to live Supabase data.
- Implemented the exact SRS voting sequence using `start_voting()` and `submit_ballot()` RPCs keyed by numeric `position_id` / `candidate_id`.
- Disabled `#confirmSubmitVoteBtn` immediately on first click to block duplicate submits, and removed all stored per-student `myVotes` / post-submission ballot choices so vote history shows participation status only.
- Removed hardcoded dashboard stat numbers (`2`, `1`, `1`) and all remaining `picsum.photos` placeholder URLs.

## Phase 6 - Admin Portal Connected to Supabase
- Added Admin API methods in `js/api.js` (`fetchAdminOverviewData`, `adminCreateElection`, `adminUpdateElection`, `adminDeleteElection`, `adminActivateElection`, `adminCloseElection`, `adminPublishResults`, `adminGetLiveResults`, `uploadCandidatePhoto`, `adminSaveCandidate`, `adminInsertCandidatesBatch`, `adminDeleteCandidate`, `adminSetStudentActive`, `adminAssignEligibility`, `adminRemoveEligibility`, `adminUpsertRosterBatch`, `adminResetVoter`, `adminSaveProfile`, `adminSaveSystemSetting`, `logAdminAction`).
- Wired Admin Dashboard, Election Management (Create, Edit upcoming, Activate, Close, Publish, Delete), Candidate Management (Add, Edit, Delete with vote-protection check, Storage photo upload, validated Excel/CSV import), Student Management (Search, dynamic filters, Activate/Deactivate, Grant/Remove Eligibility for filtered or all active students, validated roster CSV import/export for `scripts/import-students.mjs`), Voting Monitor (live counts, 20-second polling, proctoring/cancelled session alerts, and audited voter reset), Result Management (`get_live_results`, CSV export, `publish_results`), Audit Logs, Admin Profile, and Settings (`system_settings`).
- Removed the fake Backup card/`runBackup()` stub and all remaining hardcoded admin statistics and demo arrays.

## Phase 7 - Results, Snapshots & Analytics Charts
- Added shared `renderAnalyticsCharts()` helper rendering candidate vote bar charts and participation doughnut charts from live backend data across Public Results, Student Results, and Admin Live Preview.
- Added visual position-by-position Live Admin Preview (`#adminResultsLivePreview`) and analytics charts (`#adminResultsChartsSection`) inside `#admin-panel-results-admin` powered by `get_live_results()`.
- Ensured public and student results pages read exclusively from published `results` snapshot rows and hide analytics charts cleanly when no election is published.




