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

    const body = (await req.json()) as { target_user_id?: string };
    const targetUserId = String(body.target_user_id ?? "").trim();
    if (!targetUserId) {
      return jsonResponse({ error: "target_user_id is required." }, 400);
    }

    const { data: profile, error: profErr } = await admin
      .from("profiles")
      .select("id, role, account_status")
      .eq("id", targetUserId)
      .single();

    if (profErr || !profile) {
      return jsonResponse({ error: "Target user not found." }, 404);
    }

    const accountType =
      profile.role === "admin" && profile.account_status === "active"
        ? "admin"
        : profile.role === "admin_applicant"
        ? "admin_applicant"
        : "student";

    await admin.auth.admin.updateUserById(targetUserId, {
      app_metadata: { account_type: accountType },
    });

    let sessionsRevoked = false;
    if (
      profile.account_status === "suspended" ||
      profile.account_status === "disabled" ||
      profile.account_status === "rejected"
    ) {
      const { error: signOutErr } = await admin.auth.admin.signOut(targetUserId, "global");
      sessionsRevoked = !signOutErr;
    }

    return jsonResponse({
      ok: true,
      target_user_id: targetUserId,
      account_type: accountType,
      sessions_revoked: sessionsRevoked,
    });
  } catch (err) {
    console.error("admin-decision-sync error:", err instanceof Error ? err.message : "unknown");
    return jsonResponse({ error: "Unable to sync administrator state." }, 500);
  }
});
