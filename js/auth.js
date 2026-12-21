/* auth.js - real login/logout, session restore, page guards, idle timeout.
   Loaded AFTER the page's inline script, so these functions replace the old fake ones. */
(function () {
  'use strict';
  var C = window.DV_CONFIG;
  var STUDENT_PAGES = ['dashboard', 'election-detail', 'voting', 'vote-review', 'vote-success', 'results', 'profile'];
  var ADMIN_PAGES = ['admin'];

  var auth = { user: null, pendingFactorId: null };
  window.AppAuth = auth;

  function appError(code) { return new Error(code); }
  function configBroken() {
    if (window.dvConfigError) { showToast('The site is not configured yet. Please contact the administrator.', 'error'); return true; }
    return false;
  }

  /* ---------- page guard: wrap the existing navigateTo ---------- */
  var baseNavigate = window.navigateTo;
  window.navigateTo = function (page) {
    if (STUDENT_PAGES.indexOf(page) !== -1 && !state.isLoggedIn) {
      showToast('Please log in to continue.', 'info');
      return baseNavigate('login');
    }
    if (ADMIN_PAGES.indexOf(page) !== -1 && !state.isAdmin) {
      showToast('Administrator login required.', 'info');
      return baseNavigate('admin-login');
    }
    return baseNavigate(page);
  };

  /* ---------- session state ---------- */
  function applySession(profile) {
    auth.user = { id: profile.id, role: profile.role, fullName: profile.full_name,
                  studentId: profile.student_id, avatarUrl: profile.avatar_url };
    state.isLoggedIn = profile.role === 'student';
    state.isAdmin = profile.role === 'admin';
    state.profilePhoto = photoSrc(profile.avatar_url, profile.full_name);   // own Storage photo, or initials
    updateNavbarForLogin();
    armIdle();
  }

  function clearSession() {
    auth.user = null; auth.pendingFactorId = null;
    state.isLoggedIn = false; state.isAdmin = false;
    state.voting = { electionId: null, selections: {}, currentStep: 0, submitted: false };
    state.votedElections = new Set(); state.myVotes = {};
    clearTimeout(idleTimer);
    if (window.Admin && Admin.reset) Admin.reset();          // forget everything loaded for the previous person
    if (window.Student && Student.reset) Student.reset();
    ['studentPass', 'adminPass', 'adminTotp'].forEach(function (id) { var el = document.getElementById(id); if (el) el.value = ''; });
    hideTotp();
    updateNavbarForLogin();
  }

  async function endSession(message) {
    clearSession();
    try { await Api.signOut(); } catch (e) { /* already signed out */ }
    baseNavigate('landing');
    if (message) showToast(message, 'info');
  }

  // A login is valid for the app only if the profile role matches AND (students) the roster row is active.
  async function loadVerifiedProfile(expectedRole) {
    var profile = await Api.getMyProfile();
    if (!profile) throw appError('no_profile');
    if (profile.role !== expectedRole) throw appError(expectedRole === 'admin' ? 'not_admin_account' : 'is_admin_account');
    if (profile.role === 'student') {
      var row = await Api.getMyRosterRow(profile.student_id);
      if (!row || !row.active) throw appError('not_on_roster');
    }
    return profile;
  }

  function firstName(profile) { return String(profile.full_name || '').trim().split(/\s+/)[0] || 'there'; }

  /* ---------- idle timeout ---------- */
  var idleTimer = null, lastArm = 0;
  function armIdle() {
    clearTimeout(idleTimer);
    if (!auth.user) return;
    var mins = auth.user.role === 'admin' ? C.ADMIN_IDLE_MINUTES : C.STUDENT_IDLE_MINUTES;
    idleTimer = setTimeout(function () {
      endSession('You were signed out after ' + mins + ' minutes of inactivity.');
    }, mins * 60000);
  }
  ['click', 'keydown', 'touchstart', 'scroll', 'mousemove'].forEach(function (ev) {
    document.addEventListener(ev, function () {
      var now = Date.now();
      if (auth.user && now - lastArm > 5000) { lastArm = now; armIdle(); }
    }, { passive: true });
  });

  /* ---------- admin two-factor field (shown only when needed) ---------- */
  function showTotp() {
    var w = document.getElementById('adminTotpWrap'); if (w) w.style.display = '';
    var i = document.getElementById('adminTotp'); if (i) i.focus();
  }
  function hideTotp() {
    var w = document.getElementById('adminTotpWrap'); if (w) w.style.display = 'none';
    var i = document.getElementById('adminTotp'); if (i) i.value = '';
  }

  /* ---------- student login / logout ---------- */
  window.handleStudentLogin = async function (ev) {
    ev.preventDefault();
    var btn = ev.target.querySelector('button[type="submit"]');
    var id = $('#studentId').value, pw = $('#studentPass').value;
    if (!id.trim() || !pw) { showToast('Please enter your Student ID and password.', 'error'); return; }
    if (configBroken()) return;
    setBusy(btn, true, 'Signing in...');
    try {
      await Api.signInStudent(id, pw);
      var profile = await loadVerifiedProfile('student');
      applySession(profile);
      $('#studentPass').value = '';
      navigateTo('dashboard');
      showToast('Welcome, ' + firstName(profile) + '.', 'success');
    } catch (err) {
      clearSession();
      try { await Api.signOut(); } catch (e) { /* nothing to sign out */ }
      showToast(friendlyError(err), 'error');
    } finally { setBusy(btn, false); }
  };

  window.handleStudentLogout = async function () {
    clearSession();
    try { await Api.signOut(); } catch (e) { /* ignore */ }
    baseNavigate('landing');
    showToast('Logged out.', 'info');
  };

  /* ---------- admin login / logout (with optional two-factor) ---------- */
  window.handleAdminLogin = async function (ev) {
    ev.preventDefault();
    var btn = ev.target.querySelector('button[type="submit"]');
    var email = $('#adminEmail').value.trim(), pw = $('#adminPass').value;
    var totpEl = document.getElementById('adminTotp');
    var code = totpEl ? totpEl.value.trim() : '';
    if (!email || !pw) { showToast('Please enter your email and password.', 'error'); return; }
    if (configBroken()) return;
    setBusy(btn, true, 'Signing in...');
    try {
      var hasMfa = true;
      if (auth.pendingFactorId) {
        // second step: the 6-digit code
        if (!/^\d{6}$/.test(code)) { showToast('Enter the 6-digit code from your authenticator app.', 'error'); return; }
        try { await Api.verifyMfa(auth.pendingFactorId, code); }
        catch (e) { if (totpEl) totpEl.value = ''; showToast(friendlyError(e), 'error'); return; } // keep the prompt open
      } else {
        var r = await Api.signInAdmin(email, pw);
        hasMfa = r.hasMfa;
        if (r.needsMfa) {
          auth.pendingFactorId = r.factorId;
          showTotp();
          showToast('Enter the 6-digit code from your authenticator app.', 'info');
          return;
        }
      }
      var profile = await loadVerifiedProfile('admin');
      applySession(profile);
      $('#adminPass').value = ''; hideTotp(); auth.pendingFactorId = null;
      navigateTo('admin');
      showToast('Welcome, ' + firstName(profile) + '.', 'success');
      if (!hasMfa) setTimeout(function () {
        showToast('Tip: set up two-factor login on the admin-tools page.', 'info');
      }, 1500);
    } catch (err) {
      clearSession();
      try { await Api.signOut(); } catch (e) { /* nothing to sign out */ }
      showToast(friendlyError(err), 'error');
    } finally { setBusy(btn, false); }
  };

  window.handleAdminLogout = async function () {
    clearSession();
    try { await Api.signOut(); } catch (e) { /* ignore */ }
    baseNavigate('landing');
    showToast('Admin session ended.', 'info');
  };

  /* ---------- restore the session after a page refresh ---------- */
  async function restore() {
    if (window.dvConfigError) return;
    try {
      var session = await Api.getSession();
      if (!session) return;
      var profile = await Api.getMyProfile();
      if (!profile) throw appError('no_profile');
      if (profile.role === 'admin') {
        var aal = await Api.getAssurance();
        if (aal.nextLevel === 'aal2' && aal.currentLevel !== 'aal2') throw appError('mfa_required');
      } else {
        var row = await Api.getMyRosterRow(profile.student_id);
        if (!row || !row.active) throw appError('not_on_roster');
      }
      applySession(profile);
      if (profile.role === 'admin' && state.currentPage === 'landing') baseNavigate('admin');
    } catch (err) {
      clearSession();
      try { await Api.signOut(); } catch (e) { /* ignore */ }
    }
  }

  // If the login ends elsewhere (token expired, signed out in the same browser), leave the private pages.
  if (window.sb) {
    sb.auth.onAuthStateChange(function (event) {
      if (event === 'SIGNED_OUT' && auth.user) {
        setTimeout(function () { endSession('Your session has ended. Please log in again.'); }, 0);
      }
    });
  }

  // Changing the admin email while the code prompt is open cancels the prompt.
  document.addEventListener('input', function (e) {
    if (e.target && e.target.id === 'adminEmail' && auth.pendingFactorId) {
      auth.pendingFactorId = null; hideTotp();
      Api.signOut().catch(function () { });
    }
  });

  document.addEventListener('DOMContentLoaded', restore);
})();
