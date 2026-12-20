// =====================================================================
// Digital Vote - Application Page & UI Logic (Global handlers for index.html)
// =====================================================================

/* Live data loaded from Supabase (Phases 4-8) */
let elections = [];
let candidates = [];
let students = [];
let auditLogs = [];
const publishedResultsCache = {};

/* ===== STATE ===== */
let state = {
  currentPage: 'landing',
  isLoggedIn: false,
  isAdmin: false,
  role: null,
  user: null,
  roster: null,
  pendingMfa: null,
  pendingTotpEnroll: null,
  voting: { electionId: null, selections: {}, currentStep: 0, submitted: false, submitting: false, submittedAt: null, receiptRef: '' },
  adminPage: 'dashboard',
  eligibleElections: new Set(),
  voterStatuses: {},
  votedElections: new Set(),
  studentLoading: false,
  studentLoaded: false,
  adminLoading: false,
  adminLoaded: false,
  adminMonitorTimer: null,
  adminData: {
    eligibility: [],
    voterStatuses: [],
    proctoringEvents: [],
    profiles: [],
    settings: {}
  },
  charts: {},
  publicLoading: false,
  publicLoaded: false,
  publicError: null,
  electionFilter: 'all',
  selectedPublicResultElectionId: null,
  electionDefaults: { type: 'General', durationDays: 7 },
  notifPrefs: { email: true, inApp: true, resultsReady: false },
  profilePhoto: '',
  adminProfilePhoto: ''
};
let currentElectionId = null;
let candPendingFile = null;

function initialsAvatar(name, bgColor) {
  const parts = String(name || 'DV').trim().split(/\s+/);
  const letters = ((parts[0] ? parts[0][0] : '') + (parts[1] ? parts[1][0] : '')).toUpperCase() || 'DV';
  const fill = bgColor || '#0F7A55';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><rect width="96" height="96" rx="48" fill="${fill}"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="#ffffff" font-family="Inter,Arial,sans-serif" font-size="34" font-weight="700">${letters.replace(/[^A-Z0-9]/g, '') || 'DV'}</text></svg>`;
  return 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
}

function candPhotoUrl(c) {
  if (c && c.photoData) return c.photoData;
  if (c && c.photoUrl) return c.photoUrl;
  return initialsAvatar(c ? c.name : 'Candidate', '#0B1F3A');
}
function updateCandidateCounts() {
  elections.forEach((e) => {
    e.candidates = candidates.filter((c) => c.electionId === e.id).length;
  });
}

/* ===== NAVIGATION & ROLE-BASED GUARDS ===== */
const TAB_FOR_PAGE = { landing: 'landing', elections: 'elections', 'election-detail': 'elections', 'results-public': 'results-public', results: 'results-public', dashboard: 'account', profile: 'account' };
const NO_TABBAR_PAGES = ['admin', 'login', 'admin-login', 'voting', 'vote-review', 'vote-success'];
const STUDENT_PAGES = ['dashboard', 'voting', 'vote-review', 'vote-success', 'results', 'profile'];
const ADMIN_PAGES = ['admin'];

function stopAdminMonitorTimer() {
  if (state.adminMonitorTimer) {
    clearInterval(state.adminMonitorTimer);
    state.adminMonitorTimer = null;
  }
}

function resetAuthState() {
  stopAdminMonitorTimer();
  state.isLoggedIn = false;
  state.isAdmin = false;
  state.role = null;
  state.user = null;
  state.roster = null;
  state.pendingMfa = null;
  state.pendingTotpEnroll = null;
  state.voting = { electionId: null, selections: {}, currentStep: 0, submitted: false, submitting: false, submittedAt: null, receiptRef: '' };
  state.eligibleElections = new Set();
  state.voterStatuses = {};
  state.votedElections = new Set();
  state.studentLoaded = false;
  state.adminLoaded = false;
  state.adminData = { eligibility: [], voterStatuses: [], proctoringEvents: [], profiles: [], settings: {} };
  students = [];
  auditLogs = [];
  updateNavbarForLogin();
}

function navigateTo(page, opts) {
  const silent = opts && opts.silent;
  if (STUDENT_PAGES.includes(page) && (!state.isLoggedIn || state.role !== 'student')) {
    if (!silent) showToast('Please sign in with an active student account.', 'info');
    page = 'login';
  } else if (ADMIN_PAGES.includes(page) && (!state.isAdmin || state.role !== 'admin')) {
    if (!silent) showToast('Administrator authentication required.', 'info');
    page = 'admin-login';
  } else if (page === 'login' && state.isLoggedIn && state.role === 'student') {
    page = 'dashboard';
  } else if (page === 'admin-login' && state.isAdmin && state.role === 'admin') {
    page = 'admin';
  }

  $$('.page').forEach((p) => p.classList.remove('active'));
  const t = $(`#page-${page}`);
  if (t) {
    t.classList.add('active');
    state.currentPage = page;
  } else {
    $('#page-404').classList.add('active');
    state.currentPage = '404';
    page = '404';
  }

  const hideNav = ['admin', 'login', 'admin-login'];
  const hideFooter = ['admin', 'login', 'admin-login', 'voting', 'vote-review', 'vote-success'];
  $('#navbar').style.display = hideNav.includes(page) ? 'none' : '';
  $('#siteFooter').style.display = hideFooter.includes(page) ? 'none' : '';
  document.body.classList.toggle('show-tabbar', !NO_TABBAR_PAGES.includes(page));
  $$('.navbar-nav a[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === page));
  $$('.tabbar a[data-tab]').forEach((a) => a.classList.toggle('active', a.dataset.tab === TAB_FOR_PAGE[page]));
  setAdminDrawer(false);
  if (page !== 'admin') stopAdminMonitorTimer();
  window.scrollTo(0, 0);
  setTimeout(() => window.lucide && lucide.createIcons(), 50);

  if (page === 'landing') initLanding(true);
  if (page === 'elections') renderAllElectionsPage(true);
  if (page === 'results-public') renderPublicResults(true);
  if (page === 'results') renderResultsPage(true);
  if (page === 'dashboard') renderDashboard(true);
  if (page === 'election-detail') renderElectionDetail();
  if (page === 'voting') renderVotingStep();
  if (page === 'vote-review') renderVoteReview();
  if (page === 'vote-success') renderVoteSuccess();
  if (page === 'profile') renderProfile(true);
  if (page === 'admin') {
    applyAdminIdentity();
    navigateAdmin(state.adminPage);
    setTimeout(() => initAdminCharts(), 100);
  }
}

/* ===== MOBILE ===== */
function setAdminDrawer(open) {
  if (window.innerWidth > 900) open = false;
  $('#adminSidebar').classList.toggle('open', open);
  $('#adminBackdrop').classList.toggle('open', open);
  document.body.classList.toggle('drawer-open', open);
}
function toggleAdminSidebar() { setAdminDrawer(!$('#adminSidebar').classList.contains('open')); }
function togglePassword(id, btn) {
  const inp = document.getElementById(id);
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  btn.setAttribute('aria-pressed', String(show));
  btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  btn.innerHTML = `<i data-lucide="${show ? 'eye-off' : 'eye'}" style="width:18px;height:18px"></i>`;
  lucide.createIcons({ nodes: [btn] });
}

/* ===== ADMIN NAV ===== */
function applyAdminIdentity() {
  const name = (state.user && state.user.full_name) || 'Election Admin';
  const email = (state.user && state.user.email) || '';
  const prefs = (state.user && state.user.preferences) || {};
  const avatar = (state.user && state.user.resolved_avatar_url) || state.adminProfilePhoto || initialsAvatar(name, '#0B1F3A');
  state.adminProfilePhoto = avatar;
  if ($('#adminTopName')) $('#adminTopName').textContent = name;
  if ($('#profileDisplayName')) $('#profileDisplayName').textContent = name;
  if ($('#adminProfileName')) $('#adminProfileName').value = name;
  if ($('#adminProfileEmail')) $('#adminProfileEmail').value = email;
  if ($('#adminProfilePhone')) $('#adminProfilePhone').value = prefs.phone || '';
  if ($('#adminProfileDept')) $('#adminProfileDept').value = prefs.department || '';
  if ($('#adminTopProfileImg')) $('#adminTopProfileImg').src = avatar;
  if ($('#adminProfileImg')) $('#adminProfileImg').src = avatar;
}

async function loadAdminData(force) {
  if (!state.isAdmin || state.role !== 'admin') return;
  if (state.adminLoading) return;
  if (state.adminLoaded && !force) return;
  state.adminLoading = true;
  try {
    await loadPublicData(Boolean(force));
    const overview = await window.dvApi.fetchAdminOverviewData();
    students = overview.students;
    auditLogs = overview.auditLogs;
    state.adminData = {
      eligibility: overview.eligibility,
      voterStatuses: overview.voterStatuses,
      proctoringEvents: overview.proctoringEvents,
      profiles: overview.profiles,
      settings: overview.settings
    };
    if (overview.settings.election_defaults) {
      state.electionDefaults = {
        type: overview.settings.election_defaults.type || 'General',
        durationDays: Number(overview.settings.election_defaults.durationDays) || 7
      };
    }
    if (overview.settings.notif_prefs) {
      state.notifPrefs = {
        email: Boolean(overview.settings.notif_prefs.email),
        inApp: Boolean(overview.settings.notif_prefs.inApp),
        resultsReady: Boolean(overview.settings.notif_prefs.resultsReady)
      };
    }
    state.adminLoaded = true;
  } catch (err) {
    showToast(friendlyError(err, 'Unable to load admin data.'), 'error');
  } finally {
    state.adminLoading = false;
  }
}

async function navigateAdmin(page) {
  if (!state.isAdmin || state.role !== 'admin') {
    navigateTo('admin-login');
    return;
  }
  stopAdminMonitorTimer();
  state.adminPage = page;
  $$('.admin-panel').forEach((p) => p.classList.remove('active'));
  const t = $(`#admin-panel-${page}`);
  if (t) t.classList.add('active');
  $$('.admin-sidebar-nav a').forEach((a) => a.classList.toggle('active', a.dataset.admin === page));
  const titles = { dashboard: 'Dashboard', elections: 'Election Management', candidates: 'Candidate Management', students: 'Student Management', monitor: 'Voting Monitor', 'results-admin': 'Result Management', audit: 'Audit Logs', 'admin-profile': 'My Profile', settings: 'Settings' };
  const shortTitles = { dashboard: 'Dashboard', elections: 'Elections', candidates: 'Candidates', students: 'Students', monitor: 'Voting Monitor', 'results-admin': 'Results', audit: 'Audit Logs', 'admin-profile': 'My Profile', settings: 'Settings' };
  $('#adminPageTitle').textContent = (window.innerWidth <= 900 ? shortTitles : titles)[page] || page;
  setAdminDrawer(false);
  setTimeout(() => lucide.createIcons(), 50);

  await loadAdminData(!state.adminLoaded);
  if (page === 'dashboard') renderAdminDashboard();
  if (page === 'elections') renderAdminElectionsTable();
  if (page === 'candidates') renderAdminCandidatesTable();
  if (page === 'students') renderAdminStudentsTable();
  if (page === 'monitor') {
    populateAdminElectionSelects();
    await refreshAdminMonitor();
    state.adminMonitorTimer = setInterval(() => {
      if (state.currentPage === 'admin' && state.adminPage === 'monitor') refreshAdminMonitor();
    }, 20000);
  }
  if (page === 'audit') renderAuditLogs();
  if (page === 'results-admin') {
    populateAdminElectionSelects();
    await renderAdminResultsTable();
  }
  if (page === 'admin-profile') applyAdminIdentity();
}

/* ===== AUTHENTICATION (SUPABASE) ===== */
async function handleStudentLogin(ev) {
  ev.preventDefault();
  const studentId = $('#studentId').value.trim();
  const password = $('#studentPass').value;
  if (!studentId || !password) {
    showToast('Please enter your Student ID and password.', 'error');
    return;
  }
  const btn = ev.target.querySelector('button[type="submit"]');
  setButtonLoading(btn, true, 'Signing in...');
  try {
    const { profile, roster } = await window.dvApi.signInStudent(studentId, password);
    state.isLoggedIn = true;
    state.isAdmin = false;
    state.role = 'student';
    state.user = profile;
    state.roster = roster;
    state.profilePhoto = profile.resolved_avatar_url || initialsAvatar(profile.full_name, '#0F7A55');
    $('#studentPass').value = '';
    updateNavbarForLogin();
    await loadStudentPortalData(true);
    navigateTo('dashboard');
    showToast(`Welcome back, ${profile.full_name}!`, 'success');
  } catch (err) {
    showToast(friendlyError(err, 'Unable to sign in.'), 'error');
  } finally {
    setButtonLoading(btn, false);
  }
}

async function handleStudentLogout() {
  try {
    await window.dvApi.signOut();
  } catch (err) {
    console.warn(err);
  }
  resetAuthState();
  navigateTo('landing');
  showToast('Logged out.', 'info');
}

function completeAdminSignIn(profile, hasTotp) {
  state.isAdmin = true;
  state.isLoggedIn = false;
  state.role = 'admin';
  state.user = profile;
  state.pendingMfa = null;
  if ($('#adminPass')) $('#adminPass').value = '';
  navigateTo('admin');
  showToast(`Welcome, ${profile.full_name}.`, 'success');
  if (!hasTotp) {
    showToast('Security tip: Enable TOTP Two-Factor Authentication under Settings -> Security.', 'info');
  }
}

async function handleAdminLogin(ev) {
  ev.preventDefault();
  const email = $('#adminEmail').value.trim();
  const password = $('#adminPass').value;
  if (!email || !password) {
    showToast('Please enter your email and password.', 'error');
    return;
  }
  const btn = ev.target.querySelector('button[type="submit"]');
  setButtonLoading(btn, true, 'Verifying...');
  try {
    const { profile, mfa } = await window.dvApi.signInAdmin(email, password);
    if (mfa.totpFactors.length > 0 && mfa.currentLevel !== 'aal2') {
      state.pendingMfa = { profile, factorId: mfa.totpFactors[0].id };
      $('#adminTotpCode').value = '';
      openModal('modalAdminTotp');
      setTimeout(() => $('#adminTotpCode').focus(), 100);
      return;
    }
    completeAdminSignIn(profile, mfa.totpFactors.length > 0);
  } catch (err) {
    showToast(friendlyError(err, 'Administrator sign-in failed.'), 'error');
  } finally {
    setButtonLoading(btn, false);
  }
}

async function submitAdminTotp(ev) {
  ev.preventDefault();
  if (!state.pendingMfa) return;
  const code = $('#adminTotpCode').value.trim();
  if (!/^\d{6}$/.test(code)) {
    showToast('Enter the 6-digit authenticator code.', 'error');
    return;
  }
  const btn = ev.target.querySelector('button[type="submit"]');
  setButtonLoading(btn, true, 'Checking...');
  try {
    await window.dvApi.verifyAdminTotp(state.pendingMfa.factorId, code);
    const profile = state.pendingMfa.profile;
    closeModal('modalAdminTotp');
    completeAdminSignIn(profile, true);
  } catch (err) {
    showToast(friendlyError(err, 'Invalid authenticator code.'), 'error');
  } finally {
    setButtonLoading(btn, false);
  }
}

async function cancelAdminTotp() {
  closeModal('modalAdminTotp');
  try {
    await window.dvApi.signOut();
  } catch (err) {
    console.warn(err);
  }
  resetAuthState();
}

async function openAdminTotpEnroll() {
  if (!state.isAdmin) return;
  try {
    const data = await window.dvApi.enrollAdminTotp();
    state.pendingTotpEnroll = { factorId: data.id };
    const qrImg = $('#totpEnrollQr');
    const secretEl = $('#totpEnrollSecret');
    if (qrImg && data.totp && data.totp.qr_code && data.totp.qr_code.startsWith('data:image/svg+xml')) {
      qrImg.src = data.totp.qr_code;
    }
    if (secretEl) secretEl.textContent = (data.totp && data.totp.secret) || '';
    $('#totpEnrollCode').value = '';
    closeModal('modalChangePassword');
    openModal('modalAdminTotpEnroll');
  } catch (err) {
    showToast(friendlyError(err, 'Could not start TOTP enrollment.'), 'error');
  }
}

async function submitAdminTotpEnroll(ev) {
  ev.preventDefault();
  if (!state.pendingTotpEnroll) return;
  const code = $('#totpEnrollCode').value.trim();
  if (!/^\d{6}$/.test(code)) {
    showToast('Enter the 6-digit code from your authenticator app.', 'error');
    return;
  }
  const btn = ev.target.querySelector('button[type="submit"]');
  setButtonLoading(btn, true, 'Enabling...');
  try {
    await window.dvApi.completeAdminTotpEnrollment(state.pendingTotpEnroll.factorId, code);
    state.pendingTotpEnroll = null;
    closeModal('modalAdminTotpEnroll');
    showToast('Two-factor authentication (TOTP) enabled!', 'success');
  } catch (err) {
    showToast(friendlyError(err, 'Verification failed. Check your code and try again.'), 'error');
  } finally {
    setButtonLoading(btn, false);
  }
}

async function handleAdminLogout() {
  try {
    await window.dvApi.signOut();
  } catch (err) {
    console.warn(err);
  }
  resetAuthState();
  navigateTo('landing');
  showToast('Admin session ended.', 'info');
}

function updateNavbarForLogin() {
  const r = $('#navbarRight');
  const tab = $('#tabAccount');
  if (tab) {
    tab.innerHTML = state.isLoggedIn
      ? '<i data-lucide="layout-dashboard" style="width:22px;height:22px"></i><span>Dashboard</span>'
      : '<i data-lucide="log-in" style="width:22px;height:22px"></i><span>Sign In</span>';
  }
  if (state.isLoggedIn) {
    r.innerHTML = `<button class="btn btn-ghost btn-sm nav-desktop-only" onclick="navigateTo('dashboard')"><i data-lucide="layout-dashboard" style="width:16px;height:16px"></i> Dashboard</button><img src="${esc(state.profilePhoto)}" alt="Profile" onclick="navigateTo('profile')" title="My Profile" style="width:var(--avatar-size,32px);height:var(--avatar-size,32px);padding:var(--avatar-pad,0px);box-sizing:content-box;border-radius:50%;object-fit:cover;cursor:pointer;border:1px solid var(--border)"><button class="btn btn-outline btn-sm nav-desktop-only" onclick="handleStudentLogout()"><i data-lucide="log-out" style="width:16px;height:16px"></i> Logout</button>`;
  } else {
    r.innerHTML = '<a href="#" class="btn btn-outline btn-sm" onclick="navigateTo(\'login\');return false">Login</a>';
  }
  setTimeout(() => window.lucide && lucide.createIcons(), 50);
}

/* ===== LANDING & PUBLIC DATA ===== */
function renderLoadingBox(container, message) {
  if (!container) return;
  container.innerHTML = `<div class="glass-solid" style="grid-column:1/-1;padding:2.5rem;text-align:center"><p class="text-muted">${esc(message || 'Loading...')}</p></div>`;
}

function renderErrorBox(container, message, retryFnName) {
  if (!container) return;
  container.innerHTML = `<div class="glass-solid" style="grid-column:1/-1;padding:2.5rem;text-align:center"><p style="color:var(--danger);font-weight:600;margin-bottom:0.75rem">${esc(message || 'Unable to load data.')}</p><button class="btn btn-outline btn-sm" onclick="${retryFnName}()">Try Again</button></div>`;
}

async function loadPublicData(force) {
  if (state.publicLoading) return;
  if (state.publicLoaded && !force) return;
  if (!window.dvApi) return;

  state.publicLoading = true;
  state.publicError = null;
  try {
    const data = await window.dvApi.fetchPublicElectionsData();
    elections = data.elections;
    candidates = data.candidates;
    state.publicLoaded = true;
  } catch (err) {
    state.publicError = friendlyError(err, 'Unable to load live election data.');
  } finally {
    state.publicLoading = false;
  }
}

function updateLandingStatsUI() {
  const activeEls = elections.filter((e) => e.status === 'active');
  const maxEligible = elections.reduce((m, e) => Math.max(m, Number(e.eligible || 0)), 0);
  const totalVotes = elections.reduce((s, e) => s + Number(e.votes || 0), 0);
  const activeVotes = activeEls.reduce((s, e) => s + Number(e.votes || 0), 0);
  const activeEligible = activeEls.reduce((s, e) => s + Number(e.eligible || 0), 0);
  const avgTurnout = activeEligible ? Math.round((activeVotes / activeEligible) * 100) : 0;

  if ($('#statActiveElections')) $('#statActiveElections').dataset.count = String(activeEls.length);
  if ($('#statRegisteredStudents')) $('#statRegisteredStudents').dataset.count = String(maxEligible);
  if ($('#statTotalCandidates')) $('#statTotalCandidates').dataset.count = String(candidates.length);
  if ($('#statVotesCast')) $('#statVotesCast').dataset.count = String(totalVotes);
  if ($('#heroRegisteredNum')) $('#heroRegisteredNum').textContent = maxEligible.toLocaleString();
  if ($('#heroTurnoutRate')) $('#heroTurnoutRate').textContent = `${avgTurnout}%`;
  animateCounters();
  animateHeroTurnout();
}

async function initLanding(refresh) {
  const container = $('#landingElections');
  if (!state.publicLoaded) renderLoadingBox(container, 'Loading elections...');
  await loadPublicData(Boolean(refresh));
  updateLandingStatsUI();
  if (state.publicError) {
    renderErrorBox(container, state.publicError, 'retryPublicLoad');
    return;
  }
  const activeFirst = [
    ...elections.filter((e) => e.status === 'active'),
    ...elections.filter((e) => e.status !== 'active')
  ].slice(0, 3);
  renderElectionCards(container, activeFirst);
}

async function renderAllElectionsPage(refresh) {
  const container = $('#allElections');
  if (!state.publicLoaded) renderLoadingBox(container, 'Loading elections...');
  await loadPublicData(Boolean(refresh));
  if (state.publicError) {
    renderErrorBox(container, state.publicError, 'retryPublicLoad');
    return;
  }
  const f = state.electionFilter || 'all';
  renderElectionCards(container, f === 'all' ? elections : elections.filter((e) => e.status === f));
}

async function retryPublicLoad() {
  await loadPublicData(true);
  if (state.currentPage === 'landing') initLanding(false);
  if (state.currentPage === 'elections') renderAllElectionsPage(false);
  if (state.currentPage === 'results-public') renderPublicResults(false);
}

function animateHeroTurnout() {
  const activeEls = elections.filter((e) => e.status === 'active');
  const totalVotes = activeEls.reduce((s, e) => s + Number(e.votes || 0), 0);
  const totalEligible = activeEls.reduce((s, e) => s + Number(e.eligible || 0), 0);
  const pct = totalEligible ? Math.round((totalVotes / totalEligible) * 100) : 0;
  const pctEl = $('#heroTurnoutPct');
  const subEl = $('#heroTurnoutSub');
  if (!pctEl) return;
  if (pct === 0) {
    pctEl.textContent = '0% Turnout';
  } else {
    let c = 0;
    const step = Math.max(1, Math.ceil(pct / 40));
    const i = setInterval(() => {
      c += step;
      if (c >= pct) { c = pct; clearInterval(i); }
      pctEl.textContent = c + '% Turnout';
    }, 25);
  }
  subEl.textContent = activeEls.length
    ? `${totalVotes.toLocaleString()} votes · ${activeEls.length} active now`
    : 'No active elections right now';
}
function renderElectionCards(c, list) {
  if (!c) return;
  if (!list.length) {
    c.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:3rem"><div style="font-size:2.5rem;margin-bottom:1rem;opacity:0.3"><i data-lucide="inbox" style="width:48px;height:48px;margin:0 auto;display:block"></i></div><h3 style="color:var(--text-muted);font-size:1rem">No Elections Found</h3></div>';
    setTimeout(() => lucide.createIcons(), 50);
    return;
  }
  c.innerHTML = list.map((e) => {
    const descPreview = e.description ? (e.description.length > 100 ? e.description.substring(0, 100) + '...' : e.description) : 'College election';
    const actionBtn = e.status === 'active'
      ? `<button class="btn btn-primary btn-sm" onclick="event.stopPropagation();handleElectionAction(${Number(e.id)})">Vote Now <i data-lucide="arrow-right" style="width:14px;height:14px"></i></button>`
      : e.status === 'published'
        ? `<button class="btn btn-outline btn-sm" onclick="event.stopPropagation();openPublicResultsForElection(${Number(e.id)})">View Results</button>`
        : e.status === 'closed'
          ? '<button class="btn btn-outline btn-sm" onclick="event.stopPropagation();navigateTo(\'results-public\')">Results Pending</button>'
          : `<button class="btn btn-outline btn-sm" onclick="event.stopPropagation();openElectionDetail(${Number(e.id)})">View Details</button>`;
    return `<div class="glass election-card" onclick="openElectionDetail(${Number(e.id)})" style="cursor:pointer"><div class="ec-header"><div class="ec-icon"><i data-lucide="vote" style="width:22px;height:22px"></i></div><div style="flex:1"><div style="display:flex;align-items:center;gap:0.5rem;margin-bottom:0.25rem">${getStatusBadge(e.status)}</div><div class="ec-title">${esc(e.title)}</div></div></div><div class="ec-desc">${esc(descPreview)}</div><div class="ec-positions">${e.posList.slice(0, 3).map((p) => `<span class="ec-pos-tag">${esc(p)}</span>`).join('')}${e.posList.length > 3 ? `<span class="ec-pos-tag">+${e.posList.length - 3}</span>` : ''}</div><div class="ec-meta"><span><i data-lucide="calendar" style="width:13px;height:13px;display:inline;vertical-align:-2px"></i> Ends: ${esc(formatDateTime(e.endDate))}</span><span>${Number(e.candidates)} candidates</span></div>${e.status === 'active' ? `<div class="ec-progress"><div class="ec-progress-bar" style="width:${Number(e.progress)}%"></div></div><div style="font-size:0.75rem;color:var(--text-muted);margin-top:0.25rem">${Number(e.progress)}% voted</div>` : ''}<div class="ec-footer"><span class="text-sm text-muted">${Number(e.votes).toLocaleString()} votes</span>${actionBtn}</div></div>`;
  }).join('');
  setTimeout(() => lucide.createIcons(), 50);
}
function filterElections(f, btn) {
  state.electionFilter = f;
  if (btn) {
    btn.parentElement.querySelectorAll('.btn').forEach((b) => { b.className = 'btn btn-outline btn-sm'; });
    btn.className = 'btn btn-primary btn-sm';
  }
  renderElectionCards($('#allElections'), f === 'all' ? elections : elections.filter((e) => e.status === f));
}
function animateCounters() {
  $$('.stat-num[data-count]').forEach((el) => {
    const t = parseInt(el.dataset.count, 10) || 0;
    if (t === 0) {
      el.textContent = '0';
      return;
    }
    let c = 0;
    const s = Math.max(1, Math.ceil(t / 40));
    const i = setInterval(() => {
      c += s;
      if (c >= t) { c = t; clearInterval(i); }
      el.textContent = c.toLocaleString();
    }, 25);
  });
}

/* ===== STUDENT ELIGIBILITY & VOTING FLOW (Phase 5) ===== */
function isElectionWindowOpen(e) {
  if (!e || e.status !== 'active') return false;
  const now = Date.now();
  const start = Date.parse(e.startDate);
  const end = Date.parse(e.endDate);
  if (!isNaN(start) && now < start) return false;
  if (!isNaN(end) && now > end) return false;
  return true;
}

async function loadStudentPortalData(force) {
  if (!state.isLoggedIn || state.role !== 'student' || !state.user) return;
  if (state.studentLoading) return;
  state.studentLoading = true;
  try {
    await loadPublicData(Boolean(force));
    const [eligibleIds, statusRows] = await Promise.all([
      window.dvApi.fetchMyEligibility(state.user.student_id),
      window.dvApi.fetchMyVoterStatuses()
    ]);
    state.eligibleElections = new Set(eligibleIds);
    const map = {};
    const voted = new Set();
    statusRows.forEach((r) => {
      const eid = Number(r.election_id);
      map[eid] = r;
      if (r.state === 'voted') voted.add(eid);
    });
    state.voterStatuses = map;
    state.votedElections = voted;
    state.studentLoaded = true;
  } catch (err) {
    showToast(friendlyError(err, 'Unable to load your election status.'), 'error');
  } finally {
    state.studentLoading = false;
  }
}

function openElectionDetail(id) {
  currentElectionId = id;
  navigateTo('election-detail');
}

async function renderElectionDetail() {
  const container = $('#electionDetailContent');
  if (!container) return;
  if (!state.publicLoaded) {
    renderLoadingBox(container, 'Loading election details...');
    await loadPublicData(true);
  }
  if (state.isLoggedIn && state.role === 'student' && !state.studentLoaded) {
    await loadStudentPortalData(false);
  }

  const e = elections.find((el) => el.id === currentElectionId);
  if (!e) {
    container.innerHTML = '<div class="glass-solid" style="padding:2rem;text-align:center"><p class="text-muted">Election not found.</p></div>';
    return;
  }

  const positions = e.positions && e.positions.length ? e.positions : e.posList.map((title, i) => ({ id: i + 1, title }));
  const cands = candidates.filter((c) => c.electionId === e.id);
  const posCounts = {};
  cands.forEach((c) => { posCounts[c.positionId] = (posCounts[c.positionId] || 0) + 1; });

  const vs = state.voterStatuses[e.id];
  const isEligible = state.isLoggedIn && state.role === 'student' ? state.eligibleElections.has(e.id) : null;
  const openNow = isElectionWindowOpen(e);

  let ctaHtml = '';
  if (!state.isLoggedIn) {
    ctaHtml = e.status === 'active'
      ? `<button class="btn btn-primary" onclick="navigateTo('login')">Sign in to Vote <i data-lucide="arrow-right" style="width:16px;height:16px"></i></button>`
      : e.status === 'published'
        ? `<button class="btn btn-outline" onclick="openPublicResultsForElection(${Number(e.id)})">View Published Results</button>`
        : '';
  } else if (vs && vs.state === 'voted') {
    ctaHtml = '<span class="badge badge-success">Vote Submitted ✓</span>';
  } else if (vs && vs.state === 'cancelled') {
    ctaHtml = '<span class="badge badge-danger">Voting Session Cancelled</span>';
  } else if (isEligible === false) {
    ctaHtml = '<span class="badge badge-neutral">Not Eligible</span>';
  } else if (openNow) {
    ctaHtml = `<button class="btn btn-primary" onclick="handleElectionAction(${Number(e.id)}, 0)">${vs && vs.state === 'voting' ? 'Resume Voting' : 'Start Voting'} <i data-lucide="arrow-right" style="width:16px;height:16px"></i></button>`;
  } else if (e.status === 'published') {
    ctaHtml = `<button class="btn btn-outline" onclick="openPublicResultsForElection(${Number(e.id)})">View Published Results</button>`;
  }

  container.innerHTML = `<div class="ed-header"><div style="display:flex;align-items:center;justify-content:space-between;gap:1rem;flex-wrap:wrap;margin-bottom:0.5rem"><div style="display:flex;align-items:center;gap:0.75rem;flex-wrap:wrap">${getStatusBadge(e.status)}<span class="text-sm text-muted"><i data-lucide="calendar" style="width:13px;height:13px;display:inline;vertical-align:-2px"></i> Ends: ${esc(formatDateTime(e.endDate))}</span></div><div>${ctaHtml}</div></div><h1>${esc(e.title)}</h1><p style="color:var(--text-secondary);margin-top:0.5rem;max-width:640px">${esc(e.description)}</p></div><div class="ed-stats"><div class="glass ed-stat"><div class="ed-num">${Number(e.eligible).toLocaleString()}</div><div class="ed-label">Eligible Voters</div></div><div class="glass ed-stat"><div class="ed-num">${cands.length}</div><div class="ed-label">Candidates</div></div><div class="glass ed-stat"><div class="ed-num">${positions.length}</div><div class="ed-label">Positions</div></div><div class="glass ed-stat"><div class="ed-num">${Number(e.votes).toLocaleString()}</div><div class="ed-label">Votes Cast</div></div></div><h2 style="font-size:1.125rem;margin-bottom:1rem">Election Positions</h2><div class="positions-grid">${positions.map((pos, idx) => { const cnt = posCounts[pos.id] || 0; return `<div class="glass-solid pos-card" onclick="handleElectionAction(${Number(e.id)},${idx})"><div class="pc-icon"><i data-lucide="user" style="width:20px;height:20px"></i></div><div><h3>${esc(pos.title)}</h3><p>${cnt} candidate${cnt !== 1 ? 's' : ''}</p></div><i data-lucide="chevron-right" class="pc-chevron"></i></div>`; }).join('')}</div>`;
  setTimeout(() => lucide.createIcons(), 50);
}

async function handleElectionAction(id, step) {
  if (!state.isLoggedIn || state.role !== 'student') {
    navigateTo('login');
    return;
  }
  await startVoting(id, step || 0);
}

function startVotingForPosition(eid, posIndex) {
  handleElectionAction(eid, Number(posIndex) || 0);
}

async function startVoting(eid, step) {
  if (!state.isLoggedIn || state.role !== 'student') {
    navigateTo('login');
    return;
  }
  const e = elections.find((el) => el.id === eid);
  if (!e) {
    showToast('Election not found.', 'error');
    return;
  }
  if (!e.positions || !e.positions.length) {
    showToast('No positions are configured for this election yet.', 'error');
    return;
  }
  try {
    const res = await window.dvApi.startVoting(eid);
    state.voterStatuses[eid] = {
      election_id: eid,
      state: 'voting',
      updated_at: new Date().toISOString()
    };
    state.voting = {
      electionId: eid,
      selections: {},
      currentStep: Math.min(Math.max(0, Number(step) || 0), e.positions.length - 1),
      submitted: false,
      submitting: false,
      submittedAt: null,
      receiptRef: ''
    };
    if (res && res.resumed) {
      showToast('Resuming your voting session.', 'info');
    }
    navigateTo('voting');
  } catch (err) {
    showToast(friendlyError(err, 'Unable to start voting for this election.'), 'error');
    await loadStudentPortalData(true);
    if (state.currentPage === 'dashboard') renderDashboard(false);
    if (state.currentPage === 'election-detail') renderElectionDetail();
  }
}

function renderVotingStep() {
  const e = elections.find((el) => el.id === state.voting.electionId);
  if (!e || !e.positions || !e.positions.length) {
    $('#votingTitle').textContent = 'Ballot Unavailable';
    $('#votingSteps').innerHTML = '';
    $('#votingContent').innerHTML = '<div class="glass-solid" style="padding:2rem;text-align:center"><p class="text-muted">No active ballot found.</p><button class="btn btn-primary btn-sm" style="margin-top:1rem" onclick="navigateTo(\'dashboard\')">Back to Dashboard</button></div>';
    return;
  }
  const positions = e.positions;
  const currentPos = positions[state.voting.currentStep];
  const posCands = candidates.filter((c) => c.electionId === e.id && c.positionId === currentPos.id);
  const total = positions.length;
  const current = state.voting.currentStep + 1;
  $('#votingTitle').textContent = e.title;

  let sh = '';
  for (let i = 0; i < total; i++) {
    const p = positions[i];
    const cl = i < state.voting.currentStep ? 'done' : i === state.voting.currentStep ? 'active' : '';
    sh += `<div class="v-step ${cl}">${i < state.voting.currentStep ? '<i data-lucide="check" style="width:14px;height:14px"></i>' : i + 1} <span class="hidden-mobile">${esc(p.title)}</span></div>`;
    if (i < total - 1) {
      const lc = i < state.voting.currentStep ? 'done' : i === state.voting.currentStep ? 'active' : '';
      sh += `<div class="v-step-line ${lc}"></div>`;
    }
  }
  $('#votingSteps').innerHTML = sh;

  const selId = state.voting.selections[currentPos.id];
  const candHtml = posCands.length
    ? posCands.map((c) => `<div class="candidate-vote-card ${selId === c.id ? 'selected' : ''}" onclick="selectCandidateByPos(${Number(currentPos.id)},${Number(c.id)})" role="radio" aria-checked="${selId === c.id}" tabindex="0" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();selectCandidateByPos(${Number(currentPos.id)},${Number(c.id)})}"><div class="cvc-radio"></div><div class="cvc-content"><img src="${candPhotoUrl(c)}" alt="${esc(c.name)}" class="cvc-photo"><div class="cvc-info"><h3>${esc(c.name)}</h3><div class="cvc-meta">${esc(c.dept)}${c.year ? ' &bull; ' + esc(c.year) : ''}</div><div class="cvc-desc">${esc(c.desc)}</div></div></div></div>`).join('')
    : '<div class="glass-solid" style="grid-column:1/-1;padding:2rem;text-align:center"><p class="text-muted">No candidates are listed for this position.</p></div>';

  $('#votingContent').innerHTML = `<div class="v-position-header"><h2>${esc(currentPos.title)}</h2><span class="v-instruction">Select one candidate</span></div><div class="v-progress">${current} of ${total} positions</div><div class="candidates-list">${candHtml}</div>`;
  $('#votingProgress').textContent = `Position ${current} of ${total}`;
  $('#votingPrevBtn').style.visibility = state.voting.currentStep === 0 ? 'hidden' : 'visible';
  const isLast = state.voting.currentStep === total - 1;
  $('#votingNextBtn').innerHTML = isLast ? 'Review Vote <i data-lucide="check-circle" style="width:16px;height:16px"></i>' : 'Continue <i data-lucide="arrow-right" style="width:16px;height:16px"></i>';
  setTimeout(() => lucide.createIcons(), 50);
}

function selectCandidateByPos(posId, candId) {
  state.voting.selections[posId] = candId;
  renderVotingStep();
}
function selectCandidate(posId, candId) {
  selectCandidateByPos(posId, candId);
}
function nextVotingStep() {
  const e = elections.find((el) => el.id === state.voting.electionId);
  if (!e || !e.positions) return;
  const currentPos = e.positions[state.voting.currentStep];
  if (!currentPos || !state.voting.selections[currentPos.id]) {
    showToast('Please select a candidate.', 'error');
    return;
  }
  if (state.voting.currentStep < e.positions.length - 1) {
    state.voting.currentStep++;
    renderVotingStep();
    window.scrollTo(0, 0);
  } else {
    navigateTo('vote-review');
  }
}
function prevVotingStep() {
  if (state.voting.currentStep > 0) {
    state.voting.currentStep--;
    renderVotingStep();
    window.scrollTo(0, 0);
  }
}

function renderVoteReview() {
  const e = elections.find((el) => el.id === state.voting.electionId);
  if (!e || !e.positions) return;
  const cands = candidates.filter((c) => c.electionId === e.id);
  let items = '';
  let missing = false;
  e.positions.forEach((pos) => {
    const cid = state.voting.selections[pos.id];
    const c = cands.find((x) => x.id === cid);
    if (c) {
      items += `<div class="review-item"><div class="ri-pos">${esc(pos.title)}</div><div class="ri-candidate"><img src="${candPhotoUrl(c)}" alt="${esc(c.name)}" class="ri-photo"><div><div class="ri-name">${esc(c.name)}</div><div class="text-sm text-muted">${esc(c.dept)}</div></div></div></div>`;
    } else {
      missing = true;
    }
  });
  if (missing) {
    showToast('Please select a candidate for every position.', 'error');
    navigateTo('voting');
    return;
  }
  $('#reviewContent').innerHTML = `<h2>Review Your Vote</h2><p class="review-sub">Please verify your selections before submitting.</p>${items}<div class="review-warning"><i data-lucide="alert-triangle" style="width:20px;height:20px;flex-shrink:0"></i>Once your vote is submitted, it cannot be changed.</div>`;
  setTimeout(() => lucide.createIcons(), 50);
}

async function submitVote() {
  if (state.voting.submitting || state.voting.submitted) return;
  const electionId = state.voting.electionId;
  const e = elections.find((el) => el.id === electionId);
  if (!e || !e.positions) return;

  const choices = {};
  for (const pos of e.positions) {
    const cid = state.voting.selections[pos.id];
    if (!cid) {
      closeModal('modalVoteConfirm');
      showToast('Please select a candidate for every position.', 'error');
      navigateTo('voting');
      return;
    }
    choices[String(pos.id)] = Number(cid);
  }

  const btn = $('#confirmSubmitVoteBtn');
  state.voting.submitting = true;
  setButtonLoading(btn, true, 'Submitting...');

  try {
    const result = await window.dvApi.submitBallot(electionId, choices);
    // Clear ballot selections immediately in memory (never retain per-student choices)
    state.voting.selections = {};
    state.voting.submitted = true;
    state.voting.submittedAt = (result && result.submitted_at) || new Date().toISOString();
    state.voting.receiptRef = `VOT-${Date.now().toString(36).toUpperCase()}`;
    state.votedElections.add(electionId);
    state.voterStatuses[electionId] = {
      election_id: electionId,
      state: 'voted',
      updated_at: state.voting.submittedAt
    };

    closeModal('modalVoteConfirm');
    navigateTo('vote-success');
    showToast(`Vote submitted for ${e.title}.`, 'success');
    loadStudentPortalData(true);
  } catch (err) {
    closeModal('modalVoteConfirm');
    showToast(friendlyError(err, 'Unable to submit your ballot.'), 'error');
    await loadStudentPortalData(true);
  } finally {
    state.voting.submitting = false;
    setButtonLoading(btn, false);
  }
}

function renderVoteSuccess() {
  const e = elections.find((el) => el.id === state.voting.electionId);
  const stamp = state.voting.submittedAt ? formatDateTime(state.voting.submittedAt) : formatDateTime(new Date().toISOString());
  const ref = state.voting.receiptRef || `VOT-${Date.now().toString(36).toUpperCase()}`;
  const rows = `<div class="sd-row"><span class="sd-label">Election</span><span class="sd-value">${esc(e ? e.title : '—')}</span></div><div class="sd-row"><span class="sd-label">Status</span><span class="sd-value" style="color:var(--success)">Vote Submitted</span></div><div class="sd-row"><span class="sd-label">Timestamp</span><span class="sd-value">${esc(stamp)}</span></div><div class="sd-row"><span class="sd-label">Receipt Reference</span><span class="sd-value">${esc(ref)}</span></div><div class="sd-row"><span class="sd-label">Ballot Secrecy</span><span class="sd-value">Choices stored anonymously</span></div>`;
  $('#successDetails').innerHTML = rows;
  setTimeout(() => lucide.createIcons(), 50);
}

/* ===== STUDENT DASHBOARD & PROFILE ===== */
async function renderDashboard(refresh) {
  const fullName = (state.user && state.user.full_name) || 'Student';
  const g = $('#dashGreeting');
  if (g) g.textContent = `${timeGreeting()}, ${fullName}!`;

  const container = $('#dashElections');
  if (!state.studentLoaded) {
    renderLoadingBox(container, 'Loading your elections...');
  }
  await loadStudentPortalData(Boolean(refresh));

  const activeCount = elections.filter((e) => e.status === 'active').length;
  const upcomingCount = elections.filter((e) => e.status === 'upcoming').length;
  const publishedCount = elections.filter((e) => e.status === 'published').length;
  if ($('#dashActiveCount')) $('#dashActiveCount').textContent = String(activeCount);
  if ($('#dashUpcomingCount')) $('#dashUpcomingCount').textContent = String(upcomingCount);
  if ($('#dashVotesCast')) $('#dashVotesCast').textContent = String(state.votedElections.size);
  if ($('#dashResultsCount')) $('#dashResultsCount').textContent = String(publishedCount);

  if (state.publicError) {
    renderErrorBox(container, state.publicError, 'retryStudentDashboard');
    return;
  }

  if (!elections.length) {
    container.innerHTML = '<div class="glass-solid" style="grid-column:1/-1;padding:2.5rem;text-align:center"><p class="text-muted">No elections available yet.</p></div>';
    renderVoteHistory($('#voteHistory'));
    return;
  }

  let html = '';
  elections.forEach((e) => {
    const vs = state.voterStatuses[e.id];
    const voted = vs && vs.state === 'voted';
    const cancelled = vs && vs.state === 'cancelled';
    const inProgress = vs && vs.state === 'voting';
    const eligible = state.eligibleElections.has(e.id);
    const canVote = eligible && isElectionWindowOpen(e) && !voted && !cancelled;

    let statusText = 'NOT VOTED';
    let statusColor = 'var(--text-muted)';
    if (voted) { statusText = 'VOTE SUBMITTED ✓'; statusColor = 'var(--success)'; }
    else if (cancelled) { statusText = 'CANCELLED'; statusColor = 'var(--danger)'; }
    else if (inProgress) { statusText = 'SESSION IN PROGRESS'; statusColor = 'var(--warning)'; }
    else if (!eligible) { statusText = 'NOT ELIGIBLE'; }

    const eligBadge = eligible
      ? '<span class="badge badge-info">Eligible</span>'
      : '<span class="badge badge-neutral">Not Eligible</span>';

    const btnHtml = canVote
      ? `<button class="btn btn-primary btn-sm" onclick="handleElectionAction(${Number(e.id)}, 0)">${inProgress ? 'Resume Vote' : 'Cast Your Vote'} <i data-lucide="arrow-right" style="width:14px;height:14px"></i></button>`
      : e.status === 'published'
        ? `<button class="btn btn-outline btn-sm" onclick="openPublicResultsForElection(${Number(e.id)})">View Results</button>`
        : `<button class="btn btn-outline btn-sm" onclick="openElectionDetail(${Number(e.id)})">${voted ? 'View Election' : 'View Details'}</button>`;

    html += `<div class="glass election-card"><div class="ec-header"><div class="ec-icon"><i data-lucide="vote" style="width:22px;height:22px"></i></div><div style="flex:1"><div style="display:flex;align-items:center;gap:0.5rem;margin-bottom:0.25rem;flex-wrap:wrap">${getStatusBadge(e.status)}${eligBadge}</div><div class="ec-title">${esc(e.title)}</div></div></div><div class="ec-meta"><span>${e.posList.length} positions</span><span>${Number(e.candidates)} candidates</span></div>${e.status === 'active' ? `<div class="ec-progress" style="margin-top:0.5rem"><div class="ec-progress-bar" style="width:${Number(e.progress)}%"></div></div>` : ''}<div class="ec-footer"><span class="text-sm" style="font-weight:${voted || cancelled ? '600' : '400'};color:${statusColor}">${statusText}</span>${btnHtml}</div></div>`;
  });
  container.innerHTML = html;
  renderVoteHistory($('#voteHistory'));
  setTimeout(() => lucide.createIcons(), 50);
}

function retryStudentDashboard() {
  renderDashboard(true);
}

function renderVoteHistory(container) {
  if (!container) return;
  const rows = Object.values(state.voterStatuses).filter((vs) => vs.state === 'voted' || vs.state === 'cancelled');
  if (!rows.length) {
    container.innerHTML = '<div class="glass-solid" style="padding:2rem;text-align:center"><p class="text-muted">No voting history yet.</p></div>';
    return;
  }
  let html = '';
  rows.forEach((vs) => {
    const e = elections.find((el) => el.id === Number(vs.election_id));
    if (!e) return;
    const isVoted = vs.state === 'voted';
    const badge = isVoted
      ? '<span class="badge badge-success">Voted</span>'
      : '<span class="badge badge-danger">Cancelled</span>';
    const sub = isVoted
      ? `Voted on ${esc(formatDateTime(vs.updated_at))} · Choices remain secret`
      : `Session cancelled on ${esc(formatDateTime(vs.updated_at))}`;
    html += `<div class="glass-solid vote-history-card"><div class="vh-header"><div><h4 style="font-size:0.9375rem">${esc(e.title)}</h4><span class="text-sm text-muted">${sub}</span></div>${badge}</div></div>`;
  });
  container.innerHTML = html;
  setTimeout(() => lucide.createIcons(), 50);
}

async function renderProfile(refresh) {
  if (refresh || !state.studentLoaded) {
    await loadStudentPortalData(Boolean(refresh));
  }
  const name = (state.user && state.user.full_name) || 'Student';
  const studentId = (state.user && state.user.student_id) || '—';
  const dept = (state.roster && state.roster.department) || '—';
  const year = (state.roster && state.roster.year) || '—';
  if ($('#profileName')) $('#profileName').textContent = name;
  if ($('#profileSubtitle')) $('#profileSubtitle').textContent = `${dept} • ${year}`;
  if ($('#profileStudentId')) $('#profileStudentId').textContent = studentId;
  if ($('#profileDept')) $('#profileDept').textContent = dept;
  if ($('#profileYear')) $('#profileYear').textContent = year;
  if ($('#profileStatusBadge')) $('#profileStatusBadge').textContent = state.roster && state.roster.active ? 'Active' : 'Inactive';
  renderVoteHistory($('#profileVoteHistory'));
  const img = $('#profilePhotoImg');
  if (img) img.src = state.profilePhoto || initialsAvatar(name, '#0F7A55');
  setTimeout(() => lucide.createIcons(), 50);
}

async function handleProfilePhotoUpload(ev) {
  const input = ev.target;
  const file = input && input.files && input.files[0];
  if (!file) return;
  try {
    showToast('Uploading profile photo...', 'info');
    const { signedUrl } = await window.dvApi.uploadMyAvatar(file);
    if (signedUrl) {
      state.profilePhoto = signedUrl;
      const img = $('#profilePhotoImg');
      if (img) img.src = signedUrl;
      updateNavbarForLogin();
    }
    showToast('Profile photo updated.', 'success');
  } catch (err) {
    showToast(friendlyError(err, 'Unable to upload profile photo.'), 'error');
  } finally {
    input.value = '';
  }
}

async function handleAdminProfilePhotoUpload(ev) {
  const input = ev.target;
  const file = input && input.files && input.files[0];
  if (!file) return;
  try {
    showToast('Uploading profile photo...', 'info');
    const { signedUrl } = await window.dvApi.uploadMyAvatar(file);
    if (signedUrl) {
      state.adminProfilePhoto = signedUrl;
      if (state.user) state.user.resolved_avatar_url = signedUrl;
      if ($('#adminTopProfileImg')) $('#adminTopProfileImg').src = signedUrl;
      if ($('#adminProfileImg')) $('#adminProfileImg').src = signedUrl;
    }
    showToast('Admin profile photo updated.', 'success');
  } catch (err) {
    showToast(friendlyError(err, 'Unable to upload profile photo.'), 'error');
  } finally {
    input.value = '';
  }
}

/* ===== RESULTS & CHARTS ===== */
function openPublicResultsForElection(electionId) {
  state.selectedPublicResultElectionId = electionId;
  navigateTo('results-public');
}

function selectPublicResultElection(electionId) {
  state.selectedPublicResultElectionId = Number(electionId);
  if (state.currentPage === 'results') {
    renderResultsPage(false);
  } else {
    renderPublicResults(false);
  }
}

async function renderPublicResults(refresh) {
  const container = $('#publicResultsContent');
  const chartsSection = $('#publicResultsChartsSection');
  if (!container) return;
  if (chartsSection) chartsSection.classList.add('hidden');
  renderLoadingBox(container, 'Loading published results...');
  await loadPublicData(Boolean(refresh));
  if (state.publicError) {
    renderErrorBox(container, state.publicError, 'retryPublicLoad');
    return;
  }

  const publishedElections = elections.filter((e) => e.status === 'published');
  if (!publishedElections.length) {
    container.innerHTML = '<div class="glass-solid" style="padding:3rem 2rem;text-align:center"><div style="width:64px;height:64px;border-radius:50%;background:var(--warning-bg);color:var(--warning);display:flex;align-items:center;justify-content:center;margin:0 auto 1.25rem"><i data-lucide="clock" style="width:28px;height:28px"></i></div><h3 style="margin-bottom:0.5rem">Results Not Yet Published</h3><p class="text-muted" style="max-width:420px;margin:0 auto">The Election Administration has not published results for any election yet. Check back once counting and verification are complete.</p></div>';
    setTimeout(() => lucide.createIcons(), 50);
    return;
  }

  const selectedElection = publishedElections.find((e) => e.id === state.selectedPublicResultElectionId) || publishedElections[0];
  state.selectedPublicResultElectionId = selectedElection.id;

  try {
    const rows = await window.dvApi.fetchPublishedResults(selectedElection.id);
    publishedResultsCache[selectedElection.id] = rows;
    renderPublishedResultsSnapshot(container, publishedElections, selectedElection, rows);
    if (rows.length && chartsSection) {
      chartsSection.classList.remove('hidden');
      const candById = new Map(candidates.map((c) => [c.id, c]));
      const chartItems = rows.map((r) => ({
        name: candById.get(r.candidate_id)?.name || `#${r.candidate_id}`,
        count: Number(r.vote_count || 0)
      }));
      setTimeout(() => renderAnalyticsCharts('publicChartBar', 'publicChartDonut', ['pubBar', 'pubDonut'], selectedElection, chartItems), 100);
    }
  } catch (err) {
    renderErrorBox(container, friendlyError(err, 'Unable to load published results.'), 'retryPublicLoad');
  }
}

function renderPublishedResultsSnapshot(container, publishedElections, election, rows) {
  const selectorHtml = publishedElections.length > 1
    ? `<div class="filter-bar" style="margin-bottom:1.5rem"><select aria-label="Select published election" onchange="selectPublicResultElection(this.value)">${publishedElections.map((el) => `<option value="${Number(el.id)}" ${el.id === election.id ? 'selected' : ''}>${esc(el.title)}</option>`).join('')}</select></div>`
    : '';

  const candById = new Map(candidates.map((c) => [c.id, c]));
  const positions = election.positions && election.positions.length
    ? election.positions
    : election.posList.map((title, idx) => ({ id: idx + 1, title }));

  let html = `${selectorHtml}<div class="results-summary"><div class="glass ed-stat"><div class="ed-num">${Number(election.eligible).toLocaleString()}</div><div class="ed-label">Total Eligible</div></div><div class="glass ed-stat"><div class="ed-num">${Number(election.votes).toLocaleString()}</div><div class="ed-label">Votes Cast</div></div><div class="glass ed-stat"><div class="ed-num" style="color:var(--success)">${Number(election.progress)}%</div><div class="ed-label">Turnout</div></div><div class="glass ed-stat"><div class="ed-num">${positions.length}</div><div class="ed-label">Positions</div></div></div><p style="font-size:0.875rem;color:var(--text-muted);margin-bottom:2rem"><i data-lucide="info" style="width:14px;height:14px;display:inline;vertical-align:-2px"></i> Official published results for <strong>${esc(election.title)}</strong>.</p>`;

  if (!rows.length) {
    html += '<div class="glass-solid" style="padding:2rem;text-align:center"><p class="text-muted">No result tally rows found for this election.</p></div>';
    container.innerHTML = html;
    setTimeout(() => lucide.createIcons(), 50);
    return;
  }

  positions.forEach((pos) => {
    const posRows = rows.filter((r) => r.position_id === pos.id);
    if (!posRows.length) return;
    const totalPosVotes = posRows.reduce((s, r) => s + Number(r.vote_count || 0), 0);
    const sorted = [...posRows].sort((a, b) => Number(b.vote_count || 0) - Number(a.vote_count || 0));

    html += `<div class="result-position"><h3>${esc(pos.title)}</h3>`;
    sorted.forEach((r, i) => {
      const cand = candById.get(r.candidate_id) || { name: 'Candidate #' + r.candidate_id, dept: '', photoUrl: '' };
      const count = Number(r.vote_count || 0);
      const pct = totalPosVotes > 0 ? Math.round((count / totalPosVotes) * 1000) / 10 : 0;
      const rc = i === 0 && count > 0 ? 'winner-1' : i === 1 && count > 0 ? 'winner-2' : i === 2 && count > 0 ? 'winner-3' : '';
      html += `<div class="result-candidate ${rc}">${i === 0 && count > 0 ? '<div class="winner-badge"><i data-lucide="trophy" style="width:12px;height:12px"></i> WINNER</div>' : ''}<div class="rc-rank">${i + 1}</div><img src="${candPhotoUrl(cand)}" alt="${esc(cand.name)}" class="rc-photo"><div class="rc-info"><div class="rc-name">${esc(cand.name)}</div><div class="rc-dept">${esc(cand.dept)}</div><div class="rc-bar"><div class="rc-bar-fill" style="width:0%" data-width="${pct}%"></div></div></div><div><div class="rc-votes">${count.toLocaleString()}</div><div class="rc-pct">${pct}%</div></div></div>`;
    });
    html += '</div>';
  });

  container.innerHTML = html;
  setTimeout(() => {
    lucide.createIcons();
    $$('.rc-bar-fill').forEach((b) => { setTimeout(() => { b.style.width = b.dataset.width; }, 150); });
  }, 50);
}

async function renderResultsPage(refresh) {
  const container = $('#resultsContent');
  const chartsSection = $('#studentResultsChartsSection');
  if (!container) return;
  if (chartsSection) chartsSection.classList.add('hidden');
  renderLoadingBox(container, 'Loading published results...');
  await loadPublicData(Boolean(refresh));
  if (state.publicError) {
    renderErrorBox(container, state.publicError, 'retryStudentResults');
    return;
  }
  const publishedElections = elections.filter((e) => e.status === 'published');
  if (!publishedElections.length) {
    container.innerHTML = '<div class="glass-solid" style="padding:3rem 2rem;text-align:center"><div style="width:64px;height:64px;border-radius:50%;background:var(--warning-bg);color:var(--warning);display:flex;align-items:center;justify-content:center;margin:0 auto 1.25rem"><i data-lucide="clock" style="width:28px;height:28px"></i></div><h3 style="margin-bottom:0.5rem">Results Not Yet Published</h3><p class="text-muted" style="max-width:420px;margin:0 auto">The Election Administration has not published results yet.</p></div>';
    setTimeout(() => lucide.createIcons(), 50);
    return;
  }
  const el = publishedElections.find((e) => e.id === state.selectedPublicResultElectionId) || publishedElections[0];
  state.selectedPublicResultElectionId = el.id;
  try {
    const rows = await window.dvApi.fetchPublishedResults(el.id);
    renderPublishedResultsSnapshot(container, publishedElections, el, rows);
    if (rows.length && chartsSection) {
      chartsSection.classList.remove('hidden');
      const candById = new Map(candidates.map((c) => [c.id, c]));
      const chartItems = rows.map((r) => ({
        name: candById.get(r.candidate_id)?.name || `#${r.candidate_id}`,
        count: Number(r.vote_count || 0)
      }));
      setTimeout(() => renderAnalyticsCharts('chartDept', 'chartDonut', ['dept', 'donut'], el, chartItems), 100);
    }
  } catch (err) {
    renderErrorBox(container, friendlyError(err, 'Unable to load results.'), 'retryStudentResults');
  }
}

function retryStudentResults() {
  renderResultsPage(true);
}

function renderAnalyticsCharts(barCanvasId, donutCanvasId, chartKeys, election, items) {
  const tc = '#64748B'; const gc = 'rgba(148,163,184,0.2)';
  const voted = election ? Number(election.votes || 0) : 0;
  const eligible = election ? Number(election.eligible || 0) : 0;
  const notVoted = Math.max(0, eligible - voted);
  const [barKey, donutKey] = chartKeys;

  const barEl = document.getElementById(barCanvasId);
  if (barEl) {
    const labels = (items || []).map((i) => i.name);
    const counts = (items || []).map((i) => Number(i.count || 0));
    if (state.charts[barKey]) state.charts[barKey].destroy();
    state.charts[barKey] = new Chart(barEl, {
      type: 'bar',
      data: { labels, datasets: [{ label: 'Votes', data: counts, backgroundColor: 'rgba(15, 122, 85,0.75)', borderRadius: 6, borderSkipped: false }] },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { ticks: { color: tc, font: { size: 11 } }, grid: { display: false } }, y: { beginAtZero: true, ticks: { color: tc, font: { size: 11 }, precision: 0 }, grid: { color: gc } } } }
    });
  }

  const donutEl = document.getElementById(donutCanvasId);
  if (donutEl) {
    if (state.charts[donutKey]) state.charts[donutKey].destroy();
    state.charts[donutKey] = new Chart(donutEl, {
      type: 'doughnut',
      data: { labels: ['Voted', 'Not Voted'], datasets: [{ data: [voted, notVoted], backgroundColor: ['rgba(16,185,129,0.8)', 'rgba(148,163,184,0.3)'], borderWidth: 0, cutout: '72%' }] },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom', labels: { color: tc, padding: 16, font: { size: 12 } } } } }
    });
  }
}
/* ===== ADMIN DASHBOARD & CHARTS ===== */
function renderAdminDashboard() {
  const totalStudents = students.length;
  const activeStudents = students.filter((s) => s.active).length;
  const totalVotes = elections.reduce((sum, e) => sum + Number(e.votes || 0), 0);
  const activeEls = elections.filter((e) => e.status === 'active');
  const activeVotes = activeEls.reduce((sum, e) => sum + Number(e.votes || 0), 0);
  const activeEligible = activeEls.reduce((sum, e) => sum + Number(e.eligible || 0), 0);
  const turnout = activeEligible ? Math.round((activeVotes / activeEligible) * 1000) / 10 : 0;

  if ($('#adminTotalStudents')) $('#adminTotalStudents').textContent = totalStudents.toLocaleString();
  if ($('#adminEligibleStudents')) $('#adminEligibleStudents').textContent = activeStudents.toLocaleString();
  if ($('#adminTotalCands')) $('#adminTotalCands').textContent = candidates.length.toLocaleString();
  if ($('#adminTotalVotes')) $('#adminTotalVotes').textContent = totalVotes.toLocaleString();
  if ($('#adminTurnoutPct')) $('#adminTurnoutPct').textContent = `${turnout}%`;
  if ($('#adminActiveElections')) $('#adminActiveElections').textContent = activeEls.length.toLocaleString();
  initAdminCharts();
}

function initAdminCharts() {
  const tc = '#64748B'; const gc = 'rgba(148,163,184,0.2)';
  const l = document.getElementById('adminChartLine');
  if (l) {
    const labels = elections.slice(0, 6).map((e) => (e.title.length > 18 ? e.title.slice(0, 18) + '…' : e.title));
    const votes = elections.slice(0, 6).map((e) => Number(e.votes || 0));
    if (state.charts.line) state.charts.line.destroy();
    state.charts.line = new Chart(l, {
      type: 'bar',
      data: { labels: labels.length ? labels : ['No Elections'], datasets: [{ label: 'Votes Cast', data: votes.length ? votes : [0], backgroundColor: 'rgba(15, 122, 85,0.75)', borderRadius: 6, borderSkipped: false }] },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { ticks: { color: tc, font: { size: 11 } }, grid: { display: false } }, y: { beginAtZero: true, ticks: { color: tc, font: { size: 11 }, precision: 0 }, grid: { color: gc } } } }
    });
  }
  const b = document.getElementById('adminChartBar');
  if (b) {
    const deptCounts = {};
    students.forEach((s) => { deptCounts[s.department] = (deptCounts[s.department] || 0) + 1; });
    const deptLabels = Object.keys(deptCounts);
    const deptValues = deptLabels.map((k) => deptCounts[k]);
    if (state.charts.bar) state.charts.bar.destroy();
    state.charts.bar = new Chart(b, {
      type: 'bar',
      data: { labels: deptLabels.length ? deptLabels : ['No Students'], datasets: [{ label: 'Students', data: deptValues.length ? deptValues : [0], backgroundColor: 'rgba(26, 163, 122,0.75)', borderRadius: 6, borderSkipped: false }] },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { ticks: { color: tc, font: { size: 11 } }, grid: { display: false } }, y: { beginAtZero: true, ticks: { color: tc, font: { size: 11 }, precision: 0 }, grid: { color: gc } } } }
    });
  }
}

function populateAdminElectionSelects() {
  const optionsHtml = elections.length
    ? elections.map((e) => `<option value="${Number(e.id)}">${esc(e.title)} (${esc(e.status)})</option>`).join('')
    : '<option value="">No elections</option>';

  const candFilter = $('#candElectionFilter');
  if (candFilter) {
    const prev = candFilter.value;
    candFilter.innerHTML = '<option value="">All Elections</option>' + elections.map((e) => `<option value="${Number(e.id)}">${esc(e.title)}</option>`).join('');
    if (prev) candFilter.value = prev;
  }

  ['studentElectionSelect', 'monitorElectionSelect', 'adminResultsElectionSelect'].forEach((id) => {
    const sel = document.getElementById(id);
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = optionsHtml;
    if (prev && elections.some((e) => String(e.id) === prev)) {
      sel.value = prev;
    } else if (elections.length) {
      const preferred = id === 'adminResultsElectionSelect'
        ? (elections.find((e) => e.status === 'closed') || elections.find((e) => e.status === 'published') || elections[0])
        : (elections.find((e) => e.status === 'active') || elections[0]);
      sel.value = String(preferred.id);
    }
  });
}

function toDatetimeLocalValue(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/* ===== ADMIN: ELECTIONS MANAGEMENT ===== */
function renderAdminElectionsTable() {
  const q = ($('#electionSearch') ? $('#electionSearch').value : '').toLowerCase();
  const filtered = elections.filter((e) => !q || e.title.toLowerCase().includes(q));
  const tbody = $('#adminElectionsTable');
  if (!tbody) return;
  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="text-center text-muted" style="padding:1.5rem">No elections found.</td></tr>';
    return;
  }
  tbody.innerHTML = filtered.map((e) => {
    const canEdit = e.status === 'upcoming';
    const canActivate = e.status === 'upcoming';
    const canClose = e.status === 'active';
    const canPublish = e.status === 'closed';
    const canDelete = e.status === 'upcoming' && Number(e.votes || 0) === 0;
    return `<tr>
      <td class="font-medium td-primary" data-label="Election">${esc(e.title)}</td>
      <td data-label="Status">${getStatusBadge(e.status)}</td>
      <td class="text-sm" data-label="Start">${esc(formatDateTime(e.startDate))}</td>
      <td class="text-sm" data-label="End">${esc(formatDateTime(e.endDate))}</td>
      <td data-label="Candidates">${Number(e.candidates)}</td>
      <td data-label="Votes">${Number(e.votes).toLocaleString()}</td>
      <td data-label="Actions"><div class="table-actions">
        <button onclick="openElectionDetail(${Number(e.id)})" title="View"><i data-lucide="eye" style="width:14px;height:14px"></i></button>
        ${canEdit ? `<button onclick="openEditElectionModal(${Number(e.id)})" title="Edit"><i data-lucide="edit" style="width:14px;height:14px"></i></button>` : ''}
        ${canActivate ? `<button onclick="handleActivateElection(${Number(e.id)})" title="Activate Election" style="color:var(--success)"><i data-lucide="play-circle" style="width:14px;height:14px"></i></button>` : ''}
        ${canClose ? `<button onclick="handleCloseElection(${Number(e.id)})" title="Close Election" style="color:var(--warning)"><i data-lucide="stop-circle" style="width:14px;height:14px"></i></button>` : ''}
        ${canPublish ? `<button onclick="handlePublishFromTable(${Number(e.id)})" title="Publish Results" style="color:var(--purple)"><i data-lucide="globe" style="width:14px;height:14px"></i></button>` : ''}
        ${canDelete ? `<button class="danger-btn" onclick="openDeleteElectionModal(${Number(e.id)})" title="Delete"><i data-lucide="trash-2" style="width:14px;height:14px"></i></button>` : ''}
      </div></td>
    </tr>`;
  }).join('');
  setTimeout(() => lucide.createIcons(), 50);
}

function openCreateElectionModal() {
  $('#elEditId').value = '';
  $('#elModalTitle').textContent = 'Create Election';
  $('#elModalSub').textContent = 'Set up a new election with positions and schedule.';
  $('#elModalSubmitBtn').innerHTML = '<i data-lucide="plus" style="width:16px;height:16px"></i> Create Election';
  $('#elName').value = '';
  $('#elDesc').value = '';
  $$('.el-pos-cb').forEach((cb) => { cb.checked = false; cb.disabled = false; });
  $('#elCustomPositions').value = '';
  $('#elStart').value = '';
  $('#elEnd').value = '';
  $('#elType').value = state.electionDefaults.type || 'General';
  openModal('modalCreateElection');
  setTimeout(() => lucide.createIcons(), 50);
}

function openEditElectionModal(id) {
  const e = elections.find((x) => x.id === id);
  if (!e) return;
  if (e.status !== 'upcoming') {
    showToast('Only upcoming elections can be edited.', 'error');
    return;
  }
  $('#elEditId').value = String(e.id);
  $('#elModalTitle').textContent = 'Edit Election';
  $('#elModalSub').textContent = 'Update schedule, details, or add extra positions.';
  $('#elModalSubmitBtn').innerHTML = '<i data-lucide="save" style="width:16px;height:16px"></i> Save Changes';
  $('#elName').value = e.title;
  $('#elDesc').value = e.description || '';
  $('#elType').value = e.electionType || 'General';
  $('#elStart').value = toDatetimeLocalValue(e.startDate);
  $('#elEnd').value = toDatetimeLocalValue(e.endDate);
  const existing = new Set((e.posList || []).map((p) => p.toLowerCase()));
  $$('.el-pos-cb').forEach((cb) => {
    const has = existing.has(cb.value.toLowerCase());
    cb.checked = has;
    cb.disabled = has;
  });
  $('#elCustomPositions').value = '';
  openModal('modalCreateElection');
  setTimeout(() => lucide.createIcons(), 50);
}

async function createElection(ev) {
  ev.preventDefault();
  const editId = $('#elEditId').value ? parseInt($('#elEditId').value, 10) : null;
  const name = $('#elName').value.trim();
  const desc = $('#elDesc').value.trim();
  const electionType = $('#elType').value;
  const startVal = $('#elStart').value;
  let endVal = $('#elEnd').value;

  if (!name || !startVal) { showToast('Enter election name and start date/time.', 'error'); return; }
  if (!endVal) {
    const d = new Date(startVal);
    d.setDate(d.getDate() + (Number(state.electionDefaults.durationDays) || 7));
    endVal = toDatetimeLocalValue(d.toISOString());
  }
  const startIso = new Date(startVal).toISOString();
  const endIso = new Date(endVal).toISOString();
  if (new Date(endIso) <= new Date(startIso)) {
    showToast('End date & time must be after the start.', 'error');
    return;
  }

  const checkedPos = Array.from($$('.el-pos-cb')).filter((cb) => cb.checked && !cb.disabled).map((cb) => cb.value);
  const customPos = $('#elCustomPositions').value.split(',').map((s) => s.trim()).filter(Boolean);
  const newPositions = [...new Set([...checkedPos, ...customPos])];

  const btn = $('#elModalSubmitBtn');
  setButtonLoading(btn, true, 'Saving...');
  try {
    if (editId) {
      const existing = elections.find((x) => x.id === editId);
      const existingLower = new Set((existing?.posList || []).map((p) => p.toLowerCase()));
      const addPositions = newPositions.filter((p) => !existingLower.has(p.toLowerCase()));
      await window.dvApi.adminUpdateElection(editId, {
        title: name,
        description: desc,
        electionType,
        startAt: startIso,
        endAt: endIso,
        addPositions,
        nextSortOrder: (existing?.posList?.length || 0) + 1
      });
      showToast(`Election "${name}" updated.`, 'success');
    } else {
      if (!newPositions.length) {
        showToast('Select or type at least one position.', 'error');
        setButtonLoading(btn, false);
        return;
      }
      await window.dvApi.adminCreateElection({
        title: name,
        description: desc,
        electionType,
        startAt: startIso,
        endAt: endIso,
        positions: newPositions
      });
      showToast(`Election "${name}" created.`, 'success');
    }
    closeModal('modalCreateElection');
    await loadAdminData(true);
    renderAdminElectionsTable();
    populateAdminElectionSelects();
  } catch (err) {
    showToast(friendlyError(err, 'Unable to save election.'), 'error');
  } finally {
    setButtonLoading(btn, false);
  }
}

async function handleActivateElection(id) {
  try {
    await window.dvApi.adminActivateElection(id);
    showToast('Election activated! Eligible students can now vote.', 'success');
    await loadAdminData(true);
    renderAdminElectionsTable();
  } catch (err) {
    showToast(friendlyError(err, 'Unable to activate election.'), 'error');
  }
}

async function handleCloseElection(id) {
  try {
    await window.dvApi.adminCloseElection(id);
    showToast('Election closed.', 'success');
    await loadAdminData(true);
    renderAdminElectionsTable();
  } catch (err) {
    showToast(friendlyError(err, 'Unable to close election.'), 'error');
  }
}

async function handlePublishFromTable(id) {
  try {
    await window.dvApi.adminPublishResults(id);
    showToast('Results published!', 'success');
    await loadAdminData(true);
    renderAdminElectionsTable();
  } catch (err) {
    showToast(friendlyError(err, 'Unable to publish results.'), 'error');
  }
}

function openDeleteElectionModal(id) {
  const e = elections.find((el) => el.id === id);
  $('#deleteElectionId').value = id;
  $('#deleteElectionTitle').textContent = `Delete "${e ? e.title : 'Election'}"?`;
  openModal('modalDeleteElection');
}

async function confirmDeleteElection() {
  const id = parseInt($('#deleteElectionId').value, 10);
  const e = elections.find((x) => x.id === id);
  try {
    await window.dvApi.adminDeleteElection(id, e ? e.title : '');
    closeModal('modalDeleteElection');
    showToast('Election deleted.', 'success');
    await loadAdminData(true);
    renderAdminElectionsTable();
  } catch (err) {
    closeModal('modalDeleteElection');
    showToast(friendlyError(err, 'Unable to delete election.'), 'error');
  }
}

/* ===== ADMIN: CANDIDATES MANAGEMENT ===== */
function renderAdminCandidatesTable() {
  populateAdminElectionSelects();
  const q = ($('#candidateSearch') ? $('#candidateSearch').value : '').toLowerCase();
  const elFilter = $('#candElectionFilter') ? $('#candElectionFilter').value : '';
  const elMap = new Map(elections.map((e) => [e.id, e.title]));
  const filtered = candidates.filter((c) => {
    if (elFilter && String(c.electionId) !== elFilter) return false;
    if (q && !c.name.toLowerCase().includes(q) && !c.dept.toLowerCase().includes(q) && !c.position.toLowerCase().includes(q)) return false;
    return true;
  });
  const tbody = $('#adminCandidatesTable');
  if (!tbody) return;
  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted" style="padding:1.5rem">No candidates found.</td></tr>';
    return;
  }
  tbody.innerHTML = filtered.map((c) => `<tr><td class="td-primary" data-label="Candidate"><div style="display:flex;align-items:center;gap:0.5rem"><img src="${candPhotoUrl(c)}" alt="" style="width:32px;height:32px;border-radius:50%;object-fit:cover"><div><div class="font-medium">${esc(c.name)}</div><div class="text-xs text-muted">${esc(elMap.get(c.electionId) || '')}</div></div></div></td><td data-label="Position">${esc(c.position)}</td><td data-label="Department">${esc(c.dept)}</td><td class="text-sm" data-label="Year">${esc(c.year)}</td><td data-label="Status"><span class="badge badge-success">Active</span></td><td data-label="Actions"><div class="table-actions"><button onclick="editCandidate(${Number(c.id)})" title="Edit"><i data-lucide="edit" style="width:14px;height:14px"></i></button><button class="danger-btn" onclick="openDeleteCandidateModal(${Number(c.id)})" title="Delete"><i data-lucide="trash-2" style="width:14px;height:14px"></i></button></div></td></tr>`).join('');
  setTimeout(() => lucide.createIcons(), 50);
}

function openCandidateModal(editId) {
  candPendingFile = null;
  const sel = $('#candElection');
  sel.innerHTML = '<option value="">Select</option>' + elections.map((e) => `<option value="${Number(e.id)}">${esc(e.title)}</option>`).join('');
  sel.onchange = () => {
    const eid = parseInt(sel.value, 10);
    const el = elections.find((e) => e.id === eid);
    const posList = el && el.positions ? el.positions : [];
    $('#candPosition').innerHTML = '<option value="">Select</option>' + posList.map((p) => `<option value="${Number(p.id)}">${esc(p.title)}</option>`).join('');
  };
  if (editId) {
    const c = candidates.find((x) => x.id === editId);
    if (!c) return;
    $('#candidateModalTitle').textContent = 'Edit Candidate';
    $('#candidateModalSub').textContent = 'Update candidate details.';
    $('#candEditId').value = String(editId);
    $('#candName').value = c.name;
    ensureSelectOption($('#candDept'), c.dept);
    ensureSelectOption($('#candYear'), c.year);
    $('#candDesc').value = c.desc || '';
    $('#candPhotoPreview').src = candPhotoUrl(c);
    sel.value = String(c.electionId);
    sel.onchange();
    $('#candPosition').value = String(c.positionId);
  } else {
    $('#candidateModalTitle').textContent = 'Add Candidate';
    $('#candidateModalSub').textContent = 'Fill in the candidate details below.';
    $('#candEditId').value = '';
    $('#candName').value = '';
    $('#candDept').value = '';
    $('#candYear').value = '';
    $('#candDesc').value = '';
    $('#candPhotoPreview').src = initialsAvatar('New Candidate', '#0B1F3A');
    $('#candPosition').innerHTML = '<option value="">Select election first</option>';
  }
  openModal('modalCandidate');
}

function ensureSelectOption(selectEl, value) {
  if (!selectEl || !value) return;
  if (!Array.from(selectEl.options).some((o) => o.value === value || o.text === value)) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = value;
    selectEl.appendChild(opt);
  }
  selectEl.value = value;
}

function handleCandidatePhotoUpload(ev) {
  const input = ev.target;
  const file = input && input.files && input.files[0];
  if (!file) return;
  const allowed = ['image/jpeg', 'image/png', 'image/webp'];
  if (!allowed.includes(file.type)) { showToast('Please choose a JPG, PNG, or WebP image.', 'error'); input.value = ''; return; }
  if (file.size > 2 * 1024 * 1024) { showToast('Candidate photo must be 2 MB or smaller.', 'error'); input.value = ''; return; }
  candPendingFile = file;
  const reader = new FileReader();
  reader.onload = (e) => { $('#candPhotoPreview').src = e.target.result; };
  reader.readAsDataURL(file);
}

function editCandidate(id) { openCandidateModal(id); }

async function saveCandidate(ev) {
  ev.preventDefault();
  const editId = $('#candEditId').value ? parseInt($('#candEditId').value, 10) : null;
  const payload = {
    name: $('#candName').value.trim(),
    dept: $('#candDept').value,
    year: $('#candYear').value,
    positionId: parseInt($('#candPosition').value, 10),
    electionId: parseInt($('#candElection').value, 10),
    desc: $('#candDesc').value.trim()
  };
  if (!payload.name || !payload.dept || !payload.year || !payload.positionId || !payload.electionId) {
    showToast('Fill all required fields.', 'error');
    return;
  }
  const btn = ev.target.querySelector('button[type="submit"]');
  setButtonLoading(btn, true, 'Saving...');
  try {
    if (candPendingFile) {
      payload.photoUrl = await window.dvApi.uploadCandidatePhoto(candPendingFile, payload.electionId);
    }
    await window.dvApi.adminSaveCandidate(editId, payload);
    candPendingFile = null;
    closeModal('modalCandidate');
    showToast(editId ? 'Candidate updated.' : 'Candidate added.', 'success');
    await loadAdminData(true);
    renderAdminCandidatesTable();
  } catch (err) {
    showToast(friendlyError(err, 'Unable to save candidate.'), 'error');
  } finally {
    setButtonLoading(btn, false);
  }
}

function openDeleteCandidateModal(id) { $('#deleteCandId').value = id; openModal('modalDelete'); }
async function confirmDeleteCandidate() {
  const id = parseInt($('#deleteCandId').value, 10);
  const c = candidates.find((x) => x.id === id);
  try {
    await window.dvApi.adminDeleteCandidate(id, c ? c.name : '');
    closeModal('modalDelete');
    showToast(`Candidate ${c ? c.name : ''} deleted.`, 'success');
    await loadAdminData(true);
    renderAdminCandidatesTable();
  } catch (err) {
    closeModal('modalDelete');
    showToast(friendlyError(err, 'Unable to delete candidate.'), 'error');
  }
}

/* ===== ADMIN: STUDENTS & ELIGIBILITY ===== */
function syncStudentFilterOptions() {
  const deptSel = $('#filterDept');
  const yearSel = $('#filterYear');
  if (deptSel) {
    const prev = deptSel.value;
    const depts = [...new Set(students.map((s) => s.department).filter(Boolean))].sort();
    deptSel.innerHTML = '<option value="">All Departments</option>' + depts.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join('');
    if (prev && depts.includes(prev)) deptSel.value = prev;
  }
  if (yearSel) {
    const prev = yearSel.value;
    const years = [...new Set(students.map((s) => s.year).filter(Boolean))].sort();
    yearSel.innerHTML = '<option value="">All Years</option>' + years.map((y) => `<option value="${esc(y)}">${esc(y)}</option>`).join('');
    if (prev && years.includes(prev)) yearSel.value = prev;
  }
}

function getFilteredStudents(electionId) {
  const q = ($('#studentSearch') ? $('#studentSearch').value : '').toLowerCase();
  const fDept = $('#filterDept') ? $('#filterDept').value : '';
  const fYear = $('#filterYear') ? $('#filterYear').value : '';
  const fVoted = $('#filterVoted') ? $('#filterVoted').value : '';
  const fEligible = $('#filterEligible') ? $('#filterEligible').value : '';

  const eligSet = new Set(
    state.adminData.eligibility
      .filter((r) => Number(r.election_id) === Number(electionId))
      .map((r) => r.student_id)
  );
  const profileByStudentId = new Map(
    state.adminData.profiles.filter((p) => p.student_id).map((p) => [p.student_id, p])
  );
  const vsByUserId = new Map(
    state.adminData.voterStatuses
      .filter((v) => Number(v.election_id) === Number(electionId))
      .map((v) => [v.user_id, v])
  );

  return students
    .map((s) => {
      const prof = profileByStudentId.get(s.student_id);
      const vs = prof ? vsByUserId.get(prof.id) : null;
      return {
        ...s,
        eligible: eligSet.has(s.student_id),
        voteState: vs ? vs.state : 'not_started'
      };
    })
    .filter((s) => {
      if (q && !s.full_name.toLowerCase().includes(q) && !s.student_id.toLowerCase().includes(q)) return false;
      if (fDept && s.department !== fDept) return false;
      if (fYear && s.year !== fYear) return false;
      if (fVoted === 'voted' && s.voteState !== 'voted') return false;
      if (fVoted === 'voting' && s.voteState !== 'voting') return false;
      if (fVoted === 'cancelled' && s.voteState !== 'cancelled') return false;
      if (fVoted === 'not-voted' && s.voteState === 'voted') return false;
      if (fEligible === 'yes' && !s.eligible) return false;
      if (fEligible === 'no' && s.eligible) return false;
      return true;
    });
}

function renderAdminStudentsTable() {
  populateAdminElectionSelects();
  syncStudentFilterOptions();
  const electionId = Number($('#studentElectionSelect')?.value || 0);
  const filtered = getFilteredStudents(electionId);
  const tbody = $('#adminStudentsTable');
  if (!tbody) return;
  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="text-center text-muted" style="padding:1.5rem">No students match the current filter.</td></tr>';
    return;
  }
  const stateBadge = {
    voted: '<span class="badge badge-success">Voted</span>',
    voting: '<span class="badge badge-warning">Voting</span>',
    cancelled: '<span class="badge badge-danger">Cancelled</span>',
    not_started: '<span class="badge badge-neutral">Not Voted</span>'
  };
  tbody.innerHTML = filtered.map((s) => {
    const sidJson = esc(s.student_id);
    const activeBadge = s.active ? '<span class="badge badge-success">Active</span>' : '<span class="badge badge-danger">Inactive</span>';
    const eligBadge = s.eligible ? '<span class="badge badge-info">Eligible</span>' : '<span class="badge badge-neutral">No</span>';
    return `<tr>
      <td class="font-medium td-sub">${sidJson}</td>
      <td class="td-primary" data-label="Name">${esc(s.full_name)}</td>
      <td data-label="Department">${esc(s.department)}</td>
      <td data-label="Year">${esc(s.year)}</td>
      <td data-label="Roster">${activeBadge}</td>
      <td data-label="Eligible & Status">${eligBadge} ${stateBadge[s.voteState] || stateBadge.not_started}</td>
      <td data-label="Actions"><div class="table-actions">
        <button data-sid="${sidJson}" data-active="${s.active ? '1' : '0'}" onclick="toggleStudentActiveBtn(this)" title="${s.active ? 'Deactivate Student' : 'Activate Student'}"><i data-lucide="${s.active ? 'user-x' : 'user-check'}" style="width:14px;height:14px"></i></button>
        ${electionId ? `<button data-sid="${sidJson}" data-elig="${s.eligible ? '1' : '0'}" onclick="toggleStudentEligibilityBtn(this)" title="${s.eligible ? 'Remove Eligibility' : 'Grant Eligibility'}"><i data-lucide="${s.eligible ? 'minus-circle' : 'plus-circle'}" style="width:14px;height:14px"></i></button>` : ''}
      </div></td>
    </tr>`;
  }).join('');
  setTimeout(() => lucide.createIcons(), 50);
}

async function toggleStudentActiveBtn(btn) {
  const sid = btn.dataset.sid;
  const nextActive = btn.dataset.active !== '1';
  try {
    await window.dvApi.adminSetStudentActive(sid, nextActive);
    showToast(`Student ${sid} ${nextActive ? 'activated' : 'deactivated'}.`, 'success');
    await loadAdminData(true);
    renderAdminStudentsTable();
  } catch (err) {
    showToast(friendlyError(err, 'Unable to update student status.'), 'error');
  }
}

async function toggleStudentEligibilityBtn(btn) {
  const sid = btn.dataset.sid;
  const electionId = Number($('#studentElectionSelect')?.value || 0);
  if (!electionId) return;
  const currentlyElig = btn.dataset.elig === '1';
  try {
    if (currentlyElig) {
      await window.dvApi.adminRemoveEligibility(electionId, sid);
      showToast(`Removed eligibility for ${sid}.`, 'info');
    } else {
      await window.dvApi.adminAssignEligibility(electionId, [sid]);
      showToast(`Granted eligibility to ${sid}.`, 'success');
    }
    await loadAdminData(true);
    renderAdminStudentsTable();
  } catch (err) {
    showToast(friendlyError(err, 'Unable to update eligibility.'), 'error');
  }
}

async function assignFilteredEligibility() {
  const electionId = Number($('#studentElectionSelect')?.value || 0);
  if (!electionId) { showToast('Create or select an election first.', 'error'); return; }
  const ids = getFilteredStudents(electionId).filter((s) => s.active).map((s) => s.student_id);
  if (!ids.length) { showToast('No active students in the current filter.', 'error'); return; }
  try {
    const count = await window.dvApi.adminAssignEligibility(electionId, ids);
    showToast(`Assigned eligibility to ${count} active student(s).`, 'success');
    await loadAdminData(true);
    renderAdminStudentsTable();
  } catch (err) {
    showToast(friendlyError(err, 'Unable to assign eligibility.'), 'error');
  }
}

async function assignAllActiveEligibility() {
  const electionId = Number($('#studentElectionSelect')?.value || 0);
  if (!electionId) { showToast('Create or select an election first.', 'error'); return; }
  const ids = students.filter((s) => s.active).map((s) => s.student_id);
  if (!ids.length) { showToast('No active students found.', 'error'); return; }
  try {
    const count = await window.dvApi.adminAssignEligibility(electionId, ids);
    showToast(`Assigned eligibility to all ${count} active student(s).`, 'success');
    await loadAdminData(true);
    renderAdminStudentsTable();
  } catch (err) {
    showToast(friendlyError(err, 'Unable to assign eligibility.'), 'error');
  }
}

/* ===== ADMIN: VOTING MONITOR ===== */
function formatRemaining(endIso) {
  const diff = new Date(endIso).getTime() - Date.now();
  if (isNaN(diff) || diff <= 0) return 'Ended';
  const hrs = Math.floor(diff / 3600000);
  const mins = Math.floor((diff % 3600000) / 60000);
  const secs = Math.floor((diff % 60000) / 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
}

async function refreshAdminMonitor() {
  await loadAdminData(true);
  populateAdminElectionSelects();
  const electionId = Number($('#monitorElectionSelect')?.value || 0);
  const e = elections.find((x) => x.id === electionId) || elections[0];
  if (!e) {
    if ($('#monitorElectionTitle')) $('#monitorElectionTitle').textContent = 'No elections available';
    return;
  }
  $('#monitorElectionTitle').textContent = e.title;
  const badge = $('#monitorStatusBadge');
  if (badge) {
    badge.className = e.status === 'active' ? 'badge badge-success badge-dot badge-pulse' : 'badge badge-neutral';
    badge.textContent = e.status.toUpperCase();
  }
  $('#monitorVotesCast').textContent = Number(e.votes || 0).toLocaleString();
  $('#monitorEligible').textContent = Number(e.eligible || 0).toLocaleString();
  $('#monitorTurnout').textContent = `${Number(e.progress || 0)}%`;
  $('#monitorRemaining').textContent = e.status === 'active' ? formatRemaining(e.endDate) : e.status.toUpperCase();
  $('#monitorProgressBar').style.width = `${Math.min(100, Number(e.progress || 0))}%`;

  const profMap = new Map(state.adminData.profiles.map((p) => [p.id, p]));
  const cancelled = state.adminData.voterStatuses.filter((v) => Number(v.election_id) === e.id && v.state === 'cancelled');
  const events = state.adminData.proctoringEvents.filter((ev) => Number(ev.election_id) === e.id).slice(0, 20);

  const alertsEl = $('#monitorAlertsList');
  if (!alertsEl) return;
  if (!cancelled.length && !events.length) {
    alertsEl.innerHTML = '<p class="text-sm text-muted">No session alerts or cancelled sessions recorded for this election.</p>';
    return;
  }

  let html = '';
  if (cancelled.length) {
    html += '<div style="margin-bottom:1rem"><div class="text-sm font-semibold" style="margin-bottom:0.5rem;color:var(--danger)">Cancelled Voting Sessions</div>';
    html += cancelled.map((v) => {
      const p = profMap.get(v.user_id);
      const label = p ? `${p.full_name} (${p.student_id || p.email})` : v.user_id;
      return `<div style="display:flex;align-items:center;justify-content:space-between;gap:0.75rem;padding:0.625rem 0;border-bottom:1px solid var(--border);flex-wrap:wrap"><div><div class="text-sm font-semibold">${esc(label)}</div><div class="text-xs text-muted">Reason: ${esc(v.cancel_reason || 'Session cancelled')} &bull; ${esc(formatDateTime(v.updated_at))}</div></div><button class="btn btn-outline btn-sm" data-eid="${Number(e.id)}" data-uid="${esc(v.user_id)}" data-label="${esc(label)}" onclick="openResetVoterModal(this)">Reset Voter</button></div>`;
    }).join('');
    html += '</div>';
  }
  if (events.length) {
    html += '<div class="text-sm font-semibold" style="margin-bottom:0.5rem">Recent Session Events</div>';
    html += events.map((ev) => {
      const p = profMap.get(ev.user_id);
      const who = p ? (p.student_id || p.full_name) : 'Student';
      return `<div style="display:flex;justify-content:space-between;gap:0.5rem;padding:0.4rem 0;border-bottom:1px solid var(--border);font-size:0.8125rem"><span><strong>${esc(who)}</strong> — ${esc(ev.event_type)}</span><span class="text-muted">${esc(formatDateTime(ev.at))}</span></div>`;
    }).join('');
  }
  alertsEl.innerHTML = html;
}

function openResetVoterModal(btn) {
  $('#resetVoterElectionId').value = btn.dataset.eid;
  $('#resetVoterUserId').value = btn.dataset.uid;
  $('#resetVoterDesc').textContent = `Allow ${btn.dataset.label} to restart voting. This requires a reason and is audit logged.`;
  $('#resetVoterReason').value = '';
  openModal('modalResetVoter');
}

async function submitResetVoter(ev) {
  ev.preventDefault();
  const electionId = parseInt($('#resetVoterElectionId').value, 10);
  const userId = $('#resetVoterUserId').value;
  const reason = $('#resetVoterReason').value.trim();
  if (reason.length < 3) { showToast('Enter a clear reason (at least 3 characters).', 'error'); return; }
  try {
    await window.dvApi.adminResetVoter(electionId, userId, reason);
    closeModal('modalResetVoter');
    showToast('Voter session reset and audit logged.', 'success');
    await refreshAdminMonitor();
  } catch (err) {
    showToast(friendlyError(err, 'Unable to reset voter.'), 'error');
  }
}

/* ===== ADMIN: RESULTS MANAGEMENT ===== */
let latestAdminLiveResults = [];

async function renderAdminResultsTable() {
  populateAdminElectionSelects();
  const tbody = $('#adminResultsTable');
  const previewEl = $('#adminResultsLivePreview');
  const chartsSection = $('#adminResultsChartsSection');
  const btn = $('#publishResultsBtn');
  if (!tbody) return;
  if (chartsSection) chartsSection.classList.add('hidden');
  if (previewEl) previewEl.innerHTML = '';

  const electionId = Number($('#adminResultsElectionSelect')?.value || 0);
  const el = elections.find((x) => x.id === electionId);
  if (!el) {
    tbody.innerHTML = '<tr><td colspan="7" class="text-center text-muted" style="padding:1.5rem">Select an election.</td></tr>';
    return;
  }

  tbody.innerHTML = '<tr><td colspan="7" class="text-center text-muted" style="padding:1.5rem">Loading live tallies...</td></tr>';
  try {
    const rows = await window.dvApi.adminGetLiveResults(el.id);
    latestAdminLiveResults = rows;
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="text-center text-muted" style="padding:1.5rem">No candidates or positions found for this election.</td></tr>';
    } else {
      const grouped = new Map();
      rows.forEach((r) => {
        if (!grouped.has(r.position_id)) grouped.set(r.position_id, { title: r.position_title, items: [] });
        grouped.get(r.position_id).items.push(r);
      });
      let html = '';
      let previewHtml = `<div class="results-summary" style="padding-top:0"><div class="glass ed-stat"><div class="ed-num">${Number(el.eligible || 0).toLocaleString()}</div><div class="ed-label">Eligible Voters</div></div><div class="glass ed-stat"><div class="ed-num">${Number(el.votes || 0).toLocaleString()}</div><div class="ed-label">Votes Cast</div></div><div class="glass ed-stat"><div class="ed-num" style="color:var(--success)">${Number(el.progress || 0)}%</div><div class="ed-label">Turnout</div></div><div class="glass ed-stat"><div class="ed-num">${grouped.size}</div><div class="ed-label">Positions</div></div></div><p class="text-sm text-muted" style="margin-bottom:1.25rem">${el.status === 'published' ? 'Official published snapshot' : 'Live admin preview (hidden from public/students until published)'}</p>`;

      grouped.forEach((pos) => {
        const sorted = [...pos.items].sort((a, b) => Number(b.vote_count) - Number(a.vote_count));
        const total = sorted.reduce((s, c) => s + Number(c.vote_count || 0), 0);
        const place = (i) => {
          if (!sorted[i]) return '—';
          const cnt = Number(sorted[i].vote_count || 0);
          const pct = total > 0 ? Math.round((cnt / total) * 1000) / 10 : 0;
          return `${esc(sorted[i].full_name)} (${cnt} · ${pct}%)`;
        };
        const statusBadge = el.status === 'published'
          ? '<span class="badge badge-success">Published</span>'
          : el.status === 'closed'
            ? '<span class="badge badge-warning">Ready to Publish</span>'
            : `<span class="badge badge-neutral">${esc(el.status)}</span>`;
        html += `<tr><td class="font-medium td-primary" data-label="Position">${esc(pos.title)}</td><td data-label="Total Votes">${total.toLocaleString()}</td><td data-label="1st Place"><span class="badge badge-success">${place(0)}</span></td><td data-label="2nd Place">${place(1)}</td><td data-label="3rd Place">${place(2)}</td><td data-label="Turnout">${Number(el.progress || 0)}%</td><td data-label="Status">${statusBadge}</td></tr>`;

        previewHtml += `<div class="result-position"><h3>${esc(pos.title)}</h3>`;
        sorted.forEach((c, idx) => {
          const count = Number(c.vote_count || 0);
          const pct = total > 0 ? Math.round((count / total) * 1000) / 10 : 0;
          const rc = idx === 0 && count > 0 ? 'winner-1' : idx === 1 && count > 0 ? 'winner-2' : idx === 2 && count > 0 ? 'winner-3' : '';
          const photoSrc = c.photo_url || initialsAvatar(c.full_name, '#0B1F3A');
          previewHtml += `<div class="result-candidate ${rc}">${idx === 0 && count > 0 ? `<div class="winner-badge"><i data-lucide="trophy" style="width:12px;height:12px"></i> ${el.status === 'published' ? 'WINNER' : 'LEADING'}</div>` : ''}<div class="rc-rank">${idx + 1}</div><img src="${esc(photoSrc)}" alt="${esc(c.full_name)}" class="rc-photo"><div class="rc-info"><div class="rc-name">${esc(c.full_name)}</div><div class="rc-dept">${esc(c.department_or_class)}</div><div class="rc-bar"><div class="rc-bar-fill" style="width:${pct}%"></div></div></div><div><div class="rc-votes">${count.toLocaleString()}</div><div class="rc-pct">${pct}%</div></div></div>`;
        });
        previewHtml += '</div>';
      });

      tbody.innerHTML = html;
      if (previewEl) previewEl.innerHTML = previewHtml;
      if (chartsSection) {
        chartsSection.classList.remove('hidden');
        const chartItems = rows.map((r) => ({ name: r.full_name, count: Number(r.vote_count || 0) }));
        setTimeout(() => renderAnalyticsCharts('adminResultsChartBar', 'adminResultsChartDonut', ['adminResBar', 'adminResDonut'], el, chartItems), 100);
      }
    }

    if (btn) {
      const alreadyPub = el.status === 'published';
      btn.innerHTML = alreadyPub ? '<i data-lucide="check-circle" style="width:16px;height:16px"></i> Results Published' : '<i data-lucide="globe" style="width:16px;height:16px"></i> Publish Results';
      btn.disabled = alreadyPub;
      btn.style.opacity = alreadyPub ? '0.6' : '1';
    }
    setTimeout(() => lucide.createIcons(), 50);
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" class="text-center" style="padding:1.5rem;color:var(--danger)">${esc(friendlyError(err, 'Unable to load tallies.'))}</td></tr>`;
  }
}

async function publishResultsAction() {
  const electionId = Number($('#adminResultsElectionSelect')?.value || 0);
  if (!electionId) return;
  try {
    await window.dvApi.adminPublishResults(electionId);
    showToast('Official results published!', 'success');
    await loadAdminData(true);
    await renderAdminResultsTable();
  } catch (err) {
    showToast(friendlyError(err, 'Unable to publish results. Ensure the election is closed and its end time has passed.'), 'error');
  }
}

function exportAdminResultsCsv() {
  if (!latestAdminLiveResults.length) {
    showToast('No results loaded to export.', 'error');
    return;
  }
  downloadExcelCsv(
    'digital-vote-results.csv',
    latestAdminLiveResults.map((r) => ({
      Position: r.position_title,
      Candidate: r.full_name,
      Department: r.department_or_class,
      Year: r.academic_year || '',
      Votes: Number(r.vote_count || 0)
    }))
  );
}

/* ===== ADMIN: AUDIT LOGS, PROFILE & SETTINGS ===== */
function renderAuditLogs() {
  const tbody = $('#auditLogsTable');
  if (!tbody) return;
  if (!auditLogs.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="text-center text-muted" style="padding:1.5rem">No audit logs recorded yet.</td></tr>';
    return;
  }
  const profMap = new Map(state.adminData.profiles.map((p) => [p.id, p]));
  tbody.innerHTML = auditLogs.map((l) => {
    const actor = l.actor_id ? profMap.get(l.actor_id) : null;
    const actorLabel = actor ? `${actor.full_name} (${l.actor_role})` : l.actor_role;
    const badgeCls = l.status === 'success' ? 'badge-success' : l.status === 'blocked' ? 'badge-warning' : 'badge-danger';
    return `<tr><td class="text-sm td-primary" data-label="Timestamp">${esc(formatDateTime(l.at))}</td><td class="font-medium" data-label="Actor">${esc(actorLabel)}</td><td data-label="Action">${esc(l.action)}</td><td data-label="Module">${esc(l.module)}</td><td data-label="Status"><span class="badge ${badgeCls}">${esc(String(l.status).toUpperCase())}</span></td></tr>`;
  }).join('');
  setTimeout(() => lucide.createIcons(), 50);
}

async function saveAdminProfile(ev) {
  ev.preventDefault();
  const name = $('#adminProfileName').value.trim();
  const phone = $('#adminProfilePhone').value.trim();
  const department = $('#adminProfileDept').value.trim();
  if (!name) { showToast('Name is required.', 'error'); return; }
  const btn = ev.target.querySelector('button[type="submit"]');
  setButtonLoading(btn, true, 'Saving...');
  try {
    const prefs = { ...(state.user?.preferences || {}), phone, department };
    await window.dvApi.adminSaveProfile(name, prefs);
    if (state.user) {
      state.user.full_name = name;
      state.user.preferences = prefs;
    }
    applyAdminIdentity();
    showToast('Profile saved.', 'success');
  } catch (err) {
    showToast(friendlyError(err, 'Unable to update profile.'), 'error');
  } finally {
    setButtonLoading(btn, false);
  }
}

async function submitChangePassword(ev) {
  ev.preventDefault();
  const cur = $('#pwCurrent').value; const nw = $('#pwNew').value; const cf = $('#pwConfirm').value;
  if (!cur || !nw || !cf) { showToast('Fill in all password fields.', 'error'); return; }
  if (nw.length < 8) { showToast('New password must be at least 8 characters.', 'error'); return; }
  if (nw !== cf) { showToast('New passwords do not match.', 'error'); return; }
  const btn = ev.target.querySelector('button[type="submit"]');
  setButtonLoading(btn, true, 'Updating...');
  try {
    await window.dvApi.updateMyPassword(nw);
    closeModal('modalChangePassword');
    $('#pwCurrent').value = ''; $('#pwNew').value = ''; $('#pwConfirm').value = '';
    showToast('Password updated successfully.', 'success');
  } catch (err) {
    showToast(friendlyError(err, 'Unable to update password.'), 'error');
  } finally {
    setButtonLoading(btn, false);
  }
}

async function saveElectionDefaults(ev) {
  ev.preventDefault();
  const val = {
    type: $('#defElType').value,
    durationDays: Math.min(60, Math.max(1, parseInt($('#defElDuration').value, 10) || 7))
  };
  try {
    await window.dvApi.adminSaveSystemSetting('election_defaults', val);
    state.electionDefaults = val;
    closeModal('modalElectionDefaults');
    showToast('Election defaults saved to database.', 'success');
  } catch (err) {
    showToast(friendlyError(err, 'Unable to save election defaults.'), 'error');
  }
}

async function saveNotificationPrefs(ev) {
  ev.preventDefault();
  const val = {
    email: $('#notifyEmail').checked,
    inApp: $('#notifyInApp').checked,
    resultsReady: $('#notifyResults').checked
  };
  try {
    await window.dvApi.adminSaveSystemSetting('notif_prefs', val);
    state.notifPrefs = val;
    closeModal('modalNotifications');
    showToast('Notification preferences saved.', 'success');
  } catch (err) {
    showToast(friendlyError(err, 'Unable to save preferences.'), 'error');
  }
}

/* ===== MODALS & SHEETS ===== */
function syncBodyLock() { document.body.classList.toggle('modal-open', $$('.modal-overlay.open').length > 0); }
function openModal(id) {
  const m = $(`#${id}`);
  if (!m) return;
  if (id === 'modalElectionDefaults') {
    if ($('#defElType')) $('#defElType').value = state.electionDefaults.type || 'General';
    if ($('#defElDuration')) $('#defElDuration').value = String(state.electionDefaults.durationDays || 7);
  }
  if (id === 'modalNotifications') {
    if ($('#notifyEmail')) $('#notifyEmail').checked = Boolean(state.notifPrefs.email);
    if ($('#notifyInApp')) $('#notifyInApp').checked = Boolean(state.notifPrefs.inApp);
    if ($('#notifyResults')) $('#notifyResults').checked = Boolean(state.notifPrefs.resultsReady);
  }
  m.classList.add('open');
  syncBodyLock();
  const sheet = m.querySelector('.modal');
  if (sheet) { sheet.style.transform = ''; sheet.style.transition = ''; }
}
function closeModal(id) { const m = $(`#${id}`); if (!m) return; m.classList.remove('open'); syncBodyLock(); }
document.addEventListener('click', (e) => { if (e.target.classList.contains('modal-overlay') && e.target.classList.contains('open')) closeModal(e.target.id); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $$('.modal-overlay.open').forEach((m) => closeModal(m.id)); });

(function () {
  let sheet = null, startY = 0, dy = 0, dragging = false;
  document.addEventListener('touchstart', (e) => { const s = e.target.closest && e.target.closest('.modal-overlay.open .modal'); if (!s || s.classList.contains('center')) return; sheet = s; startY = e.touches[0].clientY; dy = 0; dragging = sheet.scrollTop <= 0; }, { passive: true });
  document.addEventListener('touchmove', (e) => { if (!sheet) return; dy = e.touches[0].clientY - startY; if (dragging && sheet.scrollTop <= 0 && dy > 0) { sheet.style.transition = 'none'; sheet.style.transform = `translateY(${dy}px)`; if (e.cancelable) e.preventDefault(); } }, { passive: false });
  document.addEventListener('touchend', () => { if (!sheet) return; const s = sheet; sheet = null; s.style.transition = 'transform 0.25s ease'; if (dragging && dy > 90) { s.style.transform = 'translateY(100%)'; setTimeout(() => closeModal(s.closest('.modal-overlay').id), 250); } else { s.style.transform = ''; } });
})();

window.addEventListener('scroll', () => { const n = $('#navbar'); if (n) n.classList.toggle('scrolled', window.scrollY > 10); });
window.addEventListener('resize', () => { if (window.innerWidth > 900) setAdminDrawer(false); });

function downloadExcelCsv(filename, rows) {
  if (!rows.length) { showToast('There is no data to export.', 'error'); return; }
  const headers = Object.keys(rows[0]);
  const escapeCell = (value) => { let text = String(value ?? ''); if (/^[\s]*[=+@-]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
  const csv = '\uFEFF' + [headers, ...rows.map((row) => headers.map((h) => row[h] ?? ''))].map((row) => row.map(escapeCell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a'); link.href = url; link.download = filename; document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(url);
  showToast(`${filename} downloaded.`, 'success');
}
function exportCandidatesExcel() {
  downloadExcelCsv('digital-vote-candidates.csv', candidates.map((c) => ({
    Name: c.name,
    Department: c.dept,
    Year: c.year,
    Election: elections.find((e) => e.id === c.electionId)?.title || c.electionId,
    Position: c.position,
    Description: c.desc || ''
  })));
}

function validateSpreadsheetFile(file) {
  if (!file) return false;
  if (file.size > 2 * 1024 * 1024) { showToast('File too large (max 2 MB).', 'error'); return false; }
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  if (!['xlsx', 'xls', 'csv'].includes(ext)) { showToast('Only .xlsx, .xls, or .csv files are allowed.', 'error'); return false; }
  return true;
}

function importCandidatesExcel(ev) {
  const input = ev.target;
  const file = input && input.files && input.files[0];
  if (!validateSpreadsheetFile(file)) { if (input) input.value = ''; return; }
  const reader = new FileReader();
  reader.onload = async (e) => {
    try {
      const wb = XLSX.read(e.target.result, { type: 'array' });
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
      if (!rows.length) { showToast('No data found in spreadsheet.', 'error'); return; }
      const toInsert = [];
      let skipped = 0;
      rows.forEach((row) => {
        const name = String(row.Name || row.name || row['Full Name'] || '').trim();
        const dept = String(row.Department || row.dept || '').trim();
        const year = String(row.Year || row.year || '').trim();
        const elTitle = String(row.Election || row.election || '').trim();
        const posTitle = String(row.Position || row.position || '').trim();
        const el = elections.find((x) => x.title.toLowerCase() === elTitle.toLowerCase());
        const pos = el && el.positions ? el.positions.find((p) => p.title.toLowerCase() === posTitle.toLowerCase()) : null;
        if (!name || !dept || !year || !el || !pos) {
          skipped++;
          return;
        }
        toInsert.push({
          election_id: el.id,
          position_id: pos.id,
          full_name: name,
          department_or_class: dept,
          academic_year: year,
          description: String(row.Description || row.description || row.Manifesto || '').trim()
        });
      });
      if (!toInsert.length) {
        showToast('No valid rows matched existing elections/positions. Required columns: Name, Department, Year, Election, Position.', 'error');
        return;
      }
      await window.dvApi.adminInsertCandidatesBatch(toInsert);
      showToast(`${toInsert.length} candidate(s) imported${skipped ? ` (${skipped} skipped)` : ''}.`, 'success');
      await loadAdminData(true);
      renderAdminCandidatesTable();
    } catch (err) {
      showToast(friendlyError(err, 'Unable to import candidates file.'), 'error');
    } finally {
      input.value = '';
    }
  };
  reader.readAsArrayBuffer(file);
}

function exportStudentsExcel() {
  downloadExcelCsv('students-for-auth-import.csv', students.map((s) => ({
    student_id: s.student_id,
    full_name: s.full_name,
    department: s.department,
    year: s.year,
    email: s.email,
    active: s.active ? 'true' : 'false'
  })));
}

function importStudentsExcel(ev) {
  const input = ev.target;
  const file = input && input.files && input.files[0];
  if (!validateSpreadsheetFile(file)) { if (input) input.value = ''; return; }
  const domain = (window.DV_CONFIG && window.DV_CONFIG.STUDENT_LOGIN_DOMAIN) || 'digitalvote.local';
  const reader = new FileReader();
  reader.onload = async (e) => {
    try {
      const wb = XLSX.read(e.target.result, { type: 'array' });
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
      if (!rows.length) { showToast('No data found in spreadsheet.', 'error'); return; }
      const batch = [];
      let skipped = 0;
      rows.forEach((row) => {
        const sid = String(row.student_id || row['Student ID'] || row.id || '').trim();
        const name = String(row.full_name || row.Name || row['Full Name'] || '').trim();
        const dept = String(row.department || row.Department || row.dept || '').trim();
        const year = String(row.year || row.Year || '').trim();
        if (!sid || !name || !dept || !year) { skipped++; return; }
        const email = String(row.email || row.Email || `${sid.toLowerCase()}@${domain}`).trim().toLowerCase();
        const rawActive = String(row.active ?? row.Active ?? 'true').trim().toLowerCase();
        const active = !['false', 'no', '0'].includes(rawActive);
        batch.push({ student_id: sid, full_name: name, department: dept, year, email, active });
      });
      if (!batch.length) {
        showToast('No valid rows found. Required columns: student_id, full_name, department, year.', 'error');
        return;
      }
      await window.dvApi.adminUpsertRosterBatch(batch);
      downloadExcelCsv('students-for-auth-import.csv', batch);
      showToast(`${batch.length} roster row(s) saved & prepared CSV downloaded. Run scripts/import-students.mjs locally to create Auth logins.`, 'success');
      await loadAdminData(true);
      renderAdminStudentsTable();
    } catch (err) {
      showToast(friendlyError(err, 'Unable to validate/import student roster.'), 'error');
    } finally {
      input.value = '';
    }
  };
  reader.readAsArrayBuffer(file);
}

/* ===== SESSION RESTORE & INIT ===== */
async function restoreSessionOnLoad() {
  try {
    const restored = await window.dvApi.restoreCurrentUser();
    if (!restored) return;
    if (restored.profile.role === 'student') {
      state.isLoggedIn = true;
      state.isAdmin = false;
      state.role = 'student';
      state.user = restored.profile;
      state.roster = restored.roster;
      state.profilePhoto = restored.profile.resolved_avatar_url || initialsAvatar(restored.profile.full_name, '#0F7A55');
      updateNavbarForLogin();
      await loadStudentPortalData(false);
    } else if (restored.profile.role === 'admin') {
      if (restored.requiresMfa) {
        state.pendingMfa = { profile: restored.profile, factorId: restored.mfa.totpFactors[0].id };
        navigateTo('admin-login', { silent: true });
        openModal('modalAdminTotp');
      } else {
        state.isAdmin = true;
        state.isLoggedIn = false;
        state.role = 'admin';
        state.user = restored.profile;
        applyAdminIdentity();
      }
    }
  } catch (err) {
    console.warn('Session restore failed:', err);
  }
}

function renderAdminTables() {
  renderAdminDashboard();
  renderAdminElectionsTable();
  renderAdminCandidatesTable();
  renderAdminStudentsTable();
  renderAuditLogs();
  renderAdminResultsTable();
}

document.addEventListener('DOMContentLoaded', async () => {
  document.body.classList.add('show-tabbar');
  if (window.lucide) lucide.createIcons();
  if (window.dvApi) {
    window.dvApi.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') {
        resetAuthState();
        if (STUDENT_PAGES.includes(state.currentPage) || ADMIN_PAGES.includes(state.currentPage)) {
          navigateTo('landing', { silent: true });
        }
      }
    });
    await restoreSessionOnLoad();
  }
  await initLanding(true);
  setInterval(() => {
    const el = $('#monitorTime');
    if (el) el.textContent = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }, 1000);
});
