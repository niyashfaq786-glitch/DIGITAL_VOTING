/**
 * Digital Vote Central Data Access Layer (API)
 * UI modules must call dvApi rather than querying Supabase directly.
 */
(function (global) {
  "use strict";

  function client() {
    if (!global.dvSupabase) throw new Error("Supabase client is not initialized.");
    return global.dvSupabase;
  }

  function mapPublicElectionRow(e) {
    const positions = e.positions || [];
    const cands = e.candidates || [];
    return {
      id: e.id,
      title: e.title,
      description: e.description || "",
      type: e.election_type,
      status: e.status,
      startDate: e.voting_starts_at || "TBD",
      endDate: e.voting_ends_at || "TBD",
      nomStart: e.nomination_starts_at || "",
      nomEnd: e.nomination_ends_at || "",
      candidateListPublished: !!e.candidate_list_published,
      resultsPublishedAt: e.results_published_at,
      positions,
      posList: positions.map((p) => p.title),
      candidatesList: cands,
      candidates: cands.length,
      votes: 0,
      eligible: 0,
      progress: 0,
    };
  }

  async function fetchPublicBootstrapBundle() {
    const { data, error } = await client().rpc("get_public_bootstrap_bundle");
    if (error) throw error;
    const raw = data || {};
    return {
      stats: raw.stats || { active_elections: 0, registered_students: 0, published_candidates: 0, votes_cast: 0 },
      settings: raw.settings || {},
      elections: (raw.elections || []).map(mapPublicElectionRow),
    };
  }

  async function fetchPublicLandingStats() {
    const { data, error } = await client().rpc("get_public_landing_stats");
    if (error) throw error;
    return (
      data || {
        active_elections: 0,
        registered_students: 0,
        published_candidates: 0,
        votes_cast: 0,
      }
    );
  }

  async function fetchPublicSettings() {
    const { data, error } = await client()
      .from("system_settings")
      .select("key, value")
      .eq("is_public", true);
    if (error) throw error;
    const map = {};
    for (const row of data || []) {
      map[row.key] = row.value || {};
    }
    return map;
  }

  async function fetchPublicElections() {
    const sb = client();
    const [{ data: electionsRows, error: eErr }, { data: posRows, error: pErr }, { data: candRows, error: cErr }] =
      await Promise.all([
        sb
          .from("elections")
          .select(
            "id, title, description, election_type, status, voting_starts_at, voting_ends_at, nomination_starts_at, nomination_ends_at, candidate_list_published, results_published_at, created_at",
          )
          .neq("election_type", "NominationDrive")
          .order("created_at", { ascending: false }),
        sb.from("positions").select("id, election_id, title, display_order").order("display_order", { ascending: true }),
        sb
          .from("candidates")
          .select("id, election_id, position_id, display_name, department, academic_year, manifesto, photo_path, is_published")
          .eq("is_published", true),
      ]);

    if (eErr) throw eErr;
    if (pErr) throw pErr;
    if (cErr) throw cErr;

    const posByElec = new Map();
    for (const p of posRows || []) {
      if (!posByElec.has(p.election_id)) posByElec.set(p.election_id, []);
      posByElec.get(p.election_id).push(p);
    }

    const candsByElec = new Map();
    for (const c of candRows || []) {
      if (!candsByElec.has(c.election_id)) candsByElec.set(c.election_id, []);
      candsByElec.get(c.election_id).push(c);
    }

    return (electionsRows || []).map((e) => {
      const positions = posByElec.get(e.id) || [];
      const cands = candsByElec.get(e.id) || [];
      return {
        id: e.id,
        title: e.title,
        description: e.description || "",
        type: e.election_type,
        status: e.status,
        startDate: e.voting_starts_at || "TBD",
        endDate: e.voting_ends_at || "TBD",
        nomStart: e.nomination_starts_at || "",
        nomEnd: e.nomination_ends_at || "",
        candidateListPublished: !!e.candidate_list_published,
        resultsPublishedAt: e.results_published_at,
        positions,
        posList: positions.map((p) => p.title),
        candidatesList: cands,
        candidates: cands.length,
        votes: 0,
        eligible: 0,
        progress: 0,
      };
    });
  }

  async function fetchPublishedElectionsWithResults() {
    const sb = client();
    const { data: pubElections, error: eErr } = await sb
      .from("elections")
      .select("id, title, description, election_type, status, voting_starts_at, voting_ends_at, results_published_at")
      .eq("status", "published")
      .order("results_published_at", { ascending: false });

    if (eErr) throw eErr;
    const list = pubElections || [];
    const resultsByElection = [];

    for (const elec of list) {
      const { data: rows, error: rErr } = await sb.rpc("get_live_results", { p_election_id: elec.id });
      if (rErr) throw rErr;
      resultsByElection.push({ election: elec, rows: rows || [] });
    }
    return resultsByElection;
  }

  /* ===== STUDENT PORTAL & NOMINATIONS ===== */

  function isStudentEligible(student, eligRow) {
    if (!student || !eligRow) return true;
    const deps = eligRow.departments || [];
    const progs = eligRow.programmes || [];
    const years = eligRow.academic_years || [];
    const sems = eligRow.semesters || [];

    if (deps.length && !deps.includes(student.department)) return false;
    if (progs.length && (!student.programme || !progs.includes(student.programme))) return false;
    if (years.length && !years.includes(student.academic_year)) return false;
    if (sems.length && (!student.semester || !sems.includes(student.semester))) return false;
    return true;
  }

  async function studentLogin(studentId, password) {
    return global.dvInvokeEdge("student-login", {
      student_id: studentId,
      password,
    });
  }

  async function resendStudentVerification(studentId, password, redirectTo) {
    return global.dvInvokeEdge("resend-student-verification", {
      student_id: studentId,
      password,
      redirect_to: redirectTo,
    });
  }

  async function fetchStudentPortalData() {
    const { data: bundle, error } = await client().rpc("get_student_portal_bundle");
    if (error) throw error;
    if (!bundle) throw new Error("Could not load student portal.");

    const settings = bundle.settings || {};
    const catalog = settings.academic_catalog || {};

    const allPools = (bundle.elections || []).map((e) => {
      const positions = e.positions || [];
      const cands = e.candidates || [];
      return {
        id: e.id,
        title: e.title,
        description: e.description || "",
        type: e.election_type,
        status: e.status,
        startDate: e.voting_starts_at || "TBD",
        endDate: e.voting_ends_at || "TBD",
        nomStart: e.nomination_starts_at || "",
        nomEnd: e.nomination_ends_at || "",
        candidateListPublished: !!e.candidate_list_published,
        resultsPublishedAt: e.results_published_at,
        positions,
        posList: positions.map((p) => p.title),
        candidatesList: cands,
        candidates: cands.length,
        isEligible: e.is_eligible !== false,
        votes: 0,
        eligible: 0,
        progress: 0,
      };
    });

    const myNominations = (bundle.nominations || []).map((n) => ({
      ...n,
      electionTitle: n.election_title || "—",
      positionTitle: n.position_title || "—",
    }));

    return {
      profile: bundle.profile,
      student: bundle.student,
      allPools,
      anytimeLifecycle: catalog.anytime_lifecycle !== false,
      elections: allPools.filter((e) => e.type !== "NominationDrive" && e.isEligible),
      drives: allPools.filter((e) => e.type === "NominationDrive" && e.isEligible),
      votedElectionIds: (bundle.voted_rows || []).filter((v) => v.has_voted).map((v) => v.election_id),
      myNominations,
    };
  }

  async function compressAvatarFile(file) {
    if (!file || typeof document === "undefined") return { blob: file, ext: "jpg", contentType: file?.type || "image/jpeg", previewUrl: null };
    try {
      const bitmapUrl = URL.createObjectURL(file);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error("Could not decode image."));
          el.src = bitmapUrl;
        });
        const maxDim = 512;
        const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || maxDim, img.naturalHeight || maxDim));
        const w = Math.max(1, Math.round((img.naturalWidth || maxDim) * scale));
        const h = Math.max(1, Math.round((img.naturalHeight || maxDim) * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return { blob: file, ext: "jpg", contentType: file.type || "image/jpeg", previewUrl: null };
        ctx.drawImage(img, 0, 0, w, h);
        const previewUrl = canvas.toDataURL("image/jpeg", 0.85);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
        if (!blob) return { blob: file, ext: "jpg", contentType: file.type || "image/jpeg", previewUrl };
        return { blob, ext: "jpg", contentType: "image/jpeg", previewUrl };
      } finally {
        URL.revokeObjectURL(bitmapUrl);
      }
    } catch {
      const rawExt = String(file.name || "avatar.png").split(".").pop()?.toLowerCase() || "png";
      const safeExt = ["jpg", "jpeg", "png", "webp", "gif"].includes(rawExt) ? rawExt : "png";
      return { blob: file, ext: safeExt, contentType: file.type || "image/png", previewUrl: null };
    }
  }

  async function uploadOwnAvatar(file) {
    const sb = client();
    const { data: sessData } = await sb.auth.getSession();
    const uid = sessData?.session?.user?.id;
    if (!uid) throw new Error("Not signed in.");

    const prepared = await compressAvatarFile(file);
    const path = `${uid}/${Date.now()}_avatar.${prepared.ext}`;

    const { error: upErr } = await sb.storage.from("avatars").upload(path, prepared.blob, {
      contentType: prepared.contentType,
      upsert: true,
    });
    if (upErr) throw upErr;

    const { error: rpcErr } = await sb.rpc("update_own_avatar", { p_avatar_path: path });
    if (rpcErr) {
      const { error: profErr } = await sb.from("profiles").update({ avatar_url: path }).eq("id", uid);
      if (profErr) throw profErr;
    }

    const { data: signed } = await sb.storage.from("avatars").createSignedUrl(path, 3600);
    return { path, signedUrl: signed?.signedUrl || prepared.previewUrl || null };
  }

  async function getSignedAvatarUrl(path) {
    if (!path) return null;
    if (/^https?:\/\//i.test(path) || /^data:image\//i.test(path)) return path;
    const { data } = await client().storage.from("avatars").createSignedUrl(path, 3600);
    return data?.signedUrl || null;
  }

  async function submitStudentNominationWithDocs({ electionId, positionId, manifesto, files }) {
    const sb = client();
    const { data: sessData } = await sb.auth.getSession();
    const uid = sessData?.session?.user?.id;
    if (!uid) throw new Error("Sign in as a verified student first.");

    const uploadedDocs = [];
    for (const file of files || []) {
      const safeName = String(file.name || "document").replace(/[^a-zA-Z0-9._-]/g, "_");
      const storagePath = `${electionId}/${uid}/${crypto.randomUUID()}_${safeName}`;
      const { error: upErr } = await sb.storage.from("nomination-docs").upload(storagePath, file, {
        contentType: file.type,
        upsert: false,
      });
      if (upErr) throw upErr;
      uploadedDocs.push({
        storage_path: storagePath,
        file_name: file.name,
        mime_type: file.type,
        byte_size: file.size,
      });
    }

    const { data, error } = await sb.rpc("submit_nomination", {
      p_election_id: Number(electionId),
      p_position_id: Number(positionId),
      p_manifesto: manifesto,
      p_docs: uploadedDocs,
    });
    if (error) throw error;
    return data;
  }

  /* ===== ADMIN NOMINATIONS ===== */

  async function fetchAdminNominationsData() {
    const { data, error } = await client().rpc("get_admin_nominations_bundle");
    if (error) throw error;
    const pools = (data?.pools || []).map((e) => ({
      ...e,
      posList: (e.positions || []).map((p) => p.title),
    }));
    return {
      pools,
      nominations: data?.nominations || [],
    };
  }

  async function configureNominationDrive({ electionId, title, nomStart, nomEnd, positions }) {
    const { data, error } = await client().rpc("configure_nomination_drive", {
      p_election_id: electionId ? Number(electionId) : null,
      p_title: title || null,
      p_nomination_starts_at: nomStart ? new Date(nomStart).toISOString() : null,
      p_nomination_ends_at: nomEnd ? new Date(nomEnd).toISOString() : null,
      p_positions: positions,
    });
    if (error) throw error;
    return data;
  }

  async function reviewNomination(nominationId, decision, reason) {
    const { data, error } = await client().rpc("review_nomination", {
      p_nomination_id: Number(nominationId),
      p_decision: decision,
      p_reason: reason || null,
    });
    if (error) throw error;
    return data;
  }

  async function publishCandidateList(electionId) {
    const { data, error } = await client().rpc("publish_candidate_list", {
      p_election_id: Number(electionId),
    });
    if (error) throw error;
    return data;
  }

  async function getSignedNominationDocUrl(storagePath) {
    const { data, error } = await client().storage.from("nomination-docs").createSignedUrl(storagePath, 300);
    if (error) throw error;
    return data?.signedUrl || null;
  }

  /* ===== ADMIN ELECTION MANAGEMENT ===== */

  async function fetchAdminElections() {
    const { data, error } = await client().rpc("get_admin_elections_bundle");
    if (error) throw error;
    return (data || []).map((e) => ({
      ...e,
      posList: (e.positions || []).map((p) => p.title),
      candidates: Number(e.candidates || 0),
      votes: Number(e.votes || 0),
      eligible: 0,
      progress: 0,
    }));
  }

  async function createElectionWithPositions({
    title,
    description,
    electionType,
    votingStartsAt,
    votingEndsAt,
    nominationStartsAt,
    nominationEndsAt,
    positions,
    departments,
    academicYears,
  }) {
    const { data, error } = await client().rpc("create_election_with_positions", {
      p_title: title,
      p_description: description || "",
      p_election_type: electionType || "General",
      p_voting_starts_at: votingStartsAt ? new Date(votingStartsAt).toISOString() : null,
      p_voting_ends_at: votingEndsAt ? new Date(votingEndsAt).toISOString() : null,
      p_nomination_starts_at: nominationStartsAt ? new Date(nominationStartsAt).toISOString() : null,
      p_nomination_ends_at: nominationEndsAt ? new Date(nominationEndsAt).toISOString() : null,
      p_positions: positions || [],
      p_departments: departments || [],
      p_academic_years: academicYears || [],
    });
    if (error) throw error;
    return data;
  }

  async function activateElection(electionId) {
    const { data, error } = await client().rpc("activate_election", { p_election_id: Number(electionId) });
    if (error) throw error;
    return data;
  }

  async function closeElection(electionId) {
    const { data, error } = await client().rpc("close_election", { p_election_id: Number(electionId) });
    if (error) throw error;
    return data;
  }

  async function reopenElection(electionId, reason) {
    const { data, error } = await client().rpc("reopen_election", {
      p_election_id: Number(electionId),
      p_reason: reason,
    });
    if (error) throw error;
    return data;
  }

  async function adminDeleteElection(electionId, reason) {
    const { data, error } = await client().rpc("admin_delete_election", {
      p_election_id: Number(electionId),
      p_reason: reason || null,
    });
    if (error) throw error;
    return data;
  }

  async function deleteUpcomingElection(electionId) {
    return await adminDeleteElection(electionId, "Admin deleted election");
  }

  async function adminDeleteStudent(studentUserId, reason) {
    return await global.dvInvokeEdge("admin-delete-student", {
      student_user_id: studentUserId,
      reason: reason || "Admin deleted student account",
    });
  }

  async function adminDeleteStudents(studentUserIds, reason) {
    return await global.dvInvokeEdge("admin-delete-student", {
      student_user_ids: Array.isArray(studentUserIds) ? studentUserIds : [],
      reason: reason || "Bulk deleted by administrator",
    });
  }

  /* ===== SECURE VOTING & VOTING-ONLY PROCTORING ===== */

  async function getElectionProctoringPolicy(electionId) {
    const { data, error } = await client().rpc("get_election_proctoring_policy", {
      p_election_id: Number(electionId),
    });
    if (error) throw error;
    return data;
  }

  async function upsertElectionProctoringPolicy(electionId, policy) {
    const { data, error } = await client().rpc("upsert_election_proctoring_policy", {
      p_election_id: Number(electionId),
      p_policy: policy && typeof policy === "object" ? policy : {},
    });
    if (error) throw error;
    return data;
  }

  async function updateProctoringSessionConsent(sessionId, payload) {
    const { data, error } = await client().rpc("update_proctoring_session_consent", {
      p_session_id: sessionId,
      p_payload: payload && typeof payload === "object" ? payload : {},
    });
    if (error) throw error;
    return data;
  }

  async function startVoting(electionId) {
    const { data, error } = await client().rpc("start_voting", { p_election_id: Number(electionId) });
    if (error) throw error;
    return data;
  }

  async function submitBallot({ sessionId, idempotencyKey, choices }) {
    const { data, error } = await client().rpc("submit_ballot", {
      p_session_id: sessionId,
      p_idempotency_key: idempotencyKey,
      p_choices: choices,
    });
    if (error) throw error;
    return data;
  }

  async function cancelVoting(sessionId, reason) {
    const { data, error } = await client().rpc("cancel_voting", {
      p_session_id: sessionId,
      p_reason: reason || null,
    });
    if (error) throw error;
    return data;
  }

  async function logProctoringEvent(sessionId, eventType, severity, metadata) {
    const { data, error } = await client().rpc("log_proctoring_event", {
      p_session_id: sessionId,
      p_event_type: eventType,
      p_severity: Number(severity || 1),
      p_metadata: metadata && typeof metadata === "object" ? metadata : {},
    });
    if (error) throw error;
    return data;
  }

  async function revalidateVotingSession(sessionId) {
    const { data, error } = await client().rpc("revalidate_voting_session", {
      p_session_id: sessionId,
    });
    if (error) throw error;
    return data;
  }

  async function proctoringHeartbeat(sessionId, telemetry) {
    const { data, error } = await client().rpc("proctoring_heartbeat", {
      p_session_id: sessionId,
      p_telemetry: telemetry && typeof telemetry === "object" ? telemetry : {},
    });
    if (error) throw error;
    return data;
  }

  async function uploadProctoringRecordingSegment({ sessionId, segmentIndex, blob, durationMs, sha256Checksum, includesAudio }) {
    const fd = new FormData();
    fd.append("voting_session_id", String(sessionId));
    fd.append("segment_index", String(segmentIndex));
    fd.append("duration_ms", String(Math.max(0, Math.round(durationMs || 0))));
    if (sha256Checksum) fd.append("sha256_checksum", sha256Checksum);
    fd.append("includes_audio", includesAudio ? "true" : "false");
    fd.append("file", blob, `segment_${segmentIndex}.webm`);
    return await global.dvInvokeEdgeRaw("proctoring-recording-upload", { formData: fd });
  }

  async function fetchAdminProctoringSessionDetail(sessionId) {
    const { data, error } = await client().rpc("get_admin_proctoring_session_detail", {
      p_session_id: sessionId,
    });
    if (error) throw error;
    return data;
  }

  async function fetchDecryptedRecordingBlobUrl(segmentId) {
    const res = await global.dvInvokeEdgeRaw("proctoring-recording-playback", {
      body: { action: "playback", segment_id: segmentId },
      expectBlob: true,
    });
    return {
      url: URL.createObjectURL(res.blob),
      integrityVerified: res.integrityVerified,
      sha256: res.sha256,
      encryptionMode: res.encryptionMode,
    };
  }

  async function cleanupExpiredProctoring(staleMinutes) {
    return await global.dvInvokeEdge("proctoring-recording-playback", {
      action: "cleanup_expired",
      stale_minutes: Number(staleMinutes || 30),
    });
  }

  /* ===== ADMIN PHASE 9 OPERATIONS ===== */

  async function fetchAdminDashboardData() {
    const { data, error } = await client().rpc("get_admin_dashboard_bundle");
    if (error) throw error;
    return {
      totalStudents: Number(data?.totalStudents || 0),
      verifiedStudents: Number(data?.verifiedStudents || 0),
      pendingStudents: Number(data?.pendingStudents || 0),
      activeOrUpcomingElections: Number(data?.activeOrUpcomingElections || 0),
      nominationsCount: Number(data?.nominationsCount || 0),
      totalVotesCast: Number(data?.totalVotesCast || 0),
      activeSessions: Number(data?.activeSessions || 0),
      suspendedSessions: Number(data?.suspendedSessions || 0),
      openAlerts: Number(data?.openAlerts || 0),
    };
  }

  async function fetchAdminStudentsData() {
    const { data, error } = await client().rpc("get_admin_students_bundle");
    if (error) throw error;
    const students = (data?.students || []).map((s) => ({
      ...s,
      votedCount: Number(s.votedCount || 0),
      hasVotedAny: Number(s.votedCount || 0) > 0,
    }));
    return {
      students,
      catalog: data?.catalog || {},
      collegeIdentity: data?.collegeIdentity || {},
    };
  }

  async function adminResendStudentVerification(studentUserId, redirectTo) {
    return global.dvInvokeEdge("resend-student-verification", {
      student_user_id: studentUserId,
      ...(redirectTo ? { redirect_to: redirectTo } : {}),
    });
  }

  async function adminSetStudentStatus(studentUserId, action, reason) {
    const { data, error } = await client().rpc("admin_set_student_status", {
      p_student_user_id: studentUserId,
      p_new_status: action, // 'enable' | 'disable'
      p_reason: reason,
    });
    if (error) throw error;
    return data;
  }

  async function adminUpdateStudentIdentity({
    studentUserId,
    fullName,
    department,
    programme,
    academicYear,
    semester,
    reason,
  }) {
    const { data, error } = await client().rpc("admin_update_student_identity", {
      p_student_user_id: studentUserId,
      p_full_name: fullName,
      p_department: department,
      p_programme: programme || "",
      p_academic_year: academicYear,
      p_semester: semester || "",
      p_reason: reason,
    });
    if (error) throw error;
    return data;
  }

  async function adminResetStudentPassword(studentUserId, reason, newPassword) {
    return global.dvInvokeEdge("admin-student-reset-password", {
      student_user_id: studentUserId,
      reason,
      ...(newPassword ? { new_password: newPassword } : {}),
    });
  }

  async function adminProvisionStudents(rows, redirectTo) {
    return global.dvInvokeEdge("provision-students", {
      rows,
      ...(redirectTo ? { redirect_to: redirectTo } : {}),
    });
  }

  async function adminRevokeUserSessions(targetUserId, reason) {
    return global.dvInvokeEdge("revoke-user-sessions", {
      target_user_id: targetUserId,
      reason,
    });
  }

  async function fetchAdminMonitorData() {
    const { data, error } = await client().rpc("get_admin_monitor_bundle");
    if (error) throw error;
    const nowMs = Date.now();
    const sessions = (data?.sessions || []).map((s) => ({
      ...s,
      isLive:
        ["active", "paused", "suspended", "SUSPENDED_PENDING_REVIEW", "ACCESS_SUSPENDED"].includes(s.status) &&
        new Date(s.expiresAt).getTime() > nowMs,
    }));

    return {
      activeCount: sessions.filter((s) => s.status === "active" && new Date(s.expiresAt).getTime() > nowMs).length,
      suspendedCount: sessions.filter((s) => ["suspended", "SUSPENDED_PENDING_REVIEW", "ACCESS_SUSPENDED"].includes(s.status)).length,
      totalVotesCast: Number(data?.totalVotesCast || 0),
      sessions,
    };
  }

  async function adminResetVoterSession(electionId, studentUserId, reason) {
    const { data, error } = await client().rpc("admin_reset_voter", {
      p_election_id: Number(electionId),
      p_student_user_id: studentUserId,
      p_reason: reason,
    });
    if (error) throw error;
    return data;
  }

  async function fetchAdminProctoringData() {
    const { data, error } = await client().rpc("get_admin_proctoring_bundle");
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  }

  async function reviewProctoringEvent(eventId, action, note) {
    const { data, error } = await client().rpc("review_proctoring_event", {
      p_event_id: Number(eventId),
      p_action: action, // 'reactivate' | 'false_positive' | 'confirm_violation'
      p_note: note,
    });
    if (error) throw error;
    return data;
  }

  async function fetchAdminResultsData(selectedElectionId) {
    const sb = client();
    const [{ data: electionsRows, error: eErr }, { data: secRow }, { data: adminRows }] = await Promise.all([
      sb
        .from("elections")
        .select("id, title, status, election_type, results_published_at, created_at")
        .in("status", ["closed", "published"])
        .order("created_at", { ascending: false }),
      sb.from("system_settings").select("value").eq("key", "security_policies").maybeSingle(),
      sb.from("profiles").select("id, full_name, staff_id").eq("role", "admin").eq("account_status", "active"),
    ]);

    if (eErr) throw eErr;

    const list = electionsRows || [];
    const target =
      (selectedElectionId ? list.find((e) => Number(e.id) === Number(selectedElectionId)) : null) || list[0] || null;

    let tallyRows = [];
    let stats = null;
    if (target) {
      const [{ data: liveRows, error: lErr }, { data: st }] = await Promise.all([
        sb.rpc("get_live_results", { p_election_id: target.id }),
        sb.rpc("get_election_statistics", { p_election_id: target.id }),
      ]);
      if (lErr) throw lErr;
      tallyRows = Array.isArray(liveRows) ? liveRows : [];
      stats = st || null;
    }

    return {
      elections: list,
      selectedElection: target,
      rows: tallyRows,
      stats,
      requireTwoPersonPublish: !!secRow?.value?.require_two_person_publish,
      activeAdmins: adminRows || [],
    };
  }

  async function publishElectionResults(electionId, secondApproverId) {
    const { data, error } = await client().rpc("publish_results", {
      p_election_id: Number(electionId),
      p_second_approver_id: secondApproverId || null,
    });
    if (error) throw error;
    return data;
  }

  async function fetchAdminAuditLogs() {
    const sb = client();
    const [{ data: logRows, error: lErr }, { data: profRows }] = await Promise.all([
      sb
        .from("audit_logs")
        .select("id, actor_user_id, actor_role, action, module, target_type, target_id, reason, outcome, metadata, created_at")
        .order("created_at", { ascending: false })
        .limit(300),
      sb.from("profiles").select("id, full_name, role"),
    ]);

    if (lErr) throw lErr;
    const profMap = new Map((profRows || []).map((p) => [p.id, p]));
    return (logRows || []).map((row) => {
      const actor = row.actor_user_id ? profMap.get(row.actor_user_id) : null;
      return {
        ...row,
        actorName: actor?.full_name || (row.actor_role ? row.actor_role.toUpperCase() : "System"),
      };
    });
  }

  async function fetchAdminSettingsAndProfile() {
    const sb = client();
    const { data: sessData } = await sb.auth.getSession();
    const user = sessData?.session?.user || null;
    if (!user) throw new Error("Not signed in.");

    const [{ data: profile, error: pErr }, { data: settingsRows, error: sErr }] = await Promise.all([
      sb
        .from("profiles")
        .select("id, full_name, role, account_status, avatar_url, department, staff_id, phone, updated_at")
        .eq("id", user.id)
        .single(),
      sb.from("system_settings").select("key, value, description, is_public, updated_at"),
    ]);

    if (pErr) throw pErr;
    if (sErr) throw sErr;

    const settings = {};
    for (const r of settingsRows || []) {
      settings[r.key] = r.value || {};
    }

    return {
      user,
      profile,
      settings,
    };
  }

  async function updateOwnAdminProfile({ fullName, phone, department }) {
    const sb = client();
    const { data: sessData } = await sb.auth.getSession();
    const uid = sessData?.session?.user?.id;
    if (!uid) throw new Error("Not signed in.");

    const { data, error } = await sb
      .from("profiles")
      .update({
        full_name: fullName,
        phone: phone || null,
        department: department || null,
      })
      .eq("id", uid)
      .select("id, full_name, phone, department, avatar_url")
      .single();
    if (error) throw error;
    return data;
  }

  async function updateOwnPassword(newPassword) {
    const { error } = await client().auth.updateUser({ password: newPassword });
    if (error) throw error;
    return true;
  }

  async function saveSystemSetting(key, value) {
    const sb = client();
    const { data: sessData } = await sb.auth.getSession();
    const uid = sessData?.session?.user?.id;
    if (!uid) throw new Error("Not signed in.");

    const { data, error } = await sb
      .from("system_settings")
      .update({ value, updated_by: uid })
      .eq("key", key)
      .select("key, value")
      .single();
    if (error) throw error;
    return data;
  }

  global.dvApi = {
    fetchPublicBootstrapBundle,
    fetchPublicLandingStats,
    fetchPublicSettings,
    fetchPublicElections,
    fetchPublishedElectionsWithResults,
    studentLogin,
    resendStudentVerification,
    fetchStudentPortalData,
    uploadOwnAvatar,
    getSignedAvatarUrl,
    submitStudentNominationWithDocs,
    fetchAdminNominationsData,
    configureNominationDrive,
    reviewNomination,
    publishCandidateList,
    getSignedNominationDocUrl,
    fetchAdminElections,
    createElectionWithPositions,
    activateElection,
    closeElection,
    reopenElection,
    adminDeleteElection,
    deleteUpcomingElection,
    adminDeleteStudent,
    adminDeleteStudents,
    getElectionProctoringPolicy,
    upsertElectionProctoringPolicy,
    updateProctoringSessionConsent,
    startVoting,
    submitBallot,
    cancelVoting,
    logProctoringEvent,
    revalidateVotingSession,
    proctoringHeartbeat,
    uploadProctoringRecordingSegment,
    fetchAdminProctoringSessionDetail,
    fetchDecryptedRecordingBlobUrl,
    cleanupExpiredProctoring,
    fetchAdminDashboardData,
    fetchAdminStudentsData,
    adminResendStudentVerification,
    adminSetStudentStatus,
    adminUpdateStudentIdentity,
    adminResetStudentPassword,
    adminProvisionStudents,
    adminRevokeUserSessions,
    fetchAdminMonitorData,
    adminResetVoterSession,
    fetchAdminProctoringData,
    reviewProctoringEvent,
    fetchAdminResultsData,
    publishElectionResults,
    fetchAdminAuditLogs,
    fetchAdminSettingsAndProfile,
    updateOwnAdminProfile,
    updateOwnPassword,
    saveSystemSetting,
  };
})(window);
