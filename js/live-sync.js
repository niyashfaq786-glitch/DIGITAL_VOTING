/**
 * Digital Vote Realtime Live-Sync, Per-Tab Session Restoration & Live Notification Center
 * - Uses per-tab sessionStorage authentication so 2+ browser tabs stay logged into different accounts simultaneously.
 * - Subscribes to Supabase Realtime postgres_changes (RLS-scoped, zero ballot data) so views stay up to date without reload.
 * - Powers live Admin & Student Notification bells + in-app toast alerts.
 */
(function (global) {
  "use strict";

  const adminFeed = [];
  const studentFeed = [];
  let liveChannel = null;
  let syncTimer = 0;
  let currentSubKey = "";
  let restoringSession = false;

  function loadSavedNotifPrefs() {
    try {
      const raw = global.localStorage?.getItem("dv_notif_prefs");
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && global.state?.notifPrefs) {
        global.state.notifPrefs = { ...global.state.notifPrefs, ...parsed };
        const em = document.getElementById("notifyEmail");
        const inApp = document.getElementById("notifyInApp");
        const res = document.getElementById("notifyResults");
        if (em) em.checked = !!global.state.notifPrefs.email;
        if (inApp) inApp.checked = global.state.notifPrefs.inApp !== false;
        if (res) res.checked = !!global.state.notifPrefs.resultsReady;
      }
    } catch {}
  }

  function pushAdminNotif(item) {
    adminFeed.unshift({
      id: item.id || `${Date.now()}-${Math.random()}`,
      title: item.title,
      detail: item.detail || "",
      panel: item.panel || "proctoring",
      level: item.level || "info",
      time: item.time || new Date().toISOString(),
      unread: item.unread !== false,
    });
    if (adminFeed.length > 25) adminFeed.length = 25;
    renderAdminNotifDropdown();
  }

  function pushStudentNotif(item) {
    studentFeed.unshift({
      id: item.id || `${Date.now()}-${Math.random()}`,
      title: item.title,
      detail: item.detail || "",
      page: item.page || "dashboard",
      level: item.level || "info",
      time: item.time || new Date().toISOString(),
      unread: item.unread !== false,
    });
    if (studentFeed.length > 25) studentFeed.length = 25;
    renderStudentNotifDropdown();
  }

  function renderAdminNotifDropdown() {
    const badge = document.getElementById("adminNotifBadge");
    const listEl = document.getElementById("adminNotifList");
    const unread = adminFeed.filter((x) => x.unread).length;
    if (badge) {
      badge.textContent = unread > 9 ? "9+" : String(unread);
      badge.classList.toggle("hidden", unread === 0);
    }
    if (!listEl) return;
    const esc = global.dvUi?.esc || ((s) => String(s || ""));
    if (!adminFeed.length) {
      listEl.innerHTML = '<div class="text-xs text-muted" style="padding:1rem;text-align:center">No alerts right now. Live updates appear here automatically.</div>';
      return;
    }
    listEl.innerHTML = adminFeed
      .slice(0, 10)
      .map(
        (n) => `<button type="button" onclick="openAdminNotifTarget('${esc(n.panel)}','${esc(n.id)}')" style="width:100%;text-align:left;padding:0.65rem 0.75rem;border:none;background:${n.unread ? "rgba(15,122,85,0.06)" : "transparent"};border-bottom:1px solid var(--border);cursor:pointer;display:block">
          <div style="font-size:0.8125rem;font-weight:600;color:var(--text)">${esc(n.title)}</div>
          ${n.detail ? `<div class="text-xs text-muted" style="margin-top:2px">${esc(n.detail)}</div>` : ""}
          <div class="text-xs text-muted" style="margin-top:2px;opacity:0.75">${esc(global.formatDateTime?.(n.time) || "")}</div>
        </button>`,
      )
      .join("");
  }

  function renderStudentNotifDropdown() {
    const badge = document.getElementById("studentNotifBadge");
    const listEl = document.getElementById("studentNotifList");
    const unread = studentFeed.filter((x) => x.unread).length;
    if (badge) {
      badge.textContent = unread > 9 ? "9+" : String(unread);
      badge.classList.toggle("hidden", unread === 0);
    }
    if (!listEl) return;
    const esc = global.dvUi?.esc || ((s) => String(s || ""));
    if (!studentFeed.length) {
      listEl.innerHTML = '<div class="text-xs text-muted" style="padding:1rem;text-align:center">No notifications yet. Live updates appear automatically.</div>';
      return;
    }
    listEl.innerHTML = studentFeed
      .slice(0, 10)
      .map(
        (n) => `<button type="button" onclick="openStudentNotifTarget('${esc(n.page)}','${esc(n.id)}')" style="width:100%;text-align:left;padding:0.65rem 0.75rem;border:none;background:${n.unread ? "rgba(15,122,85,0.06)" : "transparent"};border-bottom:1px solid var(--border);cursor:pointer;display:block">
          <div style="font-size:0.8125rem;font-weight:600;color:var(--text)">${esc(n.title)}</div>
          ${n.detail ? `<div class="text-xs text-muted" style="margin-top:2px">${esc(n.detail)}</div>` : ""}
          <div class="text-xs text-muted" style="margin-top:2px;opacity:0.75">${esc(global.formatDateTime?.(n.time) || "")}</div>
        </button>`,
      )
      .join("");
  }

  global.updateAdminBellBadge = function updateAdminBellBadge(stats) {
    if (!stats) return;
    const openCount = Number(stats.openAlerts || 0);
    const suspCount = Number(stats.suspendedSessions || 0);
    if (openCount > 0 && !adminFeed.some((x) => x.panel === "proctoring" && x.unread)) {
      pushAdminNotif({
        id: `open-alerts-${openCount}`,
        title: `${openCount} open proctoring alert(s)`,
        detail: `${suspCount} suspended voting session(s) awaiting review.`,
        panel: "proctoring",
        level: "warning",
      });
    } else if (openCount === 0 && suspCount === 0) {
      for (const item of adminFeed) {
        if (item.panel === "proctoring") item.unread = false;
      }
      renderAdminNotifDropdown();
    }
  };

  global.toggleAdminNotifications = function toggleAdminNotifications(ev) {
    if (ev) ev.stopPropagation();
    const menu = document.getElementById("adminNotifDropdown");
    if (!menu) return;
    const willOpen = menu.classList.contains("hidden");
    menu.classList.toggle("hidden", !willOpen);
    if (willOpen) {
      renderAdminNotifDropdown();
    }
  };

  global.openAdminNotifTarget = function openAdminNotifTarget(panel, notifId) {
    const item = adminFeed.find((x) => String(x.id) === String(notifId));
    if (item) item.unread = false;
    renderAdminNotifDropdown();
    document.getElementById("adminNotifDropdown")?.classList.add("hidden");
    global.navigateAdmin?.(panel || "proctoring");
  };

  global.clearAdminNotifications = function clearAdminNotifications() {
    for (const item of adminFeed) item.unread = false;
    renderAdminNotifDropdown();
  };

  global.toggleStudentNotifications = function toggleStudentNotifications(ev) {
    if (ev) ev.stopPropagation();
    const menu = document.getElementById("studentNotifDropdown");
    if (!menu) return;
    const willOpen = menu.classList.contains("hidden");
    menu.classList.toggle("hidden", !willOpen);
    if (willOpen) {
      renderStudentNotifDropdown();
    }
  };

  global.openStudentNotifTarget = function openStudentNotifTarget(page, notifId) {
    const item = studentFeed.find((x) => String(x.id) === String(notifId));
    if (item) item.unread = false;
    renderStudentNotifDropdown();
    document.getElementById("studentNotifDropdown")?.classList.add("hidden");
    global.navigateTo?.(page || "dashboard");
  };

  global.clearStudentNotifications = function clearStudentNotifications() {
    for (const item of studentFeed) item.unread = false;
    renderStudentNotifDropdown();
  };

  document.addEventListener("click", (ev) => {
    const adminWrap = document.getElementById("adminBellWrap");
    if (adminWrap && !adminWrap.contains(ev.target)) {
      document.getElementById("adminNotifDropdown")?.classList.add("hidden");
    }
    const stuWrap = document.getElementById("studentBellWrap");
    if (stuWrap && !stuWrap.contains(ev.target)) {
      document.getElementById("studentNotifDropdown")?.classList.add("hidden");
    }
  });

  function refreshActiveView() {
    const page = global.state?.currentPage || "landing";
    if (global.state?.isAdmin && page === "admin") {
      const panel = global.state?.adminPage || "dashboard";
      global.renderAdminDashboard?.();
      if (panel === "elections") global.renderAdminElectionsTable?.(true);
      else if (panel === "nominations") global.renderNominations?.(true);
      else if (panel === "students") global.renderAdminStudentsTable?.(true);
      else if (panel === "monitor") global.renderMonitor?.();
      else if (panel === "proctoring") global.renderSecurityAlerts?.();
      else if (panel === "approvals") global.renderApprovals?.();
      else if (panel === "results-admin") global.renderAdminResultsTable?.();
      return;
    }

    if (global.state?.isLoggedIn) {
      if (page === "dashboard") {
        global.loadStudentPortalContext?.(true).then(() => global.renderDashboard?.()).catch(() => {});
      } else if (page === "profile") {
        global.loadStudentPortalContext?.(true).then(() => global.renderProfile?.()).catch(() => {});
      } else if (page === "elections" || page === "election-detail" || page === "results-public" || page === "results") {
        global.refreshPublicData?.();
      }
      return;
    }

    if (page === "landing" || page === "elections" || page === "election-detail" || page === "results-public" || page === "results") {
      global.refreshPublicData?.();
    }
  }

  function scheduleRefresh() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(refreshActiveView, 90);
  }

  function handleRealtimeChange(table, payload) {
    const ev = payload?.eventType;
    const row = payload?.new || {};
    const old = payload?.old || {};

    if (global.state?.isAdmin) {
      if (table === "proctoring_events" && ev === "INSERT") {
        const msg = `Proctoring Alert: ${row.event_type || "Integrity violation"} (Level ${row.severity || 4})`;
        pushAdminNotif({
          id: `pe-${row.id}`,
          title: "Proctoring violation reported",
          detail: row.event_type || "Voter session cancelled",
          panel: "proctoring",
          level: "error",
          time: row.created_at,
        });
        global.showToast?.(msg, "error");
      } else if (table === "admin_registration_requests" && ev === "INSERT") {
        pushAdminNotif({
          id: `ar-${row.id}`,
          title: "New admin registration request",
          detail: row.full_name || row.official_email || "",
          panel: "approvals",
          level: "info",
          time: row.created_at,
        });
        global.showToast?.(`New admin request from ${row.full_name || "applicant"}.`, "info");
      } else if (table === "nominations" && ev === "INSERT") {
        pushAdminNotif({
          id: `nom-${row.id}`,
          title: "New student nomination submitted",
          detail: "Review in Nomination Management",
          panel: "nominations",
          level: "info",
          time: row.created_at,
        });
      }
    } else if (global.state?.isLoggedIn) {
      const uid = global.state?.studentUserId || global.dvAuthState?.user?.id;
      if (table === "voting_sessions" && row.student_user_id === uid && ev === "UPDATE") {
        if (row.status === "active" && old.status && old.status !== "active") {
          pushStudentNotif({
            id: `vs-resumed-${row.id}-${Date.now()}`,
            title: "Voting session approved & resumed",
            detail: "Administrator resumed your voting session. Open Dashboard to vote.",
            page: "dashboard",
            level: "success",
          });
          global.showToast?.("Administrator approved & resumed your voting session!", "success");
        } else if (row.status === "REVOTE_AUTHORIZED") {
          pushStudentNotif({
            id: `vs-revote-${row.id}-${Date.now()}`,
            title: "Revote Authorized by Admin",
            detail: "You are authorized to start a new voting session from Dashboard.",
            page: "dashboard",
            level: "success",
          });
          global.showToast?.("Administrator authorized a revote! Start voting from your Dashboard.", "success");
        }
      } else if (table === "nominations" && row.student_user_id === uid && ev === "UPDATE" && row.status !== old.status) {
        const title = `Nomination ${String(row.status || "updated").replace(/_/g, " ")}`;
        pushStudentNotif({
          id: `nom-upd-${row.id}-${row.status}`,
          title,
          detail: row.review_reason || "Check My Nominations on Dashboard",
          page: "dashboard",
          level: row.status === "approved" ? "success" : "info",
        });
        global.showToast?.(title, row.status === "approved" ? "success" : "info");
      } else if (table === "elections" && ev === "UPDATE" && row.status !== old.status) {
        const title = `Election "${row.title || ""}" is now ${row.status}`;
        pushStudentNotif({
          id: `elec-${row.id}-${row.status}`,
          title,
          detail: row.status === "published" ? "View official published results." : "Updated live.",
          page: row.status === "published" ? "results-public" : "dashboard",
          level: "info",
        });
        if (row.status === "published" && global.state?.notifPrefs?.resultsReady) {
          global.showToast?.(title, "success");
        }
      }
    } else if (table === "elections" && ev === "UPDATE" && row.status === "published") {
      global.showToast?.(`Official results published for ${row.title || "election"}!`, "info");
    }

    scheduleRefresh();
  }

  global.startLiveSync = function startLiveSync() {
    const sb = global.dvSupabase;
    if (!sb) return;
    const roleKey = global.state?.isAdmin
      ? `admin:${global.dvAuthState?.user?.id || "1"}`
      : global.state?.isLoggedIn
      ? `student:${global.state?.studentUserId || "1"}`
      : "public";

    if (liveChannel && currentSubKey === roleKey) return;
    if (liveChannel) {
      sb.removeChannel(liveChannel).catch(() => {});
      liveChannel = null;
    }

    currentSubKey = roleKey;
    const tables = [
      "elections",
      "candidates",
      "election_results",
      "system_settings",
      ...(roleKey !== "public" ? ["nominations", "voter_status", "voting_sessions", "proctoring_events"] : []),
      ...(roleKey.startsWith("admin:") ? ["students", "admin_registration_requests"] : []),
    ];

    const ch = sb.channel(`dv-live-${roleKey}`);
    for (const tbl of tables) {
      ch.on("postgres_changes", { event: "*", schema: "public", table: tbl }, (payload) => {
        handleRealtimeChange(tbl, payload);
      });
    }
    ch.subscribe();
    liveChannel = ch;
  };

  global.stopLiveSync = function stopLiveSync() {
    if (liveChannel && global.dvSupabase) {
      global.dvSupabase.removeChannel(liveChannel).catch(() => {});
    }
    liveChannel = null;
    currentSubKey = "";
  };

  async function restoreTabSessionOnLoad() {
    if (restoringSession) return;
    restoringSession = true;
    try {
      loadSavedNotifPrefs();
      const profile = await global.dvAuth?.refreshSessionAndProfile?.();
      if (!profile) {
        global.startLiveSync();
        return;
      }

      if (profile.role === "admin" && profile.account_status === "active") {
        const user = global.dvAuthState?.user;
        if (user?.email_confirmed_at) {
          global.state.isAdmin = true;
          const topName = document.getElementById("adminTopName");
          if (topName) topName.textContent = profile.full_name;
          global.navigateTo?.("admin");
          Promise.allSettled([global.renderApprovals?.(), global.renderAdminProfile?.()]);
          global.startLiveSync();
          return;
        }
      }

      if (profile.role === "student" && profile.account_status === "active") {
        await global.loadStudentPortalContext?.(true);
        global.navigateTo?.("dashboard");
        global.startLiveSync();
        return;
      }
    } catch {
      /* Stay safely on public landing if stored token expired */
    } finally {
      restoringSession = false;
      global.startLiveSync();
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && global.state?.currentPage !== "voting") {
      scheduleRefresh();
    }
  });

  document.addEventListener("DOMContentLoaded", () => {
    restoreTabSessionOnLoad();
  });
})(window);
