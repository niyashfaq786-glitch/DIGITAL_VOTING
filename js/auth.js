/**
 * Digital Vote Authentication & TOTP MFA Helpers
 * Centralizes session state, profile loading, and Supabase Auth MFA (TOTP) flows.
 */
(function (global) {
  "use strict";

  const authState = {
    session: null,
    user: null,
    profile: null,
    aal: "aal1",
    pendingMfaResolver: null,
    mfaFactorId: null,
    mfaChallengeId: null,
    mfaMode: null, // 'enroll' | 'challenge'
  };

  global.dvAuthState = authState;

  async function refreshSessionAndProfile() {
    const sb = global.dvSupabase;
    if (!sb) return null;

    const { data: sessData } = await sb.auth.getSession();
    const session = sessData?.session || null;
    authState.session = session;
    authState.user = session?.user || null;

    if (!session?.user) {
      authState.profile = null;
      authState.aal = "aal1";
      return null;
    }

    const { data: aalData } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
    authState.aal = aalData?.currentLevel || "aal1";

    const { data: profile } = await sb
      .from("profiles")
      .select("id, full_name, role, account_status, avatar_url, department, staff_id, phone")
      .eq("id", session.user.id)
      .maybeSingle();

    authState.profile = profile || null;
    return profile;
  }

  async function requireAdminMfaIfConfigured() {
    const sb = global.dvSupabase;
    if (!sb) throw new Error("Backend unavailable.");

    const { data: aalData, error: aalErr } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
    if (aalErr) throw aalErr;
    authState.aal = aalData?.currentLevel || "aal1";

    if (aalData?.currentLevel === "aal2") {
      return true;
    }

    // Check whether TOTP MFA is required by system_settings
    const { data: factorsData, error: facErr } = await sb.auth.mfa.listFactors();
    if (facErr) throw facErr;
    const verifiedTotp = (factorsData?.totp || []).find((f) => f.status === "verified");

    return new Promise((resolve, reject) => {
      authState.pendingMfaResolver = { resolve, reject };
      openAdminMfaModal(verifiedTotp ? "challenge" : "enroll", verifiedTotp || null);
    });
  }

  async function openAdminMfaModal(mode, existingFactor) {
    const sb = global.dvSupabase;
    authState.mfaMode = mode;
    authState.mfaFactorId = existingFactor?.id || null;
    authState.mfaChallengeId = null;

    const titleEl = document.getElementById("mfaModalTitle");
    const descEl = document.getElementById("mfaModalDesc");
    const enrollWrap = document.getElementById("mfaEnrollWrap");
    const qrImg = document.getElementById("mfaQrImg");
    const secretEl = document.getElementById("mfaSecretText");
    const codeInput = document.getElementById("mfaTotpCode");
    if (codeInput) codeInput.value = "";

    try {
      if (mode === "enroll") {
        if (titleEl) titleEl.textContent = "Set Up Two-Factor Authentication (TOTP)";
        if (descEl) {
          descEl.textContent =
            "Administrator access requires TOTP two-factor authentication. Scan the QR code in your authenticator app and enter the 6-digit code.";
        }
        // Remove any unverified stale TOTP factors before enrolling cleanly
        const { data: existing } = await sb.auth.mfa.listFactors();
        for (const f of existing?.totp || []) {
          if (f.status !== "verified") {
            await sb.auth.mfa.unenroll({ factorId: f.id }).catch(() => {});
          }
        }
        const { data: enrollData, error: enrollErr } = await sb.auth.mfa.enroll({
          factorType: "totp",
          friendlyName: "Digital Vote Admin TOTP",
        });
        if (enrollErr) throw enrollErr;
        authState.mfaFactorId = enrollData.id;
        if (qrImg) qrImg.src = enrollData.totp.qr_code;
        if (secretEl) secretEl.textContent = enrollData.totp.secret;
        if (enrollWrap) enrollWrap.classList.remove("hidden");
      } else {
        if (titleEl) titleEl.textContent = "Verify Two-Factor Code";
        if (descEl) descEl.textContent = "Enter the 6-digit TOTP code from your authenticator app to unlock the Admin Portal.";
        if (enrollWrap) enrollWrap.classList.add("hidden");
        const { data: chalData, error: chalErr } = await sb.auth.mfa.challenge({
          factorId: existingFactor.id,
        });
        if (chalErr) throw chalErr;
        authState.mfaChallengeId = chalData.id;
      }

      if (typeof global.openModal === "function") {
        global.openModal("modalAdminMfa");
      }
      setTimeout(() => codeInput?.focus(), 60);
    } catch (err) {
      const resolver = authState.pendingMfaResolver;
      authState.pendingMfaResolver = null;
      if (resolver) resolver.reject(err);
    }
  }

  global.submitAdminMfaVerify = async function submitAdminMfaVerify(ev) {
    ev.preventDefault();
    const sb = global.dvSupabase;
    const code = String(document.getElementById("mfaTotpCode")?.value || "").replace(/\s+/g, "");
    if (!/^\d{6}$/.test(code)) {
      global.showToast?.("Enter a valid 6-digit TOTP code.", "error");
      return;
    }

    try {
      if (authState.mfaMode === "enroll") {
        const { data: chal, error: cErr } = await sb.auth.mfa.challenge({ factorId: authState.mfaFactorId });
        if (cErr) throw cErr;
        authState.mfaChallengeId = chal.id;
      }

      const { error: vErr } = await sb.auth.mfa.verify({
        factorId: authState.mfaFactorId,
        challengeId: authState.mfaChallengeId,
        code,
      });
      if (vErr) throw vErr;

      await refreshSessionAndProfile();
      global.closeModal?.("modalAdminMfa");

      const resolver = authState.pendingMfaResolver;
      authState.pendingMfaResolver = null;
      if (resolver) resolver.resolve(true);
    } catch (err) {
      global.showToast?.(err?.message || "Invalid TOTP verification code.", "error");
    }
  };

  global.cancelAdminMfa = async function cancelAdminMfa() {
    global.closeModal?.("modalAdminMfa");
    const resolver = authState.pendingMfaResolver;
    authState.pendingMfaResolver = null;
    await global.dvSupabase?.auth.signOut().catch(() => {});
    if (resolver) resolver.reject(new Error("Two-factor authentication cancelled."));
  };

  global.dvAuth = {
    refreshSessionAndProfile,
    requireAdminMfaIfConfigured,
  };
})(window);
