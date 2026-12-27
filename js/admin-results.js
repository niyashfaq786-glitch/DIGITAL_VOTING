/**
 * Digital Vote Admin Results, Result Publication & Audit Logs Module (Phase 9)
 * Handles closed/published aggregate tallies, result publication (with optional two-person approval),
 * CSV / printable report exports, and append-only audit log viewing & export.
 */
(function (global) {
  "use strict";

  let cachedResultsBundle = null;
  let cachedAuditLogs = [];

  /* ===== ADMIN RESULTS MANAGEMENT & PUBLICATION ===== */

  global.renderAdminResultsTable = async function renderAdminResultsTable(selectedElectionId) {
    const tb = document.getElementById("adminResultsTable");
    const sel = document.getElementById("adminResultElectionSelect");
    const pubBtn = document.getElementById("publishResultsBtn");
    const twoWrap = document.getElementById("secondApproverWrap");
    const twoSel = document.getElementById("secondApproverSelect");
    if (!tb || !global.state?.isAdmin) return;

    const esc = global.dvUi.esc;
    tb.innerHTML = '<tr><td colspan="7" class="text-muted" style="text-align:center;padding:2rem">Loading aggregate tallies...</td></tr>';

    try {
      const targetId = selectedElectionId || (sel && sel.value ? Number(sel.value) : null);
      const bundle = await global.dvApi.fetchAdminResultsData(targetId);
      cachedResultsBundle = bundle;

      if (sel) {
        if (!bundle.elections.length) {
          sel.innerHTML = '<option value="">No closed or published elections yet</option>';
        } else {
          sel.innerHTML = bundle.elections
            .map(
              (e) =>
                `<option value="${Number(e.id)}" ${Number(e.id) === Number(bundle.selectedElection?.id) ? "selected" : ""}>${esc(e.title)} (${esc(e.status)})</option>`,
            )
            .join("");
        }
      }

      const election = bundle.selectedElection;
      if (!election) {
        tb.innerHTML =
          '<tr><td colspan="7" class="text-muted" style="text-align:center;padding:2rem">Close an election first to compute aggregate tallies from anonymous ballots.</td></tr>';
        if (pubBtn) pubBtn.disabled = true;
        if (twoWrap) twoWrap.classList.add("hidden");
        return;
      }

      if (twoWrap && twoSel) {
        if (bundle.requireTwoPersonPublish && election.status === "closed") {
          const currentUid = global.dvAuthState?.user?.id;
          const others = (bundle.activeAdmins || []).filter((a) => a.id !== currentUid);
          twoSel.innerHTML =
            '<option value="">Select second active administrator...</option>' +
            others
              .map(
                (a) =>
                  `<option value="${esc(a.id)}">${esc(a.full_name)}${a.staff_id ? " (" + esc(a.staff_id) + ")" : ""}</option>`,
              )
              .join("");
          twoWrap.classList.remove("hidden");
        } else {
          twoWrap.classList.add("hidden");
        }
      }

      if (pubBtn) {
        const isPub = election.status === "published";
        pubBtn.innerHTML = isPub
          ? '<i data-lucide="check-circle" style="width:16px;height:16px"></i> Results Published'
          : '<i data-lucide="globe" style="width:16px;height:16px"></i> Publish Results';
        pubBtn.disabled = isPub;
        pubBtn.style.opacity = isPub ? "0.6" : "1";
        pubBtn.style.cursor = isPub ? "default" : "pointer";
      }

      const byPos = new Map();
      for (const r of bundle.rows || []) {
        if (!byPos.has(r.position_title)) byPos.set(r.position_title, []);
        byPos.get(r.position_title).push(r);
      }

      if (!byPos.size) {
        tb.innerHTML =
          '<tr><td colspan="7" class="text-muted" style="text-align:center;padding:2rem">No tallies found for this election.</td></tr>';
        return;
      }

      const eligibleCount = Number(bundle.stats?.eligible_count || 0);
      const isPub = election.status === "published";

      let rowsHtml = "";
      byPos.forEach((cands, posTitle) => {
        const sorted = [...cands].sort((a, b) => Number(b.vote_count) - Number(a.vote_count));
        const totalPosVotes = Number(sorted[0]?.total_position_votes || 0);
        const turnout = eligibleCount > 0 ? `${Math.round((totalPosVotes / eligibleCount) * 1000) / 10}%` : "—";
        const place = (idx) => {
          const c = sorted[idx];
          if (!c) return "—";
          const pct = totalPosVotes > 0 ? Math.round((Number(c.vote_count) / totalPosVotes) * 1000) / 10 : 0;
          return `${esc(c.display_name)} (${Number(c.vote_count)} · ${pct}%)`;
        };

        rowsHtml += `<tr>
          <td class="font-medium td-primary" data-label="Position">${esc(posTitle)}</td>
          <td data-label="Total Votes">${totalPosVotes.toLocaleString()}</td>
          <td data-label="1st Place"><span class="badge badge-success">${place(0)}</span></td>
          <td data-label="2nd Place">${place(1)}</td>
          <td data-label="3rd Place">${place(2)}</td>
          <td data-label="Turnout">${turnout}</td>
          <td data-label="Status"><span class="badge ${isPub ? "badge-success" : "badge-warning"}">${isPub ? "Published" : "Unpublished"}</span></td>
        </tr>`;
      });

      tb.innerHTML = rowsHtml;
      setTimeout(() => global.lucide?.createIcons(), 50);
    } catch (err) {
      tb.innerHTML = `<tr><td colspan="7" style="text-align:center;color:var(--danger)">${esc(err?.message || "Failed to load results.")}</td></tr>`;
    }
  };

  global.publishResultsAction = function publishResultsAction() {
    if (!global.state?.isAdmin) return;
    const bundle = cachedResultsBundle;
    const election = bundle?.selectedElection;
    if (!election || election.status !== "closed") {
      global.showToast?.("Select a Closed election before publishing results.", "error");
      return;
    }

    const secondApproverId = document.getElementById("secondApproverSelect")?.value || null;
    if (bundle.requireTwoPersonPublish && !secondApproverId) {
      global.showToast?.("Select a distinct second active administrator to co-approve publication.", "error");
      return;
    }

    global.askConfirm(
      `Publish official results for "${election.title}"?`,
      "Published results become visible to all students and the public. Verified aggregate tallies are read-only once published.",
      "Publish",
      async () => {
        try {
          await global.dvApi.publishElectionResults(election.id, secondApproverId);
          global.showToast?.(`Results published for "${election.title}".`, "success");
          await global.renderAdminResultsTable(election.id);
          await global.renderAdminElectionsTable?.();
          await global.refreshPublicData?.();
        } catch (err) {
          global.showToast?.(err?.message || "Failed to publish results.", "error");
        }
      },
    );
  };

  global.exportAdminResultsCsv = function exportAdminResultsCsv() {
    const bundle = cachedResultsBundle;
    if (!bundle?.selectedElection || !(bundle.rows || []).length) {
      global.showToast?.("No tally rows available to export.", "error");
      return;
    }
    const rows = bundle.rows.map((r) => {
      const total = Number(r.total_position_votes || 0);
      const votes = Number(r.vote_count || 0);
      const pct = total > 0 ? Math.round((votes / total) * 1000) / 10 : 0;
      return {
        Election: bundle.selectedElection.title,
        Status: bundle.selectedElection.status,
        Position: r.position_title,
        Candidate: r.display_name,
        Department: r.department || "",
        "Academic Year": r.academic_year || "",
        Votes: votes,
        "Position Total": total,
        "Vote Share %": pct,
      };
    });
    const safeTitle = String(bundle.selectedElection.title || "results").replace(/[^a-z0-9]+/gi, "-").toLowerCase();
    global.downloadExcelCsv?.(`digital-vote-${safeTitle}-results.csv`, rows);
  };

  global.exportAdminResultsPdf = function exportAdminResultsPdf() {
    const bundle = cachedResultsBundle;
    if (!bundle?.selectedElection || !(bundle.rows || []).length) {
      global.showToast?.("No tally rows available to print.", "error");
      return;
    }
    const esc = global.dvUi.esc;
    const win = window.open("", "_blank", "noopener,noreferrer");
    if (!win) {
      global.showToast?.("Allow popups or use CSV Export.", "info");
      return;
    }
    const rowsHtml = bundle.rows
      .map((r) => {
        const total = Number(r.total_position_votes || 0);
        const votes = Number(r.vote_count || 0);
        const pct = total > 0 ? `${Math.round((votes / total) * 1000) / 10}%` : "0%";
        return `<tr><td>${esc(r.position_title)}</td><td>${esc(r.display_name)}</td><td>${esc(r.department || "")}</td><td>${votes}</td><td>${pct}</td></tr>`;
      })
      .join("");
    win.document.write(
      `<!DOCTYPE html><html><head><title>${esc(bundle.selectedElection.title)} — Official Tally</title><style>body{font-family:Inter,Arial,sans-serif;padding:24px;color:#0f172a}h1{font-size:20px;margin:0 0 6px}p{color:#475569;font-size:13px;margin:0 0 18px}table{width:100%;border-collapse:collapse;font-size:13px}th,td{border:1px solid #cbd5e1;padding:8px 10px;text-align:left}th{background:#f1f5f9}</style></head><body><h1>${esc(bundle.selectedElection.title)}</h1><p>Status: ${esc(bundle.selectedElection.status)} &middot; Printed ${esc(new Date().toLocaleString("en-GB"))}</p><table><thead><tr><th>Position</th><th>Candidate</th><th>Department</th><th>Votes</th><th>Share</th></tr></thead><tbody>${rowsHtml}</tbody></table></body></html>`,
    );
    win.document.close();
    win.focus();
    win.print();
  };

  /* ===== APPEND-ONLY AUDIT LOGS ===== */

  function renderAuditRowsFromCache() {
    const tb = document.getElementById("auditLogsTable");
    if (!tb) return;
    const esc = global.dvUi.esc;

    const q = (document.getElementById("auditSearch")?.value || "").trim().toLowerCase();
    const mod = document.getElementById("auditModuleFilter")?.value || "";

    const filtered = cachedAuditLogs.filter((l) => {
      if (mod && l.module !== mod) return false;
      if (q) {
        const hay = `${l.action} ${l.actorName} ${l.module} ${l.reason || ""} ${l.target_id || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      tb.innerHTML = '<tr><td colspan="5" class="text-muted" style="text-align:center;padding:2rem">No audit log entries match your filters.</td></tr>';
      return;
    }

    tb.innerHTML = filtered
      .map((l) => {
        const badgeCls = l.outcome === "success" ? "badge-success" : l.outcome === "denied" ? "badge-warning" : "badge-danger";
        const detail = l.reason ? `<div class="text-xs text-muted">${esc(l.reason)}</div>` : "";
        return `<tr>
          <td class="text-sm td-primary" data-label="Timestamp">${esc(global.formatDateTime(l.created_at))}</td>
          <td class="font-medium" data-label="Administrator">${esc(l.actorName)}</td>
          <td data-label="Action">${esc(l.action)}${detail}</td>
          <td data-label="Module">${esc(l.module)}</td>
          <td data-label="Status"><span class="badge ${badgeCls}">${esc(String(l.outcome || "success").toUpperCase())}</span></td>
        </tr>`;
      })
      .join("");
  }

  let auditLoadedOnce = false;
  global.renderAuditLogs = async function renderAuditLogs(forceReload) {
    const tb = document.getElementById("auditLogsTable");
    if (!tb) return;

    if (!global.state?.isAdmin) {
      tb.innerHTML = '<tr><td colspan="5" class="text-muted" style="text-align:center;padding:2rem">Admin MFA session required.</td></tr>';
      return;
    }

    if (!auditLoadedOnce || forceReload !== false) {
      tb.innerHTML = '<tr><td colspan="5" class="text-muted" style="text-align:center;padding:2rem">Loading audit logs...</td></tr>';
      try {
        cachedAuditLogs = await global.dvApi.fetchAdminAuditLogs();
        auditLoadedOnce = true;
      } catch (err) {
        tb.innerHTML = `<tr><td colspan="5" style="text-align:center;color:var(--danger)">${global.dvUi.esc(err?.message || "Failed to load audit logs.")}</td></tr>`;
        return;
      }
    }

    renderAuditRowsFromCache();
  };

  global.filterAuditLogs = function filterAuditLogs() {
    renderAuditRowsFromCache();
  };

  global.exportAuditLogsCsv = function exportAuditLogsCsv() {
    if (!cachedAuditLogs.length) {
      global.showToast?.("No audit logs loaded to export.", "error");
      return;
    }
    const rows = cachedAuditLogs.map((l) => ({
      Timestamp: global.formatDateTime(l.created_at),
      Actor: l.actorName,
      Role: l.actor_role || "",
      Action: l.action,
      Module: l.module,
      "Target Type": l.target_type || "",
      "Target ID": l.target_id || "",
      Reason: l.reason || "",
      Outcome: l.outcome,
    }));
    global.downloadExcelCsv?.(`digital-vote-audit-logs-${new Date().toISOString().slice(0, 10)}.csv`, rows);
  };
})(window);
