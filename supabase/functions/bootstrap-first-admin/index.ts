import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  corsHeaders,
  createAdminClient,
  jsonResponse,
} from "../_shared/common.ts";

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed." }, 405);
  }

  try {
    const enabled = (Deno.env.get("ALLOW_FIRST_ADMIN_BOOTSTRAP") ?? "").toLowerCase() === "true";
    const expectedSecret = Deno.env.get("BOOTSTRAP_SECRET") ?? "";
    const providedSecret = req.headers.get("x-bootstrap-secret") ?? "";

    if (!enabled || !expectedSecret || !timingSafeEqualStr(providedSecret, expectedSecret)) {
      return jsonResponse({ error: "Bootstrap endpoint is disabled or unauthorized." }, 403);
    }

    const admin = createAdminClient();
    const { count, error: countErr } = await admin
      .from("profiles")
      .select("id", { count: "exact", head: true })
      .eq("role", "admin");

    if (countErr) {
      return jsonResponse({ error: "Failed to verify admin bootstrap eligibility." }, 500);
    }
    if ((count ?? 0) > 0) {
      await admin.rpc("dv_service_audit_log", {
        p_actor_user_id: null,
        p_actor_role: "system",
        p_action: "Blocked duplicate first-admin bootstrap attempt",
        p_module: "Admin Approvals",
        p_outcome: "denied",
      });
      return jsonResponse({ error: "An administrator already exists. Bootstrap is permanently closed." }, 403);
    }

    const body = (await req.json()) as {
      full_name?: string;
      official_email?: string;
      staff_identifier?: string;
      department?: string;
      password?: string;
    };

    const fullName = String(body.full_name ?? "").trim();
    const email = String(body.official_email ?? "").trim().toLowerCase();
    const staffId = String(body.staff_identifier ?? "").trim() || null;
    const department = String(body.department ?? "").trim() || null;
    const password = String(body.password ?? "");

    if (!fullName || !email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password.length < 12) {
      return jsonResponse(
        { error: "Valid full_name, official_email, and password (min 12 chars) are required." },
        400,
      );
    }

    const { data: created, error: authErr } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      app_metadata: { account_type: "admin", is_bootstrap: true },
      user_metadata: { full_name: fullName },
    });

    if (authErr || !created.user) {
      return jsonResponse({ error: authErr?.message ?? "Failed to create bootstrap user." }, 400);
    }

    const uid = created.user.id;
    const nowIso = new Date().toISOString();

    const { error: profErr } = await admin.from("profiles").insert({
      id: uid,
      full_name: fullName,
      role: "admin",
      account_status: "active",
      department,
      staff_id: staffId,
    });

    if (profErr) {
      await admin.auth.admin.deleteUser(uid);
      return jsonResponse({ error: "Failed to insert admin profile." }, 500);
    }

    const { data: reqRow, error: reqErr } = await admin
      .from("admin_registration_requests")
      .insert({
        user_id: uid,
        full_name: fullName,
        official_email: email,
        staff_identifier: staffId,
        department,
        status: "approved",
        email_verified_at: nowIso,
        is_bootstrap: true,
        decision_reason: "Restricted first-admin bootstrap",
        decided_at: nowIso,
      })
      .select("id")
      .single();

    if (reqErr || !reqRow) {
      await admin.auth.admin.deleteUser(uid);
      return jsonResponse({ error: "Failed to record bootstrap request." }, 500);
    }

    await admin.from("admin_approval_history").insert({
      request_id: reqRow.id,
      actor_user_id: uid,
      action: "bootstrap_approved",
      previous_status: null,
      new_status: "approved",
      reason: "Restricted first-admin bootstrap",
    });

    await admin.rpc("dv_service_audit_log", {
      p_actor_user_id: uid,
      p_actor_role: "system",
      p_action: "Bootstrapped first active administrator",
      p_module: "Admin Approvals",
      p_target_type: "profile",
      p_target_id: uid,
      p_outcome: "success",
    });

    return jsonResponse({
      status: "approved",
      user_id: uid,
      message: "First active administrator created. Disable ALLOW_FIRST_ADMIN_BOOTSTRAP and enroll TOTP MFA.",
    }, 201);
  } catch (err) {
    console.error("bootstrap-first-admin error:", err instanceof Error ? err.message : "unknown");
    return jsonResponse({ error: "Unable to complete bootstrap." }, 500);
  }
});
