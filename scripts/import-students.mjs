#!/usr/bin/env node
// =====================================================================
// Digital Vote - Admin-Only Student Roster & Auth Account Import Script
// Run on the administrator's own computer ONLY. NEVER commit secrets.
//
// Usage (Windows PowerShell):
//   $env:SUPABASE_URL="https://YOUR_PROJECT_ID.supabase.co"
//   $env:SUPABASE_SERVICE_ROLE_KEY="YOUR_SERVICE_ROLE_KEY"
//   $env:STUDENT_LOGIN_DOMAIN="digitalvote.local"
//   node scripts/import-students.mjs path\to\students.csv
//
// Expected CSV header:
//   student_id,full_name,department,year[,email][,active]
// =====================================================================

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const LOGIN_DOMAIN = process.env.STUDENT_LOGIN_DOMAIN || 'digitalvote.local';

if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
  console.error('ERROR: Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in your environment first.');
  process.exit(1);
}

const csvArg = process.argv[2];
if (!csvArg) {
  console.error('Usage: node scripts/import-students.mjs <students.csv>');
  process.exit(1);
}

const csvPath = path.resolve(csvArg);
if (!fs.existsSync(csvPath)) {
  console.error(`ERROR: File not found: ${csvPath}`);
  process.exit(1);
}

function parseCsvLine(line) {
  const cells = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) throw new Error('CSV must include a header row and at least one student row.');

  const headers = parseCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/\s+/g, '_'));
  return lines.slice(1).map((line, idx) => {
    const cols = parseCsvLine(line);
    const obj = { _row: idx + 2 };
    headers.forEach((h, i) => {
      obj[h] = cols[i] ?? '';
    });
    return obj;
  });
}

function generatePassword(length = 12) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += chars[bytes[i] % chars.length];
  }
  return out;
}

async function sbFetch(urlPath, options = {}) {
  const res = await fetch(`${SUPABASE_URL}${urlPath}`, {
    ...options,
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${json?.msg || json?.message || json?.error_description || text}`);
  }
  return json;
}

function csvEscape(val) {
  const s = String(val ?? '');
  const safe = /^[\s]*[=+@-]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

async function main() {
  const rows = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  const outputRows = [['student_id', 'full_name', 'email', 'temporary_password', 'status']];

  for (const r of rows) {
    const studentId = (r.student_id || r.id || '').trim();
    const fullName = (r.full_name || r.name || '').trim();
    const department = (r.department || r.dept || '').trim();
    const year = (r.year || r.academic_year || '').trim();
    const email = (r.email || `${studentId.toLowerCase()}@${LOGIN_DOMAIN}`).trim().toLowerCase();
    const active = r.active === '' || r.active === undefined ? true : !['false', 'no', '0'].includes(r.active.toLowerCase());

    if (!studentId || !fullName || !department || !year || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      console.warn(`SKIP row ${r._row}: missing required fields or invalid email.`);
      outputRows.push([studentId, fullName, email, '', 'skipped_invalid']);
      continue;
    }

    try {
      // 1. Upsert authorized student roster row
      await sbFetch('/rest/v1/students?on_conflict=student_id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify([{ student_id: studentId, full_name: fullName, department, year, email, active }])
      });

      // 2. Create Supabase Auth user with random password
      const tempPassword = generatePassword(12);
      let userId = null;
      let status = 'created';

      try {
        const created = await sbFetch('/auth/v1/admin/users', {
          method: 'POST',
          body: JSON.stringify({
            email,
            password: tempPassword,
            email_confirm: true,
            user_metadata: { student_id: studentId, full_name: fullName }
          })
        });
        userId = created.id;
      } catch (authErr) {
        if (String(authErr.message).toLowerCase().includes('already')) {
          status = 'roster_updated_auth_exists';
          const list = await sbFetch(`/auth/v1/admin/users?page=1&per_page=1&filter=${encodeURIComponent(email)}`);
          const match = (list?.users || []).find((u) => (u.email || '').toLowerCase() === email);
          userId = match ? match.id : null;
        } else {
          throw authErr;
        }
      }

      // 3. Upsert matching profiles row
      if (userId) {
        await sbFetch('/rest/v1/profiles?on_conflict=id', {
          method: 'POST',
          headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify([{
            id: userId,
            role: 'student',
            student_id: studentId,
            full_name: fullName,
            email
          }])
        });
      }

      console.log(`OK ${studentId} (${status})`);
      outputRows.push([studentId, fullName, email, status === 'created' ? tempPassword : '(existing)', status]);
    } catch (err) {
      console.error(`ERROR row ${r._row} (${studentId}): ${err.message}`);
      outputRows.push([studentId, fullName, email, '', `error: ${err.message}`]);
    }
  }

  const outFile = path.resolve('scripts', `credentials-${Date.now()}.csv`);
  fs.writeFileSync(outFile, '\uFEFF' + outputRows.map((row) => row.map(csvEscape).join(',')).join('\r\n'), 'utf8');
  console.log(`\nDone. Distribute passwords securely from: ${outFile}`);
  console.log('Do NOT commit that credentials file to GitHub (.gitignore excludes it).');
}

main().catch((err) => {
  console.error('Fatal import error:', err);
  process.exit(1);
});
