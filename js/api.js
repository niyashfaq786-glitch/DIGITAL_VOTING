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
    const sb = client();
    const { data: sessData } = await sb.auth.getSession();
    const uid = sessData?.session?.user?.id;
    if (!uid) throw new Error("Not signed in.");

    const [
      { data: profile, error: profErr },
      { data: student, error: stuErr },
      { data: electionsRows, error: eErr },
      { data: posRows, error: pErr },
      { data: eligRows, error: elErr },
      { data: candRows, error: cErr },
      { data: votedRows, error: vErr },
      { data: nomRows, error: nErr },
    ] = await Promise.all([
      sb.from("profiles").select("id, full_name, role, account_status, avatar_url, department").eq("id", uid).single(),
      sb
        .from("students")
        .select("user_id, student_id, registered_email, department, programme, academic_year, semester, batch, email_verified_at")
        .eq("user_id", uid)
        .single(),
      sb
        .from("elections")
        .select(
          "id, title, description, election_type, status, voting_starts_at, voting_ends_at, nomination_starts_at, nomination_ends_at, candidate_list_published, results_published_at, created_at",
        )
        .order("created_at", { ascending: false }),
      sb.from("positions").select("id, election_id, title, display_order").order("display_order", { ascending: true }),
      sb.from("election_eligibility").select("election_id, departments, programmes, academic_years, semesters"),
      sb
        .from("candidates")
        .select("id, election_id, position_id, display_name, department, academic_year, manifesto, photo_path, is_published")
        .eq("is_published", true),
      sb.from("voter_status").select("election_id, has_voted, voted_day").eq("student_user_id", uid),
      sb
        .from("nominations")
        .select("id, election_id, position_id, manifesto, status, review_reason, is_manual_exceptional, created_at, updated_at")
        .eq("student_user_id", uid)
        .order("created_at", { ascending: false }),
    ]);

    if (profErr) throw profErr;
    if (stuErr) throw stuErr;
    if (eErr) throw eErr;
    if (pErr) throw pErr;
    if (elErr) throw elErr;
    if (cErr) throw cErr;
    if (vErr) throw vErr;
    if (nErr) throw nErr;

    const posByElec = new Map();
    const posById = new Map();
    for (const p of posRows || []) {
      if (!posByElec.has(p.election_id)) posByElec.set(p.election_id, []);
      posByElec.get(p.election_id).push(p);
      posById.set(p.id, p);
    }

    const eligByElec = new Map();
    for (const er of eligRows || []) {
      eligByElec.set(er.election_id, er);
    }

    const candsByElec = new Map();
    for (const c of candRows || []) {
      if (!candsByElec.has(c.election_id)) candsByElec.set(c.election_id, []);
      candsByElec.get(c.election_id).push(c);
    }

    const allPools = (electionsRows || []).map((e) => {
      const positions = posByElec.get(e.id) || [];
      const cands = candsByElec.get(e.id) || [];
      const eligible = isStudentEligible(student, eligByElec.get(e.id));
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
        isEligible: eligible,
        votes: 0,
        eligible: 0,
        progress: 0,
      };
    });

    const settings = await fetchPublicSettings().catch(() => null);
    const catalog = settings?.academic_catalog || {};

    const poolByIdMap = new Map(allPools.map((x) => [x.id, x]));
    const myNominations = (nomRows || []).map((n) => ({
      ...n,
      electionTitle: poolByIdMap.get(n.election_id)?.title || "—",
      positionTitle: posById.get(n.position_id)?.title || "—",
    }));

    return {
      profile,
      student,
      allPools,
      anytimeLifecycle: catalog.anytime_lifecycle !== false,
      elections: allPools.filter((e) => e.type !== "NominationDrive" && e.isEligible),
      drives: allPools.filter((e) => e.type === "NominationDrive" && e.isEligible),
      votedElectionIds: (votedRows || []).filter((v) => v.has_voted).map((v) => v.election_id),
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
    const sb = client();
    const [
      { data: electionsRows, error: eErr },
      { data: posRows, error: pErr },
      { data: nomRows, error: nErr },
      { data: stuRows, error: sErr },
      { data: profRows, error: prErr },
      { data: docRows, error: dErr },
      { data: histRows, error: hErr },
    ] = await Promise.all([
      sb
        .from("elections")
        .select("id, title, election_type, status, nomination_starts_at, nomination_ends_at, candidate_list_published")
        .order("created_at", { ascending: false }),
      sb.from("positions").select("id, election_id, title, display_order").order("display_order", { ascending: true }),
      sb
        .from("nominations")
        .select("id, election_id, position_id, student_user_id, manifesto, status, review_reason, is_manual_exceptional, reviewed_at, created_at")
        .order("created_at", { ascending: false }),
      sb.from("students").select("user_id, student_id, department, academic_year"),
      sb.from("profiles").select("id, full_name"),
      sb.from("nomination_documents").select("id, nomination_id, storage_path, file_name, mime_type, byte_size"),
      sb
        .from("nomination_history")
        .select("nomination_id, actor_user_id, action, reason, created_at")
        .order("created_at", { ascending: true }),
    ]);

    if (eErr) throw eErr;
    if (pErr) throw pErr;
    if (nErr) throw nErr;
    if (sErr) throw sErr;
    if (prErr) throw prErr;
    if (dErr) throw dErr;
    if (hErr) throw hErr;

    const posByElec = new Map();
    const posById = new Map();
    for (const p of posRows || []) {
      if (!posByElec.has(p.election_id)) posByElec.set(p.election_id, []);
      posByElec.get(p.election_id).push(p);
      posById.set(p.id, p);
    }

    const stuById = new Map((stuRows || []).map((s) => [s.user_id, s]));
    const profById = new Map((profRows || []).map((p) => [p.id, p]));

    const docsByNom = new Map();
    for (const d of docRows || []) {
      if (!docsByNom.has(d.nomination_id)) docsByNom.set(d.nomination_id, []);
      docsByNom.get(d.nomination_id).push(d);
    }

    const histByNom = new Map();
    for (const h of histRows || []) {
      if (!histByNom.has(h.nomination_id)) histByNom.set(h.nomination_id, []);
      histByNom.get(h.nomination_id).push({
        ...h,
        actorName: profById.get(h.actor_user_id)?.full_name || "System",
      });
    }

    const pools = (electionsRows || []).map((e) => {
      const positions = posByElec.get(e.id) || [];
      return {
        id: e.id,
        title: e.title,
        type: e.election_type,
        status: e.status,
        nomStart: e.nomination_starts_at || "",
        nomEnd: e.nomination_ends_at || "",
        candidateListPublished: !!e.candidate_list_published,
        positions,
        posList: positions.map((p) => p.title),
      };
    });

    const poolByIdMap = new Map(pools.map((p) => [p.id, p]));

    const nominations = (nomRows || []).map((n) => {
      const stu = stuById.get(n.student_user_id);
      const prof = profById.get(n.student_user_id);
      return {
        ...n,
        studentId: stu?.student_id || "—",
        name: prof?.full_name || "Student",
        dept: stu?.department || "",
        year: stu?.academic_year || "",
        electionTitle: poolByIdMap.get(n.election_id)?.title || "—",
        position: posById.get(n.position_id)?.title || "—",
        docs: docsByNom.get(n.id) || [],
        history: histByNom.get(n.id) || [],
      };
    });

    return { pools, nominations };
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
    const sb = client();
    const [
      { data: electionsRows, error: eErr },
      { data: posRows, error: pErr },
      { data: candRows, error: cErr },
      { data: vsRows },
    ] = await Promise.all([
      sb
        .from("elections")
        .select(
          "id, title, description, election_type, status, voting_starts_at, voting_ends_at, nomination_starts_at, nomination_ends_at, candidate_list_published, results_published_at, created_at",
        )
        .order("created_at", { ascending: false }),
      sb.from("positions").select("id, election_id, title, display_order").order("display_order", { ascending: true }),
      sb.from("candidates").select("id, election_id, is_published"),
      sb.from("voter_status").select("election_id, has_voted").eq("has_voted", true),
    ]);

    if (eErr) throw eErr;
    if (pErr) throw pErr;
    if (cErr) throw cErr;

    const posByElec = new Map();
    for (const p of posRows || []) {
      if (!posByElec.has(p.election_id)) posByElec.set(p.election_id, []);
      posByElec.get(p.election_id).push(p);
    }

    const candCountByElec = new Map();
    for (const c of candRows || []) {
      if (c.is_published) {
        candCountByElec.set(c.election_id, (candCountByElec.get(c.election_id) || 0) + 1);
      }
    }

    const voteCountByElec = new Map();
    for (const v of vsRows || []) {
      voteCountByElec.set(v.election_id, (voteCountByElec.get(v.election_id) || 0) + 1);
    }

    return (electionsRows || []).map((e) => {
      const positions = posByElec.get(e.id) || [];
      const votes = voteCountByElec.get(e.id) || 0;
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
        positions,
        posList: positions.map((p) => p.title),
        candidates: candCountByElec.get(e.id) || 0,
        votes,
        eligible: 0,
        progress: 0,
      };
    });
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

  /* ===== ADMIN PHASE 9 OPERATIONS ===== */

  async function fetchAdminDashboardData() {
    const sb = client();
    const [
      { data: studentRows, error: sErr },
      { data: profRows, error: pErr },
      { data: elecRows, error: eErr },
      { data: nomRows, error: nErr },
      { data: vsRows, error: vErr },
      { data: sessRows, error: vsessErr },
      { data: procRows, error: prErr },
    ] = await Promise.all([
      sb.from("students").select("user_id, email_verified_at"),
      sb.from("profiles").select("id, role, account_status").eq("role", "student"),
      sb.from("elections").select("id, status, election_type"),
      sb.from("nominations").select("id"),
      sb.from("voter_status").select("election_id, has_voted").eq("has_voted", true),
      sb.from("voting_sessions").select("id, status, expires_at"),
      sb.from("proctoring_events").select("id, review_status"),
    ]);

    if (sErr) throw sErr;
    if (pErr) throw pErr;
    if (eErr) throw eErr;
    if (nErr) throw nErr;
    if (vErr) throw vErr;
    if (vsessErr) throw vsessErr;
    if (prErr) throw prErr;

    const profMap = new Map((profRows || []).map((p) => [p.id, p]));
    let activeStudents = 0;
    let disabledStudents = 0;
    for (const s of studentRows || []) {
      const p = profMap.get(s.user_id);
      if (p?.account_status === "disabled") disabledStudents++;
      else activeStudents++;
    }

    const activeOrUpcomingElections = (elecRows || []).filter(
      (e) => e.election_type !== "NominationDrive" && (e.status === "active" || e.status === "upcoming"),
    ).length;

    const nowMs = Date.now();
    const activeSessions = (sessRows || []).filter(
      (s) => s.status === "active" && new Date(s.expires_at).getTime() > nowMs,
    ).length;
    const suspendedSessions = (sessRows || []).filter((s) =>
      ["suspended", "SUSPENDED_PENDING_REVIEW", "ACCESS_SUSPENDED"].includes(s.status),
    ).length;
    const openAlerts = (procRows || []).filter(
      (a) => a.review_status === "open" || a.review_status === "under_review",
    ).length;

    return {
      totalStudents: (studentRows || []).length,
      verifiedStudents: activeStudents,
      pendingStudents: disabledStudents,
      activeOrUpcomingElections,
      nominationsCount: (nomRows || []).length,
      totalVotesCast: (vsRows || []).length,
      activeSessions,
      suspendedSessions,
      openAlerts,
    };
  }

  async function fetchAdminStudentsData() {
    const sb = client();
    const [{ data: stuRows, error: sErr }, { data: profRows, error: pErr }, { data: vsRows, error: vErr }, settings] =
      await Promise.all([
        sb
          .from("students")
          .select(
            "user_id, student_id, registered_email, department, programme, academic_year, semester, batch, email_verified_at, last_verification_sent_at, created_at",
          )
          .order("student_id", { ascending: true }),
        sb.from("profiles").select("id, full_name, account_status, avatar_url").eq("role", "student"),
        sb.from("voter_status").select("student_user_id, election_id, has_voted").eq("has_voted", true),
        fetchPublicSettings(),
      ]);

    if (sErr) throw sErr;
    if (pErr) throw pErr;
    if (vErr) throw vErr;

    const profMap = new Map((profRows || []).map((p) => [p.id, p]));
    const voteCountByUser = new Map();
    for (const v of vsRows || []) {
      voteCountByUser.set(v.student_user_id, (voteCountByUser.get(v.student_user_id) || 0) + 1);
    }

    const students = (stuRows || []).map((s) => {
      const p = profMap.get(s.user_id) || {};
      const status = p.account_status === "disabled" ? "disabled" : "active";

      return {
        userId: s.user_id,
        studentId: s.student_id,
        fullName: p.full_name || "—",
        email: s.registered_email || "",
        department: s.department || "",
        programme: s.programme || "",
        academicYear: s.academic_year || "",
        semester: s.semester || "",
        batch: s.batch || "",
        accountStatus: status,
        emailVerifiedAt: s.email_verified_at || null,
        lastVerificationSentAt: s.last_verification_sent_at || null,
        votedCount: voteCountByUser.get(s.user_id) || 0,
        hasVotedAny: (voteCountByUser.get(s.user_id) || 0) > 0,
      };
    });

    return {
      students,
      catalog: settings?.academic_catalog || {},
      collegeIdentity: settings?.college_identity || {},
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
    const sb = client();
    const [{ data: sessRows, error: sErr }, { data: stuRows, error: stErr }, { data: elecRows, error: eErr }, { data: vsRows, error: vErr }] =
      await Promise.all([
        sb
          .from("voting_sessions")
          .select("id, election_id, student_user_id, status, session_mode, started_at, expires_at, last_seen_at, ended_at, warning_count, tab_switch_count, window_blur_count, fullscreen_exit_count, interruption_count, revocation_reason, suspension_reason")
          .order("last_seen_at", { ascending: false })
          .limit(100),
        sb.from("students").select("user_id, student_id"),
        sb.from("elections").select("id, title"),
        sb.from("voter_status").select("election_id, student_user_id, has_voted").eq("has_voted", true),
      ]);

    if (sErr) throw sErr;
    if (stErr) throw stErr;
    if (eErr) throw eErr;
    if (vErr) throw vErr;

    const stuMap = new Map((stuRows || []).map((s) => [s.user_id, s.student_id]));
    const elecMap = new Map((elecRows || []).map((e) => [e.id, e.title]));
    const votedSet = new Set((vsRows || []).map((v) => `${v.election_id}:${v.student_user_id}`));
    const nowMs = Date.now();

    const sessions = (sessRows || []).map((s) => ({
      id: s.id,
      electionId: s.election_id,
      electionTitle: elecMap.get(s.election_id) || "—",
      studentUserId: s.student_user_id,
      studentId: stuMap.get(s.student_user_id) || "—",
      status: s.status,
      sessionMode: s.session_mode || "BROWSER_ONLY",
      startedAt: s.started_at,
      expiresAt: s.expires_at,
      lastSeenAt: s.last_seen_at,
      endedAt: s.ended_at,
      warningCount: Number(s.warning_count || 0),
      tabSwitchCount: Number(s.tab_switch_count || 0),
      windowBlurCount: Number(s.window_blur_count || 0),
      fullscreenExitCount: Number(s.fullscreen_exit_count || 0),
      interruptionCount: Number(s.interruption_count || 0),
      revocationReason: s.revocation_reason || s.suspension_reason || "",
      ballotAccepted: votedSet.has(`${s.election_id}:${s.student_user_id}`),
      isLive:
        ["active", "paused", "suspended", "SUSPENDED_PENDING_REVIEW", "ACCESS_SUSPENDED"].includes(s.status) &&
        new Date(s.expires_at).getTime() > nowMs,
    }));

    return {
      activeCount: sessions.filter((s) => s.status === "active" && new Date(s.expiresAt).getTime() > nowMs).length,
      suspendedCount: sessions.filter((s) => ["suspended", "SUSPENDED_PENDING_REVIEW", "ACCESS_SUSPENDED"].includes(s.status)).length,
      totalVotesCast: (vsRows || []).length,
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
    const sb = client();
    const [{ data: evRows, error: pErr }, { data: stuRows, error: stErr }, { data: elecRows, error: eErr }, { data: vsRows, error: vErr }, { data: sessRows, error: ssErr }] =
      await Promise.all([
        sb
          .from("proctoring_events")
          .select("id, voting_session_id, election_id, student_user_id, event_type, severity, review_status, review_note, reviewed_at, created_at")
          .order("created_at", { ascending: false })
          .limit(200),
        sb.from("students").select("user_id, student_id"),
        sb.from("elections").select("id, title"),
        sb.from("voter_status").select("election_id, student_user_id, has_voted").eq("has_voted", true),
        sb.from("voting_sessions").select("id, status, session_mode, tab_switch_count, window_blur_count, fullscreen_exit_count, interruption_count, suspension_reason, admin_decision"),
      ]);

    if (pErr) throw pErr;
    if (stErr) throw stErr;
    if (eErr) throw eErr;
    if (vErr) throw vErr;
    if (ssErr) throw ssErr;

    const stuMap = new Map((stuRows || []).map((s) => [s.user_id, s.student_id]));
    const elecMap = new Map((elecRows || []).map((e) => [e.id, e.title]));
    const votedSet = new Set((vsRows || []).map((v) => `${v.election_id}:${v.student_user_id}`));
    const sessMap = new Map((sessRows || []).map((s) => [s.id, s]));

    return (evRows || []).map((ev) => {
      const sess = sessMap.get(ev.voting_session_id) || {};
      return {
        id: ev.id,
        votingSessionId: ev.voting_session_id,
        sessionStatus: sess.status || "unknown",
        sessionMode: sess.session_mode || "BROWSER_ONLY",
        tabSwitchCount: Number(sess.tab_switch_count || 0),
        windowBlurCount: Number(sess.window_blur_count || 0),
        fullscreenExitCount: Number(sess.fullscreen_exit_count || 0),
        interruptionCount: Number(sess.interruption_count || 0),
        suspensionReason: sess.suspension_reason || "",
        adminDecision: sess.admin_decision || "",
        electionId: ev.election_id,
        electionTitle: elecMap.get(ev.election_id) || "—",
        studentUserId: ev.student_user_id,
        studentId: stuMap.get(ev.student_user_id) || "—",
        eventType: ev.event_type,
        severity: Number(ev.severity || 1),
        reviewStatus: ev.review_status,
        reviewNote: ev.review_note || "",
        reviewedAt: ev.reviewed_at || null,
        createdAt: ev.created_at,
        ballotAccepted: votedSet.has(`${ev.election_id}:${ev.student_user_id}`),
      };
    });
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
    deleteUpcomingElection,
    startVoting,
    adminDeleteElection,
    deleteUpcomingElection,
    adminDeleteStudent,
    getElectionProctoringPolicy,
    upsertElectionProctoringPolicy,
    updateProctoringSessionConsent,
    startVoting,
    submitBallot,
    cancelVoting,
    logProctoringEvent,
    revalidateVotingSession,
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
