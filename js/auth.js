/**
 * Digital Vote Authentication Helpers
 * Centralizes session state, profile loading, and email-verification enforcement.
 * TOTP two-factor authentication is disabled; verified email is required for access.
 */
(function (global) {
  "use strict";

  const authState = {
    session: null,
    user: null,
    profile: null,
    aal: "aal1",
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

    const { data: profile } = await sb
      .from("profiles")
      .select("id, full_name, role, account_status, avatar_url, department, staff_id, phone")
      .eq("id", session.user.id)
      .maybeSingle();

    authState.profile = profile || null;
    return profile;
  }

  /**
   * Ensures the current administrator session has a confirmed/verified email address.
   * Two-factor (TOTP) prompt is disabled by project requirement (verify email only).
   */
  async function requireAdminEmailVerified() {
    const sb = global.dvSupabase;
    if (!sb) throw new Error("Backend unavailable.");
    const { data, error } = await sb.auth.getUser();
    if (error || !data?.user) {
      throw new Error("Invalid or expired administrator session.");
    }
    if (!data.user.email_confirmed_at) {
      await sb.auth.signOut().catch(() => {});
      throw new Error("Verify your email address first using the confirmation link sent to your inbox.");
    }
    return true;
  }

  global.dvAuth = {
    refreshSessionAndProfile,
    requireAdminMfaIfConfigured: requireAdminEmailVerified,
    requireAdminEmailVerified,
  };
})(window);
