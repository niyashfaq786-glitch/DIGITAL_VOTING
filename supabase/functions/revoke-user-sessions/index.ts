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

    const body = (await req.json()) as { target_user_id?: string; reason?: string };
    const targetUserId = String(body.target_user_id ?? "").trim();
    const reason = String(body.reason ?? "").trim() || "Session revocation";

    if (!targetUserId) {
      return jsonResponse({ error: "target_user_id is required." }, 400);
    }
    if (targetUserId === authRes.userId) {
      return jsonResponse({ error: "Cannot revoke your own active admin session via this endpoint." }, 400);
    }

    const { error: signOutErr } = await admin.auth.admin.signOut(targetUserId, "global");
    if (signOutErr) {
      return jsonResponse({ error: "Failed to revoke sessions." }, 500);
    }

    await admin.rpc("dv_service_audit_log", {
      p_actor_user_id: authRes.userId,
      p_actor_role: "admin",
      p_action: "Revoked user sessions",
      p_module: "Security",
      p_target_type: "profile",
      p_target_id: targetUserId,
      p_reason: reason,
      p_outcome: "success",
    });

    return jsonResponse({ ok: true, target_user_id: targetUserId });
  } catch (err) {
    console.error("revoke-user-sessions error:", err instanceof Error ? err.message : "unknown");
    return jsonResponse({ error: "Unable to revoke user sessions." }, 500);
  }
});
