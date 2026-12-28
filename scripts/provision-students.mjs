/**
 * Trusted Local Student Provisioning CLI Script (5-column roster, zero email sends)
 *
 * Reads a validated CSV roster file (Student ID,Password,Full Name,Department,Year)
 * using SUPABASE_SERVICE_ROLE_KEY locally. Never stores or prints passwords.
 *
 * Usage:
 *   node scripts/provision-students.mjs --file path/to/students.csv
 */

import fs from "node:fs";
import crypto from "node:crypto";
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

function makeInternalAuthEmail(studentId) {
  const slug = studentId.toLowerCase().replace(/[^a-z0-9._-]/g, "_") || "stu";
  const uniq = crypto.randomUUID().slice(0, 8);
  return `stu_${slug}_${uniq}@students.digitalvote.internal`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const filePath = args.file;
  const supabaseUrl = (process.env.SUPABASE_URL || "").trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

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

  for (const r of rows) {
    const studentId = String(r["Student ID"] || "").trim();
    const password = String(r["Password"] || "").trim();
    const fullName = String(r["Full Name"] || "").trim();
    const department = String(r["Department"] || "").trim();
    const academicYear = String(r["Year"] || "").trim();

    if (!studentId || !fullName || !department || !academicYear) {
      console.log(`Row ${r._row} (${studentId || "—"}): FAILED (missing required fields)`);
      failed++;
      continue;
    }
    if (!/^\d+$/.test(password) || password.length < minDigits) {
      console.log(`Row ${r._row} (${studentId}): FAILED (password must be at least ${minDigits} digits)`);
      failed++;
      continue;
    }
    if (seenIds.has(studentId.toLowerCase())) {
      console.log(`Row ${r._row} (${studentId}): FAILED (duplicate Student ID in file)`);
      failed++;
      continue;
    }
    seenIds.add(studentId.toLowerCase());

    const { data: userRes, error: authErr } = await admin.auth.admin.createUser({
      email: makeInternalAuthEmail(studentId),
      password,
      email_confirm: true,
      app_metadata: { account_type: "student" },
      user_metadata: { full_name: fullName },
    });

    if (authErr || !userRes.user) {
      console.log(`Row ${r._row} (${studentId}): FAILED (${authErr?.message || "auth error"})`);
      failed++;
      continue;
    }

    const uid = userRes.user.id;
    const nowIso = new Date().toISOString();

    const { error: profErr } = await admin.from("profiles").insert({
      id: uid,
      full_name: fullName,
      role: "student",
      account_status: "active",
      department,
    });

    const { error: stuErr } = profErr
      ? { error: profErr }
      : await admin.from("students").insert({
          user_id: uid,
          student_id: studentId,
          registered_email: null,
          department,
          academic_year: academicYear,
          email_verified_at: nowIso,
        });

    if (profErr || stuErr) {
      await admin.auth.admin.deleteUser(uid);
      console.log(`Row ${r._row} (${studentId}): FAILED (${(profErr || stuErr).message})`);
      failed++;
      continue;
    }

    created++;
    console.log(`Row ${r._row} (${studentId}): CREATED (active, no email sent)`);
  }

  await admin.rpc("dv_service_audit_log", {
    p_actor_user_id: null,
    p_actor_role: "system",
    p_action: "CLI student batch import (no email)",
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
