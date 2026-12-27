/**
 * Digital Vote Admin Operations Module (Phase 9)
 * Powers Dashboard aggregates, Student Management & CSV/XLSX Provisioning,
 * Live Voting Monitor, Proctoring & Security Alerts Review, Admin Profile, and System Settings.
 */
(function (global) {
  "use strict";

  const ACCT_LABEL = {
    pending: "Pending Verification",
    verified: "Verified",
    disabled: "Disabled",
  };
  const ACCT_BADGE = {
    pending: "badge-warning",
    verified: "badge-success",
    disabled: "badge-danger",
  };

  const PROCTOR_STATUS_LABEL = {
    open: "Open",
    under_review: "Under Review",
    resolved: "Reactivated",
    false_positive: "False Positive",
    confirmed_violation: "Violation Confirmed",
  };
  const PROCTOR_STATUS_BADGE = {
    open: "badge-warning",
    under_review: "badge-info",
    resolved: "badge-success",
    false_positive: "badge-neutral",
    confirmed_violation: "badge-danger",
  };

  const SESS_BADGE = {
    active: "badge-success",
    paused: "badge-warning",
    suspended: "badge-danger",
    completed: "badge-info",
    revoked: "badge-danger",
    expired: "badge-neutral",
    cancelled: "badge-neutral",
  };

  const IMP_COLS = ["Student ID", "Password", "Full Name", "Email", "Department", "Programme", "Year"];
  let cachedStudents = [];
  let cachedCatalog = {};
  let cachedCollege = {};
  let cachedAlerts = [];
  let cachedMonitor = null;
  let stagedImportRows = [];

  function redirectUrl() {
    const cfg = global.DIGITAL_VOTE_CONFIG || {};
    return cfg.emailRedirectTo || global.location.origin + global.location.pathname;
  }

  /* ===== ADMIN DASHBOARD (AGGREGATES ONLY) ===== */

  global.renderAdminDashboard = async function renderAdminDashboard() {
    if (!global.state?.isAdmin) return;
    try {
      const stats = await global.dvApi.fetchAdminDashboardData();
      global.dvUi.setText("dsTotal", stats.totalStudents.toLocaleString());
      global.dvUi.setText("dsVerified", stats.verifiedStudents.toLocaleString());
      global.dvUi.setText("dsPending", stats.pendingStudents.toLocaleString());
      global.dvUi.setText("dsElections", stats.activeOrUpcomingElections.toLocaleString());
      global.dvUi.setText("dsNoms", stats.nominationsCount.toLocaleString());
      global.dvUi.setText("dsTurnout", stats.totalVotesCast.toLocaleString());
      global.dvUi.setText("dsSuspended", stats.suspendedSessions.toLocaleString());
      global.dvUi.setText("dsAlerts", stats.openAlerts.toLocaleString());
    } catch (err) {
      global.showToast?.(err?.message || "Failed to load dashboard totals.", "error");
    }
  };

  /* ===== STUDENT MANAGEMENT & PROVISIONING ===== */

  function syncStudentFilterOptions(catalog) {
    const deptSel = document.getElementById("filterDept");
    const yearSel = document.getElementById("filterYear");
    const esc = global.dvUi.esc;

    if (deptSel && Array.isArray(catalog.departments) && catalog.departments.length) {
      const cur = deptSel.value;
      deptSel.innerHTML =
        '<option value="">All Departments</option>' +
        catalog.departments.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join("");
      deptSel.value = cur;
    }

    if (yearSel && Array.isArray(catalog.years) && catalog.years.length) {
      const cur = yearSel.value;
      yearSel.innerHTML =
        '<option value="">All Years</option>' +
        catalog.years.map((y) => `<option value="${esc(y)}">${esc(y)}</option>`).join("");
      yearSel.value = cur;
    }
  }

  function renderStudentRowsFromCache() {
    const tb = document.getElementById("adminStudentsTable");
    if (!tb) return;
    const esc = global.dvUi.esc;

    const counts = { pending: 0, verified: 0, disabled: 0 };
    for (const s of cachedStudents) {
      if (counts[s.accountStatus] != null) counts[s.accountStatus]++;
    }
    global.dvUi.setText("stTotal", cachedStudents.length);
    global.dvUi.setText("stVerified", counts.verified);
    global.dvUi.setText("stPending", counts.pending);
    global.dvUi.setText("stDisabled", counts.disabled);

    const q = (document.getElementById("studentSearch")?.value || "").trim().toLowerCase();
    const fd = document.getElementById("filterDept")?.value || "";
    const fy = document.getElementById("filterYear")?.value || "";
    const fa = document.getElementById("filterAcct")?.value || "";
    const fv = document.getElementById("filterVoted")?.value || "";

    const rows = cachedStudents.filter((s) => {
      if (q && !s.fullName.toLowerCase().includes(q) && !s.studentId.toLowerCase().includes(q)) return false;
      if (fd && s.department !== fd) return false;
      if (fy && s.academicYear !== fy) return false;
      if (fa === "expired" && s.accountStatus !== "pending") return false;
      if (fa && fa !== "expired" && s.accountStatus !== fa) return false;
      if (fv === "voted" && !s.hasVotedAny) return false;
      if (fv === "not-voted" && s.hasVotedAny) return false;
      return true;
    });

    if (!rows.length) {
      tb.innerHTML =
        '<tr><td colspan="9" class="text-muted" style="text-align:center;padding:2rem">No matching students found. Import a roster or adjust filters.</td></tr>';
      return;
    }

    const mask = typeof global.maskEmail === "function" ? global.maskEmail : (e) => e;
    tb.innerHTML = rows
      .map((s) => {
        const uidAttr = esc(s.userId);
        const btn = (fn, title, icon) =>
          `<button onclick="${fn}('${uidAttr}')" title="${title}" aria-label="${title}"><i data-lucide="${icon}" style="width:14px;height:14px"></i></button>`;
        const resendBtn =
          s.accountStatus === "pending"
            ? `<button onclick="studentAction('${uidAttr}','resend')" title="Resend verification" aria-label="Resend verification"><i data-lucide="mail" style="width:14px;height:14px"></i></button>`
            : "";
        const toggleBtn =
          s.accountStatus === "disabled"
            ? `<button onclick="studentAction('${uidAttr}','enable')" title="Enable account" aria-label="Enable account"><i data-lucide="user-check" style="width:14px;height:14px"></i></button>`
            : `<button onclick="studentAction('${uidAttr}','disable')" title="Disable account" aria-label="Disable account"><i data-lucide="user-x" style="width:14px;height:14px"></i></button>`;
        const resetPwBtn = `<button onclick="studentAction('${uidAttr}','reset')" title="Controlled password reset" aria-label="Controlled password reset"><i data-lucide="key" style="width:14px;height:14px"></i></button>`;
        const revokeBtn = `<button onclick="studentAction('${uidAttr}','revoke')" title="Revoke active sessions" aria-label="Revoke active sessions"><i data-lucide="log-out" style="width:14px;height:14px"></i></button>`;
        const editBtn = btn("openEditStudentModal", "Correct student identity", "edit-3");

        return `<tr>
          <td class="font-medium td-sub">${esc(s.studentId)}</td>
          <td class="td-primary" data-label="Name">${esc(s.fullName)}</td>
          <td data-label="Email">${esc(mask(s.email))}</td>
          <td data-label="Department">${esc(s.department)}</td>
          <td data-label="Year">${esc(s.academicYear)}</td>
          <td data-label="Account"><span class="badge ${ACCT_BADGE[s.accountStatus] || "badge-neutral"}">${esc(ACCT_LABEL[s.accountStatus] || s.accountStatus)}</span></td>
          <td class="text-sm" data-label="Verified On">${s.emailVerifiedAt ? esc(global.formatDateTime(s.emailVerifiedAt)) : "—"}</td>
          <td data-label="Voted">${s.hasVotedAny ? `<span class="badge badge-success">Voted (${s.votedCount})</span>` : '<span class="badge badge-neutral">Not Voted</span>'}</td>
          <td data-label="Actions"><div class="table-actions">${resendBtn}${toggleBtn}${editBtn}${resetPwBtn}${revokeBtn}</div></td>
        </tr>`;
      })
      .join("");

    setTimeout(() => global.lucide?.createIcons(), 50);
  }

  let studentsLoadedOnce = false;
  global.renderAdminStudentsTable = async function renderAdminStudentsTable(forceReload) {
    const tb = document.getElementById("adminStudentsTable");
    if (!tb) return;

    if (!global.state?.isAdmin) {
      tb.innerHTML = '<tr><td colspan="9" class="text-muted" style="text-align:center;padding:2rem">Admin MFA session required.</td></tr>';
      return;
    }

    if (!studentsLoadedOnce || forceReload === true) {
      tb.innerHTML = '<tr><td colspan="9" class="text-muted" style="text-align:center;padding:2rem">Loading students...</td></tr>';
      try {
        const res = await global.dvApi.fetchAdminStudentsData();
        cachedStudents = res.students || [];
        cachedCatalog = res.catalog || {};
        cachedCollege = res.collegeIdentity || {};
        studentsLoadedOnce = true;
        syncStudentFilterOptions(cachedCatalog);
      } catch (err) {
        tb.innerHTML = `<tr><td colspan="9" style="text-align:center;color:var(--danger)">${global.dvUi.esc(err?.message || "Failed to load students.")}</td></tr>`;
        return;
      }
    }

    renderStudentRowsFromCache();
  };

  global.studentAction = async function studentAction(studentUserId, action) {
    const student = cachedStudents.find((s) => s.userId === studentUserId);
    if (!student || !global.state?.isAdmin) return;

    if (action === "resend") {
      try {
        await global.dvApi.adminResendStudentVerification(student.userId, redirectUrl());
        global.showToast?.(`Verification email resent to ${student.studentId}.`, "success");
        await global.renderAdminStudentsTable(true);
      } catch (err) {
        global.showToast?.(err?.message || "Failed to resend verification email.", "error");
      }
      return;
    }

    const titles = {
      disable: `Disable student ${student.studentId}?`,
      enable: `Enable student ${student.studentId}?`,
      reset: `Controlled password reset for ${student.studentId}?`,
      revoke: `Revoke active sessions for ${student.studentId}?`,
    };
    const texts = {
      disable: "Disabling immediately blocks login and revokes any unsubmitted voting session. Existing ballots are never affected.",
      enable: "Restores student account access according to email verification state.",
      reset: "Generates a new temporary numeric password via the Edge Function and revokes old sessions. Existing passwords are never viewable.",
      revoke: "Forces global sign-out for this student account across all browsers.",
    };

    global.askConfirm(
      titles[action] || "Confirm student action?",
      texts[action] || "This action is recorded in the audit log.",
      "Confirm",
      async (reason) => {
        try {
          if (action === "disable" || action === "enable") {
            await global.dvApi.adminSetStudentStatus(student.userId, action, reason);
            if (action === "disable") {
              await global.dvApi.adminRevokeUserSessions(student.userId, reason).catch(() => {});
            }
            global.showToast?.(`Student ${student.studentId} ${action}d.`, "success");
          } else if (action === "reset") {
            const res = await global.dvApi.adminResetStudentPassword(student.userId, reason);
            global.showToast?.(`Password reset for ${res.student_id}.`, "success");
            window.alert(
              `Temporary numeric password for ${res.student_id}:\n\n${res.temporary_numeric_password}\n\n${res.note || "Deliver securely; it cannot be retrieved again."}`,
            );
          } else if (action === "revoke") {
            await global.dvApi.adminRevokeUserSessions(student.userId, reason);
            global.showToast?.(`Active sessions revoked for ${student.studentId}.`, "success");
          }
          await global.renderAdminStudentsTable(true);
        } catch (err) {
          global.showToast?.(err?.message || "Student action failed.", "error");
        }
      },
      true,
    );
  };

  global.openEditStudentModal = function openEditStudentModal(studentUserId) {
    const s = cachedStudents.find((x) => x.userId === studentUserId);
    if (!s || !global.state?.isAdmin) return;
    document.getElementById("editStuUserId").value = s.userId;
    document.getElementById("editStuIdDisplay").value = s.studentId;
    document.getElementById("editStuName").value = s.fullName === "—" ? "" : s.fullName;
    document.getElementById("editStuDept").value = s.department || "";
    document.getElementById("editStuProg").value = s.programme || "";
    document.getElementById("editStuYear").value = s.academicYear || "";
    document.getElementById("editStuSem").value = s.semester || "";
    document.getElementById("editStuReason").value = "";
    global.openModal?.("modalEditStudent");
  };

  global.saveStudentIdentity = async function saveStudentIdentity(ev) {
    ev.preventDefault();
    if (!global.state?.isAdmin) return;
    const studentUserId = document.getElementById("editStuUserId")?.value || "";
    const fullName = (document.getElementById("editStuName")?.value || "").trim();
    const department = (document.getElementById("editStuDept")?.value || "").trim();
    const programme = (document.getElementById("editStuProg")?.value || "").trim();
    const academicYear = (document.getElementById("editStuYear")?.value || "").trim();
    const semester = (document.getElementById("editStuSem")?.value || "").trim();
    const reason = (document.getElementById("editStuReason")?.value || "").trim();

    if (!studentUserId || !fullName || !department || !academicYear || !reason) {
      global.showToast?.("Name, department, academic year, and audit reason are required.", "error");
      return;
    }

    try {
      await global.dvApi.adminUpdateStudentIdentity({
        studentUserId,
        fullName,
        department,
        programme,
        academicYear,
        semester,
        reason,
      });
      global.closeModal?.("modalEditStudent");
      global.showToast?.("Student identity record updated and audited.", "success");
      await global.renderAdminStudentsTable(true);
    } catch (err) {
      global.showToast?.(err?.message || "Failed to update student identity.", "error");
    }
  };

  global.downloadImportTemplate = function downloadImportTemplate() {
    const sample = {
      "Student ID": "",
      Password: "",
      "Full Name": "",
      Email: "",
      Department: "",
      Programme: "Diploma",
      Year: "1st",
    };
    global.downloadExcelCsv?.("student-import-template.csv", [sample]);
  };

  global.startStudentImport = function startStudentImport(ev) {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = "";
    if (!file) return;
    if (typeof global.XLSX === "undefined") {
      global.showToast?.("Spreadsheet parser (SheetJS) failed to load.", "error");
      return;
    }
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const wb = global.XLSX.read(e.target.result, { type: "array" });
        const raw = global.XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: "" });
        if (!raw.length) {
          global.showToast?.("The uploaded spreadsheet has no rows.", "error");
          return;
        }
        global.previewImport(raw);
      } catch {
        global.showToast?.("Could not read spreadsheet file.", "error");
      }
    };
    reader.readAsArrayBuffer(file);
  };

  global.previewImport = function previewImport(raw) {
    const esc = global.dvUi.esc;
    const seenIds = new Set();
    const seenMails = new Set();
    const existingIds = new Set(cachedStudents.map((s) => s.studentId.toLowerCase()));
    const existingMails = new Set(cachedStudents.map((s) => s.email.toLowerCase()));

    stagedImportRows = raw.map((r, i) => {
      const g = (k) => String(r[k] == null ? "" : r[k]).trim();
      const errs = [];
      IMP_COLS.forEach((k) => {
        if (!g(k)) errs.push("Missing " + k);
      });
      const pw = g("Password");
      if (pw && !/^\d{10,}$/.test(pw)) errs.push("Password must be at least 10 digits");
      const em = g("Email").toLowerCase();
      const sid = g("Student ID");
      if (em && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) errs.push("Invalid email");
      if (sid && (seenIds.has(sid.toLowerCase()) || existingIds.has(sid.toLowerCase()))) errs.push("Duplicate Student ID");
      if (em && (seenMails.has(em) || existingMails.has(em))) errs.push("Duplicate email");
      if (sid) seenIds.add(sid.toLowerCase());
      if (em) seenMails.add(em);

      return {
        rowNum: i + 2,
        student_id: sid,
        password: pw,
        full_name: g("Full Name"),
        email: em,
        department: g("Department"),
        programme: g("Programme"),
        academic_year: g("Year"),
        semester: g("Semester"),
        batch: g("Batch"),
        errs,
      };
    });

    const validCount = stagedImportRows.filter((r) => !r.errs.length).length;
    global.dvUi.setText(
      "impSummary",
      `${stagedImportRows.length} rows parsed: ${validCount} ready to provision, ${stagedImportRows.length - validCount} skipped.`,
    );
    const btn = document.getElementById("impConfirm");
    if (btn) btn.disabled = validCount === 0;

    const impTb = document.getElementById("impTable");
    if (impTb) {
      impTb.innerHTML = stagedImportRows
        .map(
          (r) =>
            `<tr><td>${r.rowNum}</td><td>${esc(r.student_id) || "—"}</td><td>${esc(r.full_name) || "—"}</td><td>${
              r.errs.length
                ? '<span class="badge badge-danger">' + esc(r.errs.join("; ")) + "</span>"
                : '<span class="badge badge-success">Valid</span>'
            }</td></tr>`,
        )
        .join("");
    }
    global.openModal?.("modalImport");
  };

  global.confirmImport = async function confirmImport() {
    const valid = stagedImportRows.filter((r) => !r.errs.length);
    if (!valid.length) return;

    const btn = document.getElementById("impConfirm");
    if (btn) btn.disabled = true;

    let totalCreated = 0;
    let totalFailed = 0;
    const errors = [];

    try {
      // Edge Function accepts max 200 rows per batch
      for (let i = 0; i < valid.length; i += 200) {
        const chunk = valid.slice(i, i + 200).map((r) => ({
          student_id: r.student_id,
          password: r.password,
          full_name: r.full_name,
          email: r.email,
          department: r.department,
          programme: r.programme,
          academic_year: r.academic_year,
          semester: r.semester,
          batch: r.batch,
        }));
        const res = await global.dvApi.adminProvisionStudents(chunk, redirectUrl());
        totalCreated += Number(res.created || 0);
        totalFailed += Number(res.failed || 0);
        for (const item of res.results || []) {
          if (item.status === "failed") {
            errors.push(`${item.student_id}: ${item.error || "failed"}`);
          }
        }
      }

      // Immediately discard passwords from memory after provisioning
      stagedImportRows = [];
      global.closeModal?.("modalImport");
      global.showToast?.(
        `Provisioning finished: ${totalCreated} created, ${totalFailed} failed.`,
        totalFailed > 0 ? "info" : "success",
      );
      if (errors.length) {
        window.alert(`Some rows failed during server provisioning:\n\n${errors.slice(0, 15).join("\n")}`);
      }
      await global.renderAdminStudentsTable(true);
      await global.renderAdminDashboard?.();
    } catch (err) {
      stagedImportRows = [];
      global.showToast?.(err?.message || "Student provisioning failed.", "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  global.exportStudentsExcel = function exportStudentsExcel() {
    if (!cachedStudents.length) {
      global.showToast?.("No student rows loaded to export.", "error");
      return;
    }
    const rows = cachedStudents.map((s) => ({
      "Student ID": s.studentId,
      "Full Name": s.fullName,
      Email: s.email,
      Department: s.department,
      Programme: s.programme,
      Year: s.academicYear,
      "Account Status": ACCT_LABEL[s.accountStatus] || s.accountStatus,
      "Email Verified": s.emailVerifiedAt ? global.formatDateTime(s.emailVerifiedAt) : "Pending",
      "Elections Voted": s.votedCount,
    }));
    global.downloadExcelCsv?.("digital-vote-students.csv", rows);
  };

  /* ===== VOTING MONITOR ===== */

  global.renderMonitor = async function renderMonitor() {
    const tb = document.getElementById("monitorSessionsTable");
    if (!tb || !global.state?.isAdmin) return;

    try {
      const data = await global.dvApi.fetchAdminMonitorData();
      cachedMonitor = data;
      global.dvUi.setText("mnActive", data.activeCount.toLocaleString());
      global.dvUi.setText("mnSuspended", data.suspendedCount.toLocaleString());
      global.dvUi.setText("mnVotes", data.totalVotesCast.toLocaleString());

      const esc = global.dvUi.esc;
      const sessions = data.sessions || [];
      if (!sessions.length) {
        tb.innerHTML =
          '<tr><td colspan="6" class="text-muted" style="text-align:center;padding:2rem">No voting sessions recorded yet. Candidate choices are never displayed.</td></tr>';
        return;
      }

      tb.innerHTML = sessions
        .map((s) => {
          const canReset = s.isLive && !s.ballotAccepted;
          const resetBtn = canReset
            ? `<button class="btn btn-outline btn-sm" onclick="adminResetVoter('${esc(s.electionId)}','${esc(s.studentUserId)}','${esc(s.studentId)}')" title="Reset unsubmitted session"><i data-lucide="rotate-ccw" style="width:13px;height:13px"></i> Reset</button>`
            : s.ballotAccepted
            ? '<span class="badge badge-success">Ballot Accepted</span>'
            : '<span class="text-xs text-muted">—</span>';

          return `<tr>
            <td class="font-medium td-sub">${esc(s.studentId)}</td>
            <td data-label="Election">${esc(s.electionTitle)}</td>
            <td data-label="Status"><span class="badge ${SESS_BADGE[s.status] || "badge-neutral"}">${esc(s.status)}</span>${s.warningCount ? ` <span class="text-xs text-muted">(${s.warningCount} warns)</span>` : ""}</td>
            <td class="text-sm" data-label="Started">${esc(global.formatDateTime(s.startedAt))}</td>
            <td class="text-sm" data-label="Last Event">${esc(global.formatDateTime(s.lastSeenAt))}</td>
            <td data-label="Actions">${resetBtn}</td>
          </tr>`;
        })
        .join("");

      setTimeout(() => global.lucide?.createIcons(), 50);
    } catch (err) {
      tb.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--danger)">${global.dvUi.esc(err?.message || "Failed to load voting monitor.")}</td></tr>`;
    }
  };

  global.adminResetVoter = function adminResetVoter(electionId, studentUserId, studentId) {
    if (!global.state?.isAdmin) return;
    global.askConfirm(
      `Reset unsubmitted voting session for ${studentId}?`,
      "Only unsubmitted live sessions can be reset. If a ballot was already accepted, the database blocks any second vote.",
      "Reset Session",
      async (reason) => {
        try {
          await global.dvApi.adminResetVoterSession(Number(electionId), studentUserId, reason);
          global.showToast?.(`Unsubmitted session reset for ${studentId}.`, "success");
          await global.renderMonitor();
          await global.renderAdminDashboard?.();
        } catch (err) {
          global.showToast?.(err?.message || "Could not reset session.", "error");
        }
      },
      true,
    );
  };

  /* ===== PROCTORING & SECURITY ALERTS ===== */

  global.renderSecurityAlerts = async function renderSecurityAlerts() {
    const tb = document.getElementById("alertsTable");
    if (!tb || !global.state?.isAdmin) return;
    const esc = global.dvUi.esc;

    try {
      cachedAlerts = await global.dvApi.fetchAdminProctoringData();
      if (!cachedAlerts.length) {
        tb.innerHTML =
          '<tr><td colspan="7" class="text-muted" style="text-align:center;padding:2rem">No proctoring signals recorded yet.</td></tr>';
        return;
      }

      tb.innerHTML = cachedAlerts
        .map((a) => {
          const isPendingReview = a.reviewStatus === "open" || a.reviewStatus === "under_review";
          const canReactivate =
            isPendingReview && !a.ballotAccepted && (a.sessionStatus === "paused" || a.sessionStatus === "suspended");

          const actionBtns = isPendingReview
            ? `<div class="table-actions">
                ${
                  canReactivate
                    ? `<button onclick="alertAction(${Number(a.id)},'reactivate')" title="Reactivate session" aria-label="Reactivate session"><i data-lucide="play" style="width:14px;height:14px"></i></button>`
                    : ""
                }
                <button onclick="alertAction(${Number(a.id)},'false_positive')" title="Mark false positive" aria-label="Mark false positive"><i data-lucide="check-circle" style="width:14px;height:14px"></i></button>
                <button class="danger-btn" onclick="alertAction(${Number(a.id)},'confirm_violation')" title="Confirm violation (revokes unsubmitted session only)" aria-label="Confirm violation"><i data-lucide="shield-x" style="width:14px;height:14px"></i></button>
              </div>`
            : `<span class="text-xs text-muted">${esc(a.reviewNote || "Reviewed")}</span>`;

          return `<tr>
            <td class="text-sm td-primary" data-label="Time">${esc(global.formatDateTime(a.createdAt))}</td>
            <td class="font-medium" data-label="Student ID">${esc(a.studentId)}</td>
            <td data-label="Election">${esc(a.electionTitle)}</td>
            <td data-label="Event">${esc(a.eventType)}${a.ballotAccepted ? ' <span class="badge badge-success">Ballot Accepted</span>' : ""}</td>
            <td data-label="Level"><span class="badge ${a.severity >= 3 ? "badge-danger" : a.severity === 2 ? "badge-warning" : "badge-info"}">Level ${a.severity}</span></td>
            <td data-label="Review"><span class="badge ${PROCTOR_STATUS_BADGE[a.reviewStatus] || "badge-neutral"}">${esc(PROCTOR_STATUS_LABEL[a.reviewStatus] || a.reviewStatus)}</span></td>
            <td data-label="Actions">${actionBtns}</td>
          </tr>`;
        })
        .join("");

      setTimeout(() => global.lucide?.createIcons(), 50);
    } catch (err) {
      tb.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--danger)">${esc(err?.message || "Failed to load alerts.")}</td></tr>`;
    }
  };

  global.alertAction = function alertAction(eventId, action) {
    const a = cachedAlerts.find((x) => Number(x.id) === Number(eventId));
    if (!a || !global.state?.isAdmin) return;

    if (action === "reactivate" && a.ballotAccepted) {
      global.showToast?.("Cannot reactivate: a ballot was already accepted for this voter.", "error");
      return;
    }

    const titles = {
      reactivate: "Reactivate paused/suspended session?",
      false_positive: "Mark security alert as false positive?",
      confirm_violation: "Confirm violation on this alert?",
    };
    const texts = {
      reactivate: "Restores the unsubmitted voting session. A second vote is strictly impossible if already cast.",
      false_positive: "Records this signal as a false positive in the audit log.",
      confirm_violation: "Revokes any unsubmitted live session. An already accepted ballot is NEVER deleted or invalidated.",
    };
    const labels = {
      reactivate: "Reactivate",
      false_positive: "Mark False Positive",
      confirm_violation: "Confirm Violation",
    };

    global.askConfirm(
      titles[action] || "Review proctoring alert?",
      texts[action] || "Your decision and reason are recorded in the audit log.",
      labels[action] || "Confirm",
      async (note) => {
        try {
          await global.dvApi.reviewProctoringEvent(eventId, action, note);
          global.showToast?.("Proctoring alert reviewed and logged.", "success");
          await global.renderSecurityAlerts();
          await global.renderAdminDashboard?.();
          await global.renderMonitor?.();
        } catch (err) {
          global.showToast?.(err?.message || "Failed to record review.", "error");
        }
      },
      true,
    );
  };

  /* ===== ADMIN PROFILE & SETTINGS ===== */

  let loadedSettings = {};

  global.renderAdminProfile = async function renderAdminProfile() {
    if (!global.state?.isAdmin) return;
    try {
      const { user, profile, settings } = await global.dvApi.fetchAdminSettingsAndProfile();
      loadedSettings = settings || {};

      const nameEl = document.getElementById("adminProfileName");
      const emailEl = document.getElementById("adminProfileEmail");
      const phoneEl = document.getElementById("adminProfilePhone");
      const deptEl = document.getElementById("adminProfileDept");
      const dispEl = document.getElementById("profileDisplayName");
      const topNameEl = document.getElementById("adminTopName");
      const lastLoginEl = document.getElementById("adminProfileLastLogin");

      const displayName = profile.full_name || "Election Administrator";
      if (dispEl) dispEl.textContent = displayName;
      if (topNameEl) topNameEl.textContent = displayName;
      if (nameEl) nameEl.value = displayName;
      if (emailEl) emailEl.value = user.email || "";
      if (phoneEl) phoneEl.value = profile.phone || "";
      if (deptEl) deptEl.value = profile.department || "";
      if (lastLoginEl) {
        const ts = user.last_sign_in_at ? global.formatDateTime(user.last_sign_in_at) : "Active session";
        const emailStatus = user.email_confirmed_at ? "Email Verified" : "Email Unverified";
        lastLoginEl.textContent = `Administrator (${emailStatus}) · Last sign-in: ${ts}`;
      }

      const fallbackAvatar = global.dvUi.initialsAvatarDataUrl(displayName);
      let avatarSrc = fallbackAvatar;
      if (profile.avatar_url) {
        const signed = await global.dvApi.getSignedAvatarUrl(profile.avatar_url).catch(() => null);
        if (signed) avatarSrc = signed;
      }
      const topImg = document.getElementById("adminTopProfileImg");
      const profImg = document.getElementById("adminProfileImg");
      if (topImg) topImg.src = avatarSrc;
      if (profImg) profImg.src = avatarSrc;
    } catch (err) {
      global.showToast?.(err?.message || "Failed to load admin profile.", "error");
    }
  };

  global.saveAdminProfile = async function saveAdminProfile(ev) {
    ev.preventDefault();
    if (!global.state?.isAdmin) return;
    const fullName = (document.getElementById("adminProfileName")?.value || "").trim();
    const phone = (document.getElementById("adminProfilePhone")?.value || "").trim();
    const department = (document.getElementById("adminProfileDept")?.value || "").trim();
    if (!fullName) {
      global.showToast?.("Full name is required.", "error");
      return;
    }

    try {
      const updated = await global.dvApi.updateOwnAdminProfile({ fullName, phone, department });
      global.dvUi.setText("profileDisplayName", updated.full_name);
      global.dvUi.setText("adminTopName", updated.full_name);
      await global.dvAuth?.refreshSessionAndProfile?.();
      global.showToast?.("Administrator profile updated.", "success");
    } catch (err) {
      global.showToast?.(err?.message || "Failed to update profile.", "error");
    }
  };

  global.handleAdminProfilePhotoUpload = async function handleAdminProfilePhotoUpload(ev) {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = "";
    if (!file) return;
    try {
      const path = await global.dvApi.uploadOwnAvatar(file);
      const signed = await global.dvApi.getSignedAvatarUrl(path);
      if (signed) {
        const topImg = document.getElementById("adminTopProfileImg");
        const profImg = document.getElementById("adminProfileImg");
        if (topImg) topImg.src = signed;
        if (profImg) profImg.src = signed;
      }
      global.showToast?.("Administrator profile photo uploaded.", "success");
    } catch (err) {
      global.showToast?.(err?.message || "Could not upload profile photo.", "error");
    }
  };

  global.submitChangePassword = async function submitChangePassword(ev) {
    ev.preventDefault();
    if (!global.state?.isAdmin) return;
    const nw = document.getElementById("pwNew")?.value || "";
    const cf = document.getElementById("pwConfirm")?.value || "";
    if (nw.length < 8) {
      global.showToast?.("New password must be at least 8 characters.", "error");
      return;
    }
    if (nw !== cf) {
      global.showToast?.("New passwords do not match.", "error");
      return;
    }

    try {
      await global.dvApi.updateOwnPassword(nw);
      global.closeModal?.("modalChangePassword");
      ev.target.reset();
      global.showToast?.("Password updated in Supabase Auth.", "success");
    } catch (err) {
      global.showToast?.(err?.message || "Failed to update password.", "error");
    }
  };

  global.renderAdminSettings = async function renderAdminSettings() {
    if (!global.state?.isAdmin) return;
    try {
      const { settings } = await global.dvApi.fetchAdminSettingsAndProfile();
      loadedSettings = settings || {};
      const col = loadedSettings.college_identity || {};
      const cat = loadedSettings.academic_catalog || {};
      const proc = loadedSettings.proctoring_policy || {};
      const sec = loadedSettings.security_policies || {};

      const setVal = (id, v) => {
        const el = document.getElementById(id);
        if (el) el.value = v == null ? "" : String(v);
      };
      const setChk = (id, v) => {
        const el = document.getElementById(id);
        if (el) el.checked = !!v;
      };

      setVal("setCollegeName", col.college_name || "");
      setVal("setContactDomain", col.contact_domain || "");
      setVal("setContactPhone", col.contact_phone || "");
      setVal("setDeptsCsv", (cat.departments || []).join(", "));
      setVal("setYearsCsv", (cat.years || []).join(", "));
      setVal("setDefaultStartTime", cat.default_start_time || "09:00");
      setVal("setDefaultEndTime", cat.default_end_time || "16:00");
      setChk("setAnytimeLifecycle", cat.anytime_lifecycle !== false);
      setVal("setPauseThreshold", proc.pause_threshold ?? 2);
      setVal("setSuspendThreshold", proc.suspend_threshold ?? 4);
      setVal("setRetentionDays", proc.retention_days ?? 30);
      setChk("setTwoPersonPublish", sec.require_two_person_publish);
    } catch {
      // Settings panel still opens cleanly even if background hydration fails
    }
  };

  global.openSystemSettingsModal = async function openSystemSettingsModal() {
    await global.renderAdminSettings();
    global.openModal?.("modalSystemSettings");
  };

  global.saveSystemPoliciesForm = async function saveSystemPoliciesForm(ev) {
    ev.preventDefault();
    if (!global.state?.isAdmin) return;

    const splitList = (val) =>
      String(val || "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);

    const collegeIdentity = {
      ...(loadedSettings.college_identity || {}),
      college_name: (document.getElementById("setCollegeName")?.value || "").trim(),
      contact_domain: (document.getElementById("setContactDomain")?.value || "").trim(),
      contact_phone: (document.getElementById("setContactPhone")?.value || "").trim(),
    };
    const academicCatalog = {
      ...(loadedSettings.academic_catalog || {}),
      departments: splitList(document.getElementById("setDeptsCsv")?.value),
      years: splitList(document.getElementById("setYearsCsv")?.value),
      default_start_time: document.getElementById("setDefaultStartTime")?.value || "09:00",
      default_end_time: document.getElementById("setDefaultEndTime")?.value || "16:00",
      anytime_lifecycle: !!document.getElementById("setAnytimeLifecycle")?.checked,
    };
    const proctoringPolicy = {
      ...(loadedSettings.proctoring_policy || {}),
      webcam_enabled: false,
      av_recording_enabled: false,
      voting_only: true,
      pause_threshold: Math.max(1, Number(document.getElementById("setPauseThreshold")?.value || 2)),
      suspend_threshold: Math.max(2, Number(document.getElementById("setSuspendThreshold")?.value || 4)),
      retention_days: Math.max(1, Number(document.getElementById("setRetentionDays")?.value || 30)),
    };
    const securityPolicies = {
      ...(loadedSettings.security_policies || {}),
      require_two_person_publish: !!document.getElementById("setTwoPersonPublish")?.checked,
    };

    try {
      await Promise.all([
        global.dvApi.saveSystemSetting("college_identity", collegeIdentity),
        global.dvApi.saveSystemSetting("academic_catalog", academicCatalog),
        global.dvApi.saveSystemSetting("proctoring_policy", proctoringPolicy),
        global.dvApi.saveSystemSetting("security_policies", securityPolicies),
      ]);
      global.closeModal?.("modalSystemSettings");
      global.showToast?.("College & election settings saved to Supabase.", "success");
      await global.refreshPublicData?.();
    } catch (err) {
      global.showToast?.(err?.message || "Failed to save system settings.", "error");
    }
  };

  global.runBackup = async function runBackup() {
    if (!global.state?.isAdmin) return;
    try {
      const [settingsRes, elections, auditLogs] = await Promise.all([
        global.dvApi.fetchAdminSettingsAndProfile(),
        global.dvApi.fetchAdminElections(),
        global.dvApi.fetchAdminAuditLogs(),
      ]);
      const snapshot = {
        exported_at: new Date().toISOString(),
        note: "Non-ballot administrative metadata snapshot. Anonymous ballots in private.ballots are strictly excluded.",
        system_settings: settingsRes.settings,
        elections,
        audit_logs_count: auditLogs.length,
        audit_logs: auditLogs,
      };
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `digital-vote-metadata-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      global.showToast?.("Non-ballot metadata snapshot exported.", "success");
    } catch (err) {
      global.showToast?.(err?.message || "Failed to export snapshot.", "error");
    }
  };
})(window);
