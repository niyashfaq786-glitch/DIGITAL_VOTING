import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { corsHeaders, createAdminClient, jsonResponse, requireActiveAdminMfa } from "../_shared/common.ts";
import { decryptEnvelope, sha256Hex } from "../_shared/proctoring-crypto.ts";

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
      action?: string;
      segment_id?: string;
      stale_minutes?: number;
    };
    const action = String(body.action ?? "playback").trim();

    if (action === "cleanup_expired") {
      const staleMins = Math.min(1440, Math.max(10, Number(body.stale_minutes ?? 30)));
      const { data: finalizedStale } = await admin.rpc("finalize_stale_proctoring_sessions", {
        p_stale_after_minutes: staleMins,
        p_limit: 200,
      });

      const { data: expiredRows, error: listErr } = await admin.rpc("list_expired_proctoring_segments", {
        p_limit: 200,
      });
      if (listErr) {
        return jsonResponse({ error: listErr.message || "Failed to list expired segments." }, 500);
      }

      const list = Array.isArray(expiredRows) ? expiredRows : [];
      let cleanedCount = 0;
      let errorCount = 0;

      if (list.length > 0) {
        const paths = list.map((r: { storage_path: string }) => r.storage_path);
        const { error: rmErr } = await admin.storage.from("proctoring-recordings").remove(paths);
        if (rmErr) {
          errorCount = list.length;
          for (const item of list) {
            await admin
              .from("proctoring_recording_segments")
              .update({
                cleanup_attempts: Number(item.cleanup_attempts || 0) + 1,
                last_cleanup_error: rmErr.message,
                last_cleanup_at: new Date().toISOString(),
              })
              .eq("id", item.id);
          }
        } else {
          cleanedCount = list.length;
          const ids = list.map((r: { id: string }) => r.id);
          await admin
            .from("proctoring_recording_segments")
            .update({
              deleted_at: new Date().toISOString(),
              last_cleanup_at: new Date().toISOString(),
              last_cleanup_error: null,
            })
            .in("id", ids);
        }
      }

      await admin.rpc("dv_service_audit_log", {
        p_actor_user_id: authRes.userId,
        p_actor_role: "admin",
        p_action: `Ran proctoring retention & stale cleanup (${cleanedCount} expired deleted, ${Number(finalizedStale ?? 0)} stale closed)`,
        p_module: "Security",
        p_target_type: "proctoring_retention",
        p_target_id: "cleanup_expired",
        p_reason: "Scheduled or admin-triggered retention enforcement",
        p_outcome: errorCount ? "partial" : "success",
      });

      return jsonResponse({
        cleaned_segments: cleanedCount,
        cleanup_errors: errorCount,
        finalized_stale_sessions: Number(finalizedStale ?? 0),
      });
    }

    const segmentId = String(body.segment_id ?? "").trim();
    if (!segmentId) {
      return jsonResponse({ error: "segment_id is required." }, 400);
    }

    const { data: seg, error: segErr } = await admin
      .from("proctoring_recording_segments")
      .select("id, election_id, voting_session_id, segment_index, storage_path, mime_type, sha256_checksum, deleted_at, encryption_mode")
      .eq("id", segmentId)
      .maybeSingle();

    if (segErr || !seg) {
      return jsonResponse({ error: "Recording segment not found." }, 404);
    }
    if (seg.deleted_at) {
      return jsonResponse({ error: "Recording segment expired and has already been purged by retention policy." }, 410);
    }

    const { data: blobData, error: dlErr } = await admin.storage
      .from("proctoring-recordings")
      .download(seg.storage_path);

    if (dlErr || !blobData) {
      return jsonResponse({ error: dlErr?.message || "Encrypted recording file unavailable in private storage." }, 404);
    }

    const encBytes = new Uint8Array(await blobData.arrayBuffer());
    const plainBytes = await decryptEnvelope(encBytes);
    const verifiedSha = await sha256Hex(plainBytes);

    if (verifiedSha !== seg.sha256_checksum) {
      await admin.rpc("dv_service_audit_log", {
        p_actor_user_id: authRes.userId,
        p_actor_role: "admin",
        p_action: `Recording integrity checksum mismatch on segment #${seg.segment_index}`,
        p_module: "Security",
        p_target_type: "proctoring_recording",
        p_target_id: seg.id,
        p_reason: `Expected ${seg.sha256_checksum}, got ${verifiedSha}`,
        p_outcome: "error",
      });
      return jsonResponse({ error: "SHA-256 integrity verification failed for this segment." }, 500);
    }

    await admin.rpc("dv_service_audit_log", {
      p_actor_user_id: authRes.userId,
      p_actor_role: "admin",
      p_action: `Accessed decrypted proctoring segment #${seg.segment_index}`,
      p_module: "Security",
      p_target_type: "proctoring_recording",
      p_target_id: seg.id,
      p_reason: `Verified SHA-256 (${verifiedSha.slice(0, 12)}...) & ${seg.encryption_mode}`,
      p_outcome: "success",
      p_metadata: { election_id: seg.election_id, voting_session_id: seg.voting_session_id },
    });

    return new Response(plainBytes, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": seg.mime_type || "video/webm",
        "Cache-Control": "no-store",
        "X-Integrity-Verified": "true",
        "X-SHA256-Checksum": verifiedSha,
        "X-Encryption-Mode": seg.encryption_mode || "AES_256_GCM_SERVER_KEY",
        "Access-Control-Expose-Headers": "X-Integrity-Verified, X-SHA256-Checksum, X-Encryption-Mode",
      },
    });
  } catch (err) {
    console.error("proctoring-recording-playback error:", err instanceof Error ? err.message : "unknown");
    return jsonResponse({ error: "Unable to play decrypted recording segment." }, 500);
  }
});
