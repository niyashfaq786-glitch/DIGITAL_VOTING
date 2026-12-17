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
let nextCandId = 1;
let nextElectionId = 1;
let currentElectionId = null;
let candPendingPhoto = null;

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

function resetAuthState() {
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
  if ($('#adminTopName')) $('#adminTopName').textContent = name;
  if ($('#profileDisplayName')) $('#profileDisplayName').textContent = name;
  if ($('#adminProfileName')) $('#adminProfileName').value = name;
  if ($('#adminProfileEmail') && email) $('#adminProfileEmail').value = email;
}

function navigateAdmin(page) {
  if (!state.isAdmin || state.role !== 'admin') {
    navigateTo('admin-login');
    return;
  }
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
  if (page === 'dashboard') {
    updateCandidateCounts();
    $('#adminTotalCands').textContent = candidates.length;
    $('#adminActiveElections').textContent = elections.filter((e) => e.status === 'active').length;
    initAdminCharts();
  }
  if (page === 'elections') renderAdminElectionsTable();
  if (page === 'candidates') renderAdminCandidatesTable();
  if (page === 'students') renderAdminStudentsTable();
  if (page === 'audit') renderAuditLogs();
  if (page === 'results-admin') renderAdminResultsTable();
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

function handleAdminProfilePhotoUpload(ev) {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  if (!file.type.startsWith('image/')) { showToast('Please choose an image file.', 'error'); return; }
  const reader = new FileReader();
  reader.onload = (e) => {
    state.adminProfilePhoto = e.target.result;
    const topImg = $('#adminTopProfileImg');
    const profileImg = $('#adminProfileImg');
    if (topImg) topImg.src = state.adminProfilePhoto;
    if (profileImg) profileImg.src = state.adminProfilePhoto;
    showToast('Admin profile photo preview updated.', 'success');
  };
  reader.readAsDataURL(file);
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
  if (!container) return;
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

  let selectedElection = publishedElections.find((e) => e.id === state.selectedPublicResultElectionId) || publishedElections[0];
  state.selectedPublicResultElectionId = selectedElection.id;

  try {
    const rows = await window.dvApi.fetchPublishedResults(selectedElection.id);
    publishedResultsCache[selectedElection.id] = rows;
    renderPublishedResultsSnapshot(container, publishedElections, selectedElection, rows);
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
  if (!container) return;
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
  try {
    const rows = await window.dvApi.fetchPublishedResults(el.id);
    renderPublishedResultsSnapshot(container, publishedElections, el, rows);
    setTimeout(() => renderResultsCharts(el, rows), 100);
  } catch (err) {
    renderErrorBox(container, friendlyError(err, 'Unable to load results.'), 'retryStudentResults');
  }
}

function retryStudentResults() {
  renderResultsPage(true);
}

function renderResultsCharts(election, rows) {
  const tc = '#64748B'; const gc = 'rgba(148,163,184,0.2)';
  const el = election || elections.find((x) => x.status === 'published') || elections[0];
  const voted = el ? Number(el.votes || 0) : 0;
  const eligible = el ? Number(el.eligible || 0) : 0;
  const notVoted = Math.max(0, eligible - voted);

  const d = document.getElementById('chartDept');
  if (d) {
    const candById = new Map(candidates.map((c) => [c.id, c]));
    const labels = (rows || []).map((r) => (candById.get(r.candidate_id)?.name || `#${r.candidate_id}`));
    const counts = (rows || []).map((r) => Number(r.vote_count || 0));
    if (state.charts.dept) state.charts.dept.destroy();
    state.charts.dept = new Chart(d, {
      type: 'bar',
      data: { labels, datasets: [{ label: 'Votes', data: counts, backgroundColor: 'rgba(15, 122, 85,0.7)', borderRadius: 6, borderSkipped: false }] },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { ticks: { color: tc, font: { size: 11 } }, grid: { display: false } }, y: { beginAtZero: true, ticks: { color: tc, font: { size: 11 }, precision: 0 }, grid: { color: gc } } } }
    });
  }

  const n = document.getElementById('chartDonut');
  if (n) {
    if (state.charts.donut) state.charts.donut.destroy();
    state.charts.donut = new Chart(n, { type: 'doughnut', data: { labels: ['Voted', 'Not Voted'], datasets: [{ data: [voted, notVoted], backgroundColor: ['rgba(16,185,129,0.8)', 'rgba(148,163,184,0.3)'], borderWidth: 0, cutout: '72%' }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'bottom', labels: { color: tc, padding: 16, font: { size: 12 } } } } } });
  }
}
function initAdminCharts() {
  const tc = '#64748B'; const gc = 'rgba(148,163,184,0.2)';
  const l = document.getElementById('adminChartLine');
  if (l) { if (state.charts.line) state.charts.line.destroy(); state.charts.line = new Chart(l, { type: 'line', data: { labels: ['9 AM', '10 AM', '11 AM', '12 PM', '1 PM', '2 PM', '3 PM', '4 PM', '5 PM'], datasets: [{ label: 'Votes', data: [120, 380, 620, 890, 1150, 1480, 1920, 2380, 2840], borderColor: '#0B6B49', backgroundColor: 'rgba(15, 122, 85,0.08)', fill: true, tension: 0.4, pointRadius: 4, pointBackgroundColor: '#0B6B49', borderWidth: 2 }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { ticks: { color: tc, font: { size: 11 } }, grid: { display: false } }, y: { ticks: { color: tc, font: { size: 11 } }, grid: { color: gc } } } } }); }
  const b = document.getElementById('adminChartBar');
  if (b) { if (state.charts.bar) state.charts.bar.destroy(); state.charts.bar = new Chart(b, { type: 'bar', data: { labels: ['CS', 'EC', 'ME', 'CE', 'EE', 'IT'], datasets: [{ label: 'Turnout %', data: [89, 82, 76, 78, 80, 85], backgroundColor: ['rgba(15, 122, 85,0.7)', 'rgba(26, 163, 122,0.7)', 'rgba(16,185,129,0.7)', 'rgba(245,158,11,0.7)', 'rgba(124,58,237,0.7)', 'rgba(239,68,68,0.7)'], borderRadius: 6, borderSkipped: false }] }, options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { ticks: { color: tc, font: { size: 11 } }, grid: { display: false } }, y: { ticks: { color: tc, font: { size: 11 }, callback: (v) => v + '%' }, grid: { color: gc }, max: 100 } } } }); }
}

/* ===== ADMIN TABLES & ACTIONS (Wired to DB in Phases 6-8) ===== */
function renderAdminElectionsTable() {
  const q = ($('#electionSearch') ? $('#electionSearch').value : '').toLowerCase();
  const filtered = elections.filter((e) => !q || e.title.toLowerCase().includes(q));
  updateCandidateCounts();
  $('#adminElectionsTable').innerHTML = filtered.map((e) => `<tr><td class="font-medium td-primary" data-label="Election">${esc(e.title)}</td><td data-label="Status">${getStatusBadge(e.status)}</td><td class="text-sm" data-label="Start">${esc(formatDateTime(e.startDate))}</td><td class="text-sm" data-label="End">${esc(formatDateTime(e.endDate))}</td><td data-label="Candidates">${Number(e.candidates)}</td><td data-label="Votes">${Number(e.votes).toLocaleString()}</td><td data-label="Actions"><div class="table-actions"><button onclick="openElectionDetail(${Number(e.id)})" title="View"><i data-lucide="eye" style="width:14px;height:14px"></i></button><button onclick="showToast('Edit form wired in Phase 6.','info')" title="Edit"><i data-lucide="edit" style="width:14px;height:14px"></i></button><button class="danger-btn" onclick="openDeleteElectionModal(${Number(e.id)})" title="Delete"><i data-lucide="trash-2" style="width:14px;height:14px"></i></button></div></td></tr>`).join('');
  setTimeout(() => lucide.createIcons(), 50);
}
function openCreateElectionModal() {
  $('#elName').value = ''; $('#elDesc').value = ''; $$('.el-pos-cb').forEach((cb) => { cb.checked = false; }); $('#elStart').value = ''; $('#elEnd').value = '';
  $('#elType').value = state.electionDefaults.type;
  openModal('modalCreateElection');
}
function createElection(ev) {
  ev.preventDefault();
  const name = $('#elName').value.trim();
  if (!name) { showToast('Enter election name.', 'error'); return; }
  const positions = Array.from($$('.el-pos-cb')).filter((cb) => cb.checked).map((cb) => cb.value);
  if (!positions.length) { showToast('Select at least one position.', 'error'); return; }
  const startVal = $('#elStart').value; let endDate = $('#elEnd').value;
  if (!endDate && startVal) { const d = new Date(startVal); d.setDate(d.getDate() + state.electionDefaults.durationDays); endDate = d.toISOString().slice(0, 16); }
  if (startVal && endDate && new Date(endDate) <= new Date(startVal)) { showToast('End date & time must be after the start.', 'error'); return; }
  elections.push({ id: nextElectionId++, title: name, status: 'upcoming', description: $('#elDesc').value.trim(), startDate: startVal || 'TBD', endDate: endDate || 'TBD', candidates: 0, votes: 0, eligible: 0, progress: 0, posList: positions });
  closeModal('modalCreateElection'); showToast(`Election "${name}" created.`, 'success'); renderAdminElectionsTable();
}
function openDeleteElectionModal(id) {
  const e = elections.find((el) => el.id === id);
  $('#deleteElectionId').value = id;
  $('#deleteElectionTitle').textContent = `Delete "${e ? e.title : 'Election'}"?`;
  openModal('modalDeleteElection');
}
function confirmDeleteElection() {
  const id = parseInt($('#deleteElectionId').value, 10);
  elections = elections.filter((e) => e.id !== id);
  candidates = candidates.filter((c) => c.electionId !== id);
  closeModal('modalDeleteElection'); showToast('Election deleted.', 'success'); renderAdminElectionsTable();
}
function renderAdminCandidatesTable() {
  const q = ($('#candidateSearch') ? $('#candidateSearch').value : '').toLowerCase();
  const filtered = candidates.filter((c) => !q || c.name.toLowerCase().includes(q) || c.dept.toLowerCase().includes(q) || c.position.toLowerCase().includes(q));
  $('#adminCandidatesTable').innerHTML = filtered.map((c) => `<tr><td class="td-primary" data-label="Candidate"><div style="display:flex;align-items:center;gap:0.5rem"><img src="${candPhotoUrl(c, 64)}" alt="" style="width:32px;height:32px;border-radius:50%;object-fit:cover"><span class="font-medium">${esc(c.name)}</span></div></td><td data-label="Position">${esc(c.position)}</td><td data-label="Department">${esc(c.dept)}</td><td class="text-sm" data-label="Year">${esc(c.year)}</td><td data-label="Status"><span class="badge badge-success">Approved</span></td><td data-label="Actions"><div class="table-actions"><button onclick="editCandidate(${Number(c.id)})" title="Edit"><i data-lucide="edit" style="width:14px;height:14px"></i></button><button class="danger-btn" onclick="openDeleteCandidateModal(${Number(c.id)})" title="Delete"><i data-lucide="trash-2" style="width:14px;height:14px"></i></button></div></td></tr>`).join('');
  setTimeout(() => lucide.createIcons(), 50);
}
function openCandidateModal(editId) {
  candPendingPhoto = null;
  const sel = $('#candElection');
  sel.innerHTML = '<option value="">Select</option>' + elections.map((e) => `<option value="${Number(e.id)}">${esc(e.title)}</option>`).join('');
  sel.onchange = () => { const eid = parseInt(sel.value, 10); const el = elections.find((e) => e.id === eid); $('#candPosition').innerHTML = '<option value="">Select</option>' + (el ? el.posList.map((p) => `<option>${esc(p)}</option>`).join('') : ''); };
  if (editId) { const c = candidates.find((x) => x.id === editId); if (!c) return; $('#candidateModalTitle').textContent = 'Edit Candidate'; $('#candidateModalSub').textContent = 'Update candidate details.'; $('#candEditId').value = editId; $('#candName').value = c.name; $('#candDept').value = c.dept; $('#candYear').value = c.year; $('#candDesc').value = c.desc; $('#candPhotoPreview').src = candPhotoUrl(c, 96); sel.value = c.electionId; sel.onchange(); $('#candPosition').value = c.position; }
  else { $('#candidateModalTitle').textContent = 'Add Candidate'; $('#candidateModalSub').textContent = 'Fill in the candidate details below.'; $('#candEditId').value = ''; $('#candName').value = ''; $('#candDept').value = ''; $('#candYear').value = ''; $('#candDesc').value = ''; $('#candPhotoPreview').src = initialsAvatar('New Candidate', '#0B1F3A'); $('#candPosition').innerHTML = '<option value="">Select election first</option>'; }
  openModal('modalCandidate');
}
function handleCandidatePhotoUpload(ev) {
  const file = ev.target.files && ev.target.files[0]; if (!file) return;
  if (!file.type.startsWith('image/')) { showToast('Please choose an image file.', 'error'); return; }
  const reader = new FileReader();
  reader.onload = (e) => { candPendingPhoto = e.target.result; $('#candPhotoPreview').src = candPendingPhoto; };
  reader.readAsDataURL(file);
}
function editCandidate(id) { openCandidateModal(id); }
function saveCandidate(ev) {
  ev.preventDefault(); const editId = $('#candEditId').value;
  const data = { name: $('#candName').value.trim(), dept: $('#candDept').value, year: $('#candYear').value, position: $('#candPosition').value, electionId: parseInt($('#candElection').value, 10), desc: $('#candDesc').value.trim() };
  if (!data.name || !data.dept || !data.year || !data.position || !data.electionId) { showToast('Fill all required fields.', 'error'); return; }
  if (editId) { const c = candidates.find((x) => x.id === parseInt(editId, 10)); if (c) { Object.assign(c, data); if (candPendingPhoto) c.photoData = candPendingPhoto; } showToast('Candidate updated.', 'success'); }
  else { data.id = nextCandId++; data.photo = 'cand' + data.id; if (candPendingPhoto) data.photoData = candPendingPhoto; candidates.push(data); showToast('Candidate added.', 'success'); }
  closeModal('modalCandidate'); renderAdminCandidatesTable();
}
function openDeleteCandidateModal(id) { $('#deleteCandId').value = id; openModal('modalDelete'); }
function confirmDeleteCandidate() { const id = parseInt($('#deleteCandId').value, 10); const c = candidates.find((x) => x.id === id); candidates = candidates.filter((x) => x.id !== id); closeModal('modalDelete'); showToast(`Candidate ${c ? c.name : ''} deleted.`, 'success'); renderAdminCandidatesTable(); }
function renderAdminStudentsTable() {
  const q = ($('#studentSearch') ? $('#studentSearch').value : '').toLowerCase();
  const fDept = $('#filterDept') ? $('#filterDept').value : '';
  const fYear = $('#filterYear') ? $('#filterYear').value : '';
  const fVoted = $('#filterVoted') ? $('#filterVoted').value : '';
  const fEligible = $('#filterEligible') ? $('#filterEligible').value : '';
  const filtered = students.filter((s) => {
    if (q && !s.name.toLowerCase().includes(q) && !s.id.toLowerCase().includes(q)) return false;
    if (fDept && s.dept !== fDept) return false;
    if (fYear && s.year !== fYear) return false;
    if (fVoted === 'voted' && !s.voted) return false;
    if (fVoted === 'not-voted' && s.voted) return false;
    if (fEligible === 'yes' && !s.eligible) return false;
    if (fEligible === 'no' && s.eligible) return false;
    return true;
  });
  $('#adminStudentsTable').innerHTML = filtered.map((s) => `<tr><td class="font-medium td-sub">${esc(s.id)}</td><td class="td-primary" data-label="Name">${esc(s.name)}</td><td data-label="Department">${esc(s.dept)}</td><td data-label="Year">${esc(s.year)}</td><td data-label="Eligible">${s.eligible ? '<span class="badge badge-success">Yes</span>' : '<span class="badge badge-danger">No</span>'}</td><td data-label="Voting Status">${s.voted ? '<span class="badge badge-success">Voted</span>' : '<span class="badge badge-neutral">Not Voted</span>'}</td><td data-label="Ballot Secrecy"><span class="text-muted text-sm">Protected</span></td></tr>`).join('');
  setTimeout(() => lucide.createIcons(), 50);
}
function renderAdminResultsTable() {
  const tableBody = $('#adminResultsTable');
  if (!tableBody) return;
  tableBody.innerHTML = '<tr><td colspan="7" class="text-center text-muted" style="padding:1.5rem">Result management connects to live tallies in Phase 6/7.</td></tr>';
}
function publishResultsAction() { showToast('Result publishing is wired to the server in Phase 6.', 'info'); }
function renderAuditLogs() {
  $('#auditLogsTable').innerHTML = auditLogs.map((l) => `<tr><td class="text-sm td-primary" data-label="Timestamp">${esc(l.time)}</td><td class="font-medium" data-label="Administrator">${esc(l.admin)}</td><td data-label="Action">${esc(l.action)}</td><td data-label="Module">${esc(l.module)}</td><td data-label="Status"><span class="badge ${l.status === 'success' ? 'badge-success' : 'badge-danger'}">${esc(l.status.toUpperCase())}</span></td></tr>`).join('');
  setTimeout(() => lucide.createIcons(), 50);
}
function saveAdminProfile(ev) {
  ev.preventDefault(); const name = $('#adminProfileName').value.trim(); if (!name) { showToast('Name is required.', 'error'); return; }
  $('#profileDisplayName').textContent = name; $('#adminTopName').textContent = name; showToast('Profile updated.', 'success');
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
function saveElectionDefaults(ev) { ev.preventDefault(); state.electionDefaults.type = $('#defElType').value; state.electionDefaults.durationDays = parseInt($('#defElDuration').value, 10) || 7; closeModal('modalElectionDefaults'); showToast('Election defaults saved.', 'success'); }
function saveNotificationPrefs(ev) { ev.preventDefault(); state.notifPrefs.email = $('#notifyEmail').checked; state.notifPrefs.inApp = $('#notifyInApp').checked; state.notifPrefs.resultsReady = $('#notifyResults').checked; closeModal('modalNotifications'); showToast('Notification preferences saved.', 'success'); }
function runBackup() { showToast('Database backups are managed securely inside Supabase Dashboard.', 'info'); }

/* ===== MODALS & SHEETS ===== */
function syncBodyLock() { document.body.classList.toggle('modal-open', $$('.modal-overlay.open').length > 0); }
function openModal(id) { const m = $(`#${id}`); if (!m) return; m.classList.add('open'); syncBodyLock(); const sheet = m.querySelector('.modal'); if (sheet) { sheet.style.transform = ''; sheet.style.transition = ''; } }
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
function exportCandidatesExcel() { downloadExcelCsv('digital-vote-candidates.csv', candidates.map((c) => ({ Name: c.name, Department: c.dept, Year: c.year, Election: elections.find((e) => e.id === c.electionId)?.title || c.electionId, Position: c.position, Description: c.desc || '' }))); }
function importCandidatesExcel(ev) {
  const file = ev.target.files && ev.target.files[0]; if (!file) return;
  if (file.size > 2 * 1024 * 1024) { showToast('File too large (max 2 MB).', 'error'); return; }
  const reader = new FileReader();
  reader.onload = (e) => {
    try {
      const wb = XLSX.read(e.target.result, { type: 'array' });
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
      if (!rows.length) { showToast('No data found.', 'error'); return; }
      let imported = 0;
      rows.forEach((row) => {
        const name = row.Name || row.name || row['Full Name'];
        if (!name) return;
        const el = elections.find((x) => x.title.toLowerCase() === String(row.Election || '').toLowerCase()) || elections[0];
        candidates.push({ id: nextCandId++, name: String(name), dept: String(row.Department || 'General'), year: String(row.Year || '3rd Year'), position: String(row.Position || 'Member'), electionId: el ? el.id : 1, desc: String(row.Description || ''), photo: 'imported-' + nextCandId });
        imported++;
      });
      $('#candidateExcelInput').value = ''; renderAdminCandidatesTable(); showToast(`${imported} candidate(s) imported.`, 'success');
    } catch (err) { console.error(err); showToast('Unable to read Excel file.', 'error'); }
  };
  reader.readAsArrayBuffer(file);
}
function exportStudentsExcel() { downloadExcelCsv('digital-vote-students.csv', students.map((s) => ({ 'Student ID': s.id, Name: s.name, Department: s.dept, Year: s.year, Eligible: s.eligible ? 'Yes' : 'No', 'Voting Status': s.voted ? 'Voted' : 'Not Voted' }))); }
function importStudentsExcel() { showToast('Use scripts/import-students.mjs locally to create student Auth accounts safely.', 'info'); }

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

function renderAdminTables() { renderAdminElectionsTable(); renderAdminCandidatesTable(); renderAdminStudentsTable(); renderAuditLogs(); renderAdminResultsTable(); }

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
