/**
 * Digital Vote Nomination Management Module
 * Handles student self-nomination, correction resubmission, private document upload,
 * and active-MFA admin review, decision history, and final candidate list publishing.
 */
(function (global) {
  "use strict";

  const NOM_LABEL = {
    pending: "Pending",
    approved: "Approved",
    rejected: "Rejected",
    correction_required: "Correction Required",
  };
  const NOM_BADGE = {
    pending: "badge-warning",
    approved: "badge-success",
    rejected: "badge-danger",
    correction_required: "badge-info",
  };

  let adminPools = [];
  let adminNominations = [];
  let currentNominationId = null;

  let nomSchedulePolicy = {
    default_start_time: "09:00",
    default_end_time: "16:00",
    anytime_lifecycle: true,
  };

  function todayAtTime(hhmm) {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const [hStr, mStr] = String(hhmm || "09:00").split(":");
    const hh = pad(Math.min(23, Math.max(0, Number(hStr || 9))));
    const mm = pad(Math.min(59, Math.max(0, Number(mStr || 0))));
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${hh}:${mm}`;
  }

  function isNomWindowOpen(pool) {
    if (!pool) return false;
    if (pool.candidateListPublished) return false;
    if (pool.status === "closed" || pool.status === "published") return false;
    const anytime = global.dvStudentContext ? global.dvStudentContext.anytimeLifecycle !== false : true;
    if (anytime) return true;
    if (!pool.nomStart || !pool.nomEnd) return false;
    const now = Date.now();
    return now >= new Date(pool.nomStart).getTime() && now <= new Date(pool.nomEnd).getTime();
  }

  function studentPools() {
    const ctx = global.dvStudentContext;
    if (ctx?.allPools) return ctx.allPools.filter((p) => p.isEligible);
    return [...(global.elections || []), ...(global.drives || [])];
  }

  /* ===== STUDENT NOMINATIONS ===== */

  global.renderDashNominations = function renderDashNominations() {
    const esc = global.dvUi.esc;
    const mine = global.nominations || [];
    const box = document.getElementById("dashNominations");
    if (!box) return;

    if (!mine.length) {
      box.innerHTML = '<div class="glass-solid" style="padding:1.5rem;text-align:center"><p class="text-muted">You have not submitted any nominations.</p></div>';
      return;
    }

    box.innerHTML = mine
      .map((n) => {
        const badgeCls = NOM_BADGE[n.status] || "badge-neutral";
        const label = NOM_LABEL[n.status] || n.status;
        const canResubmit = n.status === "correction_required";
        return `<div class="glass-solid vote-history-card">
          <div class="vh-header">
            <div>
              <h4 style="font-size:0.9375rem">${esc(n.positionTitle || n.position)}</h4>
              <span class="text-sm text-muted">${esc(n.electionTitle || "—")}</span>
              ${
                n.review_reason && n.status !== "approved"
                  ? `<div class="text-sm" style="margin-top:0.25rem">Admin note: ${esc(n.review_reason)}</div>`
                  : ""
              }
            </div>
            <div style="display:flex;align-items:center;gap:0.5rem;flex-wrap:wrap">
              <span class="badge ${badgeCls}">${esc(label)}</span>
              ${
                canResubmit
                  ? `<button class="btn btn-outline btn-sm" onclick="openResubmitNomination(${Number(n.id)})">Resubmit</button>`
                  : ""
              }
            </div>
          </div>
        </div>`;
      })
      .join("");
  };

  global.openStudentNomination = function openStudentNomination(preElectionId, prePositionId, preManifesto) {
    if (!global.state.isLoggedIn) {
      global.navigateTo("login");
      return;
    }
    const esc = global.dvUi.esc;
    const open = studentPools().filter(isNomWindowOpen);
    if (!open.length) {
      global.showToast?.("No nomination period is open for your eligible elections right now.", "info");
      return;
    }

    const elSel = document.getElementById("snElection");
    if (!elSel) return;
    elSel.innerHTML = open.map((e) => `<option value="${Number(e.id)}">${esc(e.title)}</option>`).join("");
    if (preElectionId && open.some((e) => Number(e.id) === Number(preElectionId))) {
      elSel.value = String(preElectionId);
    }

    global.fillNomPositions(prePositionId);

    const manifestoEl = document.getElementById("snManifesto");
    const docsEl = document.getElementById("snDocs");
    if (manifestoEl) manifestoEl.value = preManifesto || "";
    if (docsEl) docsEl.value = "";
    global.openModal("modalStudentNom");
  };

  global.openResubmitNomination = function openResubmitNomination(nomId) {
    const n = (global.nominations || []).find((x) => Number(x.id) === Number(nomId));
    if (!n) return;
    global.openStudentNomination(n.election_id, n.position_id, n.manifesto);
  };

  global.fillNomPositions = function fillNomPositions(prePositionId) {
    const esc = global.dvUi.esc;
    const eid = Number(document.getElementById("snElection")?.value || 0);
    const pool = studentPools().find((e) => Number(e.id) === eid);
    const posSel = document.getElementById("snPosition");
    if (!posSel) return;
    const positions = pool?.positions || [];
    posSel.innerHTML = positions.map((p) => `<option value="${Number(p.id)}">${esc(p.title)}</option>`).join("");
    if (prePositionId && positions.some((p) => Number(p.id) === Number(prePositionId))) {
      posSel.value = String(prePositionId);
    }
  };

  global.submitStudentNomination = async function submitStudentNomination(ev) {
    ev.preventDefault();
    const electionId = Number(document.getElementById("snElection")?.value || 0);
    const positionId = Number(document.getElementById("snPosition")?.value || 0);
    const manifesto = String(document.getElementById("snManifesto")?.value || "").trim();
    const files = [...(document.getElementById("snDocs")?.files || [])];

    const pool = studentPools().find((e) => Number(e.id) === electionId);
    if (!pool || !isNomWindowOpen(pool)) {
      global.showToast?.("The nomination period is closed.", "error");
      return;
    }
    if (!positionId || !manifesto) {
      global.showToast?.("Select a position and enter your manifesto.", "error");
      return;
    }

    const allowedTypes = ["application/pdf", "image/png", "image/jpeg"];
    if (files.length > 3) {
      global.showToast?.("Maximum 3 supporting documents allowed.", "error");
      return;
    }
    if (files.some((f) => !allowedTypes.includes(f.type) || f.size > 2 * 1024 * 1024)) {
      global.showToast?.("Documents must be PDF, PNG, or JPG up to 2 MB each.", "error");
      return;
    }

    const submitBtn = ev.target.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;

    try {
      await global.dvApi.submitStudentNominationWithDocs({
        electionId,
        positionId,
        manifesto,
        files,
      });
      global.closeModal("modalStudentNom");
      ev.target.reset();
      await global.loadStudentPortalContext();
      global.renderDashNominations();
      global.showToast?.("Nomination submitted. Track review updates on your dashboard.", "success");
    } catch (err) {
      global.showToast?.(err?.message || "Could not submit nomination.", "error");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  };

  /* ===== ADMIN NOMINATION MANAGEMENT ===== */

  let adminNomsLoadedOnce = false;

  global.renderNominations = async function renderNominations(forceReload) {
    const tbody = document.getElementById("nomTable");
    if (!tbody) return;
    if (!global.state?.isAdmin) return;

    const esc = global.dvUi.esc;
    if (!adminNomsLoadedOnce || forceReload === true) {
      try {
        const data = await global.dvApi.fetchAdminNominationsData();
        adminPools = data.pools || [];
        adminNominations = data.nominations || [];
        adminNomsLoadedOnce = true;

        const sel = document.getElementById("nomElection");
        const curSel = sel?.value || "";
        if (sel) {
          sel.innerHTML =
            '<option value="">All Elections</option>' +
            adminPools.map((e) => `<option value="${Number(e.id)}">${esc(e.title)}</option>`).join("");
          sel.value = curSel;
        }
      } catch (err) {
        tbody.innerHTML = `<tr><td colspan="5" class="text-muted" style="text-align:center;padding:2rem">${esc(err?.message || "Failed to load nominations.")}</td></tr>`;
        return;
      }
    }

    const q = String(document.getElementById("nomSearch")?.value || "").toLowerCase();
    const fe = document.getElementById("nomElection")?.value || "";
    const fs = document.getElementById("nomStatus")?.value || "";

    const counts = { pending: 0, approved: 0, rejected: 0, correction_required: 0 };
    adminNominations.forEach((n) => {
      if (counts[n.status] !== undefined) counts[n.status]++;
    });
    global.dvUi.setText("nomCount-pending", counts.pending);
    global.dvUi.setText("nomCount-approved", counts.approved);
    global.dvUi.setText("nomCount-rejected", counts.rejected);
    global.dvUi.setText("nomCount-correction", counts.correction_required);

    const rows = adminNominations.filter(
      (n) =>
        (!q ||
          n.name.toLowerCase().includes(q) ||
          n.studentId.toLowerCase().includes(q) ||
          n.position.toLowerCase().includes(q)) &&
        (!fe || String(n.election_id) === fe) &&
        (!fs || n.status === fs),
    );

    if (!rows.length) {
      tbody.innerHTML =
        '<tr><td colspan="5" class="text-muted" style="text-align:center;padding:2rem">No nominations match the current filter.</td></tr>';
      return;
    }

    tbody.innerHTML = rows
      .map(
        (n) => `<tr>
        <td class="td-primary" data-label="Student"><span class="font-medium">${esc(n.name)}</span><div class="text-sm text-muted">${esc(n.studentId)}</div></td>
        <td data-label="Election">${esc(n.electionTitle)}</td>
        <td data-label="Position">${esc(n.position)}</td>
        <td data-label="Status"><span class="badge ${NOM_BADGE[n.status] || "badge-neutral"}">${esc(NOM_LABEL[n.status] || n.status)}</span></td>
        <td data-label="Actions"><div class="table-actions"><button onclick="openNomination(${Number(n.id)})" title="Review" aria-label="Review nomination"><i data-lucide="eye" style="width:14px;height:14px"></i></button></div></td>
      </tr>`,
      )
      .join("");

    global.dvUi.refreshIcons(tbody);
  };

  global.openCreateNominationModal = async function openCreateNominationModal() {
    const esc = global.dvUi.esc;
    if (global.state?.isAdmin) {
      try {
        const [data, settings] = await Promise.all([
          global.dvApi.fetchAdminNominationsData(),
          global.dvApi.fetchPublicSettings().catch(() => null),
        ]);
        adminPools = data.pools || [];
        const cat = settings?.academic_catalog || {};
        nomSchedulePolicy = {
          default_start_time: cat.default_start_time || "09:00",
          default_end_time: cat.default_end_time || "16:00",
          anytime_lifecycle: cat.anytime_lifecycle !== false,
        };
      } catch {
        // Use cached adminPools if available
      }
    }
    const sel = document.getElementById("nomSetupElection");
    if (sel) {
      sel.innerHTML =
        '<option value="">New nomination (no election yet)</option>' +
        adminPools.map((e) => `<option value="${Number(e.id)}">${esc(e.title)}</option>`).join("");
      sel.value = "";
    }
    global.loadNominationSetup();
    global.openModal("modalCreateNomination");
    const formEl = document.querySelector("#modalCreateNomination .modal-form");
    if (formEl) formEl.scrollTop = 0;
  };

  global.loadNominationSetup = function loadNominationSetup() {
    const eid = document.getElementById("nomSetupElection")?.value || "";
    const pool = adminPools.find((e) => String(e.id) === String(eid));
    const standalone = !pool || pool.type === "NominationDrive";
    const titleWrap = document.getElementById("nomSetupTitleWrap");
    if (titleWrap) titleWrap.style.display = standalone ? "" : "none";
    const titleInput = document.getElementById("nomSetupTitle");
    if (titleInput) titleInput.value = pool && standalone ? pool.title : "";
    const startInput = document.getElementById("nomSetupStart");
    const endInput = document.getElementById("nomSetupEnd");
    if (startInput) {
      startInput.value = pool?.nomStart
        ? String(pool.nomStart).slice(0, 16)
        : todayAtTime(nomSchedulePolicy.default_start_time);
    }
    if (endInput) {
      endInput.value = pool?.nomEnd
        ? String(pool.nomEnd).slice(0, 16)
        : todayAtTime(nomSchedulePolicy.default_end_time);
    }

    document.querySelectorAll(".nom-pos-cb").forEach((cb) => {
      cb.checked = !!pool && (pool.posList || []).includes(cb.value);
    });
    global.syncNominationSelectAll();
  };

  global.syncNominationSelectAll = function syncNominationSelectAll() {
    const boxes = Array.from(document.querySelectorAll(".nom-pos-cb"));
    const allSelected = boxes.length > 0 && boxes.every((cb) => cb.checked);
    const button = document.getElementById("nomSelectAllButton");
    if (button) {
      button.textContent = allSelected ? "Deselect All" : "Select All";
      button.setAttribute("aria-pressed", String(allSelected));
    }
  };

  global.toggleAllNominationPositions = function toggleAllNominationPositions() {
    const boxes = Array.from(document.querySelectorAll(".nom-pos-cb"));
    const selectAll = boxes.some((cb) => !cb.checked);
    boxes.forEach((cb) => {
      cb.checked = selectAll;
    });
    global.syncNominationSelectAll();
  };

  global.saveNominationSetup = async function saveNominationSetup() {
    const eid = document.getElementById("nomSetupElection")?.value || "";
    const title = String(document.getElementById("nomSetupTitle")?.value || "").trim();
    const nomStart = document.getElementById("nomSetupStart")?.value || "";
    const nomEnd = document.getElementById("nomSetupEnd")?.value || "";
    const positions = Array.from(document.querySelectorAll(".nom-pos-cb"))
      .filter((cb) => cb.checked)
      .map((cb) => cb.value);

    const pool = adminPools.find((e) => String(e.id) === String(eid));
    if ((!pool || pool.type === "NominationDrive") && !title) {
      global.showToast?.("Enter a nomination name.", "error");
      return;
    }
    if (!nomSchedulePolicy.anytime_lifecycle) {
      if (!nomStart || !nomEnd) {
        global.showToast?.("Choose when nominations open and close.", "error");
        return;
      }
      if (new Date(nomEnd) <= new Date(nomStart)) {
        global.showToast?.("Nomination close time must be after the open time.", "error");
        return;
      }
    }
    if (!positions.length) {
      global.showToast?.("Select at least one position.", "error");
      return;
    }

    try {
      await global.dvApi.configureNominationDrive({
        electionId: eid ? Number(eid) : null,
        title,
        nomStart: nomStart || null,
        nomEnd: nomEnd || null,
        positions,
      });
      global.closeModal("modalCreateNomination");
      global.showToast?.("Nomination schedule saved.", "success");
      await global.renderNominations();
    } catch (err) {
      global.showToast?.(err?.message || "Failed to save nomination setup.", "error");
    }
  };

  global.openNomination = function openNomination(id) {
    const n = adminNominations.find((x) => Number(x.id) === Number(id));
    if (!n) return;
    currentNominationId = n.id;
    const esc = global.dvUi.esc;
    const row = (a, b) => `<div class="sd-row"><span class="sd-label">${esc(a)}</span><span class="sd-value">${b}</span></div>`;

    const docsHtml = n.docs?.length
      ? n.docs
          .map(
            (d) => `<button type="button" class="btn btn-outline btn-sm" style="margin:0.25rem 0.25rem 0 0" onclick="previewNominationDoc('${esc(d.storage_path).replace(/'/g, "\\'")}')">
              <i data-lucide="file-text" style="width:14px;height:14px"></i> ${esc(d.file_name)}
            </button>`,
          )
          .join("")
      : '<span class="text-sm text-muted">None attached</span>';

    const histHtml = n.history?.length
      ? n.history
          .map(
            (h) =>
              `<p class="text-sm text-muted">${esc(global.formatDateTime(h.created_at))} &middot; ${esc(h.action)} (${esc(h.actorName)})${
                h.reason ? " &mdash; " + esc(h.reason) : ""
              }</p>`,
          )
          .join("")
      : '<p class="text-sm text-muted">No history entries.</p>';

    const detailEl = document.getElementById("nomDetail");
    if (detailEl) {
      detailEl.innerHTML =
        row("Student", `${esc(n.name)} (${esc(n.studentId)})`) +
        row("Election", esc(n.electionTitle)) +
        row("Position", esc(n.position)) +
        row("Status", esc(NOM_LABEL[n.status] || n.status)) +
        `<p class="text-sm" style="margin:0.75rem 0 0.25rem;font-weight:600">Manifesto</p><p class="text-sm">${esc(n.manifesto) || "—"}</p>` +
        `<p class="text-sm" style="margin:0.75rem 0 0.25rem;font-weight:600">Supporting Documents</p><div>${docsHtml}</div>` +
        `<p class="text-sm" style="margin:0.75rem 0 0.25rem;font-weight:600">Decision History</p>${histHtml}`;
    }

    const reasonInput = document.getElementById("nomReason");
    if (reasonInput) reasonInput.value = "";
    global.openModal("modalNomination");
    global.dvUi.refreshIcons(document.getElementById("modalNomination"));
  };

  global.previewNominationDoc = async function previewNominationDoc(storagePath) {
    try {
      const url = await global.dvApi.getSignedNominationDocUrl(storagePath);
      if (!url) throw new Error("Document link unavailable.");
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (err) {
      global.showToast?.(err?.message || "Could not open supporting document.", "error");
    }
  };

  global.decideNomination = async function decideNomination(status) {
    if (!currentNominationId) return;
    const mappedStatus = status === "correction" ? "correction_required" : status;
    const reason = String(document.getElementById("nomReason")?.value || "").trim();
    if (mappedStatus !== "approved" && !reason) {
      global.showToast?.("A reason is required to reject or request corrections.", "error");
      return;
    }

    try {
      await global.dvApi.reviewNomination(currentNominationId, mappedStatus, reason);
      global.closeModal("modalNomination");
      global.showToast?.(`Nomination updated (${NOM_LABEL[mappedStatus] || mappedStatus}).`, "success");
      await global.renderNominations();
    } catch (err) {
      global.showToast?.(err?.message || "Failed to review nomination.", "error");
    }
  };

  global.publishCandidateList = async function publishCandidateList() {
    const eid = Number(document.getElementById("nomElection")?.value || 0);
    if (!eid) {
      global.showToast?.("Choose an election in the filter dropdown first.", "error");
      return;
    }
    const approvedCount = adminNominations.filter(
      (n) => Number(n.election_id) === eid && n.status === "approved",
    ).length;
    if (!approvedCount) {
      global.showToast?.("No approved nominations found for this election.", "error");
      return;
    }

    global.askConfirm(
      "Publish final candidate list?",
      `${approvedCount} approved nomination(s) will become official candidates. Pending or rejected nominations are excluded.`,
      "Publish",
      async () => {
        try {
          const res = await global.dvApi.publishCandidateList(eid);
          global.showToast?.(`Published ${res?.candidate_count || approvedCount} official candidate(s).`, "success");
          await global.renderNominations();
        } catch (err) {
          global.showToast?.(err?.message || "Failed to publish candidate list.", "error");
        }
      },
    );
  };
})(window);
