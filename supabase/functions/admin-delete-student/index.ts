import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  corsHeaders,
  createAdminClient,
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
    const admin = createAdminClient();
    const authRes = await requireActiveAdminMfa(req, admin);
    if (authRes instanceof Response) return authRes;

    const body = (await req.json()) as { student_user_id?: string; reason?: string };
    const studentUserId = String(body.student_user_id ?? "").trim();
    const reason = String(body.reason ?? "").trim() || "Removed by election administrator";

    if (!studentUserId) {
      return jsonResponse({ error: "student_user_id is required." }, 400);
    }

    const { data: student } = await admin
      .from("students")
      .select("user_id, student_id")
      .eq("user_id", studentUserId)
      .maybeSingle();

    if (!student) {
      return jsonResponse({ error: "Student not found." }, 404);
    }

    // Check if student holds an official candidate record (cannot orphan published ballot tallies)
    const { data: stuNoms } = await admin
      .from("nominations")
      .select("id")
      .eq("student_user_id", studentUserId);
    const nomIds = (stuNoms ?? []).map((n) => n.id);
    if (nomIds.length > 0) {
      const { data: existingCand } = await admin
        .from("candidates")
        .select("id")
        .in("nomination_id", nomIds)
        .limit(1)
        .maybeSingle();
      if (existingCand) {
        return jsonResponse(
          { error: "Cannot delete this student because they are already a published election candidate. Delete the election first if needed." },
          409,
        );
      }
    }

    // Purge dependent nomination history/docs cleanly before auth delete (blocks if registered candidate)
    const { error: prepErr } = await admin.rpc("dv_prepare_delete_student", {
      p_student_user_id: studentUserId,
    });
    if (prepErr) {
      const msg = prepErr.message || "Unable to purge student records.";
      return jsonResponse({ error: msg }, msg.includes("candidate") ? 409 : 500);
    }

    // Revoke any active sessions & delete auth user (cascades profiles & students)
    await admin.auth.admin.signOut(studentUserId, "global").catch(() => {});
    const { error: delErr } = await admin.auth.admin.deleteUser(studentUserId);
    if (delErr) {
      return jsonResponse({ error: delErr.message || "Failed to delete student account." }, 500);
    }

    await admin.rpc("dv_service_audit_log", {
      p_actor_user_id: authRes.userId,
      p_actor_role: "admin",
      p_action: `Deleted student ID ${student.student_id}`,
      p_module: "Students",
      p_target_type: "student",
      p_target_id: student.student_id,
      p_reason: reason,
      p_outcome: "success",
    });

    return jsonResponse({ deleted: true, student_id: student.student_id, user_id: studentUserId });
  } catch (err) {
    console.error("admin-delete-student error:", err instanceof Error ? err.message : "unknown");
    return jsonResponse({ error: "Unable to delete student." }, 500);
  }
});
