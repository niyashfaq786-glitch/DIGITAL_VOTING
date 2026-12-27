/**
 * Trusted First-Admin Bootstrap Script (FR-ADMREG-27 / FR-ADMREG-28)
 *
 * Runs locally by the college/project owner using SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.
 * Refuses to run if ANY active or pending admin already exists in public.profiles.
 *
 * Usage:
 *   set SUPABASE_URL=https://<ref>.supabase.co
 *   set SUPABASE_SERVICE_ROLE_KEY=<service-role-key>
 *   node scripts/bootstrap-first-admin.mjs --name "Principal Admin" --email "admin@college.edu" --staff-id "STAFF-001" --department "Administration"
 */

import { createClient } from "@supabase/supabase-js";
import readline from "node:readline";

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

function promptLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

async function main() {
  const supabaseUrl = (process.env.SUPABASE_URL || "").trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!supabaseUrl || !serviceKey) {
    console.error("ERROR: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY environment variables are required.");
    process.exit(1);
  }

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  // Safety check: abort if any administrator already exists
  const { count, error: countErr } = await admin
    .from("profiles")
    .select("id", { count: "exact", head: true })
    .eq("role", "admin");

  if (countErr) {
    console.error("ERROR checking existing admins:", countErr.message);
    process.exit(1);
  }
  if ((count ?? 0) > 0) {
    console.error("ABORTED: An administrator already exists. Subsequent admins must register and be approved by an active admin.");
    process.exit(1);
  }

  const args = parseArgs(process.argv.slice(2));
  const fullName = args.name || (await promptLine("First admin full name: "));
  const email = (args.email || (await promptLine("First admin official email: "))).toLowerCase();
  const staffId = args["staff-id"] || (await promptLine("Staff / Office identifier (optional): "));
  const department = args.department || (await promptLine("Department / Office: "));
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD || (await promptLine("Initial password (min 12 chars): "));

  if (!fullName || !email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    console.error("ERROR: Valid full name and official email are required.");
    process.exit(1);
  }
  if (!password || password.length < 12) {
    console.error("ERROR: Password must be at least 12 characters.");
    process.exit(1);
  }

  const { data: userRes, error: createErr } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    app_metadata: { account_type: "admin", is_bootstrap: true },
    user_metadata: { full_name: fullName },
  });

  if (createErr || !userRes.user) {
    console.error("ERROR creating Auth user:", createErr?.message || "unknown error");
    process.exit(1);
  }

  const uid = userRes.user.id;
  const nowIso = new Date().toISOString();

  const { error: profErr } = await admin.from("profiles").insert({
    id: uid,
    full_name: fullName,
    role: "admin",
    account_status: "active",
    department: department || null,
    staff_id: staffId || null,
  });

  if (profErr) {
    await admin.auth.admin.deleteUser(uid);
    console.error("ERROR inserting profile:", profErr.message);
    process.exit(1);
  }

  const { data: reqRow, error: reqErr } = await admin
    .from("admin_registration_requests")
    .insert({
      user_id: uid,
      full_name: fullName,
      official_email: email,
      staff_identifier: staffId || null,
      department: department || null,
      status: "approved",
      email_verified_at: nowIso,
      is_bootstrap: true,
      decision_reason: "Restricted first-admin bootstrap by project owner",
      decided_at: nowIso,
    })
    .select("id")
    .single();

  if (reqErr) {
    await admin.auth.admin.deleteUser(uid);
    console.error("ERROR recording bootstrap request:", reqErr.message);
    process.exit(1);
  }

  await admin.from("admin_approval_history").insert({
    request_id: reqRow.id,
    actor_user_id: uid,
    action: "bootstrap_approved",
    previous_status: null,
    new_status: "approved",
    reason: "Restricted first-admin bootstrap by project owner",
  });

  await admin.rpc("dv_service_audit_log", {
    p_actor_user_id: uid,
    p_actor_role: "system",
    p_action: "Bootstrapped first active administrator",
    p_module: "Admin Approvals",
    p_target_type: "profile",
    p_target_id: uid,
    p_reason: "Initial restricted bootstrap",
    p_outcome: "success",
  });

  console.log("SUCCESS: First active administrator provisioned.");
  console.log(`User ID: ${uid}`);
  console.log("Next step: Sign in on the Admin Login page and enroll TOTP MFA immediately.");
}

main().catch((err) => {
  console.error("Unexpected bootstrap error:", err?.message || err);
  process.exit(1);
});
