# Digital Vote - changelog

## Phase 7 - results you can trust
- sql/12_results.sql: snapshot stored at publishing (eligible, voted, turnout, department turnout); departments under 5 students are merged/hidden;
  publish_results refuses when ballots and voters do not add up; verify_results() integrity check
- sql/13_results_tests.sql: 22 database checks; 05/06/11 updated for the new tables
- js/public.js: public + student Results pages use the fixed snapshot and draw a participation doughnut and a department turnout chart
- All public pages (landing, elections) use the snapshot for published elections, so published numbers never drift
- js/admin.js: Results panel shows the integrity check (blocks Publish on a mismatch) and a votes-by-candidate chart
- index.html: the two old fixed chart boxes on the student results page stay hidden (the real charts are inside the results)

## Phase 6 - admin portal
- js/admin.js: Dashboard, Elections (create/edit/activate/close/publish/delete), Candidates (add/edit/delete/photo/Excel import),
  Students (search, filters, activate/deactivate, who may vote), Voting Monitor (20 s refresh, reset voter with reason),
  Results (live preview + publish), Audit Logs (read), admin photo and password
- sql/09_admin.sql: audit entries written by the DATABASE (triggers), set_election_eligibility, admin-only counts
- sql/10_storage_candidates.sql: candidate-photos bucket (everyone sees, only admins write)
- sql/11_admin_tests.sql: 40 database checks for the admin rules
- config.js: DEPARTMENTS and YEARS lists for the admin forms
- index.html: removed fake dashboard numbers, 'Voted For' column (vote secrecy), fake phone/department/last login, fake monitor; added confirm + reset modals
- Removed: fake backup button behaviour, fake PDF export

## Phase 5 - student portal and voting
- js/student.js: Dashboard, Election Detail, Voting, Review, Success, voting history, Profile (+ photo upload)
- Voting uses start_voting + submit_ballot only; Submit is locked after the first click; a lost reply is re-checked with the database
- After submitting, the choices are deleted from the browser and never shown again (vote secrecy); history shows voted / not voted only
- sql/08_storage_avatars.sql: 'avatars' bucket (JPG/PNG/WebP, 1 MB, own folder only)
- js/api.js: getElectionBallot, getMyVoteStatus, startVoting, submitBallot, cancelVoting, logProctoringEvent, avatar upload helpers
- index.html: removed fake profile data (department, batch, picsum photo, fixed dashboard numbers), ids for real data, submit button ids
- js/public.js: stable election numbers for the whole visit; js/auth.js: safe avatar

## Phase 4 - public pages with real data
- sql/07_public_summary.sql: get_public_summary() - four public COUNTS for the landing page
- js/public.js: Landing, Elections and Public Results read from the database (loading / empty / error states, 30 s live refresh)
- js/api.js: getPublicElections, getElectionStats, getPublicSummary, getPublishedResults
- js/ui-helpers.js: safeImgUrl, avatarUri, photoSrc (only our own Storage photos are shown)
- index.html: removed hardcoded 1,250 / 78% / 4 / 38 / 2,840 on the landing page, loads js/public.js
- Student results page: department chart hidden until Phase 7 (needs a database function); participation chart uses real numbers

## Phase 3 - config, API layer, real login
- Added js/config.js, supabase-client.js, ui-helpers.js, api.js, auth.js
- index.html: CDN scripts pinned (lucide 1.87.0, chart.js 4.6.2, supabase-js 2.119.2) with integrity hashes
- index.html: removed the four fake login/logout functions, the fake "Remember me" and "reset link sent" message
- index.html: added hidden authenticator-code field to the admin login form
- Page guards (student pages, admin page), session restore, idle logout, safe toasts (no HTML injection)
- Edge Function import-students (admin only) + admin-tools.html (two-factor setup, roster import)

## Phase 2 - RLS, secure voting functions, 59-check security test script
## Phase 1 - database tables
