/* admin.js - the admin portal with REAL data: Dashboard, Elections, Candidates, Students,
   Voting Monitor, Results, Audit Logs, profile photo and password.
   Loaded after student.js. Replaces the prototype's demo functions of the same names.

   Rules enforced by the DATABASE (this file only asks nicely and shows friendly errors):
   who is admin, status changes, locked ballots, delete rules, audit entries, vote secrecy.
   Nothing here can see who voted for whom: only counts and "who has voted / is voting / was cancelled". */
(function () {
  'use strict';
  var C = window.DV_CONFIG;
  var A = window.Admin = {
    d: null, loaded: false, loading: false, error: null,
    students: null, sel: {}, pendingPhoto: null, editing: null, confirmFn: null, nums: {}, nextNum: 0,
    focus: null, timers: {}
  };

  /* ---------- helpers ---------- */
  function $id(i) { return document.getElementById(i); }
  function icons() { setTimeout(function () { if (window.lucide) lucide.createIcons(); }, 50); }
  function num(uuid) { return A.nums[uuid] || (A.nums[uuid] = ++A.nextNum); }          // small number for onclick handlers
  function el(n) { return A.d && A.d.elections.filter(function (e) { return num(e.id) === n; })[0]; }
  function cand(n) { return A.d && A.d.candidates.filter(function (c) { return num(c.id) === n; })[0]; }
  function elById(id) { return A.d && A.d.elections.filter(function (e) { return e.id === id; })[0]; }
  function stat(id) { return (A.d.stats || []).filter(function (s) { return s.election_id === id; })[0] || {}; }
  function ordinal(n) { return n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : n + 'th'; }
  function setText(id, v) { var x = $id(id); if (x) x.textContent = v; }
  function fmt(iso) { return formatDateTime(iso); }
  function cardMsg(icon, title, text, retry) { return Public.stateCard(icon, title, text, retry); }
  function busy(btn, on, text) { setBusy(btn, on, text); }
  function badge(e) {
    var over = e.status === 'active' && Date.now() > new Date(e.end_at).getTime();
    if (e.status === 'published') return '<span class="badge badge-purple">Published</span>';
    if (over) return '<span class="badge badge-warning">Time over - close it</span>';
    return getStatusBadge(e.status);
  }
  function fail(err) { showToast(friendlyError(err), 'error'); }
  function userError(msg) { var e = new Error(msg); e.userMessage = msg; return e; }   // message meant for the person
  function toLocalInput(iso) {            // ISO -> value for <input type="datetime-local">
    var d = new Date(iso); if (isNaN(d)) return '';
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function download(name, text, type) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: type || 'text/csv' })); a.download = name; a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }
  function csvCell(v) { v = String(v === null || v === undefined ? '' : v); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; }
  function departments() {
    var set = {}; (C.DEPARTMENTS || []).forEach(function (d) { set[d] = 1; });
    (A.students || []).forEach(function (s) { if (s.department) set[s.department] = 1; });
    return Object.keys(set).sort();
  }
  function years() {
    var set = {}; (C.YEARS || [1, 2, 3]).forEach(function (y) { set[y] = 1; });
    (A.students || []).forEach(function (s) { set[s.year] = 1; });
    return Object.keys(set).map(Number).sort();
  }
  function options(list, first, fmtFn) {
    return (first ? '<option value="">' + esc(first) + '</option>' : '') + list.map(function (v) {
      return '<option value="' + esc(v) + '">' + esc(fmtFn ? fmtFn(v) : v) + '</option>'; }).join('');
  }
  function electionOptions(list, selected) {
    return list.map(function (e) { return '<option value="' + esc(e.id) + '"' + (e.id === selected ? ' selected' : '') + '>' + esc(e.title) + '</option>'; }).join('');
  }
  function pickFocus() {            // the election the dashboard talks about
    var list = A.d.elections, now = Date.now();
    var act = list.filter(function (e) { return e.status === 'active'; });
    if (act.length) return act[0];
    var started = list.filter(function (e) { return e.status !== 'upcoming'; });
    return started.length ? started[0] : null;
  }

  /* ---------- loading ---------- */
  A.load = function (force) {
    if (!state.isAdmin) return Promise.resolve();
    if (A.loading) return A.promise;
    if (A.loaded && !force) return Promise.resolve();
    if (A.error && !force) return Promise.resolve();          // failed before: wait for the person to press "Try again"
    A.loading = true;
    A.promise = (async function () {
      try { A.d = await Api.adminLoadCore(); A.error = null; A.loaded = true; A.focus = pickFocus(); }
      catch (err) { A.error = friendlyError(err); }
      finally { A.loading = false; }
      A.renderPanel(state.adminPage);
    })();
    return A.promise;
  };
  A.reset = function () {
    stopMonitor();
    A.d = null; A.loaded = false; A.loading = false; A.error = null; A.students = null; A.studentsError = null; A.eligible = null; A.voteState = {};
    A.profMap = null; A.cacheFor = null; A.sel = {}; A.resultRows = null; A.focus = null; A.pendingPhoto = null; A.editing = null; A.editingCand = null;
    var se = $id('studentElection'); if (se) { se.dataset.ready = ''; se.innerHTML = ''; }
  };
  A.retry = function () { A.error = null; A.loaded = false; A.load(true); renderAdminPanelNow(); };
  function renderAdminPanelNow() { if (state.isAdmin) A.renderPanel(state.adminPage); }
  // true when the data is ready; otherwise starts ONE load (never a loop) and says false
  function ensure() { if (A.loaded) return true; if (!A.loading && !A.error) A.load(false); return false; }
  function gate(box) {
    if (!state.isAdmin) return false;
    if (A.loaded) return true;
    box.innerHTML = A.error ? '<tr><td colspan="9">' + cardMsg('wifi-off', 'Could not load data', A.error, 'Admin.retry()') + '</td></tr>'
                            : '<tr><td colspan="9" class="text-muted" style="padding:1.5rem;text-align:center">Loading...</td></tr>';
    ensure(); return false;
  }

  /* ---------- panel router ---------- */
  A.renderPanel = function (page) {
    if (!state.isAdmin) return;
    stopMonitor();
    if (page === 'dashboard') renderDash();
    else if (page === 'elections') renderAdminElectionsTable();
    else if (page === 'candidates') renderAdminCandidatesTable();
    else if (page === 'students') renderAdminStudentsTable();
    else if (page === 'monitor') renderMonitor();
    else if (page === 'results-admin') renderAdminResultsTable();
    else if (page === 'audit') renderAuditLogs();
    else if (page === 'admin-profile') renderAdminProfile();
  };
  var baseNav = window.navigateAdmin;
  window.navigateAdmin = function (page) {
    baseNav(page);
    A.renderPanel(page);
    if (page !== 'admin-profile' && page !== 'settings') A.load(false);
  };
  window.initAdminCharts = function () { };         // the old demo charts are replaced by renderDash()
  window.renderAdminTables = function () { A.renderPanel(state.adminPage); };
  window.updateCandidateCounts = (function (prev) { return function () { if (!state.isAdmin) prev(); }; })(window.updateCandidateCounts);

  var basePublicNav = window.navigateTo;
  window.navigateTo = function (page) {
    var r = basePublicNav(page);
    if (page === 'admin' && state.isAdmin) { renderAdminIdentity(); A.load(true); }
    else stopMonitor();
    return r;
  };

  function renderAdminIdentity() {
    var u = AppAuth.user; if (!u) return;
    setText('adminTopName', u.fullName);
    var t = $id('adminTopProfileImg'); if (t) t.src = photoSrc(u.avatarUrl, u.fullName);
  }

  /* ================= DASHBOARD ================= */
  async function renderDash() {
    if (!ensure()) { if (A.error) showToast(A.error, 'error'); return; }
    var s = A.d.summary || {}, f = A.focus;
    setText('adminTotalStudents', Number(s.total_students || 0).toLocaleString());
    setText('adminTotalCands', Number(s.candidates || 0).toLocaleString());
    setText('adminActiveElections', Number(s.elections_active || 0).toLocaleString());
    setText('adminEligible', '\u2013'); setText('adminVotesCast', '\u2013'); setText('adminTurnout', '\u2013');
    setText('adminChartLineTitle', f ? 'Voting Activity \u2013 ' + f.title : 'Voting Activity');
    setText('adminChartBarTitle', f ? 'Turnout by Department \u2013 ' + f.title : 'Turnout by Department');
    if (!f) { drawCharts([], []); return; }
    try {
      var r = await Promise.all([Api.adminMonitor(f.id), Api.adminActivity(f.id), Api.adminDeptTurnout(f.id)]);
      if (state.adminPage !== 'dashboard') return;
      var m = r[0] || {};
      setText('adminEligible', Number(m.eligible || 0).toLocaleString());
      setText('adminVotesCast', Number(m.voted || 0).toLocaleString());
      setText('adminTurnout', Number(m.turnout_pct || 0) + '%');
      drawCharts(r[1], r[2]);
    } catch (err) { fail(err); }
  }
  function drawCharts(activity, depts) {
    if (!window.Chart) return;
    var tc = '#64748B', gc = 'rgba(148,163,184,0.2)', l = $id('adminChartLine'), b = $id('adminChartBar');
    if (l) {
      if (state.charts.line) state.charts.line.destroy();
      state.charts.line = new Chart(l, { type: 'line', data: { labels: activity.map(function (a) { return new Date(a.bucket).toLocaleTimeString('en-US', { hour: 'numeric' }); }),
        datasets: [{ label: 'Votes', data: activity.map(function (a) { return Number(a.votes); }), borderColor: '#0B6B49', backgroundColor: 'rgba(15,122,85,0.08)', fill: true, tension: 0.4, pointRadius: 4, borderWidth: 2 }] },
        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { ticks: { color: tc }, grid: { display: false } }, y: { ticks: { color: tc, precision: 0 }, grid: { color: gc }, beginAtZero: true } } } });
    }
    if (b) {
      if (state.charts.bar) state.charts.bar.destroy();
      state.charts.bar = new Chart(b, { type: 'bar', data: { labels: depts.map(function (d) { return d.department; }),
        datasets: [{ label: 'Turnout %', data: depts.map(function (d) { return Number(d.eligible) ? Math.round(1000 * Number(d.voted) / Number(d.eligible)) / 10 : 0; }), backgroundColor: 'rgba(15,122,85,0.7)', borderRadius: 6, borderSkipped: false }] },
        options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { ticks: { color: tc }, grid: { display: false } }, y: { ticks: { color: tc, callback: function (v) { return v + '%'; } }, grid: { color: gc }, max: 100, beginAtZero: true } } } });
    }
  }

  /* ================= ELECTIONS ================= */
  window.renderAdminElectionsTable = function () {
    var box = $id('adminElectionsTable'); if (!box || !gate(box)) return;
    var q = ($id('electionSearch') ? $id('electionSearch').value : '').toLowerCase();
    var rows = A.d.elections.filter(function (e) { return !q || e.title.toLowerCase().indexOf(q) !== -1; });
    if (!rows.length) { box.innerHTML = '<tr><td colspan="7" class="text-muted" style="padding:1.5rem;text-align:center">No elections yet. Press "Create Election".</td></tr>'; return; }
    box.innerHTML = rows.map(function (e) {
      var n = num(e.id), s = stat(e.id), cands = A.d.candidates.filter(function (c) { return c.election_id === e.id; }).length, b = '';
      function btn(title, icon, call, danger) { return '<button' + (danger ? ' class="danger-btn"' : '') + ' onclick="' + call + '" title="' + title + '"><i data-lucide="' + icon + '" style="width:14px;height:14px"></i></button>'; }
      if (e.status === 'upcoming') b = btn('Edit', 'edit', 'Admin.openElection(' + n + ')') + btn('Activate (open voting)', 'play', 'Admin.askActivate(' + n + ')') + btn('Delete', 'trash-2', 'Admin.askDelete(' + n + ')', true);
      else if (e.status === 'active') b = btn('Voting monitor', 'eye', 'Admin.goMonitor(' + n + ')') + btn('Edit title / end time', 'edit', 'Admin.openElection(' + n + ')') + btn('Close voting', 'square', 'Admin.askClose(' + n + ')');
      else if (e.status === 'closed') b = btn('See results', 'eye', 'Admin.goResults(' + n + ')') + btn('Publish results', 'globe', 'Admin.askPublish(' + n + ')');
      else b = btn('See results', 'eye', 'Admin.goResults(' + n + ')');
      return '<tr><td class="font-medium td-primary" data-label="Election">' + esc(e.title) + '</td><td data-label="Status">' + badge(e) + '</td><td class="text-sm" data-label="Start">' + esc(fmt(e.start_at)) +
        '</td><td class="text-sm" data-label="End">' + esc(fmt(e.end_at)) + '</td><td data-label="Candidates">' + cands + '</td><td data-label="Votes">' + Number(s.voted_count || 0).toLocaleString() +
        '</td><td data-label="Actions"><div class="table-actions">' + b + '</div></td></tr>';
    }).join('');
    icons();
  };

  // ----- create / edit modal -----
  function posBox() { return $id('elPositionsBox'); }
  function addPosCheckbox(title, checked) {
    var box = posBox(), exists = false;
    box.querySelectorAll('.el-pos-cb').forEach(function (cb) { if (cb.value.toLowerCase() === title.toLowerCase()) { exists = true; if (checked) cb.checked = true; } });
    if (exists) return;
    var lab = document.createElement('label'); lab.className = 'form-check';
    var cb = document.createElement('input'); cb.type = 'checkbox'; cb.className = 'el-pos-cb'; cb.value = title; cb.checked = !!checked;
    lab.appendChild(cb); lab.appendChild(document.createTextNode(' ' + title));      // text node: never HTML
    box.appendChild(lab);
  }
  window.addCustomPosition = function () {
    var inp = $id('elCustomPos'), v = inp.value.trim();
    if (!v) return;
    if (v.length > 60) { showToast('Position name is too long (maximum 60 characters).', 'error'); return; }
    addPosCheckbox(v, true); inp.value = '';
  };
  window.openCreateElectionModal = function () { A.editing = null; fillElectionModal(null); };
  A.openElection = function (n) { var e = el(n); if (e) { A.editing = e; fillElectionModal(e); } };
  function fillElectionModal(e) {
    $id('electionModalTitle').textContent = e ? 'Edit Election' : 'Create Election';
    $id('electionModalSave').lastChild.textContent = e ? ' Save Changes' : ' Create Election';
    $id('elName').value = e ? e.title : ''; $id('elDesc').value = e ? (e.description || '') : '';
    $id('elStart').value = e ? toLocalInput(e.start_at) : ''; $id('elEnd').value = e ? toLocalInput(e.end_at) : '';
    var locked = !!e && e.status !== 'upcoming';                   // an active election: only title, description, end time
    $id('elStart').disabled = locked;
    posBox().querySelectorAll('.el-pos-cb').forEach(function (cb) { cb.checked = false; cb.disabled = locked; });
    posBox().querySelectorAll('label').forEach(function (l) { if (!l.querySelector('.el-pos-cb')) return; });
    if (e) A.d.positions.filter(function (p) { return p.election_id === e.id; }).forEach(function (p) { addPosCheckbox(p.title, true); });
    $id('elCustomPos').disabled = locked;
    openModal('modalCreateElection');
  }

  window.saveElection = async function (ev) {
    ev.preventDefault();
    var btn = $id('electionModalSave'), e = A.editing;
    var title = $id('elName').value.trim(), desc = $id('elDesc').value.trim();
    var sv = $id('elStart').value, ev2 = $id('elEnd').value;
    var titles = Array.prototype.filter.call(posBox().querySelectorAll('.el-pos-cb'), function (cb) { return cb.checked; }).map(function (cb) { return cb.value; });
    if (title.length < 3 || title.length > 120) { showToast('Election name must be 3 to 120 characters.', 'error'); return; }
    if (desc.length > 500) { showToast('Description is too long (maximum 500 characters).', 'error'); return; }
    if (!sv || !ev2) { showToast('Please choose the start and end time.', 'error'); return; }
    var start = new Date(sv), end = new Date(ev2);
    if (end <= start) { showToast('The end time must be after the start time.', 'error'); return; }
    if (!titles.length) { showToast('Select at least one position.', 'error'); return; }
    busy(btn, true, 'Saving...');
    try {
      if (!e) {
        var id = await Api.adminCreateElection({ title: title, description: desc || null, start_at: start.toISOString(), end_at: end.toISOString(), created_by: AppAuth.user.id });
        try { await Api.adminInsertPositions(titles.map(function (t, i) { return { election_id: id, title: t, sort_order: i + 1 }; })); }
        catch (err) { await Api.adminDeleteElection(id).catch(function () { }); throw err; }      // no half-made election
        showToast('Election "' + title + '" created.', 'success');
      } else {
        await Api.adminUpdateElection(e.id, { title: title, description: desc || null, start_at: start.toISOString(), end_at: end.toISOString() });
        if (e.status === 'upcoming') await syncPositions(e, titles);
        showToast('Election updated.', 'success');
      }
      closeModal('modalCreateElection'); await A.load(true);
    } catch (err) { fail(err); }
    finally { busy(btn, false); }
  };

  async function syncPositions(e, titles) {
    var cur = A.d.positions.filter(function (p) { return p.election_id === e.id; });
    var keep = {}; titles.forEach(function (t, i) { keep[t.toLowerCase()] = i + 1; });
    for (var i = 0; i < cur.length; i++) {                                  // removed positions
      if (!keep[cur[i].title.toLowerCase()]) {
        if (A.d.candidates.some(function (c) { return c.position_id === cur[i].id; })) throw userError('Remove the candidates of "' + cur[i].title + '" first.');
        await Api.adminDeletePosition(cur[i].id);
      }
    }
    var have = {}; cur.forEach(function (p) { have[p.title.toLowerCase()] = p; });
    var add = [];
    for (var j = 0; j < titles.length; j++) {
      var p = have[titles[j].toLowerCase()];
      if (!p) add.push({ election_id: e.id, title: titles[j], sort_order: j + 1 });
      else if (p.sort_order !== j + 1) await Api.adminUpdatePosition(p.id, { sort_order: j + 1 });
    }
    await Api.adminInsertPositions(add);
  }

  // ----- confirm dialog used by activate / close / publish -----
  function ask(title, text, okLabel, danger, fn) {
    setText('confirmActionTitle', title); setText('confirmActionText', text);
    var ok = $id('confirmActionOk'); ok.textContent = okLabel; ok.className = 'btn ' + (danger ? 'btn-danger' : 'btn-primary'); ok.disabled = false;
    A.confirmFn = fn; openModal('modalConfirmAction');
  }
  window.runConfirmAction = async function () {
    var ok = $id('confirmActionOk'), fn = A.confirmFn; if (!fn || ok.disabled) return;
    ok.disabled = true; $id('confirmActionCancel').disabled = true;
    try { await fn(); closeModal('modalConfirmAction'); }
    catch (err) { closeModal('modalConfirmAction'); fail(err); }
    finally { ok.disabled = false; $id('confirmActionCancel').disabled = false; A.confirmFn = null; }
  };
  A.askActivate = function (n) {
    var e = el(n); if (!e) return;
    ask('Open voting for "' + e.title + '"?', 'Voting opens right away inside the scheduled time. Positions and candidates will be locked and can no longer be changed.', 'Activate', false,
      async function () { await Api.adminElectionAction('activate_election', e.id); showToast('Election is now active.', 'success'); await A.load(true); });
  };
  A.askClose = function (n) {
    var e = el(n); if (!e) return;
    ask('Close voting for "' + e.title + '"?', 'No more votes will be accepted. Students who are in the middle of voting will not be able to submit.', 'Close voting', true,
      async function () { await Api.adminElectionAction('close_election', e.id); showToast('Voting closed.', 'success'); await A.load(true); });
  };
  A.askPublish = function (n) {
    var e = el(n); if (!e) return;
    ask('Publish results of "' + e.title + '"?', 'The final results become visible to everyone. This cannot be undone.', 'Publish', false,
      async function () { await Api.adminElectionAction('publish_results', e.id); showToast('Results published.', 'success'); await A.load(true); });
  };
  A.askDelete = function (n) {
    var e = el(n); if (!e) return;
    $id('deleteElectionId').value = String(n); $id('deleteElectionTitle').textContent = 'Delete "' + e.title + '"?'; openModal('modalDeleteElection');
  };
  window.confirmDeleteElection = async function () {
    var e = el(parseInt($id('deleteElectionId').value, 10)); if (!e) return;
    var btn = $id('modalDeleteElection').querySelector('.btn-danger'); busy(btn, true, 'Deleting...');
    try { await Api.adminDeleteElection(e.id); closeModal('modalDeleteElection'); showToast('Election deleted.', 'success'); await A.load(true); }
    catch (err) { closeModal('modalDeleteElection'); fail(err); }
    finally { busy(btn, false); }
  };
  A.goMonitor = function (n) { var e = el(n); if (e) A.sel.monitor = e.id; navigateAdmin('monitor'); };
  A.goResults = function (n) { var e = el(n); if (e) A.sel.results = e.id; navigateAdmin('results-admin'); };

  /* ================= CANDIDATES ================= */
  window.renderAdminCandidatesTable = function () {
    var box = $id('adminCandidatesTable'); if (!box || !gate(box)) return;
    var q = ($id('candidateSearch') ? $id('candidateSearch').value : '').toLowerCase();
    var posT = {}; A.d.positions.forEach(function (p) { posT[p.id] = p.title; });
    var rows = A.d.candidates.filter(function (c) {
      var e = elById(c.election_id);
      return !q || [c.full_name, c.department_or_class, posT[c.position_id], e && e.title].join(' ').toLowerCase().indexOf(q) !== -1;
    });
    if (!rows.length) { box.innerHTML = '<tr><td colspan="6" class="text-muted" style="padding:1.5rem;text-align:center">No candidates yet.</td></tr>'; return; }
    box.innerHTML = rows.map(function (c) {
      var e = elById(c.election_id), n = num(c.id), locked = !e || e.status !== 'upcoming';
      var dis = locked ? ' disabled title="Locked: voting has started" style="opacity:.4;cursor:not-allowed"' : '';
      return '<tr><td class="td-primary" data-label="Candidate"><div style="display:flex;align-items:center;gap:0.5rem"><img src="' + esc(photoSrc(c.photo_url, c.full_name)) +
        '" alt="" style="width:32px;height:32px;border-radius:50%;object-fit:cover"><span class="font-medium">' + esc(c.full_name) + '</span></div></td>' +
        '<td data-label="Position">' + esc(posT[c.position_id] || '') + '</td><td data-label="Department">' + esc(c.department_or_class || '') + '</td>' +
        '<td class="text-sm" data-label="Election">' + esc(e ? e.title : '') + '</td>' +
        '<td data-label="Status">' + (e ? badge(e) : '') + '</td>' +
        '<td data-label="Actions"><div class="table-actions"><button onclick="Admin.editCandidate(' + n + ')" title="Edit"' + dis + '><i data-lucide="edit" style="width:14px;height:14px"></i></button>' +
        '<button class="danger-btn" onclick="Admin.askDeleteCandidate(' + n + ')" title="Delete"' + dis + '><i data-lucide="trash-2" style="width:14px;height:14px"></i></button></div></td></tr>';
    }).join('');
    icons();
  };

  function splitDept(v) {
    var m = String(v || '').match(/^(.*) \u2022 (\d)(?:st|nd|rd|th) Year$/);
    return m ? { dept: m[1], year: m[2] } : { dept: String(v || ''), year: '' };
  }
  function fillPositionSelect(electionId, selected) {
    var ps = A.d.positions.filter(function (p) { return p.election_id === electionId; });
    var sel = $id('candPosition');
    sel.innerHTML = '<option value="">Select</option>' + ps.map(function (p) { return '<option value="' + esc(p.id) + '"' + (p.id === selected ? ' selected' : '') + '>' + esc(p.title) + '</option>'; }).join('');
  }
  window.openCandidateModal = function (editId) {
    if (!A.loaded) { ensure(); showToast(A.error || 'Loading... please try again in a moment.', 'info'); return; }
    var c = editId ? cand(editId) : null;
    A.pendingPhoto = null; A.editingCand = c || null;
    var open = A.d.elections.filter(function (e) { return e.status === 'upcoming'; });
    if (!c && !open.length) { showToast('Create an election first. Candidates can only be added before voting starts.', 'info'); return; }
    var sel = $id('candElection');
    sel.innerHTML = '<option value="">Select</option>' + electionOptions(c ? A.d.elections.filter(function (e) { return e.id === c.election_id; }) : open, c && c.election_id);
    sel.onchange = function () { fillPositionSelect(sel.value, null); };
    $id('deptList').innerHTML = departments().map(function (d) { return '<option value="' + esc(d) + '"></option>'; }).join('');
    $id('candYear').innerHTML = options(years(), 'Select', function (y) { return ordinal(y) + ' Year'; });
    if (c) {
      var p = splitDept(c.department_or_class);
      $id('candidateModalTitle').textContent = 'Edit Candidate'; $id('candidateModalSub').textContent = 'Update candidate details.';
      $id('candName').value = c.full_name; $id('candDept').value = p.dept; $id('candYear').value = p.year; $id('candDesc').value = c.description || '';
      $id('candPhotoPreview').src = photoSrc(c.photo_url, c.full_name); sel.value = c.election_id; fillPositionSelect(c.election_id, c.position_id);
    } else {
      $id('candidateModalTitle').textContent = 'Add Candidate'; $id('candidateModalSub').textContent = 'Fill in the candidate details below.';
      $id('candName').value = ''; $id('candDept').value = ''; $id('candYear').value = ''; $id('candDesc').value = '';
      $id('candPhotoPreview').src = avatarUri('?'); $id('candPosition').innerHTML = '<option value="">Select election first</option>';
    }
    openModal('modalCandidate');
  };
  A.editCandidate = function (n) { openCandidateModal(n); };
  window.editCandidate = A.editCandidate;

  window.handleCandidatePhotoUpload = async function (ev) {
    var input = ev.target, f = input.files && input.files[0]; if (!f) return;
    if (!/^image\/(jpeg|png|webp)$/.test(f.type)) { showToast('Please choose a JPG, PNG or WebP photo.', 'error'); input.value = ''; return; }
    if (f.size > 5 * 1024 * 1024) { showToast('That photo is too large (maximum 5 MB).', 'error'); input.value = ''; return; }
    try { A.pendingPhoto = await Student.toSquareJpeg(f, 400); $id('candPhotoPreview').src = URL.createObjectURL(A.pendingPhoto); }
    catch (err) { fail(err); }
    input.value = '';
  };

  window.saveCandidate = async function (ev) {
    ev.preventDefault();
    var btn = ev.target.querySelector('button[type="submit"]'), c = A.editingCand;
    var name = $id('candName').value.trim(), dept = $id('candDept').value.trim(), yr = $id('candYear').value;
    var eid = $id('candElection').value, pid = $id('candPosition').value, desc = $id('candDesc').value.trim();
    if (name.length < 2 || name.length > 100) { showToast('Name must be 2 to 100 characters.', 'error'); return; }
    if (!dept || dept.length > 80) { showToast('Please enter the department (maximum 80 characters).', 'error'); return; }
    if (!yr || !eid || !pid) { showToast('Please fill all required fields.', 'error'); return; }
    if (desc.length > 1000) { showToast('The description is too long (maximum 1000 characters).', 'error'); return; }
    busy(btn, true, 'Saving...');
    var newUrl = null;
    try {
      var row = { election_id: eid, position_id: pid, full_name: name, department_or_class: dept + ' \u2022 ' + ordinal(Number(yr)) + ' Year', description: desc || null };
      if (A.pendingPhoto) { newUrl = await Api.uploadCandidatePhoto(A.pendingPhoto); row.photo_url = newUrl; }
      if (c) { await Api.adminUpdateCandidate(c.id, row); if (newUrl && c.photo_url) Api.removeCandidatePhoto(c.photo_url).catch(function () { }); showToast('Candidate updated.', 'success'); }
      else { await Api.adminInsertCandidates([row]); showToast('Candidate added.', 'success'); }
      closeModal('modalCandidate'); A.pendingPhoto = null; await A.load(true);
    } catch (err) { if (newUrl) Api.removeCandidatePhoto(newUrl).catch(function () { }); fail(err); }
    finally { busy(btn, false); }
  };

  A.askDeleteCandidate = function (n) { $id('deleteCandId').value = String(n); openModal('modalDelete'); };
  window.openDeleteCandidateModal = A.askDeleteCandidate;
  window.confirmDeleteCandidate = async function () {
    var c = cand(parseInt($id('deleteCandId').value, 10)); if (!c) return;
    var btn = $id('modalDelete').querySelector('.btn-danger'); busy(btn, true, 'Deleting...');
    try { await Api.adminDeleteCandidate(c.id); if (c.photo_url) Api.removeCandidatePhoto(c.photo_url).catch(function () { }); closeModal('modalDelete'); showToast('Candidate deleted.', 'success'); await A.load(true); }
    catch (err) { closeModal('modalDelete'); fail(err); }
    finally { busy(btn, false); }
  };

  // ----- Excel import: ALL rows are checked first; if anything is wrong nothing is imported -----
  function readSheet(file, maxRows) {
    return new Promise(function (resolve, reject) {
      if (!file) return reject(new Error('no_file'));
      if (file.size > 2 * 1024 * 1024) return reject(userError('That file is too large (maximum 2 MB).'));
      var rd = new FileReader();
      rd.onload = function (e) {
        try {
          var wb = XLSX.read(e.target.result, { type: 'array' });
          var rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
          if (!rows.length) return reject(userError('The file has no rows.'));
          if (rows.length > maxRows) return reject(userError('Too many rows (maximum ' + maxRows + ').'));
          resolve(rows);
        } catch (x) { reject(userError('That file could not be read. Please use .xlsx or .csv.')); }
      };
      rd.onerror = function () { reject(userError('That file could not be read.')); };
      rd.readAsArrayBuffer(file);
    });
  }
  function pick(r, names) { for (var i = 0; i < names.length; i++) { for (var k in r) { if (String(k).trim().toLowerCase() === names[i]) return String(r[k]).trim(); } } return ''; }

  window.importCandidatesExcel = async function (ev) {
    var input = ev.target, f = input.files && input.files[0]; input.value = '';
    try {
      if (!A.loaded) throw userError('Still loading, please try again in a moment.');
      var rows = await readSheet(f, 200), errors = [], out = [], seen = {};
      rows.forEach(function (r, i) {
        var line = i + 2, name = pick(r, ['full_name', 'name']), dept = pick(r, ['department', 'dept']), yr = parseInt(pick(r, ['year']), 10);
        var etitle = pick(r, ['election']), ptitle = pick(r, ['position']), desc = pick(r, ['description', 'manifesto']);
        var e = A.d.elections.filter(function (x) { return x.title.toLowerCase() === etitle.toLowerCase(); })[0];
        var p = e && A.d.positions.filter(function (x) { return x.election_id === e.id && x.title.toLowerCase() === ptitle.toLowerCase(); })[0];
        if (name.length < 2 || name.length > 100) errors.push('Row ' + line + ': name must be 2-100 characters');
        else if (!dept || dept.length > 80) errors.push('Row ' + line + ': department is missing or too long');
        else if (!(years().indexOf(yr) !== -1)) errors.push('Row ' + line + ': year must be one of ' + years().join(', '));
        else if (!e) errors.push('Row ' + line + ': election "' + etitle + '" not found');
        else if (e.status !== 'upcoming') errors.push('Row ' + line + ': election "' + etitle + '" has already started');
        else if (!p) errors.push('Row ' + line + ': position "' + ptitle + '" not found in that election');
        else if (desc.length > 1000) errors.push('Row ' + line + ': description is too long');
        else {
          var key = [e.id, p.id, name.toLowerCase()].join('|');
          if (seen[key] || A.d.candidates.some(function (c) { return c.position_id === p.id && c.full_name.toLowerCase() === name.toLowerCase(); })) errors.push('Row ' + line + ': "' + name + '" is already a candidate for ' + ptitle);
          else { seen[key] = 1; out.push({ election_id: e.id, position_id: p.id, full_name: name, department_or_class: dept + ' \u2022 ' + ordinal(yr) + ' Year', description: desc || null }); }
        }
      });
      if (errors.length) { showToast('Nothing was imported. ' + errors.slice(0, 3).join('; ') + (errors.length > 3 ? ' (+' + (errors.length - 3) + ' more)' : ''), 'error'); return; }
      await Api.adminInsertCandidates(out);
      showToast(out.length + ' candidates imported.', 'success'); await A.load(true);
    } catch (err) { fail(err); }
  };
  window.exportCandidatesExcel = function () {
    if (!A.loaded) return;
    var posT = {}; A.d.positions.forEach(function (p) { posT[p.id] = p.title; });
    var lines = ['election,position,full_name,department,description'].concat(A.d.candidates.map(function (c) {
      var e = elById(c.election_id); return [e && e.title, posT[c.position_id], c.full_name, c.department_or_class, c.description].map(csvCell).join(',');
    }));
    download('candidates.csv', lines.join('\r\n'));
  };

  /* ================= STUDENTS ================= */
  async function loadStudents() {
    if (A.students || A.studentsLoading) return;
    A.studentsLoading = true;
    try { A.students = await Api.adminListStudents(); } catch (err) { A.studentsError = friendlyError(err); }
    finally { A.studentsLoading = false; }
    if (state.adminPage === 'students') renderAdminStudentsTable();
  }
  function studentElectionId() {
    if (!A.sel.students || !elById(A.sel.students)) { var f = A.focus || (A.d.elections[0]); A.sel.students = f ? f.id : null; }
    return A.sel.students;
  }
  window.renderAdminStudentsTable = async function () {
    var box = $id('adminStudentsTable'); if (!box || !gate(box)) return;
    if (!A.students) { box.innerHTML = A.studentsError ? '<tr><td colspan="7" class="text-muted" style="padding:1.5rem;text-align:center">' + esc(A.studentsError) + '</td></tr>' : '<tr><td colspan="7" class="text-muted" style="padding:1.5rem;text-align:center">Loading students...</td></tr>'; loadStudents(); return; }
    // election the Eligible / Voting columns refer to
    var selEl = $id('studentElection');
    if (selEl && !selEl.dataset.ready) {
      selEl.innerHTML = A.d.elections.length ? electionOptions(A.d.elections, studentElectionId()) : '<option value="">No elections yet</option>'; selEl.dataset.ready = '1';
    }
    $id('filterDept').innerHTML = options(departments(), 'All Departments');
    $id('filterYear').innerHTML = options(years(), 'All Years', function (y) { return ordinal(y) + ' Year'; });
    var eid = selEl ? selEl.value : null;
    if (eid && A.cacheFor !== eid) {
      A.cacheFor = eid; A.eligible = null; A.voteState = {};
      try {
        var r = await Promise.all([Api.adminEligibleIds(eid), Api.adminVoterStates(eid), A.profMap ? A.profMap : Api.adminProfileMap()]);
        A.eligible = r[0].length ? new Set(r[0].map(function (x) { return x.student_id; })) : null;        // null = every active student
        A.profMap = r[2]; var byUser = {}; r[2].forEach(function (p) { byUser[p.id] = p.student_id; });
        r[1].forEach(function (v) { if (byUser[v.user_id]) A.voteState[byUser[v.user_id]] = v.state; });
      } catch (err) { A.cacheFor = null; fail(err); }
    }
    var q = ($id('studentSearch').value || '').toLowerCase(), fD = $id('filterDept').dataset.keep || '';
    fD = A.fDept || ''; var fY = A.fYear || '', fV = $id('filterVoted').value, fE = $id('filterEligible').value;
    var rows = A.students.filter(function (s) {
      var elig = s.active && (!A.eligible || A.eligible.has(s.student_id)), st = A.voteState[s.student_id];
      if (q && s.full_name.toLowerCase().indexOf(q) === -1 && s.student_id.toLowerCase().indexOf(q) === -1) return false;
      if (fD && s.department !== fD) return false; if (fY && String(s.year) !== fY) return false;
      if (fV === 'voted' && st !== 'voted') return false; if (fV === 'not-voted' && st === 'voted') return false;
      if (fE === 'yes' && !elig) return false; if (fE === 'no' && elig) return false;
      return true;
    });
    var shown = rows.slice(0, 200);
    box.innerHTML = shown.map(function (s) {
      var elig = s.active && (!A.eligible || A.eligible.has(s.student_id)), st = A.voteState[s.student_id];
      var vb = st === 'voted' ? '<span class="badge badge-success">Voted</span>' : st === 'voting' ? '<span class="badge badge-warning">In progress</span>' : st === 'cancelled' ? '<span class="badge badge-danger">Cancelled</span>' : '<span class="badge badge-neutral">Not Voted</span>';
      var n = num('stu:' + s.student_id);
      return '<tr><td class="font-medium td-sub">' + esc(s.student_id) + '</td><td class="td-primary" data-label="Name">' + esc(s.full_name) + '</td><td data-label="Department">' + esc(s.department) + '</td><td data-label="Year">' + esc(ordinal(s.year)) + '</td>' +
        '<td data-label="Eligible">' + (elig ? '<span class="badge badge-success">Yes</span>' : '<span class="badge badge-danger">No</span>') + '</td><td data-label="Voting Status">' + vb + '</td>' +
        '<td data-label="Account"><div style="display:flex;align-items:center;gap:0.5rem">' + (s.active ? '<span class="badge badge-success">Active</span>' : '<span class="badge badge-danger">Inactive</span>') +
        '<div class="table-actions"><button onclick="Admin.toggleStudent(' + n + ')" title="' + (s.active ? 'Deactivate' : 'Activate') + '"><i data-lucide="' + (s.active ? 'user-x' : 'user-check') + '" style="width:14px;height:14px"></i></button></div></div></td></tr>';
    }).join('') + (rows.length > 200 ? '<tr><td colspan="7" class="text-muted text-sm" style="text-align:center;padding:1rem">Showing 200 of ' + rows.length + '. Use search or filters to narrow down.</td></tr>' : '') +
      (!rows.length ? '<tr><td colspan="7" class="text-muted" style="text-align:center;padding:1.5rem">No students match. ' + (A.students.length ? '' : 'Import your student list first.') + '</td></tr>' : '');
    setText('studentCount', A.students.length.toLocaleString() + ' students');
    renderEligibilityCard(); icons();
  };
  A.pickStudentElection = function () { A.cacheFor = null; A.sel.students = $id('studentElection').value; renderAdminStudentsTable(); };
  A.setFilter = function () { A.fDept = $id('filterDept').value; A.fYear = $id('filterYear').value; renderAdminStudentsTable(); };
  A.toggleStudent = async function (n) {
    var key = Object.keys(A.nums).filter(function (k) { return A.nums[k] === n; })[0]; if (!key) return;
    var s = A.students.filter(function (x) { return 'stu:' + x.student_id === key; })[0]; if (!s) return;
    try { await Api.adminSetStudentActive(s.student_id, !s.active); s.active = !s.active; showToast(s.student_id + (s.active ? ' activated.' : ' deactivated. They can no longer log in.'), 'success'); renderAdminStudentsTable(); }
    catch (err) { fail(err); }
  };
  function renderEligibilityCard() {
    var up = A.d.elections.filter(function (e) { return e.status === 'upcoming'; });
    var sel = $id('eligElection'); if (!sel) return;
    var prev = sel.value;
    sel.innerHTML = up.length ? electionOptions(up, prev) : '<option value="">No upcoming election</option>';
    $id('eligDept').innerHTML = options(departments(), 'Choose department');
    $id('eligYear').innerHTML = options(years(), 'Choose year', function (y) { return ordinal(y) + ' Year'; });
    A.syncEligMode();
  }
  A.syncEligMode = function () {
    var m = $id('eligMode').value;
    $id('eligDept').style.display = (m === 'department' || m === 'department_year') ? '' : 'none';
    $id('eligYear').style.display = (m === 'year' || m === 'department_year') ? '' : 'none';
  };
  A.applyEligibility = async function () {
    var btn = $id('eligApply'), eid = $id('eligElection').value, mode = $id('eligMode').value;
    if (!eid) { showToast('Choose an upcoming election first.', 'error'); return; }
    busy(btn, true, 'Applying...');
    try {
      var n = await Api.adminSetEligibility(eid, mode, $id('eligDept').value, parseInt($id('eligYear').value, 10) || null);
      showToast(n + ' students may now vote in this election.', 'success'); A.cacheFor = null; renderAdminStudentsTable();
    } catch (err) { fail(err); }
    finally { busy(btn, false); }
  };
  // students are created by the safe import page (the secret key never touches the website)
  window.importStudentsExcel = function (ev) { if (ev && ev.target) ev.target.value = ''; window.open('admin-tools.html', '_blank'); showToast('Sign in on the Admin Tools page to import students safely.', 'info'); };
  window.exportStudentsExcel = function () {
    if (!A.students) return;
    var lines = ['student_id,full_name,department,year,active'].concat(A.students.map(function (s) { return [s.student_id, s.full_name, s.department, s.year, s.active ? 'yes' : 'no'].map(csvCell).join(','); }));
    download('students.csv', lines.join('\r\n'));
  };

  /* ================= VOTING MONITOR ================= */
  function stopMonitor() { clearInterval(A.timers.poll); clearInterval(A.timers.tick); A.timers.poll = A.timers.tick = null; }
  async function renderMonitor() {
    if (!ensure()) { setText('monitorTime', A.error || 'Loading...'); return; }
    var sel = $id('monitorElection'), list = A.d.elections.filter(function (e) { return e.status !== 'upcoming'; });
    if (!list.length) { $id('monitorTitle').firstChild.textContent = 'No election has started yet '; $id('monitorLive').style.display = 'none'; sel.innerHTML = ''; $id('monitorVoters').innerHTML = ''; return; }
    if (!A.sel.monitor || !list.some(function (e) { return e.id === A.sel.monitor; })) A.sel.monitor = (A.focus && list.indexOf(A.focus) !== -1 ? A.focus : list[0]).id;
    sel.innerHTML = electionOptions(list, A.sel.monitor);
    await refreshMonitor();
    if (state.adminPage !== 'monitor') return;
    A.timers.poll = setInterval(function () { if (!document.hidden && state.adminPage === 'monitor' && state.isAdmin) refreshMonitor(); else if (!state.isAdmin) stopMonitor(); }, 20000);
    A.timers.tick = setInterval(tickClock, 1000);
  }
  A.pickMonitor = function (id) { A.sel.monitor = id; refreshMonitor(); };
  function tickClock() {
    var e = elById(A.sel.monitor), t = $id('monitorRemaining'); if (!e || !t) return;
    if (e.status !== 'active') { t.textContent = '\u2013'; return; }
    var ms = new Date(e.end_at).getTime() - Date.now();
    if (ms <= 0) { t.textContent = 'Time over'; return; }
    var p = function (n) { return String(n).padStart(2, '0'); }, s = Math.floor(ms / 1000);
    t.textContent = p(Math.floor(s / 3600)) + ':' + p(Math.floor(s % 3600 / 60)) + ':' + p(s % 60);
  }
  async function refreshMonitor() {
    var e = elById(A.sel.monitor); if (!e) return;
    try {
      var r = await Promise.all([Api.adminMonitor(e.id), Api.adminAttention(e.id)]);
      if (state.adminPage !== 'monitor') return;
      var m = r[0] || {}, names = {};
      (await Api.adminNames(r[1].map(function (x) { return x.user_id; }))).forEach(function (p) { names[p.id] = p; });
      var pct = Number(m.turnout_pct || 0);
      $id('monitorTitle').firstChild.textContent = e.title + ' ';
      $id('monitorLive').style.display = e.status === 'active' ? '' : 'none';
      setText('monitorVoted', Number(m.voted || 0).toLocaleString()); setText('monitorEligible', Number(m.eligible || 0).toLocaleString());
      setText('monitorTurnout', pct + '%'); setText('monitorVoting', Number(m.voting || 0).toLocaleString()); setText('monitorCancelled', Number(m.cancelled || 0).toLocaleString());
      $id('monitorBar').style.width = Math.min(100, pct) + '%';
      setText('monitorTime', 'Updated ' + new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' }));
      tickClock();
      $id('monitorVoters').innerHTML = r[1].length ? r[1].map(function (v) {
        var p = names[v.user_id] || {}, n = num('usr:' + v.user_id);
        return '<tr><td class="font-medium">' + esc(p.student_id || '') + '</td><td class="td-primary">' + esc(p.full_name || '') + '</td><td>' +
          (v.state === 'cancelled' ? '<span class="badge badge-danger">Cancelled</span>' : '<span class="badge badge-warning">In progress</span>') + '</td><td class="text-sm">' + esc(v.cancel_reason || '') +
          '</td><td class="text-sm">' + esc(fmt(v.updated_at)) + '</td><td>' + (e.status === 'active' ? '<button class="btn btn-outline btn-sm" onclick="Admin.askReset(' + n + ')">Reset</button>' : '') + '</td></tr>';
      }).join('') : '<tr><td colspan="6" class="text-muted" style="text-align:center;padding:1.25rem">Nobody needs attention right now.</td></tr>';
      icons();
    } catch (err) { setText('monitorTime', 'Could not refresh: ' + friendlyError(err)); }
  }
  A.askReset = function (n) {
    var key = Object.keys(A.nums).filter(function (k) { return A.nums[k] === n; })[0]; if (!key) return;
    A.resetUser = key.slice(4); $id('resetReason').value = ''; openModal('modalResetVoter');
  };
  A.confirmReset = async function () {
    var reason = $id('resetReason').value.trim(), btn = $id('resetOk');
    if (!reason) { showToast('Please type a reason.', 'error'); return; }
    busy(btn, true, 'Resetting...');
    try { await Api.adminResetVoter(A.sel.monitor, A.resetUser, reason); closeModal('modalResetVoter'); showToast('Voter reset. They may vote again.', 'success'); refreshMonitor(); }
    catch (err) { fail(err); }
    finally { busy(btn, false); }
  };

  /* ================= RESULTS ================= */
  window.renderAdminResultsTable = async function () {
    var box = $id('adminResultsTable'); if (!box) return;
    if (!A.loaded) { box.innerHTML = '<tr><td colspan="7" class="text-muted" style="padding:1.5rem;text-align:center">' + esc(A.error || 'Loading...') + '</td></tr>'; ensure(); return; }
    var list = A.d.elections.filter(function (e) { return e.status !== 'upcoming'; }), sel = $id('resultsElection'), btn = $id('publishResultsBtn');
    if (!list.length) { sel.innerHTML = ''; box.innerHTML = '<tr><td colspan="7" class="text-muted" style="padding:1.5rem;text-align:center">No election has started yet.</td></tr>'; btn.disabled = true; return; }
    if (!A.sel.results || !list.some(function (e) { return e.id === A.sel.results; })) A.sel.results = (A.focus && list.indexOf(A.focus) !== -1 ? A.focus : list[0]).id;
    sel.innerHTML = electionOptions(list, A.sel.results);
    var e = elById(A.sel.results);
    btn.disabled = e.status !== 'closed'; btn.style.opacity = btn.disabled ? '0.6' : '1';
    btn.innerHTML = '<i data-lucide="globe" style="width:16px;height:16px"></i> ' + (e.status === 'published' ? 'Results Published' : 'Publish Results');
    setText('resultsHint', e.status === 'active' ? 'Voting is still open: these are live numbers, only visible to admins. Close the election before publishing.' :
      e.status === 'closed' ? 'Voting is closed. Check the numbers, then press "Publish Results".' : 'These results are public.');
    try {
      var r = await Promise.all([Api.adminLiveResults(e.id), Api.adminMonitor(e.id), Api.adminVerifyResults(e.id).catch(function () { return null; })]);
      if (state.adminPage !== 'results-admin') return;
      var bad = showVerify(r[2]);
      if (bad) { btn.disabled = true; btn.style.opacity = '0.6'; }
      drawResultsChart(r[0]);
      A.resultRows = r[0]; var turnout = r[1] ? Number(r[1].turnout_pct) : 0, groups = {}, order = [];
      r[0].forEach(function (x) { if (!groups[x.position_id]) { groups[x.position_id] = { title: x.position_title, rows: [] }; order.push(x.position_id); } groups[x.position_id].rows.push(x); });
      box.innerHTML = order.map(function (pid) {
        var g = groups[pid], rows = g.rows.slice().sort(function (a, b) { return Number(b.vote_count) - Number(a.vote_count); });
        var total = rows.reduce(function (s, x) { return s + Number(x.vote_count); }, 0);
        var place = function (i, cls) { var x = rows[i]; return x ? (cls ? '<span class="badge badge-success">' : '') + esc(x.candidate_name) + ' (' + (total ? Math.round(1000 * Number(x.vote_count) / total) / 10 : 0) + '%)' + (cls ? '</span>' : '') : '\u2014'; };
        return '<tr><td class="font-medium td-primary" data-label="Position">' + esc(g.title) + '</td><td data-label="Total Votes">' + total.toLocaleString() + '</td><td data-label="1st Place">' + place(0, true) +
          '</td><td data-label="2nd Place">' + place(1) + '</td><td data-label="3rd Place">' + place(2) + '</td><td data-label="Turnout">' + turnout + '%</td><td data-label="Status"><span class="badge ' +
          (e.status === 'published' ? 'badge-success' : 'badge-warning') + '">' + (e.status === 'published' ? 'Published' : 'Unpublished') + '</span></td></tr>';
      }).join('') || '<tr><td colspan="7" class="text-muted" style="text-align:center;padding:1.5rem">No positions.</td></tr>';
      icons();
    } catch (err) { fail(err); }
  };
  // integrity check: voters = ballots in every position (and = the published totals once published)
  function showVerify(rows) {
    var box = $id('resultsVerify'); if (!box) return false;
    if (!rows) { box.textContent = 'Integrity check is not available yet (run 12_results.sql in Supabase).'; box.style.color = 'var(--text-muted)'; return false; }
    var bad = rows.filter(function (x) { return !x.ok; });
    if (bad.length) {
      box.textContent = '\u2717 The numbers do not add up for: ' + bad.map(function (x) { return x.position_title; }).join(', ') + '. Do not publish; contact the developer.';
      box.style.color = 'var(--danger)'; return true;
    }
    var first = rows[0] || { voters: 0 };
    box.textContent = '\u2713 Checked: ' + Number(first.voters) + ' voters and ' + Number(first.ballots) + ' ballots match in every position.';
    box.style.color = 'var(--success)'; return false;
  }
  function drawResultsChart(rows) {
    var cv = $id('adminChartResults'); if (!cv || !window.Chart) return;
    if (state.charts.results) state.charts.results.destroy();
    var tick = '#64748B';
    state.charts.results = new Chart(cv, { type: 'bar',
      data: { labels: rows.map(function (x) { return x.position_title + ' \u2013 ' + x.candidate_name; }),
        datasets: [{ label: 'Votes', data: rows.map(function (x) { return Number(x.vote_count); }), backgroundColor: 'rgba(15,122,85,0.75)', borderRadius: 6 }] },
      options: { indexAxis: 'y', responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } },
        scales: { x: { beginAtZero: true, ticks: { color: tick, precision: 0 } }, y: { ticks: { color: tick } } } } });
  }
  A.pickResults = function (id) { A.sel.results = id; renderAdminResultsTable(); };
  window.publishResultsAction = function () {
    var e = elById(A.sel.results); if (!e) return;
    ask('Publish results of "' + e.title + '"?', 'The final results become visible to everyone. This cannot be undone.', 'Publish', false,
      async function () { await Api.adminElectionAction('publish_results', e.id); showToast('Results published.', 'success'); await A.load(true); });
  };
  window.exportResultsCsv = function () {
    var e = elById(A.sel.results); if (!e || !A.resultRows) return;
    download('results.csv', ['election,position,candidate,votes'].concat(A.resultRows.map(function (x) { return [e.title, x.position_title, x.candidate_name, x.vote_count].map(csvCell).join(','); })).join('\r\n'));
  };

  /* ================= AUDIT LOGS ================= */
  var VERB = { insert: 'Created', update: 'Updated', delete: 'Deleted' }, NOUN = { elections: 'election', positions: 'position', candidates: 'candidate', students: 'student' };
  var FIXED = { ballot_submitted: 'A student submitted a ballot', voting_cancelled: 'A student\u2019s voting was cancelled', voter_reset: 'Voter reset by admin', election_activated: 'Election activated',
    election_closed: 'Election closed', results_published: 'Results published', eligibility_set: 'Eligibility changed', students_imported: 'Students imported', login: 'Logged in' };
  function describe(l) {
    var d = l.details || {}, m = String(l.action).match(/^(elections|positions|candidates|students)_(insert|update|delete)$/);
    if (m) return VERB[m[2]] + ' ' + NOUN[m[1]] + (d.name ? ': ' + d.name : '') + (m[1] === 'students' && m[2] === 'update' && d.active === false ? ' (deactivated)' : m[1] === 'students' && m[2] === 'update' && d.active === true ? ' (updated)' : '');
    var t = FIXED[l.action] || String(l.action).replace(/_/g, ' ');
    if (l.action === 'voter_reset' && d.reason) t += ' \u2013 ' + d.reason;
    if (l.action === 'students_imported') t += ' (created ' + (d.created || 0) + ', reset ' + (d.reset || 0) + ')';
    return t;
  }
  window.renderAuditLogs = async function () {
    var box = $id('auditLogsTable'); if (!box || !state.isAdmin) return;
    box.innerHTML = '<tr><td colspan="5" class="text-muted" style="padding:1.5rem;text-align:center">Loading...</td></tr>';
    try {
      var logs = await Api.adminAuditLogs();
      var ids = {}; logs.forEach(function (l) { if (l.actor_id) ids[l.actor_id] = 1; });
      var names = {}; (await Api.adminNames(Object.keys(ids))).forEach(function (p) { names[p.id] = p.full_name; });
      if (state.adminPage !== 'audit') return;
      box.innerHTML = logs.length ? logs.map(function (l) {
        return '<tr><td class="text-sm td-primary" data-label="Timestamp">' + esc(fmt(l.at)) + '</td><td class="font-medium" data-label="Administrator">' + esc(names[l.actor_id] || (l.actor_role || 'System')) + '</td><td data-label="Action">' + esc(describe(l)) +
          '</td><td data-label="Module">' + esc(l.module || '') + '</td><td data-label="Status"><span class="badge ' + (l.status === 'success' ? 'badge-success' : 'badge-danger') + '">' + esc(String(l.status).toUpperCase()) + '</span></td></tr>';
      }).join('') : '<tr><td colspan="5" class="text-muted" style="padding:1.5rem;text-align:center">No entries yet.</td></tr>';
    } catch (err) { box.innerHTML = '<tr><td colspan="5" class="text-muted" style="padding:1.5rem;text-align:center">' + esc(friendlyError(err)) + '</td></tr>'; }
  };

  /* ================= ADMIN PROFILE ================= */
  async function renderAdminProfile() {
    var u = AppAuth.user; if (!u) return;
    renderAdminIdentity();
    setText('profileDisplayName', u.fullName);
    var n = $id('adminProfileName'); if (n) n.value = u.fullName;
    var img = $id('adminProfileImg'); if (img) img.src = photoSrc(u.avatarUrl, u.fullName);
    try { var p = await Api.getMyProfile(); var m = $id('adminProfileEmail'); if (m && p) m.value = p.email || ''; } catch (e) { /* email stays blank */ }
  }
  window.saveAdminProfile = function (ev) { ev.preventDefault(); showToast('Your name and email are managed in the Supabase dashboard. You can change your photo and password here.', 'info'); };
  window.handleAdminProfilePhotoUpload = async function (ev) {
    var input = ev.target, f = input.files && input.files[0]; if (!f) return;
    if (!/^image\/(jpeg|png|webp)$/.test(f.type)) { showToast('Please choose a JPG, PNG or WebP photo.', 'error'); input.value = ''; return; }
    if (f.size > 5 * 1024 * 1024) { showToast('That photo is too large (maximum 5 MB).', 'error'); input.value = ''; return; }
    try {
      var blob = await Student.toSquareJpeg(f, 256), up = await Api.uploadAvatar(blob);
      await Api.setAvatarUrl(up.url); try { await Api.pruneAvatars(up.path); } catch (e) { /* later */ }
      AppAuth.user.avatarUrl = up.url; renderAdminIdentity(); var img = $id('adminProfileImg'); if (img) img.src = photoSrc(up.url, AppAuth.user.fullName);
      showToast('Profile photo updated.', 'success');
    } catch (err) { fail(err); }
    input.value = '';
  };
  window.submitChangePassword = async function (ev) {
    ev.preventDefault();
    var cur = $id('pwCurrent').value, nw = $id('pwNew').value, cf = $id('pwConfirm').value, btn = ev.target.querySelector('button[type="submit"]');
    if (!cur || !nw || !cf) { showToast('Fill in all password fields.', 'error'); return; }
    if (nw.length < 10) { showToast('The new password must be at least 10 characters.', 'error'); return; }
    if (nw !== cf) { showToast('New passwords do not match.', 'error'); return; }
    if (nw === cur) { showToast('Choose a password that is different from the current one.', 'error'); return; }
    busy(btn, true, 'Updating...');
    try {
      await Api.changePassword(nw, cur);
      closeModal('modalChangePassword'); ['pwCurrent', 'pwNew', 'pwConfirm'].forEach(function (i) { $id(i).value = ''; });
      showToast('Password updated.', 'success');
    } catch (err) { fail(err); }
    finally { busy(btn, false); }
  };
  // there is no backup to run from the website: the database is backed up by Supabase
  window.runBackup = function () { showToast('Backups are handled by Supabase (Dashboard \u2192 Database \u2192 Backups).', 'info'); };
})();
