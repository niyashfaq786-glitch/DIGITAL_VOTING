/**
 * Digital Vote Admin Registration & Pending Status Module
 * Enforces mandatory pending state: applicants NEVER gain admin privileges from registration.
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

  function renderPendingStatusCard(reqRow, profile) {
    const box = document.getElementById("adminPendingStatusCard");
    if (!box) return;

    const status = reqRow?.status || (profile?.account_status === "rejected" ? "rejected" : "pending");
    const badgeMap = {
      pending: { cls: "badge-warning", label: "Pending Approval" },
      approved: { cls: "badge-success", label: "Approved" },
      rejected: { cls: "badge-danger", label: "Rejected" },
      suspended: { cls: "badge-danger", label: "Suspended" },
      disabled: { cls: "badge-neutral", label: "Disabled" },
    };
    const meta = badgeMap[status] || badgeMap.pending;
    const emailVerified = !!reqRow?.email_verified_at;
    const titleEl = document.getElementById("adminPendingTitle");
    const subEl = document.getElementById("adminPendingSub");

    if (titleEl) {
      titleEl.textContent =
        status === "rejected"
          ? "Registration Not Approved"
          : status === "suspended" || status === "disabled"
          ? "Administrator Access Revoked"
          : "Registration submitted – awaiting approval";
    }
    if (subEl) {
      subEl.textContent =
        status === "rejected"
          ? "Your administrator registration request was rejected by an active administrator."
          : "Pending applicants have no administrator privileges until an active authorised administrator approves this request.";
    }

    const row = (label, valueHtml) =>
      `<div class="sd-row"><span class="sd-label">${escText(label)}</span><span class="sd-value">${valueHtml}</span></div>`;

    box.innerHTML =
      row("Applicant", escText(reqRow?.full_name || profile?.full_name || "—")) +
      row("Official Email", escText(reqRow?.official_email || "—")) +
      row(
        "Email Verification",
        emailVerified
          ? '<span class="badge badge-success">Verified</span>'
          : '<span class="badge badge-warning">Pending Email Verification</span>',
      ) +
      row("Request Status", `<span class="badge ${meta.cls}">${escText(meta.label)}</span>`) +
      (reqRow?.department ? row("Department", escText(reqRow.department)) : "") +
      (reqRow?.staff_identifier ? row("Staff ID", escText(reqRow.staff_identifier)) : "") +
      (reqRow?.decision_reason ? row("Decision Note", escText(reqRow.decision_reason)) : "");
  }

  global.showAdminPendingStatus = async function showAdminPendingStatus(fallbackPayload) {
    const sb = global.dvSupabase;
    if (fallbackPayload && !sb) {
      renderPendingStatusCard(fallbackPayload, null);
      global.navigateTo?.("admin-pending");
      return;
    }

    const profile = await global.dvAuth?.refreshSessionAndProfile();
    if (sb && global.dvAuthState?.user) {
      const { data: reqRow } = await sb
        .from("admin_registration_requests")
        .select("id, full_name, official_email, staff_identifier, department, status, email_verified_at, decision_reason, created_at")
        .eq("user_id", global.dvAuthState.user.id)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      renderPendingStatusCard(reqRow || fallbackPayload, profile);
    } else {
      renderPendingStatusCard(fallbackPayload || null, profile);
    }

    global.navigateTo?.("admin-pending");
  };

  global.handleAdminRegister = async function handleAdminRegister(ev) {
    ev.preventDefault();
    const name = String(document.getElementById("regName")?.value || "").trim();
    const email = String(document.getElementById("regEmail")?.value || "").trim().toLowerCase();
    const staffId = String(document.getElementById("regStaffId")?.value || "").trim();
    const dept = String(document.getElementById("regDept")?.value || "").trim();
    const pass = String(document.getElementById("regPass")?.value || "");
    const confirm = String(document.getElementById("regConfirm")?.value || "");

    if (!name || !email) {
      global.showToast?.("Fill in your full name and Gmail address.", "error");
      return;
    }
    if (!email.endsWith("@gmail.com")) {
      global.showToast?.("Administrator verification requires a valid @gmail.com address.", "error");
      return;
    }
    const minLen = global.DV_CONFIG?.MIN_ADMIN_PASSWORD_LENGTH || 10;
    if (pass.length < minLen) {
      global.showToast?.(`Password must be at least ${minLen} characters.`, "error");
      return;
    }
    if (pass !== confirm) {
      global.showToast?.("Passwords do not match.", "error");
      return;
    }

    const submitBtn = ev.target.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;

    try {
      const redirectUrl = `${window.location.origin}${window.location.pathname}`;
      const res = await global.dvInvokeEdge("admin-register", {
        full_name: name,
        official_email: email,
        staff_identifier: staffId || null,
        department: dept || null,
        password: pass,
        redirect_to: redirectUrl,
      });

      document.getElementById("adminRegisterForm")?.reset();
      global.showToast?.(
        res.message || "Registration submitted – awaiting email verification and active-admin approval.",
        "success",
      );

      await global.showAdminPendingStatus({
        full_name: name,
        official_email: email,
        staff_identifier: staffId || null,
        department: dept || null,
        status: "pending",
        email_verified_at: null,
      });
    } catch (err) {
      global.showToast?.(err?.message || "Could not submit registration request.", "error");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  };
})(window);
