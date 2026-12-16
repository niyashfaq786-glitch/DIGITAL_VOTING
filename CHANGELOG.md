# Changelog

## Phase 1 & 2 - Database Schema, RLS, Functions & Tests
- Established in `sql/01_schema.sql`, `sql/02_rls.sql`, `sql/03_functions.sql`, `sql/04_seed_test_data.sql`, and `sql/05_security_tests.sql`.

## Phase 3 - Data Layer, Authentication & Student Import Script
- Added `.gitignore` to exclude `.env`, `node_modules/`, and generated credential CSV files.
- Implemented `js/config.js` (`window.DV_CONFIG`), `js/supabase-client.js` (pinned UMD singleton), `js/ui-helpers.js` (`esc()`, safe `textContent` toasts, `friendlyError()`, button loading helpers), and `js/api.js` (`window.dvApi` auth, roster verification, TOTP MFA, session restore, and password updates).
- Extracted `index.html` inline script into `js/app.js`, wired real student & admin login/logout, session restore on load, role-based page guards, admin TOTP verification/enrollment modals, and removed leftover `.cvc-symbol` / `symbol` / `Voted For` prototype items.
- Pinned Lucide (`0.475.0`), Chart.js (`4.4.8`), SheetJS (`0.20.3`), and `@supabase/supabase-js` (`2.49.4` UMD) in `index.html`.
- Added local admin-only `scripts/import-students.mjs` using `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` environment variables.
