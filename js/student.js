/**
 * Digital Vote Student Portal Module
 * Handles Student ID login, email verification flow, eligible dashboard,
 * restricted profile view, avatar upload, and participation-only history.
 */
(function (global) {
  "use strict";

  // Transient in-memory holder ONLY for unverified resend flow within the current tab; cleared immediately after use
  let pendingVerifyCreds = null;
  let lastResendAt = 0;

  function clearPendingCreds() {
    pendingVerifyCreds = null;
  }

  function applyStudentPortalData(data) {
    global.dvStudentContext = data;
    global.elections = data.elections || [];
    global.drives = data.drives || [];

    const votedSet = new Set(data.votedElectionIds || []);
    global.state.isLoggedIn = true;
    global.state.isAdmin = false;
    global.state.studentId = data.student?.student_id || "";
    global.state.studentUserId = data.student?.user_id || "";
    global.state.votedElections = votedSet;
    global.nominations = data.myNominations || [];
  }

  let lastPortalLoadedAt = 0;

  global.loadStudentPortalContext = async function loadStudentPortalContext(forceRefresh) {
    if (!forceRefresh && global.dvStudentContext && Date.now() - lastPortalLoadedAt < 5000) {
      return global.dvStudentContext;
    }
    const data = await global.dvApi.fetchStudentPortalData();
    applyStudentPortalData(data);
    lastPortalLoadedAt = Date.now();
    if (global.dvAuthState && data.profile) {
      global.dvAuthState.profile = data.profile;
    }

    if (data.profile?.avatar_url) {
      const signed = await global.dvApi.getSignedAvatarUrl(data.profile.avatar_url).catch(() => null);
      if (signed) global.state.profilePhoto = signed;
    } else {
      global.state.profilePhoto = global.dvUi.initialsAvatarDataUrl(data.profile?.full_name || "S");
    }

    global.updateNavbarForLogin();
    return data;
  };

  global.handleStudentLogin = async function handleStudentLogin(ev) {
    ev.preventDefault();
    const idInput = document.getElementById("studentId");
    const pwInput = document.getElementById("studentPass");
    const studentId = String(idInput?.value || "").trim();
    const password = String(pwInput?.value || "").trim();
    if (pwInput) pwInput.value = "";

    if (!studentId || !/^\d+$/.test(password)) {
      global.showToast?.("Invalid Student ID or password.", "error");
      return;
    }

    const submitBtn = ev.target.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;

    try {
      const res = await global.dvApi.studentLogin(studentId, password);

      if (res.status === "verification_required") {
        pendingVerifyCreds = { studentId, password };
        global.state.studentId = studentId;
        global.navigateTo("verify-email");
        global.showToast?.(
          res.message || "Please verify your registered college email before accessing the portal.",
          "info",
        );
        return;
      }

      if (res.status !== "authenticated" || !res.session) {
        global.showToast?.("Invalid Student ID or password.", "error");
        return;
      }

      clearPendingCreds();
      const { error: sessErr } = await global.dvSupabase.auth.setSession({
        access_token: res.session.access_token,
        refresh_token: res.session.refresh_token,
      });
      if (sessErr) throw sessErr;

      if (global.dvAuthState) {
        global.dvAuthState.session = res.session;
        global.dvAuthState.user = res.session.user || null;
      }
      await global.loadStudentPortalContext(true);
      global.navigateTo("dashboard");
      global.startLiveSync?.();
      global.showToast?.(`Welcome back, ${global.dvStudentContext?.profile?.full_name || studentId}!`, "success");
    } catch (err) {
      global.showToast?.(err?.message || "Invalid Student ID or password.", "error");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  };

  global.resendVerification = async function resendVerification() {
    if (Date.now() - lastResendAt < 60000) {
      global.showToast?.("Please wait a minute before requesting another email.", "error");
      return;
    }
    if (!pendingVerifyCreds?.studentId || !pendingVerifyCreds?.password) {
      global.showToast?.("Return to Login and enter your Student ID and password first.", "info");
      global.navigateTo("login");
      return;
    }

    const btn = document.getElementById("resendVerifyBtn");
    if (btn) btn.disabled = true;

    try {
      const redirectTo = `${window.location.origin}${window.location.pathname}`;
      const res = await global.dvApi.resendStudentVerification(
        pendingVerifyCreds.studentId,
        pendingVerifyCreds.password,
        redirectTo,
      );
      lastResendAt = Date.now();
      global.showToast?.(res?.message || "Verification link requested.", "info");
    } catch (err) {
      global.showToast?.(err?.message || "Could not resend verification email.", "error");
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  global.verifyDoneReturn = function verifyDoneReturn() {
    clearPendingCreds();
    global.navigateTo("login");
    global.showToast?.("If you clicked the verification link in your email, log in with your Student ID and password.", "info");
  };

  global.handleStudentLogout = async function handleStudentLogout() {
    clearPendingCreds();
    if (global.state?.voting?.sessionId && !global.state?.voting?.submitted) {
      await global.dvApi.cancelVoting(global.state.voting.sessionId, "Student logged out").catch(() => {});
    }
    global.state.isLoggedIn = false;
    global.state.studentId = "";
    global.state.studentUserId = "";
    global.state.votedElections = new Set();
    global.nominations = [];
    global.dvStudentContext = null;
    await global.dvSupabase?.auth.signOut().catch(() => {});
    global.startLiveSync?.();
    global.updateNavbarForLogin();
    global.navigateTo("landing");
    global.showToast?.("Logged out.", "info");
  };

  global.updateNavbarForLogin = function updateNavbarForLogin() {
    const r = document.getElementById("navbarRight");
    const tab = document.getElementById("tabAccount");
    const esc = global.dvUi.esc;
    const avatarSrc =
      global.state.profilePhoto ||
      global.dvUi.initialsAvatarDataUrl(global.dvStudentContext?.profile?.full_name || "S");

    if (tab) {
      tab.innerHTML = global.state.isLoggedIn
        ? '<i data-lucide="layout-dashboard" style="width:22px;height:22px"></i><span>Dashboard</span>'
        : '<i data-lucide="log-in" style="width:22px;height:22px"></i><span>Sign In</span>';
    }
    if (r) {
      if (global.state.isLoggedIn) {
        r.innerHTML = `<button class="btn btn-ghost btn-sm nav-desktop-only" onclick="navigateTo('dashboard')"><i data-lucide="layout-dashboard" style="width:16px;height:16px"></i> Dashboard</button>
          <img src="${esc(avatarSrc)}" alt="Profile" onclick="navigateTo('profile')" title="My Profile" style="width:var(--avatar-size,32px);height:var(--avatar-size,32px);padding:var(--avatar-pad,0px);box-sizing:content-box;border-radius:50%;object-fit:cover;cursor:pointer;border:1px solid var(--border)">
          <button class="btn btn-outline btn-sm nav-desktop-only" onclick="handleStudentLogout()"><i data-lucide="log-out" style="width:16px;height:16px"></i> Logout</button>`;
      } else {
        r.innerHTML = '<a href="#" class="btn btn-outline btn-sm" onclick="navigateTo(\'login\');return false">Login</a>';
      }
    }
    global.dvUi.refreshIcons(document.getElementById("navbar"));
  };

  global.renderVoteHistory = function renderVoteHistory(container) {
    if (!container) return;
    const esc = global.dvUi.esc;
    const voted = [...(global.state.votedElections || new Set())];
    if (!voted.length) {
      container.innerHTML = '<div class="glass-solid" style="padding:2rem;text-align:center"><p class="text-muted">No participation yet.</p></div>';
      return;
    }
    const allList = global.dvStudentContext?.allPools || global.elections || [];
    container.innerHTML = voted
      .map((id) => {
        const e = allList.find((x) => Number(x.id) === Number(id));
        if (!e) return "";
        return `<div class="glass-solid vote-history-card">
          <div class="vh-header">
            <h4 style="font-size:0.9375rem">${esc(e.title)}</h4>
            <span class="badge badge-success">Voted</span>
          </div>
          <p class="text-xs text-muted" style="margin-top:0.25rem">Participation recorded only. Ballot choices are strictly secret and never stored against your account.</p>
        </div>`;
      })
      .join("");
  };

  global.renderDashboard = async function renderDashboard() {
    if (!global.state.isLoggedIn) {
      global.navigateTo("login");
      return;
    }
    const esc = global.dvUi.esc;
    try {
      await global.loadStudentPortalContext();
    } catch (err) {
      global.showToast?.(err?.message || "Could not refresh student dashboard.", "error");
    }

    const ctx = global.dvStudentContext;
    const profileName = ctx?.profile?.full_name || "Student";
    const greeting = document.getElementById("dashGreeting");
    if (greeting) greeting.textContent = `${global.timeGreeting()}, ${profileName}!`;

    const list = global.elections || [];
    global.dvUi.setText("dashActive", list.filter((e) => e.status === "active").length);
    global.dvUi.setText("dashUpcoming", list.filter((e) => e.status === "upcoming").length);
    global.dvUi.setText("dashVotesCast", global.state.votedElections.size);
    global.dvUi.setText("dashPublished", list.filter((e) => e.status === "published").length);

    const dashEl = document.getElementById("dashElections");
    if (dashEl) {
      if (!list.length) {
        dashEl.innerHTML = '<div class="glass-solid" style="padding:2rem;text-align:center;grid-column:1/-1"><p class="text-muted">No eligible elections available for your department or year right now.</p></div>';
      } else {
        dashEl.innerHTML = list
          .map((e) => {
            const voted = global.state.votedElections.has(e.id);
            const canVote = e.status === "active" && !voted;
            return `<div class="glass election-card">
              <div class="ec-header">
                <div class="ec-icon"><i data-lucide="vote" style="width:22px;height:22px"></i></div>
                <div style="flex:1">
                  <div style="display:flex;align-items:center;gap:0.5rem;margin-bottom:0.25rem">${global.getStatusBadge(e.status)}</div>
                  <div class="ec-title">${esc(e.title)}</div>
                </div>
              </div>
              <div class="ec-meta"><span>${Number(e.posList?.length || 0)} positions</span><span>${Number(e.candidates || 0)} candidates</span></div>
              <div class="ec-footer">
                <span class="text-sm" style="font-weight:${voted ? "600" : "400"};color:${voted ? "var(--success)" : "var(--text-muted)"}">${voted ? "VOTE SUBMITTED ✓" : "NOT VOTED"}</span>
                ${
                  canVote
                    ? `<button class="btn btn-primary btn-sm" onclick="startVoting(${Number(e.id)})">Cast Your Vote <i data-lucide="arrow-right" style="width:14px;height:14px"></i></button>`
                    : voted
                    ? `<button class="btn btn-outline btn-sm" onclick="openElectionDetail(${Number(e.id)})">View Election</button>`
                    : e.status === "published"
                    ? `<button class="btn btn-outline btn-sm" onclick="navigateTo('results-public')">View Results</button>`
                    : `<button class="btn btn-outline btn-sm" onclick="openElectionDetail(${Number(e.id)})">View Details</button>`
                }
              </div>
            </div>`;
          })
          .join("");
      }
    }

    global.renderDashNominations?.();
    global.renderVoteHistory(document.getElementById("voteHistory"));
    global.dvUi.refreshIcons(document.getElementById("page-dashboard"));
  };

  global.renderProfile = async function renderProfile() {
    if (!global.state.isLoggedIn) {
      global.navigateTo("login");
      return;
    }
    try {
      await global.loadStudentPortalContext();
    } catch {
      // Use cached context if transient network issue
    }
    const ctx = global.dvStudentContext;
    const p = ctx?.profile || {};
    const s = ctx?.student || {};

    global.dvUi.setText("profileFullName", p.full_name || "Student");
    global.dvUi.setText(
      "profileSubtitle",
      [s.department, s.academic_year ? `${s.academic_year} Year` : ""].filter(Boolean).join(" • ") || "Active Student",
    );
    global.dvUi.setText("profileStudentId", s.student_id || "—");
    global.dvUi.setText("profileDept", s.department || "—");
    global.dvUi.setText("profileProgramme", s.programme || "Diploma");
    global.dvUi.setText("profileYear", s.academic_year || "—");
    global.dvUi.setText("profileBatch", s.batch || "—");

    const statusBadge = document.getElementById("profileAcctStatus");
    if (statusBadge) {
      const active = p.account_status === "active";
      statusBadge.className = `badge ${active ? "badge-success" : "badge-warning"}`;
      statusBadge.textContent = active ? "Active" : String(p.account_status || "Pending");
    }

    const img = document.getElementById("profilePhotoImg");
    if (img) img.src = global.state.profilePhoto || global.dvUi.initialsAvatarDataUrl(p.full_name || "S");

    global.renderVoteHistory(document.getElementById("profileVoteHistory"));
    global.dvUi.refreshIcons(document.getElementById("page-profile"));
  };

  global.handleProfilePhotoUpload = async function handleProfilePhotoUpload(ev) {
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
        global.state.profilePhoto = url;
        const img = document.getElementById("profilePhotoImg");
        if (img) img.src = url;
        global.updateNavbarForLogin();
      }
      global.showToast?.("Profile photo updated.", "success");
    } catch (err) {
      global.showToast?.(err?.message || "Failed to upload profile photo.", "error");
    }
  };
})(window);
