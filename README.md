# Digital Vote - college election website

HTML + CSS + vanilla JavaScript on GitHub Pages, Supabase (Auth, PostgreSQL with Row Level Security, Storage, one Edge Function).
Built phase by phase; this package contains everything up to Phase 7. Phase 8 (audit filters, settings), Phase 9 (proctoring),
Phase 10 (hardening) and Phase 11 (deployment tests) are still to come.

## Folder layout
    index.html                 the website (all pages)
    admin-tools.html           admin-only page: two-factor setup + student import
    js/config.js               YOUR settings (Supabase URL, anon key, email domain, departments, years)
    js/supabase-client.js      creates the Supabase connection
    js/ui-helpers.js           safe text escaping, toasts, friendly error messages
    js/api.js                  every database / storage call
    js/auth.js                 login, logout, session restore, page guards, idle logout
    js/public.js               landing, elections, public results (+ charts)
    js/student.js              student dashboard, voting, profile
    js/admin.js                admin portal
    supabase/functions/import-students/index.ts   Edge Function that creates student accounts (admin only)
    sql/                       database files (run in the order below)

## First-time setup (in this order)
1. Supabase: create the project, turn OFF public sign-ups (Authentication), copy the Project URL and the anon key.
2. SQL Editor: run these files one by one, each must say "Success":
   `01_tables.sql`, `02_rls.sql`, `03_functions.sql`, `07_public_summary.sql`, `08_storage_avatars.sql`,
   `09_admin.sql`, `10_storage_candidates.sql`, `12_results.sql`
3. Optional but recommended: run the test files and check every row says PASS, then run `06_cleanup_tests.sql`:
   `05_tests.sql`, `11_admin_tests.sql`, `13_results_tests.sql` (each one separately, cleanup after each batch).
4. Edit `js/config.js` (URL, anon key, `STUDENT_EMAIL_DOMAIN`, `DEPARTMENTS`, `YEARS`).
   NEVER put the service_role key or the database password in any file of this folder.
5. Edge Function: Supabase > Edge Functions > Deploy a new function > Via Editor, name `import-students`, paste `index.ts`.
   Add the secret `STUDENT_EMAIL_DOMAIN` (same value as in config.js).
6. First admin: Authentication > Users > Add user (tick auto-confirm), then in the SQL Editor:
   `insert into public.profiles (id, role, full_name, email) values ('<user id>', 'admin', 'Your Name', 'you@example.com');`
7. Upload this folder to a GitHub repository, then Settings > Pages > deploy from `main` / root.
8. Open `admin-tools.html` on the live site: sign in, turn on two-factor login, import the students (keep the passwords file private).

## Rules the database enforces (not the browser)
one vote per student per election - voting only inside the election window - ballots have no voter and no time -
admins cannot read ballots - results are published only after the election is closed and the numbers add up -
the audit log cannot be edited or deleted - candidates and positions are locked once voting starts.

## Honest limits
Two-factor login is checked at login and by the import function, but the database does not yet require it (Phase 10).
Browser-based checks are not a substitute for a supervised voting room.
