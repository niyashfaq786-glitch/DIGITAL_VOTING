/**
 * Digital Vote Admin Operations Module (Phase 9)
 * Powers Dashboard aggregates, Student Management & CSV/XLSX Provisioning,
 * Live Voting Monitor, Proctoring & Security Alerts Review, Admin Profile, and System Settings.
 */
(function (global) {
  "use strict";

  const ACCT_LABEL = {
    active: "Active",
    disabled: "Disabled",
  };
  const ACCT_BADGE = {
    active: "badge-success",
    disabled: "badge-danger",
  };

  const DEFAULT_DEPARTMENTS = [
    "Computer Science and Technology",
    "Electronics Engineering",
    "Mechanical Engineering",
    "Civil Engineering",
    "Electrical and Electronics Engineering",
    "Information Technology",
    "Instrumentation Engineering",
    "Computer Hardware Engineering",
    "Automobile Engineering",
  ];
  const DEFAULT_YEARS = ["1st", "2nd", "3rd", "4th", "5th", "6th"];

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
    SUSPENDED_PENDING_REVIEW: "badge-danger",
    ACCESS_SUSPENDED: "badge-danger",
    REVOTE_AUTHORIZED: "badge-info",
    WITHDRAWN: "badge-neutral",
    completed: "badge-info",
    revoked: "badge-danger",
    expired: "badge-neutral",
    cancelled: "badge-neutral",
  };

  const IMP_COLS = ["Student ID", "Password", "Full Name", "Department", "Year"];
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
      global.updateAdminBellBadge?.(stats);
    } catch (err) {
      global.showToast?.(err?.message || "Failed to load dashboard totals.", "error");
    }
  };

  /* ===== STUDENT MANAGEMENT & PROVISIONING ===== */

  function syncStudentFilterOptions(catalog) {
    const deptSel = document.getElementById("filterDept");
    const yearSel = document.getElementById("filterYear");
    const esc = global.dvUi.esc;

    const depts =
      Array.isArray(catalog?.departments) && catalog.departments.length
        ? catalog.departments
        : DEFAULT_DEPARTMENTS;
    if (deptSel) {
      const cur = deptSel.value;
      deptSel.innerHTML =
        '<option value="">All Departments</option>' +
        depts.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join("");
      deptSel.value = cur;
    }

    const years =
      Array.isArray(catalog?.years) && catalog.years.length >= 6
        ? catalog.years
        : DEFAULT_YEARS;
    if (yearSel) {
      const cur = yearSel.value;
      yearSel.innerHTML =
        '<option value="">All Years</option>' +
        years.map((y) => `<option value="${esc(y)}">${esc(y)}</option>`).join("");
      yearSel.value = cur;
    }
  }

  function renderStudentRowsFromCache() {
    const tb = document.getElementById("adminStudentsTable");
    if (!tb) return;
    const esc = global.dvUi.esc;

    let activeCount = 0;
    let disabledCount = 0;
    for (const s of cachedStudents) {
      if (s.accountStatus === "disabled") disabledCount++;
      else activeCount++;
    }
    global.dvUi.setText("stTotal", cachedStudents.length);
    global.dvUi.setText("stVerified", activeCount);
    global.dvUi.setText("stPending", 0);
    global.dvUi.setText("stDisabled", disabledCount);

    const q = (document.getElementById("studentSearch")?.value || "").trim().toLowerCase();
    const fd = document.getElementById("filterDept")?.value || "";
    const fy = document.getElementById("filterYear")?.value || "";
    const fa = document.getElementById("filterAcct")?.value || "";
    const fv = document.getElementById("filterVoted")?.value || "";

    const rows = cachedStudents.filter((s) => {
      if (q && !s.fullName.toLowerCase().includes(q) && !s.studentId.toLowerCase().includes(q)) return false;
      if (fd && s.department !== fd) return false;
      if (fy && s.academicYear !== fy) return false;
      if (fa && fa !== s.accountStatus) return false;
      if (fv === "voted" && !s.hasVotedAny) return false;
      if (fv === "not-voted" && s.hasVotedAny) return false;
      return true;
    });

    if (!rows.length) {
      tb.innerHTML =
        '<tr><td colspan="8" class="text-muted" style="text-align:center;padding:2rem">No matching students found. Import a roster or adjust filters.</td></tr>';
      global.syncStudentBulkSelection?.();
      return;
    }

    tb.innerHTML = rows
      .map((s) => {
        const uidAttr = esc(s.userId);
        const btn = (fn, title, icon) =>
          `<button onclick="${fn}('${uidAttr}')" title="${title}" aria-label="${title}"><i data-lucide="${icon}" style="width:14px;height:14px"></i></button>`;
        const toggleBtn =
          s.accountStatus === "disabled"
            ? `<button onclick="studentAction('${uidAttr}','enable')" title="Enable account" aria-label="Enable account"><i data-lucide="user-check" style="width:14px;height:14px"></i></button>`
            : `<button onclick="studentAction('${uidAttr}','disable')" title="Disable account" aria-label="Disable account"><i data-lucide="user-x" style="width:14px;height:14px"></i></button>`;
        const resetPwBtn = `<button onclick="studentAction('${uidAttr}','reset')" title="Controlled password reset" aria-label="Controlled password reset"><i data-lucide="key" style="width:14px;height:14px"></i></button>`;
        const revokeBtn = `<button onclick="studentAction('${uidAttr}','revoke')" title="Revoke active sessions" aria-label="Revoke active sessions"><i data-lucide="log-out" style="width:14px;height:14px"></i></button>`;
        const deleteBtn = `<button class="danger-btn" onclick="studentAction('${uidAttr}','delete')" title="Delete student permanently" aria-label="Delete student"><i data-lucide="trash-2" style="width:14px;height:14px"></i></button>`;
        const editBtn = btn("openEditStudentModal", "Correct student identity", "edit-3");

        return `<tr>
          <td style="width:36px"><input type="checkbox" class="stu-row-cb" value="${uidAttr}" onchange="syncStudentBulkSelection()" aria-label="Select ${esc(s.studentId)}"></td>
          <td class="font-medium td-sub">${esc(s.studentId)}</td>
          <td class="td-primary" data-label="Name">${esc(s.fullName)}</td>
          <td data-label="Department">${esc(s.department)}</td>
          <td data-label="Year">${esc(s.academicYear)}</td>
          <td data-label="Account"><span class="badge ${ACCT_BADGE[s.accountStatus] || "badge-success"}">${esc(ACCT_LABEL[s.accountStatus] || "Active")}</span></td>
          <td data-label="Voted">${s.hasVotedAny ? `<span class="badge badge-success">Voted (${s.votedCount})</span>` : '<span class="badge badge-neutral">Not Voted</span>'}</td>
          <td data-label="Actions"><div class="table-actions">${toggleBtn}${editBtn}${resetPwBtn}${revokeBtn}${deleteBtn}</div></td>
        </tr>`;
      })
      .join("");

    global.syncStudentBulkSelection?.();
    global.dvUi.refreshIcons(tb);
  }

  global.syncStudentBulkSelection = function syncStudentBulkSelection() {
    const boxes = [...document.querySelectorAll(".stu-row-cb")];
    const checked = boxes.filter((b) => b.checked);
    const hdr = document.getElementById("stuSelectAll");
    const delBtn = document.getElementById("stuBulkDeleteBtn");
    const selAllBtn = document.getElementById("stuSelectAllBtn");
    if (hdr) {
      hdr.checked = boxes.length > 0 && checked.length === boxes.length;
      hdr.indeterminate = checked.length > 0 && checked.length < boxes.length;
    }
    if (delBtn) {
      delBtn.disabled = checked.length === 0;
      delBtn.innerHTML = `<i data-lucide="trash-2" style="width:15px;height:15px"></i> Delete Selected (${checked.length})`;
      global.dvUi.refreshIcons(delBtn);
    }
    if (selAllBtn) {
      const allChecked = boxes.length > 0 && checked.length === boxes.length;
      selAllBtn.innerHTML = `<i data-lucide="${allChecked ? "square" : "check-square"}" style="width:15px;height:15px"></i> ${allChecked ? "Clear Selection" : "Select All"}`;
      global.dvUi.refreshIcons(selAllBtn);
    }
  };

  global.toggleAllStudentsSelect = function toggleAllStudentsSelect(explicitChecked) {
    const boxes = [...document.querySelectorAll(".stu-row-cb")];
    if (!boxes.length) return;
    const allChecked = boxes.every((b) => b.checked);
    const target = typeof explicitChecked === "boolean" ? explicitChecked : !allChecked;
    boxes.forEach((b) => {
      b.checked = target;
    });
    global.syncStudentBulkSelection();
  };

  global.bulkDeleteStudents = function bulkDeleteStudents() {
    if (!global.state?.isAdmin) return;
    const selectedIds = [...document.querySelectorAll(".stu-row-cb:checked")].map((b) => b.value).filter(Boolean);
    if (!selectedIds.length) {
      global.showToast?.("Select at least one student to delete.", "info");
      return;
    }
    global.askConfirm(
      `Delete ${selectedIds.length} selected student(s)?`,
      "Permanently deletes the selected Student IDs, login accounts, nominations, and unsubmitted sessions. Any student already registered as an election candidate is automatically protected.",
      `Delete ${selectedIds.length} Students`,
      async (reason) => {
        const delBtn = document.getElementById("stuBulkDeleteBtn");
        if (delBtn) delBtn.disabled = true;
        try {
          const res = await global.dvApi.adminDeleteStudents(selectedIds, reason);
          const msg =
            res.failed_count > 0
              ? `Deleted ${res.deleted_count} student(s); ${res.failed_count} skipped (registered candidate).`
              : `Deleted ${res.deleted_count} student account(s) permanently.`;
          global.showToast?.(msg, res.failed_count > 0 ? "info" : "success");
          await global.renderAdminStudentsTable(true);
          Promise.allSettled([global.renderAdminDashboard?.()]);
        } catch (err) {
          global.showToast?.(err?.message || "Bulk delete failed.", "error");
        } finally {
          global.syncStudentBulkSelection?.();
        }
      },
      true,
    );
  };

  let studentsLoadedOnce = false;
  global.renderAdminStudentsTable = async function renderAdminStudentsTable(forceReload) {
    const tb = document.getElementById("adminStudentsTable");
    if (!tb) return;

    if (!global.state?.isAdmin) {
      tb.innerHTML = '<tr><td colspan="8" class="text-muted" style="text-align:center;padding:2rem">Admin session required.</td></tr>';
      return;
    }

    if (!studentsLoadedOnce || forceReload === true) {
      if (!cachedStudents.length) {
        tb.innerHTML = '<tr><td colspan="8" class="text-muted" style="text-align:center;padding:2rem">Loading students...</td></tr>';
      } else {
        renderStudentRowsFromCache();
      }
      try {
        const res = await global.dvApi.fetchAdminStudentsData();
        cachedStudents = res.students || [];
        cachedCatalog = res.catalog || {};
        cachedCollege = res.collegeIdentity || {};
        studentsLoadedOnce = true;
        syncStudentFilterOptions(cachedCatalog);
      } catch (err) {
        tb.innerHTML = `<tr><td colspan="8" style="text-align:center;color:var(--danger)">${global.dvUi.esc(err?.message || "Failed to load students.")}</td></tr>`;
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
      delete: `Delete student ${student.studentId} permanently?`,
    };
    const texts = {
      disable: "Disabling immediately blocks login and revokes any unsubmitted voting session. Existing ballots are never affected.",
      enable: "Restores student account access according to email verification state.",
      reset: "Generates a new temporary numeric password via the Edge Function and revokes old sessions. Existing passwords are never viewable.",
      revoke: "Forces global sign-out for this student account across all browsers.",
      delete: "Permanently deletes this Student ID, login account, nominations, and unsubmitted sessions. Blocked only if the student is already a published/registered election candidate.",
    };

    global.askConfirm(
      titles[action] || "Confirm student action?",
      texts[action] || "This action is recorded in the audit log.",
      action === "delete" ? "Delete Permanently" : "Confirm",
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
          } else if (action === "delete") {
            await global.dvApi.adminDeleteStudent(student.userId, reason);
            global.showToast?.(`Student ${student.studentId} deleted permanently.`, "success");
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
      Department: "",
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
    const existingIds = new Set(cachedStudents.map((s) => s.studentId.toLowerCase()));

    stagedImportRows = raw.map((r, i) => {
      const normalized = {};
      for (const key of Object.keys(r || {})) {
        normalized[String(key).trim().toLowerCase().replace(/\s+/g, " ")] = r[key];
      }
      const g = (...aliases) => {
        for (const a of aliases) {
          const val = normalized[a.toLowerCase()];
          if (val != null && String(val).trim() !== "") return String(val).trim();
        }
        return "";
      };

      const sid = g("Student ID", "StudentID", "ID");
      const pw = g("Password", "Pass");
      const fullName = g("Full Name", "Name", "Student Name");
      const dept = g("Department", "Dept");
      const year = g("Year", "Academic Year");

      const errs = [];
      if (!sid) errs.push("Missing Student ID");
      if (!pw) errs.push("Missing Password");
      if (!fullName) errs.push("Missing Full Name");
      if (!dept) errs.push("Missing Department");
      if (!year) errs.push("Missing Year");
      if (pw && !/^\d{10,}$/.test(pw)) errs.push("Password must be at least 10 digits");
      if (sid && (seenIds.has(sid.toLowerCase()) || existingIds.has(sid.toLowerCase()))) errs.push("Duplicate Student ID");
      if (sid) seenIds.add(sid.toLowerCase());

      return {
        rowNum: i + 2,
        student_id: sid,
        password: pw,
        full_name: fullName,
        department: dept,
        academic_year: year,
        programme: g("Programme"),
        semester: g("Semester"),
        batch: g("Batch"),
        errs,
      };
    });

    const validCount = stagedImportRows.filter((r) => !r.errs.length).length;
    global.dvUi.setText(
      "impSummary",
      `${stagedImportRows.length} rows parsed: ${validCount} ready to provision (active immediately, no emails sent), ${stagedImportRows.length - validCount} skipped.`,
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
      for (let i = 0; i < valid.length; i += 200) {
        const chunk = valid.slice(i, i + 200).map((r) => ({
          student_id: r.student_id,
          password: r.password,
          full_name: r.full_name,
          department: r.department,
          academic_year: r.academic_year,
          programme: r.programme || undefined,
          semester: r.semester || undefined,
          batch: r.batch || undefined,
        }));
        const res = await global.dvApi.adminProvisionStudents(chunk);
        totalCreated += Number(res.created || 0);
        totalFailed += Number(res.failed || 0);
        for (const item of res.results || []) {
          if (item.status === "failed") {
            errors.push(`${item.student_id}: ${item.error || "failed"}`);
          }
        }
      }

      stagedImportRows = [];
      global.closeModal?.("modalImport");
      global.showToast?.(
        `Provisioning finished: ${totalCreated} active student(s) created, ${totalFailed} failed.`,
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
      Department: s.department,
      Year: s.academicYear,
      "Account Status": ACCT_LABEL[s.accountStatus] || s.accountStatus,
      "Elections Voted": s.votedCount,
    }));
    global.downloadExcelCsv?.("digital-vote-students.csv", rows);
  };

  /* ===== VOTING MONITOR & SESSION DETAILS ===== */

  function syncMonitorAndAlertElectionOptions(items, selectId) {
    const sel = document.getElementById(selectId);
    if (!sel) return;
    const esc = global.dvUi.esc;
    const cur = sel.value;
    const map = new Map();
    for (const x of items || []) {
      if (x.electionId && !map.has(String(x.electionId))) {
        map.set(String(x.electionId), x.electionTitle || `Election #${x.electionId}`);
      }
    }
    sel.innerHTML =
      '<option value="">All Elections</option>' +
      [...map.entries()].map(([id, title]) => `<option value="${esc(id)}">${esc(title)}</option>`).join("");
    if (cur && map.has(cur)) sel.value = cur;
  }

  let currentMonitorStatusFilter = "all";

  global.setMonitorStatusFilter = function setMonitorStatusFilter(statusKey, btn) {
    currentMonitorStatusFilter = statusKey || "all";
    if (btn) {
      btn.parentElement?.querySelectorAll(".btn").forEach((b) => {
        b.className = "btn btn-outline btn-sm";
      });
      btn.className = "btn btn-primary btn-sm";
    }
    global.filterMonitorRows();
  };

  global.filterMonitorRows = function filterMonitorRows() {
    const tb = document.getElementById("monitorSessionsTable");
    if (!tb || !cachedMonitor) return;
    const esc = global.dvUi.esc;
    const q = (document.getElementById("monitorSearch")?.value || "").trim().toLowerCase();
    const elFilter = document.getElementById("monitorElectionFilter")?.value || "";

    const allSessions = cachedMonitor.sessions || [];
    const filtered = allSessions.filter((s) => {
      if (currentMonitorStatusFilter === "active" && !["active", "paused"].includes(s.status)) return false;
      if (
        currentMonitorStatusFilter === "suspended" &&
        !["suspended", "SUSPENDED_PENDING_REVIEW", "ACCESS_SUSPENDED"].includes(s.status)
      ) {
        return false;
      }
      if (currentMonitorStatusFilter === "completed" && s.status !== "completed") return false;
      if (
        currentMonitorStatusFilter === "ended" &&
        !["revoked", "expired", "cancelled", "WITHDRAWN", "REVOTE_AUTHORIZED"].includes(s.status)
      ) {
        return false;
      }
      if (elFilter && String(s.electionId) !== String(elFilter)) return false;
      if (q) {
        const hay = `${s.studentId} ${s.studentName || ""} ${s.electionTitle} ${s.status}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      tb.innerHTML =
        '<tr><td colspan="6" class="text-muted" style="text-align:center;padding:2rem">No matching voting sessions. Candidate choices are never displayed.</td></tr>';
      return;
    }

    tb.innerHTML = filtered
      .map((s) => {
        const canReset = s.isLive && !s.ballotAccepted;
        const resetBtn = canReset
          ? `<button onclick="adminResetVoter('${esc(s.electionId)}','${esc(s.studentUserId)}','${esc(s.studentId)}')" title="Reset unsubmitted session" aria-label="Reset session"><i data-lucide="rotate-ccw" style="width:14px;height:14px"></i></button>`
          : "";
        const detailBtn = `<button onclick="openProctoringSessionDetail('${esc(s.id)}')" title="Session Details, History &amp; Recordings" aria-label="View Session Details"><i data-lucide="eye" style="width:14px;height:14px"></i></button>`;

        const sigSummary = [];
        if (s.tabSwitchCount) sigSummary.push(`tab:${s.tabSwitchCount}`);
        if (s.windowBlurCount) sigSummary.push(`blur:${s.windowBlurCount}`);
        if (s.fullscreenExitCount) sigSummary.push(`fs:${s.fullscreenExitCount}`);
        if (s.multiFaceCount) sigSummary.push(`multi:${s.multiFaceCount}`);
        if (s.faceAbsenceCount) sigSummary.push(`noface:${s.faceAbsenceCount}`);
        if (s.gazeAdvisoryCount) sigSummary.push(`gaze:${s.gazeAdvisoryCount}`);
        if (s.noiseAlertCount) sigSummary.push(`noise:${s.noiseAlertCount}`);
        const camMicMeta = `Cam:${s.cameraState || "—"} · Mic:${s.micState || "—"} · Rec:${s.recordingStatus || "DISABLED"}${s.recordingCount ? ` (${s.recordingCount})` : ""}`;

        return `<tr>
          <td class="font-medium td-sub">${esc(s.studentId)}<div class="text-xs text-muted">${esc(s.studentName || "")}</div></td>
          <td data-label="Election">${esc(s.electionTitle)}</td>
          <td data-label="Status">
            <span class="badge ${SESS_BADGE[s.status] || "badge-neutral"}">${esc(s.status)}</span>
            ${s.warningCount ? ` <span class="text-xs text-muted">(${s.warningCount} warns)</span>` : ""}
            ${s.ballotAccepted ? ' <span class="badge badge-success">Ballot Accepted</span>' : ""}
            <div class="text-xs text-muted">${esc(camMicMeta)}</div>
            ${sigSummary.length ? `<div class="text-xs text-muted">${esc(sigSummary.join(" · "))}</div>` : ""}
          </td>
          <td class="text-sm" data-label="Started">${esc(global.formatDateTime(s.startedAt))}</td>
          <td class="text-sm" data-label="Heartbeat">${esc(global.formatDateTime(s.lastSeenAt))}<div class="text-xs text-muted">${esc(s.deviceStatus || "ONLINE")} · ${esc(s.aiModelStatus || "IDLE")}</div></td>
          <td data-label="Actions"><div class="table-actions">${detailBtn}${resetBtn}</div></td>
        </tr>`;
      })
      .join("");

    global.dvUi.refreshIcons(tb);
  };

  global.renderMonitor = async function renderMonitor() {
    const tb = document.getElementById("monitorSessionsTable");
    if (!tb || !global.state?.isAdmin) return;

    try {
      const data = await global.dvApi.fetchAdminMonitorData();
      cachedMonitor = data;
      global.dvUi.setText("mnActive", data.activeCount.toLocaleString());
      global.dvUi.setText("mnSuspended", data.suspendedCount.toLocaleString());
      global.dvUi.setText("mnVotes", data.totalVotesCast.toLocaleString());
      syncMonitorAndAlertElectionOptions(data.sessions || [], "monitorElectionFilter");
      global.filterMonitorRows();
    } catch (err) {
      tb.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--danger)">${global.dvUi.esc(err?.message || "Failed to load voting monitor.")}</td></tr>`;
    }
  };

  let activePlaybackObjectUrl = null;

  global.playProctoringSegment = async function playProctoringSegment(segmentId) {
    const player = document.getElementById("procSegmentPlayer");
    const statusEl = document.getElementById("procPlaybackStatus");
    if (!player) return;
    if (statusEl) statusEl.textContent = "Decrypting AES-256-GCM segment and verifying SHA-256 checksum...";
    try {
      if (activePlaybackObjectUrl) {
        URL.revokeObjectURL(activePlaybackObjectUrl);
        activePlaybackObjectUrl = null;
      }
      const res = await global.dvApi.fetchDecryptedRecordingBlobUrl(segmentId);
      activePlaybackObjectUrl = res.url;
      player.src = res.url;
      player.style.display = "block";
      await player.play().catch(() => {});
      if (statusEl) {
        statusEl.innerHTML = `<span class="badge badge-success">SHA-256 Verified ✓</span> <span class="text-xs text-muted">${global.dvUi.esc(res.encryptionMode)} · ${global.dvUi.esc(res.sha256.slice(0, 16))}...</span>`;
      }
      global.showToast?.("Recording decrypted & integrity verified.", "success");
    } catch (err) {
      if (statusEl) statusEl.textContent = err?.message || "Could not decrypt segment.";
      global.showToast?.(err?.message || "Failed to play encrypted segment.", "error");
    }
  };

  global.openProctoringSessionDetail = async function openProctoringSessionDetail(sessionId) {
    const box = document.getElementById("procSessionDetailContent");
    if (!box || !global.state?.isAdmin || !sessionId) return;
    const esc = global.dvUi.esc;
    if (activePlaybackObjectUrl) {
      URL.revokeObjectURL(activePlaybackObjectUrl);
      activePlaybackObjectUrl = null;
    }
    box.innerHTML = '<p class="text-muted" style="text-align:center;padding:2rem">Loading proctoring session details...</p>';
    global.openModal?.("modalProctoringSessionDetail");

    try {
      const detail = await global.dvApi.fetchAdminProctoringSessionDetail(sessionId);
      const s = detail?.session || {};
      const events = detail?.events || [];
      const history = detail?.reviewHistory || [];
      const segments = detail?.recordingSegments || [];

      const row = (k, v) => `<div class="sd-row"><span class="sd-label">${esc(k)}</span><span class="sd-value">${v}</span></div>`;

      const eventsHtml = events.length
        ? events
            .map(
              (ev) => `<div style="padding:0.5rem 0;border-bottom:1px solid var(--border)">
                <div style="display:flex;justify-content:space-between;gap:0.5rem;flex-wrap:wrap">
                  <strong>${esc(ev.eventType)}</strong>
                  <span class="badge ${ev.severity >= 3 ? "badge-danger" : ev.severity === 2 ? "badge-warning" : "badge-info"}">Level ${Number(ev.severity || 1)}</span>
                </div>
                <div class="text-xs text-muted">${esc(global.formatDateTime(ev.createdAt))} · Status: ${esc(ev.reviewStatus)}${ev.reviewerName ? ` · Reviewer: ${esc(ev.reviewerName)}` : ""}</div>
                ${ev.reviewNote ? `<div class="text-xs" style="margin-top:2px">Note: ${esc(ev.reviewNote)}</div>` : ""}
              </div>`,
            )
            .join("")
        : '<p class="text-xs text-muted">No proctoring signals logged for this session.</p>';

      const historyHtml = history.length
        ? history
            .map(
              (h) => `<div style="padding:0.5rem 0;border-bottom:1px solid var(--border)">
                <div style="display:flex;justify-content:space-between;gap:0.5rem;flex-wrap:wrap">
                  <strong>${esc(h.decision)}</strong>
                  <span class="text-xs text-muted">${esc(global.formatDateTime(h.createdAt))}</span>
                </div>
                <div class="text-xs text-muted">By: ${esc(h.decidedByName || "Administrator")} · Reason: ${esc(h.reason)}</div>
              </div>`,
            )
            .join("")
        : '<p class="text-xs text-muted">No admin decisions recorded yet.</p>';

      const segmentsHtml = segments.length
        ? segments
            .map(
              (seg) => `<div style="display:flex;align-items:center;justify-content:space-between;gap:0.5rem;padding:0.5rem 0;border-bottom:1px solid var(--border);flex-wrap:wrap">
                <div>
                  <div class="text-sm font-medium">Segment #${Number(seg.segmentIndex)} (${Math.round(Number(seg.byteSize || 0) / 1024)} KB · ${Math.round(Number(seg.durationMs || 0) / 1000)}s)</div>
                  <div class="text-xs text-muted">${esc(seg.encryptionMode)} · SHA-256: <code>${esc(String(seg.sha256Checksum || "").slice(0, 14))}...</code>${seg.deletedAt ? " · Purged" : ` · Expires ${esc(global.formatDateTime(seg.retentionExpiresAt))}`}</div>
                </div>
                ${
                  seg.deletedAt
                    ? '<span class="badge badge-neutral">Expired &amp; Deleted</span>'
                    : `<button type="button" class="btn btn-outline btn-sm" onclick="playProctoringSegment('${esc(seg.id)}')"><i data-lucide="play" style="width:13px;height:13px"></i> Verify &amp; Play</button>`
                }
              </div>`,
            )
            .join("")
        : '<p class="text-xs text-muted">No encrypted recording segments captured (recording off or no consent needed).</p>';

      box.innerHTML = `
        <h3 style="margin-bottom:0.25rem">Proctoring Session Details</h3>
        <p class="text-xs text-muted" style="margin-bottom:1rem">Session ID: <code>${esc(s.id)}</code> · Strictly no ballot or candidate choice data is stored or shown here.</p>
        <div style="margin-bottom:1rem">
          ${row("Student", `${esc(s.studentName)} (${esc(s.studentId)})`)}
          ${row("Election", esc(s.electionTitle))}
          ${row("Session Status", `<span class="badge ${SESS_BADGE[s.status] || "badge-neutral"}">${esc(s.status)}</span>`)}
          ${row("Session Mode", esc(s.sessionMode || "—"))}
          ${row("Camera / Mic / AI", `Cam: ${esc(s.cameraState)} · Mic: ${esc(s.micState)} · AI: ${esc(s.aiModelStatus)} · Net: ${esc(s.deviceStatus || "ONLINE")}`)}
          ${row("Recording Consent", `Video: ${s.recordingConsentGranted ? "Granted" : "No"} · Audio: ${s.audioRecordingConsentGranted ? "Granted" : "No"} · Status: ${esc(s.recordingStatus)}`)}
          ${row("Signal Counters", `Tab:${Number(s.tabSwitchCount || 0)} · Blur:${Number(s.windowBlurCount || 0)} · FS:${Number(s.fullscreenExitCount || 0)} · MultiFace:${Number(s.multiFaceCount || 0)} · NoFace:${Number(s.faceAbsenceCount || 0)} · Gaze:${Number(s.gazeAdvisoryCount || 0)} · Noise:${Number(s.noiseAlertCount || 0)}`)}
          ${row("Ballot Accepted", s.ballotAccepted ? '<span class="badge badge-success">Yes (Protected)</span>' : '<span class="badge badge-neutral">Not Submitted</span>')}
          ${s.suspensionReason ? row("Suspension Reason", esc(s.suspensionReason)) : ""}
          ${s.adminDecision ? row("Last Admin Decision", `${esc(s.adminDecision)} by ${esc(s.adminReviewerName || "Admin")} (${esc(global.formatDateTime(s.adminDecidedAt))})`) : ""}
        </div>
        <h4 style="font-size:0.9375rem;margin:1rem 0 0.5rem">Encrypted Recordings (AES-256-GCM)</h4>
        <div style="background:rgba(148,163,184,0.08);padding:0.75rem;border-radius:10px;margin-bottom:1rem">
          ${segmentsHtml}
          <div id="procPlaybackStatus" class="text-xs text-muted" style="margin-top:0.5rem"></div>
          <video id="procSegmentPlayer" controls style="display:none;width:100%;max-height:240px;border-radius:8px;margin-top:0.5rem;background:#000"></video>
        </div>
        <h4 style="font-size:0.9375rem;margin:1rem 0 0.5rem">Event Timeline (${events.length})</h4>
        <div style="max-height:180px;overflow-y:auto;padding-right:0.25rem;margin-bottom:1rem">${eventsHtml}</div>
        <h4 style="font-size:0.9375rem;margin:1rem 0 0.5rem">Complete Review History (${history.length})</h4>
        <div style="max-height:160px;overflow-y:auto;padding-right:0.25rem">${historyHtml}</div>
      `;
      global.dvUi.refreshIcons(box);
    } catch (err) {
      box.innerHTML = `<p style="color:var(--danger);padding:1.5rem;text-align:center">${esc(err?.message || "Failed to load session details.")}</p>`;
    }
  };

  global.runProctoringCleanup = async function runProctoringCleanup() {
    if (!global.state?.isAdmin) return;
    try {
      const res = await global.dvApi.cleanupExpiredProctoring(30);
      global.showToast?.(
        `Retention check complete: ${Number(res?.cleaned_segments || 0)} expired recording(s) deleted, ${Number(res?.finalized_stale_sessions || 0)} stale session(s) closed.`,
        "success",
      );
      await global.renderMonitor?.();
    } catch (err) {
      global.showToast?.(err?.message || "Could not run retention cleanup.", "error");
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

  global.populateProctoringPolicyElections = async function populateProctoringPolicyElections() {
    const sel = document.getElementById("procPolicyElection");
    if (!sel || !global.state?.isAdmin) return;
    try {
      const list = await global.dvApi.fetchAdminElections();
      const prev = sel.value;
      sel.innerHTML = (list || []).length
        ? list.map((e) => `<option value="${Number(e.id)}">${global.dvUi.esc(e.title)} (${global.dvUi.esc(e.status)})</option>`).join("")
        : '<option value="">No elections created</option>';
      if (prev && (list || []).some((e) => String(e.id) === String(prev))) {
        sel.value = prev;
      }
      if (sel.value) {
        await global.loadAdminProctoringPolicy(sel.value);
      }
    } catch {
      /* Policy editor remains usable even if list reload transiently fails */
    }
  };

  global.loadAdminProctoringPolicy = async function loadAdminProctoringPolicy(electionId) {
    const eid = Number(electionId || document.getElementById("procPolicyElection")?.value || 0);
    if (!eid || !global.state?.isAdmin) return;
    try {
      const pol = await global.dvApi.getElectionProctoringPolicy(eid);
      const setCb = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.checked = Boolean(val);
      };
      const setNum = (id, val) => {
        const el = document.getElementById(id);
        if (el && val !== undefined && val !== null) el.value = String(val);
      };
      setCb("procEnabled", pol?.proctoring_enabled !== false);
      setCb("procCamReq", pol?.camera_required !== false);
      setCb("procMicReq", pol?.microphone_required !== false);
      setCb("procAiFaceMon", pol?.ai_face_monitoring_enabled !== false);
      setCb("procMultiFaceMon", pol?.multiple_face_detection_enabled !== false);
      setCb("procGazeMon", pol?.gaze_advisory_enabled === true);
      setCb("procNoiseMon", pol?.background_noise_monitoring_enabled !== false);
      setCb("procBrowserMon", pol?.browser_monitoring_enabled !== false);
      setCb("procFsMon", pol?.fullscreen_monitoring_enabled !== false);
      setCb("procVidRec", pol?.video_recording_enabled === true);
      setCb("procAudRec", pol?.audio_recording_enabled === true);
      setNum("procTabMed", pol?.tab_switch_medium_threshold ?? 1);
      setNum("procTabHigh", pol?.tab_switch_high_threshold ?? 1);
      setNum("procFaceMedSec", pol?.face_absence_medium_seconds ?? 10);
      setNum("procFaceHighSec", pol?.face_absence_high_seconds ?? 25);
      setNum("procRetentionDays", pol?.recording_retention_days ?? 7);
    } catch (err) {
      global.showToast?.(err?.message || "Failed to load election proctoring policy.", "error");
    }
  };

  global.saveAdminProctoringPolicy = async function saveAdminProctoringPolicy(ev) {
    if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
    if (!global.state?.isAdmin) return;
    const eid = Number(document.getElementById("procPolicyElection")?.value || 0);
    if (!eid) {
      global.showToast?.("Select an election first.", "error");
      return;
    }
    const cb = (id, def) => {
      const el = document.getElementById(id);
      return el ? Boolean(el.checked) : def;
    };
    const num = (id, def) => Number(document.getElementById(id)?.value || def);
    try {
      await global.dvApi.upsertElectionProctoringPolicy(eid, {
        proctoring_enabled: cb("procEnabled", true),
        camera_required: cb("procCamReq", true),
        microphone_required: cb("procMicReq", true),
        ai_face_monitoring_enabled: cb("procAiFaceMon", true),
        multiple_face_detection_enabled: cb("procMultiFaceMon", true),
        gaze_advisory_enabled: cb("procGazeMon", false),
        background_noise_monitoring_enabled: cb("procNoiseMon", true),
        browser_monitoring_enabled: cb("procBrowserMon", true),
        fullscreen_monitoring_enabled: cb("procFsMon", true),
        video_recording_enabled: cb("procVidRec", false),
        audio_recording_enabled: cb("procAudRec", false),
        tab_switch_medium_threshold: num("procTabMed", 1),
        tab_switch_high_threshold: num("procTabHigh", 1),
        face_absence_medium_seconds: num("procFaceMedSec", 10),
        face_absence_high_seconds: num("procFaceHighSec", 25),
        recording_retention_days: num("procRetentionDays", 7),
      });
      global.showToast?.("Election proctoring policy saved.", "success");
    } catch (err) {
      global.showToast?.(err?.message || "Failed to save proctoring policy.", "error");
    }
  };

  global.filterSecurityAlerts = function filterSecurityAlerts() {
    const tb = document.getElementById("alertsTable");
    if (!tb || !global.state?.isAdmin) return;
    const esc = global.dvUi.esc;
    const q = (document.getElementById("alertSearch")?.value || "").trim().toLowerCase();
    const elFilter = document.getElementById("alertElectionFilter")?.value || "";
    const queueFilter = document.getElementById("alertQueueFilter")?.value || "all";

    const filtered = cachedAlerts.filter((a) => {
      if (elFilter && String(a.electionId) !== String(elFilter)) return false;
      const isPending = a.reviewStatus === "open" || a.reviewStatus === "under_review";
      const isSusp = ["paused", "suspended", "SUSPENDED_PENDING_REVIEW", "ACCESS_SUSPENDED", "revoked"].includes(a.sessionStatus);
      const evLow = String(a.eventType || "").toLowerCase();

      if (queueFilter === "suspended" && !(isSusp && !a.ballotAccepted)) return false;
      if (queueFilter === "pending" && !isPending) return false;
      if (queueFilter === "face" && !evLow.includes("face") && !evLow.includes("gaze") && !evLow.includes("obstruct")) return false;
      if (queueFilter === "noise" && !evLow.includes("noise") && !evLow.includes("audio")) return false;
      if (queueFilter === "browser" && !evLow.includes("tab") && !evLow.includes("blur") && !evLow.includes("focus") && !evLow.includes("fullscreen")) return false;

      if (q) {
        const hay = `${a.studentId} ${a.studentName || ""} ${a.electionTitle} ${a.eventType}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      tb.innerHTML =
        '<tr><td colspan="7" class="text-muted" style="text-align:center;padding:2rem">No proctoring signals match your filters.</td></tr>';
      return;
    }

    tb.innerHTML = filtered
      .map((a) => {
        const isPendingReview = a.reviewStatus === "open" || a.reviewStatus === "under_review";
        const isSuspended = ["paused", "suspended", "SUSPENDED_PENDING_REVIEW", "ACCESS_SUSPENDED", "revoked"].includes(a.sessionStatus);
        const canReactivate = !a.ballotAccepted && isSuspended;
        const viewBtn = `<button onclick="openProctoringSessionDetail('${esc(a.votingSessionId)}')" title="Session Details, History &amp; Recordings" aria-label="View Session"><i data-lucide="eye" style="width:14px;height:14px"></i></button>`;

        const actionBtns = `<div class="table-actions">
          ${viewBtn}
          ${
            canReactivate
              ? `<button onclick="alertAction(${Number(a.id)},'APPROVE_RESUME')" title="Approve &amp; resume voting" aria-label="Approve &amp; resume"><i data-lucide="play" style="width:14px;height:14px"></i></button>
                 <button onclick="alertAction(${Number(a.id)},'AUTHORIZE_REVOTE')" title="Authorize Revote (fresh session)" aria-label="Authorize Revote"><i data-lucide="rotate-cw" style="width:14px;height:14px"></i></button>`
              : ""
          }
          ${
            isPendingReview
              ? `<button onclick="alertAction(${Number(a.id)},'FALSE_POSITIVE')" title="Mark false positive" aria-label="Mark false positive"><i data-lucide="check-circle" style="width:14px;height:14px"></i></button>
                 <button class="danger-btn" onclick="alertAction(${Number(a.id)},'KEEP_SUSPENDED')" title="Keep suspended" aria-label="Keep suspended"><i data-lucide="pause-circle" style="width:14px;height:14px"></i></button>
                 <button class="danger-btn" onclick="alertAction(${Number(a.id)},'SUSPEND_ACCESS')" title="Suspend voting access" aria-label="Suspend access"><i data-lucide="ban" style="width:14px;height:14px"></i></button>`
              : ""
          }
        </div>`;

        const counters = [
          a.tabSwitchCount ? `tab:${a.tabSwitchCount}` : "",
          a.windowBlurCount ? `blur:${a.windowBlurCount}` : "",
          a.fullscreenExitCount ? `fs:${a.fullscreenExitCount}` : "",
          a.multiFaceCount ? `multi:${a.multiFaceCount}` : "",
          a.faceAbsenceCount ? `noface:${a.faceAbsenceCount}` : "",
          a.noiseAlertCount ? `noise:${a.noiseAlertCount}` : "",
        ].filter(Boolean).join(" · ");

        const reviewerMeta = a.adminReviewerName
          ? `<div class="text-xs text-muted">${esc(a.adminDecision || a.reviewStatus)} by ${esc(a.adminReviewerName)}${a.reviewedAt ? ` · ${esc(global.formatDateTime(a.reviewedAt))}` : ""}</div>`
          : "";

        return `<tr>
          <td class="text-sm td-primary" data-label="Time">${esc(global.formatDateTime(a.createdAt))}</td>
          <td class="font-medium" data-label="Student ID">${esc(a.studentId)}<div class="text-xs text-muted">${esc(a.studentName || "")}</div></td>
          <td data-label="Election">${esc(a.electionTitle)}</td>
          <td data-label="Event">${esc(a.eventType)}<div class="text-xs text-muted">Cam:${esc(a.cameraState || "—")} · Mic:${esc(a.micState || "—")}${counters ? ` · ${esc(counters)}` : ""}${a.recordingCount ? ` · 🎥 ${Number(a.recordingCount)} seg(s)` : ""}</div>${a.ballotAccepted ? ' <span class="badge badge-success">Ballot Accepted</span>' : ""}</td>
          <td data-label="Level"><span class="badge ${a.severity >= 3 ? "badge-danger" : a.severity === 2 ? "badge-warning" : "badge-info"}">Level ${a.severity}</span></td>
          <td data-label="Review"><span class="badge ${PROCTOR_STATUS_BADGE[a.reviewStatus] || "badge-neutral"}">${esc(PROCTOR_STATUS_LABEL[a.reviewStatus] || a.reviewStatus)}</span>${reviewerMeta}${a.reviewNote ? `<div class="text-xs text-muted">${esc(a.reviewNote)}</div>` : ""}</td>
          <td data-label="Actions">${actionBtns}</td>
        </tr>`;
      })
      .join("");

    global.dvUi.refreshIcons(tb);
  };

  global.renderSecurityAlerts = async function renderSecurityAlerts() {
    const tb = document.getElementById("alertsTable");
    if (!tb || !global.state?.isAdmin) return;
    const esc = global.dvUi.esc;
    global.populateProctoringPolicyElections?.();

    try {
      cachedAlerts = await global.dvApi.fetchAdminProctoringData();
      syncMonitorAndAlertElectionOptions(cachedAlerts, "alertElectionFilter");
      global.filterSecurityAlerts();
    } catch (err) {
      tb.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--danger)">${esc(err?.message || "Failed to load alerts.")}</td></tr>`;
    }
  };

  global.alertAction = function alertAction(eventId, action) {
    const a = cachedAlerts.find((x) => Number(x.id) === Number(eventId));
    if (!a || !global.state?.isAdmin) return;

    const normAct = String(action || "").toUpperCase();
    if ((normAct === "REACTIVATE" || normAct === "APPROVE_RESUME" || normAct === "AUTHORIZE_REVOTE") && a.ballotAccepted) {
      global.showToast?.("Cannot resume or authorize revote: a ballot was already accepted for this voter.", "error");
      return;
    }

    const titles = {
      APPROVE_RESUME: "Approve & resume voting session?",
      REACTIVATE: "Approve & resume voting session?",
      AUTHORIZE_REVOTE: "Authorize revote for student?",
      FALSE_POSITIVE: "Mark security alert as false positive?",
      KEEP_SUSPENDED: "Keep voting session suspended?",
      SUSPEND_ACCESS: "Suspend student voting access?",
    };
    const texts = {
      APPROVE_RESUME: "Resumes the student's existing unsubmitted voting session cleanly. Duplicate voting remains impossible.",
      REACTIVATE: "Resumes the student's existing unsubmitted voting session cleanly. Duplicate voting remains impossible.",
      AUTHORIZE_REVOTE: "Closes the suspended unsubmitted session as REVOTE_AUTHORIZED and issues a brand-new session when the student clicks Vote.",
      FALSE_POSITIVE: "Records this signal as a false positive in proctoring review history and audit log.",
      KEEP_SUSPENDED: "Keeps this unsubmitted session locked in SUSPENDED_PENDING_REVIEW. Any already accepted ballot is NEVER touched.",
      SUSPEND_ACCESS: "Marks this student's session ACCESS_SUSPENDED for this election.",
    };
    const labels = {
      APPROVE_RESUME: "Approve & Resume",
      REACTIVATE: "Approve & Resume",
      AUTHORIZE_REVOTE: "Authorize Revote",
      FALSE_POSITIVE: "Mark False Positive",
      KEEP_SUSPENDED: "Keep Suspended",
      SUSPEND_ACCESS: "Suspend Access",
    };

    global.askConfirm(
      titles[normAct] || "Review proctoring alert?",
      texts[normAct] || "Your decision, identity, timestamp, and reason are permanently logged.",
      labels[normAct] || "Confirm",
      async (note) => {
        try {
          await global.dvApi.reviewProctoringEvent(eventId, normAct, note);
          global.showToast?.(`Decision ${normAct} recorded in review history & audit log.`, "success");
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
    if (!String(file.type || "").startsWith("image/")) {
      global.showToast?.("Select a valid image file (PNG, JPG, WEBP, GIF).", "error");
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      global.showToast?.("Profile image must be under 10 MB.", "error");
      return;
    }
    try {
      const { path, signedUrl } = await global.dvApi.uploadOwnAvatar(file);
      const url = signedUrl || (path ? await global.dvApi.getSignedAvatarUrl(path) : null);
      if (url) {
        const topImg = document.getElementById("adminTopProfileImg");
        const profImg = document.getElementById("adminProfileImg");
        if (topImg) topImg.src = url;
        if (profImg) profImg.src = url;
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
