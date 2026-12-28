import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  corsHeaders,
  createAdminClient,
  getClientIp,
  isAllowedRedirectUrl,
  jsonResponse,
  sleepProgressiveDelay,
} from "../_shared/common.ts";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed." }, 405);
  }

  try {
    const body = (await req.json()) as {
      full_name?: string;
      official_email?: string;
      staff_identifier?: string;
      department?: string;
      password?: string;
      redirect_to?: string;
    };

    const fullName = String(body.full_name ?? "").trim();
    const email = String(body.official_email ?? "").trim().toLowerCase();
    const staffId = String(body.staff_identifier ?? "").trim() || null;
    const department = String(body.department ?? "").trim() || null;
    const password = String(body.password ?? "");

    if (!fullName || fullName.length > 80) {
      return jsonResponse({ error: "Valid full name is required (max 80 characters)." }, 400);
    }
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return jsonResponse({ error: "Valid official email address is required." }, 400);
    }
    if (!password || password.length < 10) {
      return jsonResponse({ error: "Password must be at least 10 characters." }, 400);
    }

    const redirectTo = isAllowedRedirectUrl(body.redirect_to);
    if (body.redirect_to && !redirectTo) {
      return jsonResponse({ error: "Redirect URL is not in the approved allowlist." }, 400);
    }

    const admin = createAdminClient();
    const ip = getClientIp(req);

    // Rate-limit by IP and email
    const { data: ipRl } = await admin.rpc("dv_rate_limit_check", {
      p_scope: "admin_register_ip",
      p_subject_key: ip,
      p_max_attempts: 5,
      p_window_seconds: 900,
      p_lockout_seconds: 900,
    });
    if (ipRl && ipRl.allowed === false) {
      return jsonResponse(
        { error: `Too many registration requests. Try again in ${ipRl.retry_after_seconds} seconds.` },
        429,
      );
    }
    await sleepProgressiveDelay(Number(ipRl?.attempts ?? 1));

    // Check configurable allowed admin email domains
    const { data: collegeCfgRow } = await admin
      .from("system_settings")
      .select("value")
      .eq("key", "college_identity")
      .maybeSingle();
    const collegeCfg = (collegeCfgRow?.value as Record<string, unknown>) ?? {};
    const allowedDomains = Array.isArray(collegeCfg.allowed_admin_email_domains)
      ? (collegeCfg.allowed_admin_email_domains as string[]).map((d) => d.toLowerCase())
      : [];

    if (allowedDomains.length > 0) {
      const domain = email.split("@")[1] ?? "";
      if (!allowedDomains.includes(domain)) {
        return jsonResponse(
          { error: `Only ${allowedDomains.join(", ")} email addresses are allowed for administrator verification.` },
          400,
        );
      }
    }

    // Prevent duplicate pending/approved requests or clashes with existing student accounts
    const { data: existingReq } = await admin
      .from("admin_registration_requests")
      .select("id, user_id, status")
      .eq("official_email", email)
      .in("status", ["pending", "approved", "suspended", "disabled"])
      .limit(1)
      .maybeSingle();

    if (existingReq) {
      return jsonResponse(
        { error: "A registration request or administrator account already exists for this email." },
        409,
      );
    }

    const { data: existingStudent } = await admin
      .from("students")
      .select("user_id")
      .eq("registered_email", email)
      .maybeSingle();

    if (existingStudent) {
      return jsonResponse({ error: "This email is already registered to a student account." }, 409);
    }

    // Create Auth user with email verification required and NO admin role yet
    const { data: createdAuth, error: authErr } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: false,
      app_metadata: { account_type: "admin_applicant" },
      user_metadata: { full_name: fullName },
    });

    if (authErr || !createdAuth.user) {
      const msg = (authErr?.message ?? "").toLowerCase();
      if (msg.includes("already") || msg.includes("registered")) {
        return jsonResponse({ error: "This email is already registered." }, 409);
      }
      return jsonResponse({ error: "Could not register administrator request." }, 400);
    }

    const userId = createdAuth.user.id;

    // Every public registration ALWAYS starts as pending_approval with role='admin_applicant' (never auto-approved)
    const { error: profErr } = await admin.from("profiles").insert({
      id: userId,
      full_name: fullName,
      role: "admin_applicant",
      account_status: "pending_approval",
      department,
      staff_id: staffId,
    });

    if (profErr) {
      await admin.auth.admin.deleteUser(userId);
      return jsonResponse({ error: "Failed to initialize applicant profile." }, 500);
    }

    const { data: reqRow, error: reqErr } = await admin
      .from("admin_registration_requests")
      .insert({
        user_id: userId,
        full_name: fullName,
        official_email: email,
        staff_identifier: staffId,
        department,
        status: "pending",
        is_bootstrap: false,
      })
      .select("id, status, created_at")
      .single();

    if (reqErr || !reqRow) {
      await admin.auth.admin.deleteUser(userId);
      return jsonResponse({ error: "Failed to record registration request." }, 500);
    }

    await admin.from("admin_approval_history").insert({
      request_id: reqRow.id,
      actor_user_id: userId,
      action: "submitted",
      previous_status: null,
      new_status: "pending",
      reason: "Applicant submitted administrator registration",
    });

    // Trigger Supabase verification email
    const anonUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    let verificationSent = false;
    if (anonUrl && anonKey) {
      const resendRes = await fetch(`${anonUrl}/auth/v1/resend`, {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: anonKey },
        body: JSON.stringify({
          type: "signup",
          email,
          ...(redirectTo ? { options: { email_redirect_to: redirectTo } } : {}),
        }),
      }).catch(() => null);
      verificationSent = !!resendRes?.ok;
    }

    await admin.rpc("dv_service_audit_log", {
      p_actor_user_id: userId,
      p_actor_role: "admin_applicant",
      p_action: "Submitted admin registration request",
      p_module: "Admin Approvals",
      p_target_type: "admin_registration_request",
      p_target_id: reqRow.id,
      p_outcome: "success",
      p_metadata: { verification_email_sent: verificationSent },
    });

    return jsonResponse(
      {
        status: "pending",
        request_id: reqRow.id,
        verification_email_sent: verificationSent,
        message: "Registration submitted – awaiting email verification and active-admin approval.",
      },
      201,
    );
  } catch (err) {
    console.error("admin-register error:", err instanceof Error ? err.message : "unknown");
    return jsonResponse({ error: "Unable to process registration request." }, 500);
  }
});
