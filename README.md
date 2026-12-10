# Digital Vote — GitHub + Supabase

This repository is a starter implementation based on the supplied December 2026 project specification.

## Stack
- HTML, CSS and vanilla JavaScript ES modules
- Supabase JS pinned to 2.45.4
- Supabase Auth, PostgreSQL, RLS and RPC functions
- GitHub Pages
- PWA manifest and service worker

## 1. Create the Supabase backend
1. Create a Supabase project (Mumbai region if available to your account).
2. Open **SQL Editor**.
3. Run `supabase/schema.sql` in a new project.
4. In Authentication settings, configure password sign-in and suitable site/redirect URLs.
5. Add the GitHub Pages URL to the allowed redirect URLs.

## 2. Configure the frontend
Edit `js/config.js`:
- `SUPABASE_URL`: Project URL
- `SUPABASE_ANON_KEY`: publishable/anon key only

Never place the `service_role` key or database password in this repository.

## 3. Create administrator and student accounts
The SQL schema intentionally does not provide public self-registration or a public role-change function.
Create users from Supabase Dashboard > Authentication > Users, or use a trusted one-time admin import script on your own computer. For each created Auth user, insert a matching `profiles` row using the Auth user's UUID. Set `role='admin'` only for the approved election officer. Set student `student_id`, `full_name`, `department`, `year`, and `eligible` as appropriate.
Student sign-in uses `<student_id>@digitalvote.local` as the placeholder email. This is a login convention, not a real email mailbox.
Use unique random passwords and distribute them securely.

Example profile insert (replace UUID and details):
```sql
insert into public.profiles(id,student_id,full_name,department,year,role,eligible)
values('AUTH-USER-UUID','STU001','Student Name','Computer Hardware','3','student',true);
```

## 4. Important initial admin setup
After creating the first Auth user in the dashboard, insert the admin profile row with the matching Auth UUID:
```sql
insert into public.profiles(id,full_name,role,eligible)
values('ADMIN-AUTH-USER-UUID','Election Officer','admin',false);
```
Enable TOTP MFA in Supabase Auth and enforce the MFA assurance level in your final production login flow before a real election. This starter UI does not yet implement the full TOTP challenge screen.

## 5. Add election positions and candidates
The database functions include `admin_create_position` and `admin_create_candidate`. This initial UI includes election creation, student eligibility, audit viewing and result publishing; position/candidate creation forms and deletion workflows are the next admin UI build step. They can be safely added without direct table writes by calling the corresponding RPC functions.

## 6. Publish with GitHub Pages
1. Push this folder to a GitHub repository.
2. Repository > Settings > Pages.
3. Choose **Deploy from a branch**, branch `main`, folder `/ (root)`.
4. Save and wait for the HTTPS URL.
5. Add that URL to Supabase Auth URL configuration.

## 7. Local testing
Because ES modules and service workers need HTTP, use VS Code Live Server or:
```bash
python -m http.server 8000
```
Open `http://localhost:8000`.

## Security and production-readiness notes
- The browser never writes directly to protected database tables.
- `votes` contains no user ID and no timestamp. `voter_status` stores participation state separately.
- Voting rules are checked in PostgreSQL RPC functions.
- Proctoring is NOT implemented in this starter. The specification calls for on-device MediaPipe Face Landmarker, look-away/noise/extra-face checks, consent and cancellation. This requires a separately tested module and must not be represented as tamper-proof.
- The current admin UI is a foundation, not a complete election-management console. Add candidate/position create/delete forms, election deletion safeguards, cancellation workflow and TOTP enforcement before production.
- The SQL reset function is present, but cancellation RPC/proctoring integration still needs implementation.
- Test with dummy elections and test accounts. Run security/attack tests and get college approval before using real student data or conducting a real election.
- This is not a certified election system. Anonymous ballots, browser compromise, device tampering and operational procedures need independent review.
