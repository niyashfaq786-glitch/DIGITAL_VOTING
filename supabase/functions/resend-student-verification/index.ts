import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  corsHeaders,
  createAdminClient,
  createAnonClient,
  getClientIp,
  isAllowedRedirectUrl,
  jsonResponse,
  requireActiveAdminMfa,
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
      student_user_id?: string;
      student_id?: string;
      password?: string;
      redirect_to?: string;
    };

    const admin = createAdminClient();
    const anon = createAnonClient();
    const ip = getClientIp(req);

    const redirectTo = isAllowedRedirectUrl(body.redirect_to);
    if (body.redirect_to && !redirectTo) {
      return jsonResponse({ error: "Redirect URL is not in the approved allowlist." }, 400);
    }

    const { data: secSetting } = await admin
      .from("system_settings")
      .select("value")
      .eq("key", "security_policies")
      .maybeSingle();
    const cooldownSec = Number(
      (secSetting?.value as Record<string, unknown> | undefined)?.verification_resend_cooldown_seconds ?? 60,
    );

    // Path A: Active MFA admin resending verification for a student
    if (body.student_user_id) {
      const authRes = await requireActiveAdminMfa(req, admin);
      if (authRes instanceof Response) return authRes;

      const { data: rl } = await admin.rpc("dv_rate_limit_check", {
        p_scope: "admin_resend_verify",
        p_subject_key: body.student_user_id,
        p_max_attempts: 1,
        p_window_seconds: cooldownSec,
        p_lockout_seconds: cooldownSec,
      });
      if (rl && rl.allowed === false) {
        return jsonResponse(
          { error: `Please wait ${rl.retry_after_seconds} seconds before resending.` },
          429,
        );
      }

      const { data: student } = await admin
        .from("students")
        .select("user_id, student_id, registered_email, email_verified_at")
        .eq("user_id", body.student_user_id)
        .maybeSingle();

      if (!student) {
        return jsonResponse({ error: "Student not found." }, 404);
      }
      if (student.email_verified_at) {
        return jsonResponse({ error: "Student email is already verified." }, 400);
      }

      const { error: resendErr } = await anon.auth.resend({
        type: "signup",
        email: student.registered_email,
        options: redirectTo ? { emailRedirectTo: redirectTo } : undefined,
      });

      if (resendErr) {
        return jsonResponse({ error: "Could not send verification email." }, 502);
      }

      await admin
        .from("students")
        .update({ last_verification_sent_at: new Date().toISOString() })
        .eq("user_id", student.user_id);

      await admin.rpc("dv_service_audit_log", {
        p_actor_user_id: authRes.userId,
        p_actor_role: "admin",
        p_action: "Resent student verification email",
        p_module: "Students",
        p_target_type: "student",
        p_target_id: student.student_id,
        p_outcome: "success",
      });

      return jsonResponse({ ok: true, message: "Verification link sent to student's registered email." });
    }

    // Path B: Student self-request (requires valid Student ID + assigned password to prevent abuse & enumeration)
    const studentId = String(body.student_id ?? "").trim();
    const password = String(body.password ?? "").trim();
    if (!studentId || !/^\d+$/.test(password)) {
      return jsonResponse({ error: "Student ID and password are required to resend verification." }, 400);
    }

    const { data: rl } = await admin.rpc("dv_rate_limit_check", {
      p_scope: "student_resend_verify",
      p_subject_key: `${ip}:${studentId.toLowerCase()}`,
      p_max_attempts: 1,
      p_window_seconds: cooldownSec,
      p_lockout_seconds: cooldownSec,
    });
    if (rl && rl.allowed === false) {
      return jsonResponse(
        { error: `Please wait ${rl.retry_after_seconds} seconds before requesting another email.` },
        429,
      );
    }

    const { data: student } = await admin
      .from("students")
      .select("user_id, student_id, registered_email, email_verified_at")
      .eq("student_id", studentId)
      .maybeSingle();

    // Uniform generic response to avoid account enumeration
    const genericOk = {
      ok: true,
      message: "If the account is eligible and unverified, a verification link has been sent to the registered college email.",
    };

    if (!student || student.email_verified_at) {
      return jsonResponse(genericOk);
    }

    const { data: profile } = await admin
      .from("profiles")
      .select("account_status")
      .eq("id", student.user_id)
      .maybeSingle();

    if (!profile || profile.account_status === "disabled" || profile.account_status === "suspended") {
      return jsonResponse(genericOk);
    }

    // Confirm password matches before triggering email resend
    const { data: signInData, error: signInErr } = await anon.auth.signInWithPassword({
      email: student.registered_email,
      password,
    });

    const isUnconfirmedPasswordMatch =
      signInErr &&
      (((signInErr as { code?: string }).code ?? "") === "email_not_confirmed" ||
        (signInErr.message ?? "").toLowerCase().includes("email not confirmed"));

    if (!isUnconfirmedPasswordMatch) {
      if (signInData?.session) {
        await admin.auth.admin.signOut(signInData.session.access_token, "global");
      }
      return jsonResponse(genericOk);
    }

    const { error: resendErr } = await anon.auth.resend({
      type: "signup",
      email: student.registered_email,
      options: redirectTo ? { emailRedirectTo: redirectTo } : undefined,
    });

    if (!resendErr) {
      await admin
        .from("students")
        .update({ last_verification_sent_at: new Date().toISOString() })
        .eq("user_id", student.user_id);

      await admin.rpc("dv_service_audit_log", {
        p_actor_user_id: student.user_id,
        p_actor_role: "student",
        p_action: "Requested verification email resend",
        p_module: "Students",
        p_target_type: "student",
        p_target_id: student.student_id,
        p_outcome: "success",
      });
    }

    return jsonResponse(genericOk);
  } catch (err) {
    console.error("resend-student-verification error:", err instanceof Error ? err.message : "unknown");
    return jsonResponse({ error: "Unable to process verification request." }, 500);
  }
});
