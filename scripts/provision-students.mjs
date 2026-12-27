/**
 * Trusted Local Student Provisioning CLI Script (FR-STU-02..FR-STU-08)
 *
 * Reads a validated CSV roster file (Student ID,Password,Full Name,Email,Department,Programme,Year)
 * using SUPABASE_SERVICE_ROLE_KEY locally. Never stores or prints passwords.
 *
 * Usage:
 *   node scripts/provision-students.mjs --file path/to/students.csv [--redirect https://your-site.vercel.app/]
 */

import fs from "node:fs";
import { createClient } from "@supabase/supabase-js";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--") && i + 1 < argv.length) {
      args[a.slice(2)] = argv[++i];
    }
  }
  return args;
}

function parseCsv(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];
  const splitRow = (line) => {
    const out = [];
    let cur = "";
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
      } else if (ch === "," && !inQuotes) {
        out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };
  const headers = splitRow(lines[0]);
  return lines.slice(1).map((line, idx) => {
    const vals = splitRow(line);
    const obj = { _row: idx + 2 };
    headers.forEach((h, i) => {
      obj[h] = vals[i] ?? "";
    });
    return obj;
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const filePath = args.file;
  const redirectTo = args.redirect;
  const supabaseUrl = (process.env.SUPABASE_URL || "").trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  const anonKey = (process.env.SUPABASE_ANON_KEY || "").trim();

  if (!supabaseUrl || !serviceKey || !filePath) {
    console.error("Usage: SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/provision-students.mjs --file <csv>");
    process.exit(1);
  }

  const raw = fs.readFileSync(filePath, "utf8");
  const rows = parseCsv(raw);
  if (!rows.length) {
    console.error("CSV contains no data rows.");
    process.exit(1);
  }

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: secRow } = await admin.from("system_settings").select("value").eq("key", "security_policies").maybeSingle();
  const minDigits = Number(secRow?.value?.min_student_numeric_password_length ?? 10);

  let created = 0;
  let failed = 0;
  const seenIds = new Set();
  const seenEmails = new Set();

  for (const r of rows) {
    const studentId = String(r["Student ID"] || "").trim();
    const password = String(r["Password"] || "").trim();
    const fullName = String(r["Full Name"] || "").trim();
    const email = String(r["Email"] || "").trim().toLowerCase();
    const department = String(r["Department"] || "").trim();
    const programme = String(r["Programme"] || "").trim() || null;
    const academicYear = String(r["Year"] || "").trim();

    if (!studentId || !fullName || !department || !academicYear || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      console.log(`Row ${r._row} (${studentId || "—"}): FAILED (missing or invalid fields)`);
      failed++;
      continue;
    }
    if (!/^\d+$/.test(password) || password.length < minDigits) {
      console.log(`Row ${r._row} (${studentId}): FAILED (password must be at least ${minDigits} digits)`);
      failed++;
      continue;
    }
    if (seenIds.has(studentId) || seenEmails.has(email)) {
      console.log(`Row ${r._row} (${studentId}): FAILED (duplicate in file)`);
      failed++;
      continue;
    }
    seenIds.add(studentId);
    seenEmails.add(email);

    const { data: userRes, error: authErr } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: false,
      app_metadata: { account_type: "student" },
      user_metadata: { full_name: fullName },
    });

    if (authErr || !userRes.user) {
      console.log(`Row ${r._row} (${studentId}): FAILED (${authErr?.message || "auth error"})`);
      failed++;
      continue;
    }

    const uid = userRes.user.id;
    const { error: profErr } = await admin.from("profiles").insert({
      id: uid,
      full_name: fullName,
      role: "student",
      account_status: "pending_verification",
      department,
    });

    const { error: stuErr } = profErr
      ? { error: profErr }
      : await admin.from("students").insert({
          user_id: uid,
          student_id: studentId,
          registered_email: email,
          department,
          programme,
          academic_year: academicYear,
        });

    if (profErr || stuErr) {
      await admin.auth.admin.deleteUser(uid);
      console.log(`Row ${r._row} (${studentId}): FAILED (${(profErr || stuErr).message})`);
      failed++;
      continue;
    }

    if (anonKey) {
      await fetch(`${supabaseUrl}/auth/v1/resend`, {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: anonKey },
        body: JSON.stringify({
          type: "signup",
          email,
          ...(redirectTo ? { options: { email_redirect_to: redirectTo } } : {}),
        }),
      }).catch(() => {});
    }

    created++;
    console.log(`Row ${r._row} (${studentId}): CREATED (pending email verification)`);
  }

  await admin.rpc("dv_service_audit_log", {
    p_actor_user_id: null,
    p_actor_role: "system",
    p_action: "CLI student batch import",
    p_module: "Students",
    p_outcome: "success",
    p_metadata: { total: rows.length, created, failed },
  });

  console.log(`\nDone. Total: ${rows.length}, Created: ${created}, Failed: ${failed}`);
  console.log("Reminder: Delete or securely archive the source CSV file containing assigned passwords.");
}

main().catch((err) => {
  console.error("Import error:", err?.message || err);
  process.exit(1);
});
