import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  corsHeaders,
  createAdminClient,
  createAnonClient,
  getClientIp,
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
    const body = (await req.json()) as { student_id?: string; password?: string };
    const studentId = String(body.student_id ?? "").trim();
    const password = String(body.password ?? "").trim();

    if (!studentId || !/^\d+$/.test(password)) {
      return jsonResponse({ error: "Invalid Student ID or password." }, 401);
    }

    const admin = createAdminClient();
    const anon = createAnonClient();
    const ip = getClientIp(req);

    // Load configurable rate-limit policy
    const { data: secSetting } = await admin
      .from("system_settings")
      .select("value")
      .eq("key", "security_policies")
      .maybeSingle();
    const secVal = (secSetting?.value as Record<string, unknown> | undefined) ?? {};
    const maxAttempts = Number(secVal.login_max_attempts ?? 5);
    const lockoutSec = Number(secVal.login_lockout_seconds ?? 300);

    // Rate-limit by IP and by Student ID (never leaks whether ID exists)
    const { data: ipRl } = await admin.rpc("dv_rate_limit_check", {
      p_scope: "student_login_ip",
      p_subject_key: ip,
      p_max_attempts: maxAttempts * 3,
      p_window_seconds: 300,
      p_lockout_seconds: lockoutSec,
    });
    if (ipRl && ipRl.allowed === false) {
      return jsonResponse(
        { error: `Too many login attempts. Please try again in ${ipRl.retry_after_seconds} seconds.` },
        429,
      );
    }

    const { data: idRl } = await admin.rpc("dv_rate_limit_check", {
      p_scope: "student_login_id",
      p_subject_key: `${ip}:${studentId.toLowerCase()}`,
      p_max_attempts: maxAttempts,
      p_window_seconds: 300,
      p_lockout_seconds: lockoutSec,
    });
    if (idRl && idRl.allowed === false) {
      return jsonResponse(
        { error: `Too many login attempts. Please try again in ${idRl.retry_after_seconds} seconds.` },
        429,
      );
    }

    await sleepProgressiveDelay(Number(idRl?.attempts ?? 1));

    // Trusted backend lookup: Student ID -> registered_email (NEVER returned to browser)
    const { data: student, error: lookupErr } = await admin
      .from("students")
      .select("user_id, student_id, registered_email, department, programme, academic_year, semester, batch, email_verified_at")
      .eq("student_id", studentId)
      .maybeSingle();

    if (lookupErr || !student) {
      return jsonResponse({ error: "Invalid Student ID or password." }, 401);
    }

    const { data: profile } = await admin
      .from("profiles")
      .select("full_name, role, account_status, avatar_url")
      .eq("id", student.user_id)
      .single();

    if (!profile || profile.role !== "student") {
      return jsonResponse({ error: "Invalid Student ID or password." }, 401);
    }

    // Verify password through Supabase Auth (never stored or checked in app tables)
    const { data: authData, error: authErr } = await anon.auth.signInWithPassword({
      email: student.registered_email,
      password,
    });

    if (authErr) {
      const msg = (authErr.message ?? "").toLowerCase();
      const code = (authErr as { code?: string }).code ?? "";
      if (code === "email_not_confirmed" || msg.includes("email not confirmed")) {
        if (profile.account_status === "disabled" || profile.account_status === "suspended") {
          return jsonResponse({ error: "Your account is disabled or suspended. Contact the election office." }, 403);
        }
        return jsonResponse({
          status: "verification_required",
          message: "Your registered email is not verified yet. Request a verification link, open it, then log in again.",
        });
      }
      return jsonResponse({ error: "Invalid Student ID or password." }, 401);
    }

    if (!authData.session || !authData.user) {
      return jsonResponse({ error: "Invalid Student ID or password." }, 401);
    }

    // Enforce active roster and enabled status after valid password
    if (profile.account_status === "disabled" || profile.account_status === "suspended" || profile.account_status === "rejected") {
      await admin.auth.admin.signOut(authData.session.access_token, "global");
      return jsonResponse({ error: "Your account is disabled or suspended. Contact the election office." }, 403);
    }

    if (!authData.user.email_confirmed_at) {
      await admin.auth.admin.signOut(authData.session.access_token, "global");
      return jsonResponse({
        status: "verification_required",
        message: "Your registered email is not verified yet. Request a verification link, open it, then log in again.",
      });
    }

    // Sync students.email_verified_at if confirmed via Auth
    if (!student.email_verified_at || profile.account_status === "pending_verification") {
      await admin.rpc("dv_mark_student_verified", {
        p_user_id: student.user_id,
        p_verified_at: authData.user.email_confirmed_at,
      });
    }

    // Reset login rate limit on clean sign-in
    await admin.rpc("dv_reset_rate_limit", {
      p_scope: "student_login_id",
      p_subject_key: `${ip}:${studentId.toLowerCase()}`,
    });

    return jsonResponse({
      status: "authenticated",
      session: {
        access_token: authData.session.access_token,
        refresh_token: authData.session.refresh_token,
        expires_in: authData.session.expires_in,
        expires_at: authData.session.expires_at,
      },
      student: {
        user_id: student.user_id,
        student_id: student.student_id,
        full_name: profile.full_name,
        department: student.department,
        programme: student.programme,
        academic_year: student.academic_year,
        semester: student.semester,
        batch: student.batch,
        avatar_url: profile.avatar_url,
      },
    });
  } catch (err) {
    console.error("student-login error:", err instanceof Error ? err.message : "unknown");
    return jsonResponse({ error: "Unable to process login right now." }, 500);
  }
});
