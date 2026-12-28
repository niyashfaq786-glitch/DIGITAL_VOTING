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

    // Single fast SQL RPC checks rate limits, resolves student + auth email, and confirms active status
    const { data: bundle, error: bundleErr } = await admin.rpc("dv_student_login_bundle", {
      p_student_id: studentId,
      p_ip: ip,
      p_max_attempts: 8,
      p_lockout_seconds: 180,
    });

    if (bundleErr || !bundle) {
      return jsonResponse({ error: "Unable to process login right now." }, 500);
    }
    if (bundle.rate_limited) {
      return jsonResponse(
        { error: `Too many login attempts. Please try again in ${bundle.retry_after_seconds} seconds.` },
        429,
      );
    }

    const attempts = Number(bundle.attempts ?? 1);
    if (attempts > 2) {
      await sleepProgressiveDelay(attempts - 1);
    }

    if (!bundle.found || !bundle.auth_email) {
      return jsonResponse({ error: "Invalid Student ID or password." }, 401);
    }

    if (bundle.account_status === "disabled" || bundle.account_status === "suspended" || bundle.account_status === "rejected") {
      return jsonResponse({ error: "Your account is disabled or suspended. Contact the election office." }, 403);
    }

    const { data: authData, error: authErr } = await anon.auth.signInWithPassword({
      email: String(bundle.auth_email),
      password,
    });

    if (authErr || !authData?.session || !authData?.user) {
      return jsonResponse({ error: "Invalid Student ID or password." }, 401);
    }

    // Non-blocking cleanup of login rate-limit counter
    admin.rpc("dv_reset_rate_limit", {
      p_scope: "student_login_id",
      p_subject_key: `${ip}:${studentId.toLowerCase()}`,
    }).then(() => {}, () => {});

    return jsonResponse({
      status: "authenticated",
      session: {
        access_token: authData.session.access_token,
        refresh_token: authData.session.refresh_token,
        expires_in: authData.session.expires_in,
        expires_at: authData.session.expires_at,
      },
      student: {
        user_id: bundle.user_id,
        student_id: bundle.student_id,
        full_name: bundle.full_name,
        department: bundle.department,
        programme: bundle.programme,
        academic_year: bundle.academic_year,
        semester: bundle.semester,
        batch: bundle.batch,
        avatar_url: bundle.avatar_url,
      },
    });
  } catch (err) {
    console.error("student-login error:", err instanceof Error ? err.message : "unknown");
    return jsonResponse({ error: "Unable to process login right now." }, 500);
  }
});
