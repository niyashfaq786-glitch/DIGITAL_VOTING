/**
 * Digital Vote Public Landing, Elections List & Election Detail Module
 * Replaces hardcoded demo stats and uses dvApi + safe DOM escaping.
 */
(function (global) {
  "use strict";

  let currentFilter = "all";
  let publicLoaded = false;

  function applyPublicSettings(settings) {
    const identity = settings?.college_identity || {};
    const domainEl = document.getElementById("footerContactDomain");
    const phoneEl = document.getElementById("footerContactPhone");
    if (domainEl && identity.contact_domain) domainEl.textContent = identity.contact_domain;
    if (phoneEl && identity.contact_phone) phoneEl.textContent = identity.contact_phone;
  }

  function animateStatValue(el, target) {
    if (!el) return;
    const t = Math.max(0, Number(target) || 0);
    el.dataset.count = String(t);
    if (t === 0) {
      el.textContent = "0";
      return;
    }
    let current = 0;
    const step = Math.max(1, Math.ceil(t / 40));
    const timer = setInterval(() => {
      current += step;
      if (current >= t) {
        current = t;
        clearInterval(timer);
      }
      el.textContent = current.toLocaleString();
    }, 20);
  }

  function renderPublicStats(stats) {
    const active = Number(stats?.active_elections || 0);
    const students = Number(stats?.registered_students || 0);
    const cands = Number(stats?.published_candidates || 0);
    const votes = Number(stats?.votes_cast || 0);

    animateStatValue(document.getElementById("statActiveElections"), active);
    animateStatValue(document.getElementById("statRegisteredStudents"), students);
    animateStatValue(document.getElementById("statCandidates"), cands);
    animateStatValue(document.getElementById("statVotesCast"), votes);

    const heroReg = document.getElementById("heroRegStudents");
    if (heroReg) heroReg.textContent = students.toLocaleString();

    const pct = students > 0 && active > 0 ? Math.min(100, Math.round((votes / students) * 100)) : 0;
    const heroPctBadge = document.getElementById("heroTurnoutBadge");
    const heroTurnoutPct = document.getElementById("heroTurnoutPct");
    const heroTurnoutSub = document.getElementById("heroTurnoutSub");

    if (heroPctBadge) heroPctBadge.textContent = active > 0 && students > 0 ? `${pct}%` : "—";
    if (heroTurnoutPct) heroTurnoutPct.textContent = active > 0 && students > 0 ? `${pct}% Turnout` : "No active elections";
    if (heroTurnoutSub) {
      heroTurnoutSub.textContent = active > 0
        ? `${votes.toLocaleString()} votes · ${active} active now`
        : "Published statistics appear when elections open";
    }
  }

  global.renderElectionCards = function renderElectionCards(container, list) {
    if (!container) return;
    const esc = global.dvUi.esc;
    if (!list || !list.length) {
      container.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:3rem">
        <div style="font-size:2.5rem;margin-bottom:1rem;opacity:0.3"><i data-lucide="inbox" style="width:48px;height:48px;margin:0 auto;display:block"></i></div>
        <h3 style="color:var(--text-muted);font-size:1rem">No Elections Found</h3>
        <p class="text-sm text-muted" style="margin-top:0.25rem">Elections created and published by the administration will appear here.</p>
      </div>`;
      setTimeout(() => global.lucide?.createIcons(), 50);
      return;
    }

    container.innerHTML = list
      .map((e) => {
        const desc = String(e.description || "");
        const preview = desc.length > 100 ? desc.slice(0, 100) + "..." : desc || "Official college election.";
        const posTags = (e.posList || [])
          .slice(0, 3)
          .map((p) => `<span class="ec-pos-tag">${esc(p)}</span>`)
          .join("");
        const extraTag = (e.posList || []).length > 3 ? `<span class="ec-pos-tag">+${e.posList.length - 3}</span>` : "";

        const actionBtn =
          e.status === "active"
            ? `<button class="btn btn-primary btn-sm" onclick="event.stopPropagation();handleElectionAction(${Number(e.id)})">Vote Now <i data-lucide="arrow-right" style="width:14px;height:14px"></i></button>`
            : e.status === "published"
            ? `<button class="btn btn-outline btn-sm" onclick="event.stopPropagation();navigateTo('results-public')">View Results</button>`
            : `<button class="btn btn-outline btn-sm" onclick="event.stopPropagation();openElectionDetail(${Number(e.id)})">View Details</button>`;

        return `<div class="glass election-card" onclick="openElectionDetail(${Number(e.id)})" style="cursor:pointer">
          <div class="ec-header">
            <div class="ec-icon"><i data-lucide="vote" style="width:22px;height:22px"></i></div>
            <div style="flex:1">
              <div style="display:flex;align-items:center;gap:0.5rem;margin-bottom:0.25rem">${global.getStatusBadge(e.status)}</div>
              <div class="ec-title">${esc(e.title)}</div>
            </div>
          </div>
          <div class="ec-desc">${esc(preview)}</div>
          <div class="ec-positions">${posTags}${extraTag}</div>
          <div class="ec-meta">
            <span><i data-lucide="calendar" style="width:13px;height:13px;display:inline;vertical-align:-2px"></i> Ends: ${esc(global.formatDateTime(e.endDate))}</span>
            <span>${Number(e.candidates || 0)} candidate${Number(e.candidates || 0) === 1 ? "" : "s"}</span>
          </div>
          <div class="ec-footer">
            <span class="text-sm text-muted">${esc(e.type || "General")}</span>
            ${actionBtn}
          </div>
        </div>`;
      })
      .join("");

    setTimeout(() => global.lucide?.createIcons(), 50);
  };

  global.filterElections = function filterElections(statusFilter, btn) {
    currentFilter = statusFilter || "all";
    if (btn) {
      btn.parentElement?.querySelectorAll(".btn").forEach((b) => {
        b.className = "btn btn-outline btn-sm";
      });
      btn.className = "btn btn-primary btn-sm";
    }
    const list = global.elections || [];
    const filtered = currentFilter === "all" ? list : list.filter((e) => e.status === currentFilter);
    global.renderElectionCards(document.getElementById("allElections"), filtered);
  };

  global.loadPublicElections = async function loadPublicElections() {
    try {
      const list = await global.dvApi.fetchPublicElections();
      global.elections = list;
      publicLoaded = true;
      return list;
    } catch (err) {
      global.showToast?.(err?.message || "Could not load elections.", "error");
      return global.elections || [];
    }
  };

  global.initLanding = async function initLanding() {
    try {
      const [stats, list, settings] = await Promise.all([
        global.dvApi.fetchPublicLandingStats(),
        global.loadPublicElections(),
        global.dvApi.fetchPublicSettings().catch(() => ({})),
      ]);
      applyPublicSettings(settings);
      renderPublicStats(stats);
      global.renderElectionCards(document.getElementById("landingElections"), (list || []).slice(0, 3));
    } catch (err) {
      renderPublicStats({ active_elections: 0, registered_students: 0, published_candidates: 0, votes_cast: 0 });
      global.renderElectionCards(document.getElementById("landingElections"), []);
    }
  };

  global.renderElectionsPage = async function renderElectionsPage() {
    const container = document.getElementById("allElections");
    if (container && !publicLoaded) {
      container.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:2.5rem" class="text-muted">Loading elections...</div>';
    }
    await global.loadPublicElections();
    global.filterElections(currentFilter, null);
  };

  global.renderElectionDetail = async function renderElectionDetail() {
    const box = document.getElementById("electionDetailContent");
    if (!box) return;
    const esc = global.dvUi.esc;
    if (!publicLoaded) {
      await global.loadPublicElections();
    }
    const e = (global.elections || []).find((el) => Number(el.id) === Number(global.currentElectionId));
    if (!e) {
      box.innerHTML = '<div class="glass-solid" style="padding:2rem;text-align:center"><p class="text-muted">Election not found.</p></div>';
      return;
    }

    const cands = e.candidatesList || [];
    const positions = e.positions || [];
    const candsByPos = new Map();
    for (const c of cands) {
      if (!candsByPos.has(c.position_id)) candsByPos.set(c.position_id, []);
      candsByPos.get(c.position_id).push(c);
    }

    const positionsHtml = positions.length
      ? positions
          .map((pos) => {
            const list = candsByPos.get(pos.id) || [];
            const candCards = list.length
              ? list
                  .map(
                    (c) => `<div style="display:flex;align-items:center;gap:0.75rem;padding:0.5rem 0;border-top:1px solid var(--border)">
                      <img src="${esc(global.dvUi.resolveCandidatePhotoUrl(c))}" alt="${esc(c.display_name)}" style="width:40px;height:40px;border-radius:50%;object-fit:cover">
                      <div style="flex:1;min-width:0">
                        <div class="font-medium" style="font-size:0.875rem">${esc(c.display_name)}</div>
                        <div class="text-xs text-muted">${esc(c.department)}${c.academic_year ? " · " + esc(c.academic_year) : ""}</div>
                      </div>
                    </div>`,
                  )
                  .join("")
              : '<p class="text-xs text-muted" style="margin-top:0.5rem">Official candidate list not yet published.</p>';

            return `<div class="glass-solid pos-card" style="flex-direction:column;align-items:stretch;cursor:default">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:0.75rem">
                <div style="display:flex;align-items:center;gap:0.75rem">
                  <div class="pc-icon"><i data-lucide="user" style="width:20px;height:20px"></i></div>
                  <div>
                    <h3>${esc(pos.title)}</h3>
                    <p>${list.length} published candidate${list.length === 1 ? "" : "s"}</p>
                  </div>
                </div>
                ${
                  e.status === "active"
                    ? `<button class="btn btn-primary btn-sm" onclick="startVotingForPosition(${Number(e.id)},'${esc(pos.title).replace(/'/g, "\\'")}')">Vote</button>`
                    : ""
                }
              </div>
              <div style="margin-top:0.5rem">${candCards}</div>
            </div>`;
          })
          .join("")
      : '<div class="glass-solid" style="padding:1.5rem;text-align:center"><p class="text-muted">No positions configured yet.</p></div>';

    box.innerHTML = `<div class="ed-header">
        <div style="display:flex;align-items:center;gap:0.75rem;margin-bottom:0.5rem;flex-wrap:wrap">
          ${global.getStatusBadge(e.status)}
          <span class="text-sm text-muted"><i data-lucide="calendar" style="width:13px;height:13px;display:inline;vertical-align:-2px"></i> Voting: ${esc(global.formatDateTime(e.startDate))} &ndash; ${esc(global.formatDateTime(e.endDate))}</span>
        </div>
        <h1>${esc(e.title)}</h1>
        <p style="color:var(--text-secondary);margin-top:0.5rem;max-width:640px">${esc(e.description || "Official college election.")}</p>
      </div>
      <div class="ed-stats">
        <div class="glass ed-stat"><div class="ed-num">${Number(cands.length)}</div><div class="ed-label">Published Candidates</div></div>
        <div class="glass ed-stat"><div class="ed-num">${Number(positions.length)}</div><div class="ed-label">Positions</div></div>
        <div class="glass ed-stat"><div class="ed-num">${esc(e.type || "General")}</div><div class="ed-label">Election Type</div></div>
        <div class="glass ed-stat"><div class="ed-num">${e.candidateListPublished ? "Published" : "Pending"}</div><div class="ed-label">Candidate List</div></div>
      </div>
      <h2 style="font-size:1.125rem;margin-bottom:1rem">Election Positions &amp; Published Candidates</h2>
      <div class="positions-grid">${positionsHtml}</div>`;

    setTimeout(() => global.lucide?.createIcons(), 50);
  };

  function toDatetimeLocalValue(isoString) {
    if (!isoString) return "";
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  let adminElectionsCache = [];

  async function ensureAdminElectionsLoaded() {
    if (!global.state?.isAdmin) return [];
    const list = await global.dvApi.fetchAdminElections();
    adminElectionsCache = list;
    global.elections = list;
    return list;
  }

  function populateCheckboxGroup(containerId, items, cbClass, onChangeHandlerName, defaultChecked) {
    const esc = global.dvUi.esc;
    const box = document.getElementById(containerId);
    if (!box) return;
    const changeAttr = onChangeHandlerName ? ` onchange="${onChangeHandlerName}()"` : "";
    box.innerHTML = items
      .map((item) => {
        const checkedAttr = defaultChecked ? " checked" : "";
        return `<label class="form-check"><input type="checkbox" class="${cbClass}" value="${esc(item)}"${checkedAttr}${changeAttr}> ${esc(item)}</label>`;
      })
      .join("");
  }

  global.lifecycleBtn = function lifecycleBtn(el) {
    const id = Number(el.id);
    const btn = (fn, title, icon) =>
      `<button onclick="${fn}(${id})" title="${title}" aria-label="${title}"><i data-lucide="${icon}" style="width:14px;height:14px"></i></button>`;
    if (el.status === "upcoming") {
      return btn("advanceElection", "Activate election", "play");
    }
    if (el.status === "active") {
      return btn("advanceElection", "Close election", "square");
    }
    if (el.status === "closed") {
      return btn("reopenElection", "Reopen election", "rotate-ccw");
    }
    return "";
  };

  global.syncElectionSelectAll = function syncElectionSelectAll() {
    const checkboxes = [...document.querySelectorAll(".el-pos-cb")];
    const btn = document.getElementById("elSelectAllButton");
    if (!btn) return;
    const allChecked = checkboxes.length > 0 && checkboxes.every((cb) => cb.checked);
    btn.textContent = allChecked ? "Clear All" : "Select All";
  };

  global.toggleAllElectionPositions = function toggleAllElectionPositions() {
    const checkboxes = [...document.querySelectorAll(".el-pos-cb")];
    const shouldCheck = checkboxes.length > 0 && !checkboxes.every((cb) => cb.checked);
    checkboxes.forEach((cb) => {
      cb.checked = shouldCheck;
    });
    global.syncElectionSelectAll();
  };

  function todayWithTimeValue(hhmm) {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const [hStr, mStr] = String(hhmm || "09:00").split(":");
    const hh = pad(Math.min(23, Math.max(0, Number(hStr || 9))));
    const mm = pad(Math.min(59, Math.max(0, Number(mStr || 0))));
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${hh}:${mm}`;
  }

  let cachedSchedulePolicy = {
    default_start_time: "09:00",
    default_end_time: "16:00",
    anytime_lifecycle: true,
  };

  global.openCreateElectionModal = async function openCreateElectionModal() {
    if (!global.state?.isAdmin) {
      global.showToast?.("Sign in with an active verified admin session first.", "error");
      return;
    }

    const nameEl = document.getElementById("elName");
    const descEl = document.getElementById("elDesc");
    const typeEl = document.getElementById("elType");
    const startEl = document.getElementById("elStart");
    const endEl = document.getElementById("elEnd");
    const nomStartEl = document.getElementById("elNomStart");
    const nomEndEl = document.getElementById("elNomEnd");

    if (nameEl) nameEl.value = "";
    if (descEl) descEl.value = "";
    if (typeEl) typeEl.value = global.state?.electionDefaults?.type || "General";

    try {
      const settings = await global.dvApi.fetchPublicSettings();
      const catalog = settings?.academic_catalog || {};
      cachedSchedulePolicy = {
        default_start_time: catalog.default_start_time || "09:00",
        default_end_time: catalog.default_end_time || "16:00",
        anytime_lifecycle: catalog.anytime_lifecycle !== false,
      };
      const defaultPositions =
        Array.isArray(catalog.default_positions) && catalog.default_positions.length
          ? catalog.default_positions
          : ["Chairman", "Vice Chairman", "Lady Vice Chairman", "General Secretary", "Arts Club Secretary", "Magazine Editor", "PUC"];
      const departments = Array.isArray(catalog.departments) ? catalog.departments : [];
      const years = Array.isArray(catalog.years) ? catalog.years : [];

      populateCheckboxGroup("elPositionsBox", defaultPositions, "el-pos-cb", "syncElectionSelectAll", false);
      if (departments.length) populateCheckboxGroup("elDeptsBox", departments, "el-dept-cb", "", false);
      if (years.length) populateCheckboxGroup("elYearsBox", years, "el-year-cb", "", false);
    } catch {
      document.querySelectorAll(".el-pos-cb, .el-dept-cb, .el-year-cb").forEach((cb) => {
        cb.checked = false;
      });
    }

    const defStart = todayWithTimeValue(cachedSchedulePolicy.default_start_time);
    const defEnd = todayWithTimeValue(cachedSchedulePolicy.default_end_time);
    if (startEl) startEl.value = defStart;
    if (endEl) endEl.value = defEnd;
    if (nomStartEl) nomStartEl.value = "";
    if (nomEndEl) nomEndEl.value = "";

    global.syncElectionSelectAll();
    global.openModal?.("modalCreateElection");
    const form = document.querySelector("#modalCreateElection .modal-form");
    if (form) form.scrollTop = 0;
  };

  global.createElection = async function createElection(ev) {
    ev.preventDefault();
    if (!global.state?.isAdmin) {
      global.showToast?.("Admin session is required.", "error");
      return;
    }

    const title = (document.getElementById("elName")?.value || "").trim();
    const description = (document.getElementById("elDesc")?.value || "").trim();
    const electionType = document.getElementById("elType")?.value || "General";
    const startRaw = document.getElementById("elStart")?.value || "";
    const endRaw = document.getElementById("elEnd")?.value || "";
    const nomStartRaw = document.getElementById("elNomStart")?.value || "";
    const nomEndRaw = document.getElementById("elNomEnd")?.value || "";

    const positions = [...document.querySelectorAll(".el-pos-cb:checked")].map((cb) => cb.value);
    const departments = [...document.querySelectorAll(".el-dept-cb:checked")].map((cb) => cb.value);
    const academicYears = [...document.querySelectorAll(".el-year-cb:checked")].map((cb) => cb.value);

    if (!title) {
      global.showToast?.("Enter election name.", "error");
      return;
    }
    if (!cachedSchedulePolicy.anytime_lifecycle && startRaw && endRaw && new Date(endRaw) <= new Date(startRaw)) {
      global.showToast?.("Voting end date & time must be after start date & time.", "error");
      return;
    }
    if (!positions.length) {
      global.showToast?.("Select at least one position for this election.", "error");
      return;
    }
    if (!cachedSchedulePolicy.anytime_lifecycle && nomStartRaw && nomEndRaw && new Date(nomEndRaw) <= new Date(nomStartRaw)) {
      global.showToast?.("Nomination end date & time must be after start date & time.", "error");
      return;
    }

    try {
      await global.dvApi.createElectionWithPositions({
        title,
        description,
        electionType,
        votingStartsAt: startRaw ? new Date(startRaw).toISOString() : null,
        votingEndsAt: endRaw ? new Date(endRaw).toISOString() : null,
        nominationStartsAt: nomStartRaw ? new Date(nomStartRaw).toISOString() : null,
        nominationEndsAt: nomEndRaw ? new Date(nomEndRaw).toISOString() : null,
        positions,
        departments,
        academicYears,
      });

      global.closeModal?.("modalCreateElection");
      ev.target.reset();
      global.syncElectionSelectAll();
      global.showToast?.(`Election "${title}" created! Start or close anytime from Actions.`, "success");
      await global.renderAdminElectionsTable();
      await global.renderAdminDashboard?.();
      await global.refreshPublicData?.();
    } catch (err) {
      global.showToast?.(err?.message || "Failed to create election.", "error");
    }
  };

  global.advanceElection = async function advanceElection(id) {
    if (!global.state?.isAdmin) {
      global.showToast?.("Admin MFA session is required.", "error");
      return;
    }
    const list = adminElectionsCache.length ? adminElectionsCache : await ensureAdminElectionsLoaded();
    const el = list.find((item) => Number(item.id) === Number(id));
    if (!el) return;

    const isActivating = el.status === "upcoming";
    const isClosing = el.status === "active";
    if (!isActivating && !isClosing) return;

    const verb = isActivating ? "Activate" : "Close";
    const nextState = isActivating ? "active" : "closed";
    const runTransition = async () => {
      try {
        if (isActivating) {
          await global.dvApi.activateElection(el.id);
        } else {
          await global.dvApi.closeElection(el.id);
        }
        global.showToast?.(`"${el.title}" is now ${nextState}.`, "success");
        await global.renderAdminElectionsTable();
        await global.renderAdminDashboard?.();
        await global.refreshPublicData?.();
      } catch (err) {
        global.showToast?.(err?.message || `Failed to ${verb.toLowerCase()} election.`, "error");
      }
    };

    if (typeof global.askConfirm === "function") {
      global.askConfirm(
        `${verb} election?`,
        `"${el.title}" moves from ${el.status} to ${nextState}. Changing back later requires an audited reopen.`,
        verb,
        runTransition,
      );
    } else {
      await runTransition();
    }
  };

  global.reopenElection = async function reopenElection(id) {
    if (!global.state?.isAdmin) {
      global.showToast?.("Admin MFA session is required.", "error");
      return;
    }
    const list = adminElectionsCache.length ? adminElectionsCache : await ensureAdminElectionsLoaded();
    const el = list.find((item) => Number(item.id) === Number(id));
    if (!el || el.status !== "closed") return;

    const runReopen = async (reason) => {
      const clean = String(reason || "").trim();
      if (!clean) {
        global.showToast?.("A reason is required to reopen an election.", "error");
        return;
      }
      try {
        await global.dvApi.reopenElection(el.id, clean);
        global.showToast?.(`"${el.title}" reopened for voting.`, "success");
        await global.renderAdminElectionsTable();
        await global.renderAdminDashboard?.();
        await global.refreshPublicData?.();
      } catch (err) {
        global.showToast?.(err?.message || "Failed to reopen election.", "error");
      }
    };

    if (typeof global.askConfirm === "function") {
      global.askConfirm(
        "Reopen election?",
        `"${el.title}" returns to Active voting. This action is recorded in the audit log.`,
        "Reopen",
        runReopen,
        true,
      );
    } else {
      const reason = window.prompt(`Enter reason to reopen "${el.title}":`);
      if (reason !== null) await runReopen(reason);
    }
  };

  global.openDeleteElectionModal = async function openDeleteElectionModal(id, title) {
    if (!global.state?.isAdmin) {
      global.showToast?.("Admin MFA session is required.", "error");
      return;
    }
    const list = adminElectionsCache.length ? adminElectionsCache : await ensureAdminElectionsLoaded();
    const el = list.find((item) => Number(item.id) === Number(id));
    if (el && el.status !== "upcoming") {
      global.showToast?.("Only Upcoming elections with no ballots can be deleted.", "error");
      return;
    }
    const idInput = document.getElementById("deleteElectionId");
    const titleEl = document.getElementById("deleteElectionTitle");
    if (idInput) idInput.value = String(id);
    if (titleEl) titleEl.textContent = `Delete "${el?.title || title || "Election"}"?`;
    global.openModal?.("modalDeleteElection");
  };

  global.confirmDeleteElection = async function confirmDeleteElection() {
    const id = Number(document.getElementById("deleteElectionId")?.value || 0);
    if (!id) return;
    try {
      await global.dvApi.deleteUpcomingElection(id);
      global.closeModal?.("modalDeleteElection");
      global.showToast?.("Upcoming election deleted.", "success");
      await global.renderAdminElectionsTable();
      await global.renderAdminDashboard?.();
      await global.refreshPublicData?.();
    } catch (err) {
      global.showToast?.(err?.message || "Failed to delete election.", "error");
    }
  };

  global.renderAdminElectionsTable = async function renderAdminElectionsTable() {
    const tb = document.getElementById("adminElectionsTable");
    if (!tb) return;
    const esc = global.dvUi.esc;

    if (!global.state?.isAdmin) {
      tb.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--text-muted)">Admin MFA session required.</td></tr>';
      return;
    }

    let elections = [];
    try {
      elections = await ensureAdminElectionsLoaded();
    } catch (err) {
      tb.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--danger)">${esc(err?.message || "Failed to load elections.")}</td></tr>`;
      return;
    }

    const q = (document.getElementById("electionSearch")?.value || "").trim().toLowerCase();
    const filtered = elections.filter(
      (e) =>
        !q ||
        e.title.toLowerCase().includes(q) ||
        String(e.type || "").toLowerCase().includes(q) ||
        String(e.status || "").toLowerCase().includes(q),
    );

    if (!filtered.length) {
      tb.innerHTML =
        '<tr><td colspan="7" style="text-align:center;color:var(--text-muted);padding:2rem">No matching elections found.</td></tr>';
      return;
    }

    tb.innerHTML = filtered
      .map((e) => {
        const delBtn =
          e.status === "upcoming"
            ? `<button class="danger-btn" onclick="openDeleteElectionModal(${Number(e.id)},'${esc(e.title).replace(/'/g, "\\'")}')" title="Delete" aria-label="Delete"><i data-lucide="trash-2" style="width:14px;height:14px"></i></button>`
            : "";
        return `<tr>
          <td class="font-medium td-primary" data-label="Election">${esc(e.title)}<div class="text-xs text-muted">${esc(e.type || "General")} &middot; ${(e.posList || []).length} positions${e.candidateListPublished ? " &middot; List Published" : ""}</div></td>
          <td data-label="Status">${global.getStatusBadge(e.status)}</td>
          <td class="text-sm" data-label="Start">${esc(global.formatDateTime(e.startDate))}</td>
          <td class="text-sm" data-label="End">${esc(global.formatDateTime(e.endDate))}</td>
          <td data-label="Candidates">${Number(e.candidates || 0)}</td>
          <td data-label="Votes">${Number(e.votes || 0).toLocaleString()}</td>
          <td data-label="Actions"><div class="table-actions"><button onclick="openElectionDetail(${Number(e.id)})" title="View Details" aria-label="View Details"><i data-lucide="eye" style="width:14px;height:14px"></i></button>${global.lifecycleBtn(e)}${delBtn}</div></td>
        </tr>`;
      })
      .join("");

    setTimeout(() => global.lucide?.createIcons(), 50);
  };
})(window);
