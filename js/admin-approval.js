/**
 * Digital Vote Active-Admin Login, MFA Enforcement & Registration Approval Queue
 * Enforces server/database-side active MFA admin checks on every decision.
 */
(function (global) {
  "use strict";

  const escText = (s) =>
    String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));

  let cachedRequests = [];
  let cachedHistoryMap = new Map();

  function formatDateShort(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (isNaN(d)) return String(iso);
    return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) +
      ", " +
      d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  }

  global.updateApprovalCount = function updateApprovalCount() {
    const badge = document.getElementById("approvalCount");
    if (!badge) return;
    const pendingCount = cachedRequests.filter((r) => r.status === "pending").length;
    badge.textContent = String(pendingCount);
    badge.classList.toggle("hidden", pendingCount === 0);
  };

  global.renderApprovals = async function renderApprovals() {
    const tbody = document.getElementById("approvalsTable");
    if (!tbody) return;
    const sb = global.dvSupabase;
    if (!sb || !global.state?.isAdmin) {
      tbody.innerHTML = '<tr><td colspan="5" class="text-muted" style="text-align:center;padding:2rem">Sign in as an active MFA-verified administrator to view requests.</td></tr>';
      return;
    }

    const [{ data: rows, error }, { data: histRows }] = await Promise.all([
      sb
        .from("admin_registration_requests")
        .select("id, user_id, full_name, official_email, staff_identifier, department, status, email_verified_at, is_bootstrap, decision_reason, decided_by, decided_at, created_at")
        .order("created_at", { ascending: false }),
      sb
        .from("admin_approval_history")
        .select("request_id, action, previous_status, new_status, reason, created_at")
        .order("created_at", { ascending: false }),
    ]);

    if (error) {
      tbody.innerHTML = `<tr><td colspan="5" class="text-muted" style="text-align:center;padding:2rem">${escText(error.message)}</td></tr>`;
      return;
    }

    cachedRequests = rows || [];
    cachedHistoryMap = new Map();
    for (const h of histRows || []) {
      if (!cachedHistoryMap.has(h.request_id)) cachedHistoryMap.set(h.request_id, []);
      cachedHistoryMap.get(h.request_id).push(h);
    }

    const badge = {
      pending: "badge-warning",
      approved: "badge-success",
      rejected: "badge-danger",
      suspended: "badge-danger",
      disabled: "badge-neutral",
    };
    const label = {
      pending: "Pending",
      approved: "Approved",
      rejected: "Rejected",
      suspended: "Suspended",
      disabled: "Disabled",
    };

    const currentUid = global.dvAuthState?.user?.id;

    if (!cachedRequests.length) {
      tbody.innerHTML = '<tr><td colspan="5" class="text-muted" style="text-align:center;padding:2rem">No administrator registration requests yet.</td></tr>';
      global.updateApprovalCount();
      return;
    }

    tbody.innerHTML = cachedRequests
      .map((r) => {
        const isSelf = r.user_id === currentUid;
        const verifiedTag = r.email_verified_at
          ? '<span class="badge badge-success">Email verified</span>'
          : '<span class="badge badge-warning">Email unverified</span>';
        const subMeta = [
          r.staff_identifier ? `Staff ID: ${escText(r.staff_identifier)}` : "",
          r.department ? escText(r.department) : "",
          r.is_bootstrap ? "Bootstrap Admin" : "",
        ]
          .filter(Boolean)
          .join(" · ");

        const hist = cachedHistoryMap.get(r.id) || [];
        const histSummary = hist
          .slice(0, 2)
          .map((h) => `${escText(h.action)} (${escText(formatDateShort(h.created_at))})${h.reason ? ": " + escText(h.reason) : ""}`)
          .join("<br>");

        let actionsHtml = "—";
        if (r.status === "pending" && !isSelf) {
          actionsHtml =
            (r.email_verified_at
              ? `<button onclick="decideAdmin('${escText(r.id)}','approved')" title="Approve" aria-label="Approve"><i data-lucide="check" style="width:14px;height:14px"></i></button>`
              : "") +
            `<button class="danger-btn" onclick="decideAdmin('${escText(r.id)}','rejected')" title="Reject" aria-label="Reject"><i data-lucide="x" style="width:14px;height:14px"></i></button>`;
        } else if (r.status === "approved" && !isSelf) {
          actionsHtml =
            `<button onclick="changeAdminAccountStatus('${escText(r.user_id)}','suspended')" title="Suspend admin" aria-label="Suspend admin"><i data-lucide="pause" style="width:14px;height:14px"></i></button>` +
            `<button class="danger-btn" onclick="changeAdminAccountStatus('${escText(r.user_id)}','disabled')" title="Disable admin" aria-label="Disable admin"><i data-lucide="user-x" style="width:14px;height:14px"></i></button>`;
        } else if ((r.status === "suspended" || r.status === "disabled") && !isSelf) {
          actionsHtml = `<button onclick="changeAdminAccountStatus('${escText(r.user_id)}','active')" title="Reactivate admin" aria-label="Reactivate admin"><i data-lucide="user-check" style="width:14px;height:14px"></i></button>`;
        }

        return `<tr>
          <td class="td-primary" data-label="Name">
            <span class="font-medium">${escText(r.full_name)}</span>
            ${subMeta ? `<div class="text-xs text-muted">${subMeta}</div>` : ""}
          </td>
          <td data-label="Email">
            <div>${escText(r.official_email)}</div>
            <div style="margin-top:0.25rem">${verifiedTag}</div>
          </td>
          <td class="text-sm" data-label="Requested">
            <div>${escText(formatDateShort(r.created_at))}</div>
            ${histSummary ? `<div class="text-xs text-muted" style="margin-top:0.25rem">${histSummary}</div>` : ""}
          </td>
          <td data-label="Status">
            <span class="badge ${badge[r.status] || "badge-neutral"}">${escText(label[r.status] || r.status)}</span>
            ${r.decision_reason ? `<div class="text-xs text-muted" style="margin-top:0.25rem">${escText(r.decision_reason)}</div>` : ""}
          </td>
          <td data-label="Actions"><div class="table-actions">${actionsHtml}</div></td>
        </tr>`;
      })
      .join("");

    global.updateApprovalCount();
    global.dvUi.refreshIcons(tbody);
  };

  global.decideAdmin = function decideAdmin(requestId, targetStatus) {
    const reqRow = cachedRequests.find((r) => String(r.id) === String(requestId));
    if (!global.state?.isAdmin || !reqRow || reqRow.status !== "pending") return;

    const isApprove = targetStatus === "approved";
    const verb = isApprove ? "Approve" : "Reject";

    global.askConfirm(
      `${verb} administrator?`,
      `${reqRow.full_name} (${reqRow.official_email})`,
      verb,
      async (reason) => {
        try {
          const sb = global.dvSupabase;
          const rpcName = isApprove ? "approve_admin_registration" : "reject_admin_registration";
          const { error: rpcErr } = await sb.rpc(rpcName, {
            p_request_id: reqRow.id,
            p_reason: reason || null,
          });
          if (rpcErr) throw rpcErr;

          await global.dvInvokeEdge("admin-decision-sync", { target_user_id: reqRow.user_id }).catch(() => {});
          global.showToast?.(`Administrator request ${isApprove ? "approved" : "rejected"}.`, "success");
          await global.renderApprovals();
        } catch (err) {
          global.showToast?.(err?.message || "Failed to process administrator decision.", "error");
        }
      },
      !isApprove, // Rejection strictly requires a reason
    );
  };

  global.changeAdminAccountStatus = function changeAdminAccountStatus(targetUserId, newStatus) {
    if (!global.state?.isAdmin) return;
    const labels = { suspended: "Suspend", disabled: "Disable", active: "Reactivate" };
    const verb = labels[newStatus] || "Update";
    global.askConfirm(
      `${verb} administrator account?`,
      "This updates database access immediately and revokes active sessions when suspending or disabling.",
      verb,
      async (reason) => {
        try {
          const { error: rpcErr } = await global.dvSupabase.rpc("set_admin_account_status", {
            p_target_user_id: targetUserId,
            p_new_status: newStatus,
            p_reason: reason,
          });
          if (rpcErr) throw rpcErr;

          await global.dvInvokeEdge("admin-decision-sync", { target_user_id: targetUserId }).catch(() => {});
          global.showToast?.(`Administrator status updated to ${newStatus}.`, "success");
          await global.renderApprovals();
        } catch (err) {
          global.showToast?.(err?.message || "Failed to update administrator status.", "error");
        }
      },
      true,
    );
  };

  global.handleAdminLogin = async function handleAdminLogin(ev) {
    ev.preventDefault();
    const email = String(document.getElementById("adminEmail")?.value || "").trim().toLowerCase();
    const pass = String(document.getElementById("adminPass")?.value || "");
    const passInput = document.getElementById("adminPass");
    if (passInput) passInput.value = "";

    if (!email || !pass) {
      global.showToast?.("Enter your email and password.", "error");
      return;
    }

    const sb = global.dvSupabase;
    if (!sb) {
      global.showToast?.("Supabase client is not initialized.", "error");
      return;
    }

    const submitBtn = ev.target.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;

    try {
      const { data: authData, error: signInErr } = await sb.auth.signInWithPassword({ email, password: pass });
      if (signInErr) {
        if ((signInErr.message || "").toLowerCase().includes("email not confirmed")) {
          global.showToast?.("Verify your email address first using the link sent to your inbox.", "error");
          return;
        }
        global.showToast?.("Invalid email or password.", "error");
        return;
      }

      const profile = await global.dvAuth.refreshSessionAndProfile();
      if (!profile) {
        await sb.auth.signOut();
        global.showToast?.("Account profile not found. Contact the election office.", "error");
        return;
      }

      // Pending or rejected admin applicants must NEVER enter the admin portal
      if (profile.role === "admin_applicant" || profile.account_status === "pending_approval") {
        await global.showAdminPendingStatus();
        return;
      }

      if (profile.role !== "admin" || profile.account_status !== "active") {
        await sb.auth.signOut();
        global.showToast?.("Your administrator access is not active.", "error");
        return;
      }

      // Enforce verified email from sign-in response directly without an extra Auth roundtrip
      if (!authData?.user?.email_confirmed_at) {
        await sb.auth.signOut().catch(() => {});
        throw new Error("Verify your email address first using the confirmation link sent to your inbox.");
      }

      global.state = global.state || {};
      global.state.isAdmin = true;
      const topName = document.getElementById("adminTopName");
      const profDisp = document.getElementById("profileDisplayName");
      const profName = document.getElementById("adminProfileName");
      const profEmail = document.getElementById("adminProfileEmail");
      if (topName) topName.textContent = profile.full_name;
      if (profDisp) profDisp.textContent = profile.full_name;
      if (profName) profName.value = profile.full_name;
      if (profEmail) profEmail.value = authData.user?.email || email;

      // navigateTo('admin') already invokes renderAdminDashboard via navigateAdmin; hydrate secondary panels asynchronously
      global.navigateTo("admin");
      global.startLiveSync?.();
      Promise.allSettled([
        global.renderApprovals?.(),
        global.renderAdminProfile?.(),
      ]);
      global.showToast?.(`Welcome, ${profile.full_name}.`, "success");
    } catch (err) {
      if (global.state) global.state.isAdmin = false;
      global.showToast?.(err?.message || "Unable to complete administrator login.", "error");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  };

  global.handleAdminLogout = async function handleAdminLogout() {
    if (global.state) global.state.isAdmin = false;
    await global.dvSupabase?.auth.signOut().catch(() => {});
    global.startLiveSync?.();
    global.navigateTo?.("landing");
    global.showToast?.("Admin session ended.", "info");
  };
})(window);
