import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { corsHeaders, createAdminClient, jsonResponse } from "../_shared/common.ts";
import { encryptEnvelope, sha256Hex } from "../_shared/proctoring-crypto.ts";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed." }, 405);
  }

  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("Bearer ")) {
      return jsonResponse({ error: "Missing authorization token." }, 401);
    }
    const token = authHeader.slice(7).trim();
    const admin = createAdminClient();
    const { data: userData, error: userErr } = await admin.auth.getUser(token);
    if (userErr || !userData.user) {
      return jsonResponse({ error: "Invalid or expired student session." }, 401);
    }
    const uid = userData.user.id;

    const form = await req.formData();
    const file = form.get("file");
    const sessionId = String(form.get("voting_session_id") ?? "").trim();
    const segmentIndex = Number(form.get("segment_index") ?? -1);
    const durationMs = Math.max(0, Math.round(Number(form.get("duration_ms") ?? 0)));
    const clientSha = String(form.get("sha256_checksum") ?? "").trim().toLowerCase();
    const includesAudio = String(form.get("includes_audio") ?? "false") === "true";

    if (!(file instanceof File) || !sessionId || !Number.isInteger(segmentIndex) || segmentIndex < 0) {
      return jsonResponse({ error: "Missing recording segment file, voting_session_id, or segment_index." }, 400);
    }

    const mimeType = file.type === "video/mp4" ? "video/mp4" : "video/webm";
    const rawBytes = new Uint8Array(await file.arrayBuffer());
    if (rawBytes.byteLength === 0 || rawBytes.byteLength > 52428800) {
      return jsonResponse({ error: "Segment size must be between 1 byte and 50 MB." }, 400);
    }

    const { data: sess, error: sessErr } = await admin
      .from("voting_sessions")
      .select("id, election_id, student_user_id, status, recording_consent_granted, audio_recording_consent_granted")
      .eq("id", sessionId)
      .eq("student_user_id", uid)
      .maybeSingle();

    if (sessErr || !sess) {
      return jsonResponse({ error: "Voting session not found." }, 404);
    }
    if (!["active", "paused"].includes(sess.status)) {
      return jsonResponse({ error: "Recording upload only permitted during active voting sessions." }, 403);
    }

    const { data: pol } = await admin
      .from("election_proctoring_policies")
      .select("proctoring_enabled, video_recording_enabled, audio_recording_enabled, recording_retention_days")
      .eq("election_id", sess.election_id)
      .maybeSingle();

    if (!pol?.proctoring_enabled || (!pol.video_recording_enabled && !pol.audio_recording_enabled)) {
      return jsonResponse({ error: "Recording is not enabled in this election's proctoring policy." }, 403);
    }
    if (pol.video_recording_enabled && !sess.recording_consent_granted) {
      return jsonResponse({ error: "Video recording consent has not been granted." }, 403);
    }
    if (includesAudio && pol.audio_recording_enabled && !sess.audio_recording_consent_granted) {
      return jsonResponse({ error: "Audio recording consent has not been granted." }, 403);
    }

    const computedSha = await sha256Hex(rawBytes);
    if (clientSha && /^[0-9a-f]{64}$/.test(clientSha) && clientSha !== computedSha) {
      return jsonResponse({ error: "SHA-256 checksum verification failed during upload." }, 400);
    }

    const encrypted = await encryptEnvelope(rawBytes);
    const storagePath = `${sess.election_id}/${sess.id}/seg_${String(segmentIndex).padStart(4, "0")}.enc`;

    const { error: upErr } = await admin.storage
      .from("proctoring-recordings")
      .upload(storagePath, encrypted, {
        contentType: "application/octet-stream",
        upsert: true,
      });

    if (upErr) {
      return jsonResponse({ error: upErr.message || "Failed to store encrypted segment." }, 500);
    }

    const retDays = Math.min(30, Math.max(1, Number(pol.recording_retention_days ?? 7)));
    const retentionExpiresAt = new Date(Date.now() + retDays * 86400 * 1000).toISOString();

    const { data: inserted, error: insErr } = await admin
      .from("proctoring_recording_segments")
      .upsert(
        {
          election_id: sess.election_id,
          voting_session_id: sess.id,
          student_user_id: uid,
          segment_index: segmentIndex,
          storage_path: storagePath,
          mime_type: mimeType,
          byte_size: rawBytes.byteLength,
          duration_ms: durationMs,
          sha256_checksum: computedSha,
          includes_audio: includesAudio,
          encryption_mode: "AES_256_GCM_SERVER_KEY",
          retention_expires_at: retentionExpiresAt,
        },
        { onConflict: "voting_session_id,segment_index" },
      )
      .select("id, segment_index, sha256_checksum, byte_size, encryption_mode, retention_expires_at")
      .single();

    if (insErr) {
      return jsonResponse({ error: insErr.message || "Failed to record segment metadata." }, 500);
    }

    await admin
      .from("voting_sessions")
      .update({ recording_status: "RECORDING", last_seen_at: new Date().toISOString() })
      .eq("id", sess.id)
      .in("status", ["active", "paused"]);

    return jsonResponse({
      uploaded: true,
      segment: inserted,
    });
  } catch (err) {
    console.error("proctoring-recording-upload error:", err instanceof Error ? err.message : "unknown");
    return jsonResponse({ error: "Unable to process encrypted recording upload." }, 500);
  }
});
