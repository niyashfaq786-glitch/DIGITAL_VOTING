import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  corsHeaders,
  createAdminClient,
  jsonResponse,
  requireActiveAdminMfa,
} from "../_shared/common.ts";

function generateRandomDigits(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => String(b % 10)).join("");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed." }, 405);
  }

  try {
    const admin = createAdminClient();
    const authRes = await requireActiveAdminMfa(req, admin);
    if (authRes instanceof Response) return authRes;

    const body = (await req.json()) as {
      student_user_id?: string;
      new_password?: string;
      reason?: string;
    };
    const studentUserId = String(body.student_user_id ?? "").trim();
    const reason = String(body.reason ?? "").trim();

    if (!studentUserId || !reason) {
      return jsonResponse({ error: "student_user_id and reason are required." }, 400);
    }

    const { data: secSetting } = await admin
      .from("system_settings")
      .select("value")
      .eq("key", "security_policies")
      .maybeSingle();
    const minDigits = Number(
      (secSetting?.value as Record<string, unknown> | undefined)?.min_student_numeric_password_length ?? 10,
    );

    const supplied = body.new_password ? String(body.new_password).trim() : "";
    if (supplied && (!/^\d+$/.test(supplied) || supplied.length < minDigits)) {
      return jsonResponse({ error: `Numeric password must be at least ${minDigits} digits.` }, 400);
    }
    const assignedPassword = supplied || generateRandomDigits(minDigits);

    const { data: student } = await admin
      .from("students")
      .select("user_id, student_id")
      .eq("user_id", studentUserId)
      .maybeSingle();

    if (!student) {
      return jsonResponse({ error: "Student not found." }, 404);
    }

    const { error: updErr } = await admin.auth.admin.updateUserById(studentUserId, {
      password: assignedPassword,
    });
    if (updErr) {
      return jsonResponse({ error: "Failed to reset password." }, 500);
    }

    // Revoke any existing sessions on controlled password reset
    await admin.auth.admin.signOut(studentUserId, "global").catch(() => {});

    await admin.rpc("dv_service_audit_log", {
      p_actor_user_id: authRes.userId,
      p_actor_role: "admin",
      p_action: "Controlled student password reset",
      p_module: "Students",
      p_target_type: "student",
      p_target_id: student.student_id,
      p_reason: reason,
      p_outcome: "success",
    });

    // Returned once over HTTPS so the election office can hand it off securely; never persisted anywhere
    return jsonResponse({
      student_id: student.student_id,
      temporary_numeric_password: assignedPassword,
      note: "Record and deliver securely. This password is not stored in any table or log.",
    });
  } catch (err) {
    console.error("admin-student-reset-password error:", err instanceof Error ? err.message : "unknown");
    return jsonResponse({ error: "Unable to reset student password." }, 500);
  }
});
