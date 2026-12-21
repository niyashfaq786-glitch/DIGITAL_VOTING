// Supabase Edge Function: import-students
// Creates student login accounts from a roster. ADMIN ONLY.
// The service_role key is available here automatically (Deno.env) and never reaches the website.
//
// Secret you must add (Edge Functions -> Secrets):  STUDENT_EMAIL_DOMAIN  (same as js/config.js)
// Optional secret:                                   ALLOWED_ORIGIN       (e.g. https://yourname.github.io)
import { createClient } from 'npm:@supabase/supabase-js@2.119.2';

const ORIGIN = Deno.env.get('ALLOWED_ORIGIN') ?? '*';
const cors = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const MAX_ROWS = 50;                       // the website sends batches of 25
const ID_RE = /^[A-Za-z0-9._-]{3,30}$/;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 characters, no look-alikes (0/O, 1/I)

function newPassword(len = 10): string {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => ALPHABET[b & 31]).join(''); // 256 is divisible by 32 -> no bias
}

function jwtClaims(authHeader: string): Record<string, unknown> {
  try {
    const p = authHeader.replace(/^Bearer\s+/i, '').split('.')[1];
    return JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/')));
  } catch { return {}; }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const anon = Deno.env.get('SUPABASE_ANON_KEY')!;
    const service = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const domain = (Deno.env.get('STUDENT_EMAIL_DOMAIN') ?? '').trim().toLowerCase();
    if (!domain) return json({ error: 'server_not_configured' }, 500);

    // 1. Who is calling? Use THEIR token, not the service key.
    const authHeader = req.headers.get('Authorization') ?? '';
    const caller = createClient(url, anon, { global: { headers: { Authorization: authHeader } } });
    const { data: who, error: whoErr } = await caller.auth.getUser();
    if (whoErr || !who?.user) return json({ error: 'not_authenticated' }, 401);

    // 2. Must be an admin (checked with the service client, from the profiles table).
    const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: prof } = await admin.from('profiles').select('role').eq('id', who.user.id).maybeSingle();
    if (prof?.role !== 'admin') return json({ error: 'not_admin' }, 403);

    // 3. If this admin has two-factor set up, the session must have passed it (aal2).
    const hasMfa = (who.user.factors ?? []).some((f: { status: string }) => f.status === 'verified');
    if (hasMfa && jwtClaims(authHeader)['aal'] !== 'aal2') return json({ error: 'mfa_required' }, 403);

    // 4. Validate the request.
    const body = await req.json().catch(() => null);
    const rows = body?.students;
    const resetExisting = body?.resetExisting === true;
    if (!Array.isArray(rows) || rows.length < 1 || rows.length > MAX_ROWS) return json({ error: 'bad_request' }, 400);

    const seen = new Set<string>();
    const results: Record<string, unknown>[] = [];
    const tally = { created: 0, exists: 0, reset: 0, invalid: 0, error: 0 };

    for (const r of rows) {
      const student_id = String(r?.student_id ?? '').trim();
      const full_name = String(r?.full_name ?? '').trim();
      const department = String(r?.department ?? '').trim();
      const year = Number(r?.year);
      const fail = (status: string, reason: string) => {
        results.push({ student_id, status, reason });
        status === 'invalid' ? tally.invalid++ : tally.error++;
      };

      if (!ID_RE.test(student_id)) { fail('invalid', 'Student ID must be 3-30 letters, numbers, . _ -'); continue; }
      if (seen.has(student_id.toLowerCase())) { fail('invalid', 'Duplicate Student ID in this file'); continue; }
      seen.add(student_id.toLowerCase());
      if (full_name.length < 2 || full_name.length > 100) { fail('invalid', 'Name must be 2-100 characters'); continue; }
      if (department.length < 1 || department.length > 60) { fail('invalid', 'Department is missing or too long'); continue; }
      if (!Number.isInteger(year) || year < 1 || year > 4) { fail('invalid', 'Year must be 1, 2, 3 or 4'); continue; }

      const email = `${student_id.toLowerCase()}@${domain}`;

      // roster row (does not touch "active", so a deactivated student stays deactivated)
      const up = await admin.from('students').upsert(
        { student_id, full_name, department, year, email }, { onConflict: 'student_id' });
      if (up.error) { fail('error', 'Could not save roster row'); continue; }

      const existing = await admin.from('profiles').select('id').eq('student_id', student_id).maybeSingle();
      if (existing.data) {
        if (!resetExisting) { results.push({ student_id, status: 'exists' }); tally.exists++; continue; }
        const password = newPassword();
        const u = await admin.auth.admin.updateUserById(existing.data.id, { password });
        if (u.error) { fail('error', 'Could not reset password'); continue; }
        results.push({ student_id, full_name, status: 'password_reset', password }); tally.reset++;
        continue;
      }

      const password = newPassword();
      const created = await admin.auth.admin.createUser({
        email, password, email_confirm: true, user_metadata: { student_id },
      });
      if (created.error || !created.data.user) { fail('error', 'Could not create login (already exists?)'); continue; }

      const ins = await admin.from('profiles').insert({
        id: created.data.user.id, role: 'student', student_id, full_name, email,
      });
      if (ins.error) {
        await admin.auth.admin.deleteUser(created.data.user.id); // no half-made accounts
        fail('error', 'Could not create profile'); continue;
      }
      results.push({ student_id, full_name, status: 'created', password }); tally.created++;
    }

    // 5. Audit entry (counts only - never passwords).
    await admin.from('audit_logs').insert({
      actor_id: who.user.id, actor_role: 'admin', action: 'students_imported', module: 'students',
      details: tally, status: 'success',
    });

    return json({ results, summary: tally });
  } catch (_e) {
    return json({ error: 'server_error' }, 500);
  }
});
