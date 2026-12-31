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

    const body = (await req.json()) as {
      student_user_id?: string;
      student_user_ids?: string[];
      reason?: string;
    };
    const reason = String(body.reason ?? "").trim() || "Removed by election administrator";
    const requestedIds = Array.from(
      new Set(
        [
          ...(Array.isArray(body.student_user_ids) ? body.student_user_ids : []),
          ...(body.student_user_id ? [body.student_user_id] : []),
        ]
          .map((x) => String(x ?? "").trim())
          .filter(Boolean),
      ),
    );

    if (!requestedIds.length) {
      return jsonResponse({ error: "student_user_id or student_user_ids is required." }, 400);
    }

    // Fetch student numbers for readable audit logging
    const { data: studentRows } = await admin
      .from("students")
      .select("user_id, student_id")
      .in("user_id", requestedIds);
    const idToCode = new Map((studentRows ?? []).map((s) => [s.user_id, s.student_id]));

    if (!idToCode.size) {
      return jsonResponse({ error: "No matching student records found." }, 404);
    }

    // Single SQL batch check + cascade cleanup (blocks students who are registered election candidates)
    const { data: prepData, error: prepErr } = await admin.rpc("dv_prepare_delete_students_bulk", {
      p_student_user_ids: requestedIds,
    });
    if (prepErr) {
      return jsonResponse({ error: prepErr.message || "Unable to prepare student deletion." }, 500);
    }

    const eligibleIds: string[] = Array.isArray(prepData?.eligible_ids) ? prepData.eligible_ids : [];
    const blockedIds: string[] = Array.isArray(prepData?.blocked_ids) ? prepData.blocked_ids : [];

    if (requestedIds.length === 1 && blockedIds.length === 1) {
      return jsonResponse(
        { error: "Cannot delete this student because they are already a published election candidate. Delete the election first if needed." },
        409,
      );
    }

    const deletedIds: string[] = [];
    const failed: { user_id: string; student_id?: string; error: string }[] = blockedIds.map((uid) => ({
      user_id: uid,
      student_id: idToCode.get(uid),
      error: "Registered as election candidate",
    }));

    // Delete auth users concurrently in chunks of 10 (cascades profiles & students)
    for (let i = 0; i < eligibleIds.length; i += 10) {
      const chunk = eligibleIds.slice(i, i + 10);
      const settled = await Promise.allSettled(
        chunk.map(async (uid) => {
          const { error: delErr } = await admin.auth.admin.deleteUser(uid);
          if (delErr) throw new Error(delErr.message || "Failed to delete auth account");
          return uid;
        }),
      );
      settled.forEach((res, idx) => {
        const uid = chunk[idx];
        if (res.status === "fulfilled") {
          deletedIds.push(uid);
        } else {
          failed.push({
            user_id: uid,
            student_id: idToCode.get(uid),
            error: res.reason?.message || "Delete failed",
          });
        }
      });
    }

    if (deletedIds.length === 0 && failed.length > 0) {
      return jsonResponse({ error: failed[0].error || "Failed to delete student(s).", failed }, 409);
    }

    const deletedCodes = deletedIds.map((uid) => idToCode.get(uid) || uid);
    await admin.rpc("dv_service_audit_log", {
      p_actor_user_id: authRes.userId,
      p_actor_role: "admin",
      p_action:
        deletedIds.length === 1
          ? `Deleted student ID ${deletedCodes[0]}`
          : `Bulk deleted ${deletedIds.length} students (${deletedCodes.slice(0, 5).join(", ")}${deletedCodes.length > 5 ? "..." : ""})`,
      p_module: "Students",
      p_target_type: "student",
      p_target_id: deletedCodes.slice(0, 10).join(","),
      p_reason: reason,
      p_outcome: failed.length ? "partial" : "success",
    });

    return jsonResponse({
      deleted: true,
      deleted_count: deletedIds.length,
      failed_count: failed.length,
      deleted_ids: deletedIds,
      failed,
    });
  } catch (err) {
    console.error("admin-delete-student error:", err instanceof Error ? err.message : "unknown");
    return jsonResponse({ error: "Unable to delete student(s)." }, 500);
  }
});
