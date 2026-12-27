# Digital Vote — Secure College Elections Platform

Digital Vote is a static-frontend + Supabase-backed college election platform designed for strict ballot anonymity, email-verified student and administrator access, and transparent aggregate reporting.

---

## Architecture & Tech Stack

- **Frontend (Static Web App -> Vercel)**:
  - `index.html` + modular Vanilla ES6+ files under `js/`
  - Pinned libraries in `index.html`: `lucide@0.469.0`, `xlsx@0.20.3` (SheetJS), `chart.js@4.4.7`, `@supabase/supabase-js@2.49.4`
  - Hardened response headers via `vercel.json` (`Content-Security-Policy`, `Permissions-Policy` locking out camera/microphone/geolocation, `X-Frame-Options: DENY`, `HSTS`)
- **Backend (Supabase PostgreSQL + Auth + RLS + Storage + Edge Functions)**:
  - **PostgreSQL + RLS (`supabase/migrations/0001`–`0009`)**: Default-deny RLS on all exposed tables; privilege-escalating actions exposed strictly through guarded `SECURITY DEFINER` RPCs verifying `auth.uid()`, active role, and confirmed email.
  - **Anonymous Ballot Separation**: Ballots are inserted via atomic `submit_ballot` into `private.ballots` (unexposed `private` schema, revoked from `anon` and `authenticated`, containing no user/voter/session/sequence identifiers), while `public.voter_status` records only boolean participation (`has_voted = true`).
  - **Edge Functions (`supabase/functions/`)**: `student-login`, `resend-student-verification`, `provision-students`, `admin-student-reset-password`, `revoke-user-sessions`, `admin-register`, `bootstrap-first-admin`, `admin-decision-sync`.
  - **Private Storage**: `avatars` and `nomination-documents` use signed-URL access; `candidate-photos` holds approved published portraits only.
- **Trusted CLI Scripts (`scripts/`)**:
  - `scripts/bootstrap-first-admin.mjs` — Bootstraps the first active administrator using `BOOTSTRAP_SECRET`.
  - `scripts/provision-students.mjs` — CLI alternative for bulk CSV/JSON student provisioning.

---

## Security & Integrity Guarantees

1. **Strict Ballot Secrecy**: `submit_ballot` inserts choices in randomized order into `private.ballots` after locking `voter_status`. Client memory (`state.voting.selections`) is cleared immediately upon DB acceptance.
2. **Voting-Only Proctoring**: `js/proctor.js` runs only on active voting/review screens. Webcam and microphone remain off (`Permissions-Policy: camera=(), microphone=()`). Graduated response (warning -> pause/revalidate -> suspend for admin review) never invalidates or deletes an already-accepted ballot.
3. **Email-Verified Active Admin Control**: Public admin registration creates a `pending` request only (`admin_applicant`). Entering the Admin Portal and invoking admin RPCs/Edge Functions require `role = 'admin'`, `account_status = 'active'`, and a confirmed email address (email-only verification; TOTP two-factor is disabled).
4. **No Client Secrets**: `js/config.js` contains only `SUPABASE_URL` and `SUPABASE_ANON_KEY`.

---

## Deployment Runbook (GitHub + Vercel + Supabase)

### 1. Supabase Configuration

- **Migrations & Edge Functions**: Already applied to Supabase project ref `adntyyuzaeegmxvpxmdr` (`0001`–`0009` + 8 Edge Functions). Re-deploying SQL or functions from this repository uses the files under `supabase/migrations/` and `supabase/functions/`.
- **Edge Function Secrets**: In Supabase Dashboard (**Edge Functions -> Secrets**), configure:
  - `BOOTSTRAP_SECRET` — Strong random secret for one-time first-admin bootstrap.
  - `SITE_URL` — Production Vercel URL (e.g. `https://digital-vote.vercel.app`).
  - `ALLOWED_REDIRECT_ORIGINS` — Comma-separated allowed HTTPS origins for email confirmation links (e.g. `https://digital-vote.vercel.app`).
- **Supabase Auth Hardening**:
  - **Authentication -> URL Configuration**: Set **Site URL** to your production Vercel URL and add it (plus any custom domain) to **Redirect URLs**.
  - **Authentication -> Providers / Passwords**: Enable **Leaked Password Protection** (HaveIBeenPwned check) and confirm your custom SMTP provider settings for production email volume.

### 2. First Administrator Bootstrap

Public registration never auto-approves admins. After deploying:
1. Ensure `BOOTSTRAP_SECRET` is set in Supabase Edge Function Secrets (never in browser files).
2. Run locally with Node 18+:
   ```bash
   cd scripts
   npm install
   node bootstrap-first-admin.mjs --email admin@gptcpalakkad.ac.in --name "Chief Election Officer" --staff-id CEO001
   ```
3. Log in via the Admin Portal (`admin-login`) after confirming your email address. Subsequent admins register via `#page-admin-register`, verify their email, and are approved inside **Admin Approvals**.

### 3. Vercel Deployment (Zero-Build Static Hosting)

1. Push this directory (`digital-vote-app/`) to a GitHub repository (`.gitignore` excludes `.env*` and `node_modules/`).
2. Import the repository in **Vercel**:
   - **Framework Preset**: `Other`
   - **Root Directory**: `.` (or the folder containing `index.html` and `vercel.json`)
   - **Build Command**: *(leave empty)*
   - **Output Directory**: `.`
3. Deploy. Vercel automatically applies the security headers and cache rules from `vercel.json`.

### 4. Local Development Preview

Because CORS and redirect checks verify HTTP origins cleanly on `http://localhost` / `http://127.0.0.1`, serve the project root over HTTP rather than `file://`:
```bash
npx serve . -p 3000
```
Then open `http://localhost:3000`.
