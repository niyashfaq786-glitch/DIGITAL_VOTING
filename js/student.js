/* student.js - the student portal with REAL data: Dashboard, Election Detail, Voting,
   Review, Success, voting history, Profile (+ photo upload).
   Loaded after public.js. Replaces the prototype's demo functions of the same names.

   VOTE SECRECY: the browser keeps the student's selections only while the voting pages are open.
   After submitting they are deleted, and no page ever shows them again. */
(function () {
  'use strict';
  var P = window.Public;
  var S = window.Student = {
    pages: ['dashboard', 'profile', 'election-detail'],
    userId: null, vs: {}, vsTime: {}, roster: null, cache: {},
    loaded: false, loading: false, error: null, busy: false, uploading: false,
    candIds: {}, nextCand: 0
  };

  function $id(i) { return document.getElementById(i); }
  function icons() { setTimeout(function () { if (window.lucide) lucide.createIcons(); }, 50); }
  function me() { return window.AppAuth && AppAuth.user; }
  function firstName() { return String((me() && me().fullName) || '').trim().split(/\s+/)[0] || ''; }
  function byId(id) { return elections.filter(function (e) { return e.id === id; })[0]; }
  function setText(id, v) { var el = $id(id); if (el) el.textContent = v; }
  function ordinal(n) { return n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : n + 'th'; }
  function fmtDate(iso) { return iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : ''; }
  function card(icon, title, text, retry) { return P.stateCard(icon, title, text, retry); }

  /* ---------- loading: elections + MY voting status (who voted, never what) ---------- */
  function syncVoted() {
    var set = new Set();
    elections.forEach(function (e) { if (S.vs[e.uuid] === 'voted') set.add(e.id); });
    state.votedElections = set;
  }
  function applyStatus(rows) {
    S.vs = {}; S.vsTime = {};
    rows.forEach(function (r) { S.vs[r.election_id] = r.state; S.vsTime[r.election_id] = r.updated_at; });
    syncVoted();
  }
  function reset() { S.userId = null; S.vs = {}; S.vsTime = {}; S.roster = null; S.cache = {}; S.loaded = false; S.error = null; }

  S.reset = function () { reset(); S.cache = {}; candidates = []; };

  S.load = function (force) {
    if (!state.isLoggedIn || !me()) return Promise.resolve();
    if (S.userId !== me().id) { reset(); S.userId = me().id; }
    if (S.loading) return S.promise;
    S.loading = true;
    S.promise = (async function () {
      try {
        var r = await Promise.all([
          P.load(!!force), Api.getMyVoteStatus(),
          S.roster ? null : Api.getMyRosterRow(me().studentId)
        ]);
        applyStatus(r[1]);
        if (r[2]) S.roster = r[2];
        S.error = P.loaded ? null : (P.error || 'Could not load elections.');
      } catch (err) { S.error = friendlyError(err); }
      finally { S.loaded = true; S.loading = false; }
      S.render(state.currentPage);
    })();
    return S.promise;
  };
  S.retry = function () { S.loaded = false; S.load(true); S.render(state.currentPage); };

  S.render = function (page) {
    if (page === 'dashboard') renderDashboard();
    else if (page === 'profile') renderProfile();
    else if (page === 'election-detail') renderElectionDetail();
  };

  // true when data is ready; otherwise paints a loading/error card in `box` and starts loading
  function gate(box) {
    if (!state.isLoggedIn || !me()) return false;
    if (S.userId === me().id && S.loaded) {
      if (S.error && !P.loaded) { box.innerHTML = card('wifi-off', 'Could not load data', S.error, 'Student.retry()'); icons(); return false; }
      return true;
    }
    box.innerHTML = card('loader', 'Loading...', 'Please wait a moment.', false); icons();
    S.load(false);
    return false;
  }

  /* ---------- candidates of one election (public information) ---------- */
  S.ensureCandidates = async function (e) {
    var c = S.cache[e.uuid];
    if (c && Date.now() - c.at < 60000) return c;
    var d = await Api.getElectionBallot(e.uuid);
    var posTitle = {}; d.positions.forEach(function (p) { posTitle[p.id] = p.title; });
    var cands = d.candidates.map(function (x) {
      var id = S.candIds[x.id] || (S.candIds[x.id] = ++S.nextCand);   // small number for onclick handlers
      return { id: id, uuid: x.id, name: x.full_name || '', dept: x.department_or_class || '', year: '',
               position: posTitle[x.position_id] || '', positionId: x.position_id, electionId: e.id,
               photoUrl: x.photo_url, desc: x.description || '' };
    });
    S.cache[e.uuid] = { at: Date.now(), positions: d.positions, cands: cands };
    candidates = candidates.filter(function (x) { return x.electionId !== e.id; }).concat(cands);
    return S.cache[e.uuid];
  };
  window.candPhotoUrl = function (c) { return photoSrc(c.photoUrl, c.name); };

  /* ---------- dashboard ---------- */
  function statusLabel(e) {
    var st = S.vs[e.uuid];
    if (st === 'voted') return { t: 'VOTE SUBMITTED \u2713', c: 'var(--success)', b: 600 };
    if (st === 'cancelled') return { t: 'VOTING CANCELLED', c: 'var(--danger)', b: 600 };
    if (st === 'voting') return { t: 'IN PROGRESS', c: 'var(--warning)', b: 600 };
    if (e.status === 'upcoming') return { t: 'NOT STARTED', c: 'var(--text-muted)', b: 400 };
    if (e.status === 'closed') return { t: 'DID NOT VOTE', c: 'var(--text-muted)', b: 400 };
    return { t: 'NOT VOTED', c: 'var(--text-muted)', b: 400 };
  }
  function canVote(e) { var st = S.vs[e.uuid]; return e.status === 'active' && st !== 'voted' && st !== 'cancelled'; }

  function dashCard(e) {
    var lab = statusLabel(e), st = S.vs[e.uuid], btn;
    if (canVote(e)) btn = '<button class="btn btn-primary btn-sm" onclick="beginVoting(' + e.id + ')">' + (st === 'voting' ? 'Resume Voting' : 'Cast Your Vote') + ' <i data-lucide="arrow-right" style="width:14px;height:14px"></i></button>';
    else if (e.status === 'closed' && e.published) btn = '<button class="btn btn-outline btn-sm" onclick="Public.openResults(' + e.id + ')">View Results</button>';
    else btn = '<button class="btn btn-outline btn-sm" onclick="openElectionDetail(' + e.id + ')">' + (st === 'voted' ? 'View Election' : 'View Details') + '</button>';
    return '<div class="glass election-card"><div class="ec-header"><div class="ec-icon"><i data-lucide="vote" style="width:22px;height:22px"></i></div>' +
      '<div style="flex:1"><div style="display:flex;align-items:center;gap:0.5rem;margin-bottom:0.25rem">' + getStatusBadge(e.status) + '</div>' +
      '<div class="ec-title">' + esc(e.title) + '</div></div></div>' +
      '<div class="ec-meta"><span>' + e.posList.length + ' positions</span><span>' + e.candidates + ' candidates</span></div>' +
      (e.status === 'active' ? '<div class="ec-progress" style="margin-top:0.5rem"><div class="ec-progress-bar" style="width:' + e.progress + '%"></div></div>' : '') +
      '<div class="ec-footer"><span class="text-sm" style="font-weight:' + lab.b + ';color:' + lab.c + '">' + lab.t + '</span>' + btn + '</div></div>';
  }

  window.renderDashboard = function () {
    setText('dashGreeting', timeGreeting() + (firstName() ? ', ' + firstName() : '') + '!');
    var box = $id('dashElections'); if (!box) return;
    if (!gate(box)) return;
    var rank = { active: 0, upcoming: 1, closed: 2 };
    var list = elections.slice().sort(function (a, b) { return rank[a.status] - rank[b.status]; });
    setText('dashActive', elections.filter(function (e) { return e.status === 'active'; }).length);
    setText('dashUpcoming', elections.filter(function (e) { return e.status === 'upcoming'; }).length);
    setText('dashVotesCast', state.votedElections.size);
    box.innerHTML = list.length ? list.map(dashCard).join('') : card('inbox', 'No Elections Yet', 'There are no elections to show right now.', false);
    renderVoteHistory($id('voteHistory'));
    icons();
  };

  // Voting history shows ONLY whether the student voted. Never who they voted for.
  window.renderVoteHistory = function (container) {
    if (!container) return;
    var list = elections.filter(function (e) { return e.dbStatus !== 'upcoming'; });
    if (!list.length) { container.innerHTML = '<div class="glass-solid" style="padding:2rem;text-align:center"><p class="text-muted">No voting history yet.</p></div>'; return; }
    container.innerHTML = list.map(function (e) {
      var st = S.vs[e.uuid], badge, sub;
      if (st === 'voted') { badge = '<span class="badge badge-success">Submitted</span>'; sub = 'Voted on ' + fmtDate(S.vsTime[e.uuid]); }
      else if (st === 'cancelled') { badge = '<span class="badge badge-danger">Cancelled</span>'; sub = 'Voting session was cancelled'; }
      else if (st === 'voting') { badge = '<span class="badge badge-warning">In progress</span>'; sub = 'Not submitted yet'; }
      else { badge = '<span class="badge badge-neutral">Not voted</span>'; sub = e.status === 'active' ? 'Voting is open' : 'Voting has ended'; }
      return '<div class="glass-solid vote-history-card"><div class="vh-header"><div><h4 style="font-size:0.9375rem">' + esc(e.title) +
        '</h4><span class="text-sm text-muted">' + esc(sub) + '</span></div>' + badge + '</div></div>';
    }).join('');
  };
  window.showCandidateDetail = function () { };   // the old demo modal showed a student's own choices: removed on purpose

  /* ---------- election detail ---------- */
  window.renderElectionDetail = function () {
    var box = $id('electionDetailContent'); if (!box) return;
    if (!gate(box)) return;
    var e = byId(currentElectionId);
    if (!e) { box.innerHTML = card('search-x', 'Election not found', 'This election is no longer available.', false); icons(); return; }
    var d = S.cache[e.uuid];
    if (!d || (Date.now() - d.at > 60000 && e.status !== 'active')) {
      box.innerHTML = card('loader', 'Loading...', 'Please wait a moment.', false); icons();
      S.ensureCandidates(e).then(function () {
        if (state.currentPage === 'election-detail' && currentElectionId === e.id) renderElectionDetail();
      }).catch(function (err) { box.innerHTML = card('wifi-off', 'Could not load election', friendlyError(err), 'renderElectionDetail()'); icons(); });
      return;
    }
    var st = S.vs[e.uuid], counts = {};
    d.cands.forEach(function (c) { counts[c.position] = (counts[c.position] || 0) + 1; });
    var open = canVote(e), banner = '';
    if (st === 'voted') banner = '<div class="glass-solid" style="padding:1rem 1.25rem;margin:1.25rem 0;border-left:4px solid var(--success)"><strong style="color:var(--success)">You have voted in this election.</strong> <span class="text-muted">Thank you for taking part.</span></div>';
    else if (st === 'cancelled') banner = '<div class="review-warning" style="margin:1.25rem 0"><i data-lucide="alert-triangle" style="width:20px;height:20px;flex-shrink:0"></i>Your voting session was cancelled. Please contact the invigilator.</div>';
    else if (e.status === 'upcoming') banner = '<div class="glass-solid" style="padding:1rem 1.25rem;margin:1.25rem 0"><span class="text-muted">Voting opens on ' + esc(formatDateTime(e.startDate)) + '.</span></div>';
    else if (e.status === 'closed') banner = '<div class="glass-solid" style="padding:1rem 1.25rem;margin:1.25rem 0"><span class="text-muted">Voting has ended.</span> ' +
      (e.published ? '<button class="btn btn-outline btn-sm" style="margin-left:0.5rem" onclick="Public.openResults(' + e.id + ')">View Results</button>' : '<span class="text-muted">Results will be published soon.</span>') + '</div>';
    var cta = open ? '<div style="margin:1.25rem 0"><button class="btn btn-primary btn-lg" onclick="beginVoting(' + e.id + ')">' + (st === 'voting' ? 'Resume Voting' : 'Start Voting') + ' <i data-lucide="arrow-right" style="width:16px;height:16px"></i></button></div>' : '';

    box.innerHTML = '<div class="ed-header"><div style="display:flex;align-items:center;gap:0.75rem;margin-bottom:0.5rem;flex-wrap:wrap">' + getStatusBadge(e.status) +
      '<span class="text-sm text-muted"><i data-lucide="calendar" style="width:13px;height:13px;display:inline;vertical-align:-2px"></i> Ends: ' + esc(formatDateTime(e.endDate)) + '</span></div>' +
      '<h1>' + esc(e.title) + '</h1><p style="color:var(--text-secondary);margin-top:0.5rem;max-width:640px">' + esc(e.description) + '</p></div>' + banner + cta +
      '<div class="ed-stats"><div class="glass ed-stat"><div class="ed-num">' + e.eligible.toLocaleString() + '</div><div class="ed-label">Eligible Voters</div></div>' +
      '<div class="glass ed-stat"><div class="ed-num">' + d.cands.length + '</div><div class="ed-label">Candidates</div></div>' +
      '<div class="glass ed-stat"><div class="ed-num">' + d.positions.length + '</div><div class="ed-label">Positions</div></div>' +
      '<div class="glass ed-stat"><div class="ed-num">' + e.votes.toLocaleString() + '</div><div class="ed-label">Votes Cast</div></div></div>' +
      '<h2 style="font-size:1.125rem;margin-bottom:1rem">Election Positions</h2><div class="positions-grid">' +
      d.positions.map(function (p, i) {
        var n = counts[p.title] || 0;
        return '<div class="glass-solid pos-card"' + (open ? ' onclick="beginVoting(' + e.id + ',' + i + ')" style="cursor:pointer"' : ' style="cursor:default"') + '><div class="pc-icon"><i data-lucide="user" style="width:20px;height:20px"></i></div><div><h3>' +
          esc(p.title) + '</h3><p>' + n + ' candidate' + (n !== 1 ? 's' : '') + '</p></div>' + (open ? '<i data-lucide="chevron-right" class="pc-chevron"></i>' : '') + '</div>';
      }).join('') + '</div>';
    icons();
  };

  /* ---------- start voting (database checks everything again) ---------- */
  window.beginVoting = async function (id, step) {
    if (!state.isLoggedIn) { showToast('Please log in to vote.', 'info'); navigateTo('login'); return; }
    var e = byId(id); if (!e || S.busy) return;
    S.busy = true;
    try {
      var d = await S.ensureCandidates(e);
      if (!d.positions.length) throw new Error('no_positions');
      await Api.startVoting(e.uuid);                       // checks window, roster, eligibility, one vote
      S.vs[e.uuid] = 'voting'; syncVoted();
      state.voting = { electionId: e.id, selections: {}, currentStep: step || 0, submitted: false, submitting: false };
      navigateTo('voting');
    } catch (err) {
      var msg = String((err && err.message) || '');
      showToast(friendlyError(err), 'error');
      if (/already_voted|voting_cancelled|election_not_open|not_eligible/.test(msg)) S.load(true);   // refresh what the screen shows
    } finally { S.busy = false; }
  };
  window.handleElectionAction = function (id) { return beginVoting(id); };
  window.startVoting = function (id, step) { return beginVoting(id, step); };
  window.startVotingForPosition = function (id, idx) { return beginVoting(id, idx); };
  window.publicVoteNow = function (id) { return beginVoting(id); };

  /* ---------- the voting steps ---------- */
  function votingContext() {
    var e = byId(state.voting.electionId), d = e && S.cache[e.uuid];
    return e && d ? { e: e, d: d } : null;
  }

  window.renderVotingStep = function () {
    var cx = votingContext(); if (!cx) { navigateTo('dashboard'); return; }
    var e = cx.e, step = state.voting.currentStep, total = e.posList.length;
    var pos = e.posList[step], posCands = cx.d.cands.filter(function (c) { return c.position === pos; });
    $id('votingTitle').textContent = e.title;
    var sh = '';
    for (var i = 0; i < total; i++) {
      var cl = i < step ? 'done' : i === step ? 'active' : '';
      sh += '<div class="v-step ' + cl + '">' + (i < step ? '<i data-lucide="check" style="width:14px;height:14px"></i>' : (i + 1)) + ' <span class="hidden-mobile">' + esc(e.posList[i]) + '</span></div>';
      if (i < total - 1) sh += '<div class="v-step-line ' + (i < step ? 'done' : i === step ? 'active' : '') + '"></div>';
    }
    $id('votingSteps').innerHTML = sh;
    var selId = state.voting.selections[pos];
    $id('votingContent').innerHTML = '<div class="v-position-header"><h2>' + esc(pos) + '</h2><span class="v-instruction">Select one candidate</span></div>' +
      '<div class="v-progress">' + (step + 1) + ' of ' + total + ' positions</div><div class="candidates-list">' +
      posCands.map(function (c) {
        var on = selId === c.id;
        return '<div class="candidate-vote-card ' + (on ? 'selected' : '') + '" onclick="selectCandidate(' + step + ',' + c.id + ')" role="radio" aria-checked="' + on + '" tabindex="0" ' +
          'onkeydown="if(event.key===\'Enter\'||event.key===\' \'){event.preventDefault();selectCandidate(' + step + ',' + c.id + ')}">' +
          '<div class="cvc-radio"></div><div class="cvc-content"><img src="' + esc(candPhotoUrl(c)) + '" alt="' + esc(c.name) + '" class="cvc-photo">' +
          '<div class="cvc-info"><h3>' + esc(c.name) + '</h3><div class="cvc-meta">' + esc(c.dept) + '</div><div class="cvc-desc">' + esc(c.desc) + '</div></div></div></div>';
      }).join('') + '</div>';
    setText('votingProgress', 'Position ' + (step + 1) + ' of ' + total);
    $id('votingPrevBtn').style.visibility = step === 0 ? 'hidden' : 'visible';
    $id('votingNextBtn').innerHTML = step === total - 1
      ? 'Review Vote <i data-lucide="check-circle" style="width:16px;height:16px"></i>'
      : 'Continue <i data-lucide="arrow-right" style="width:16px;height:16px"></i>';
    icons();
  };
  window.selectCandidate = function (stepIndex, cid) {
    var e = byId(state.voting.electionId); if (!e) return;
    state.voting.selections[e.posList[stepIndex]] = cid;     // chosen candidate (a number), kept only in this tab
    renderVotingStep();
  };

  window.renderVoteReview = function () {
    var cx = votingContext(); if (!cx) { navigateTo('dashboard'); return; }
    var items = '', missing = false;
    cx.e.posList.forEach(function (pos) {
      var c = cx.d.cands.filter(function (x) { return x.id === state.voting.selections[pos]; })[0];
      if (!c) { missing = true; return; }
      items += '<div class="review-item"><div class="ri-pos">' + esc(pos) + '</div><div class="ri-candidate"><img src="' + esc(candPhotoUrl(c)) + '" alt="' + esc(c.name) +
        '" class="ri-photo"><div><div class="ri-name">' + esc(c.name) + '</div><div class="text-sm text-muted">' + esc(c.dept) + '</div></div></div></div>';
    });
    if (missing) { showToast('Please choose a candidate for every position.', 'error'); state.voting.currentStep = 0; navigateTo('voting'); return; }
    $id('reviewContent').innerHTML = '<h2>Review Your Vote</h2><p class="review-sub">Please verify your selections before submitting.</p>' + items +
      '<div class="review-warning"><i data-lucide="alert-triangle" style="width:20px;height:20px;flex-shrink:0"></i>Once your vote is submitted, it cannot be changed.</div>';
    icons();
  };

  /* ---------- submit: one click only, every outcome handled ---------- */
  function setSubmitBusy(busy) {
    var ok = $id('btnSubmitVote'), cancel = $id('btnCancelSubmit');
    if (ok) { ok.disabled = busy; ok.textContent = busy ? 'Submitting...' : 'Submit Vote'; }
    if (cancel) cancel.disabled = busy;
  }

  window.submitVote = async function () {
    if (state.voting.submitting || state.voting.submitted) return;      // second click does nothing
    var cx = votingContext(); if (!cx) { closeModal('modalVoteConfirm'); navigateTo('dashboard'); return; }
    var e = cx.e, choices = {}, incomplete = false;
    cx.d.positions.forEach(function (p) {
      var c = cx.d.cands.filter(function (x) { return x.id === state.voting.selections[p.title]; })[0];
      if (c && c.positionId === p.id) choices[p.id] = c.uuid; else incomplete = true;
    });
    if (incomplete) { closeModal('modalVoteConfirm'); showToast('Please choose a candidate for every position.', 'error'); state.voting.currentStep = 0; navigateTo('voting'); return; }

    state.voting.submitting = true; setSubmitBusy(true);
    try {
      await Api.submitBallot(e.uuid, choices);
      finishVoted(e);
    } catch (err) {
      var msg = String((err && err.message) || '');
      // The answer may have been lost on the way (bad network). Ask the database before telling the student anything.
      var now = null;
      try { applyStatus(await Api.getMyVoteStatus()); now = S.vs[e.uuid]; } catch (x) { /* still offline */ }
      if (now === 'voted') { finishVoted(e); }
      else {
        var code = (msg.match(/^[a-z_]{4,40}$/) || ['error'])[0];
        Api.logProctoringEvent(e.uuid, 'vote_rejected_reason', { code: code }).catch(function () { });   // never contains choices
        showToast(friendlyError(err), 'error');
        closeModal('modalVoteConfirm');
        if (/voting_cancelled|election_not_open|not_on_roster|not_eligible|voting_not_started/.test(msg)) { S.load(true); navigateTo('dashboard'); }
        else if (/incomplete_ballot|invalid_candidate|invalid_ballot/.test(msg)) { state.voting.currentStep = 0; navigateTo('voting'); }
        /* otherwise (network problem): stay on the review page so the student can press Submit again */
      }
    } finally { state.voting.submitting = false; setSubmitBusy(false); }
  };

  function finishVoted(e) {
    state.voting.submitted = true;
    state.voting.selections = {};                      // forget the choices: they are never shown again
    S.vs[e.uuid] = 'voted'; S.vsTime[e.uuid] = S.vsTime[e.uuid] || new Date().toISOString(); syncVoted();
    closeModal('modalVoteConfirm');
    navigateTo('vote-success');
    showToast('Your vote has been submitted.', 'success');
  }

  window.renderVoteSuccess = function () {
    var e = byId(state.voting.electionId);
    var when = e && S.vsTime[e.uuid] ? new Date(S.vsTime[e.uuid]) : new Date();
    $id('successDetails').innerHTML =
      '<div class="sd-row"><span class="sd-label">Election</span><span class="sd-value">' + esc(e ? e.title : '\u2014') + '</span></div>' +
      '<div class="sd-row"><span class="sd-label">Status</span><span class="sd-value" style="color:var(--success)">Vote Submitted</span></div>' +
      '<div class="sd-row"><span class="sd-label">Submitted</span><span class="sd-value">' + esc(when.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) + ', ' + when.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })) + '</span></div>' +
      '<p class="text-sm text-muted" style="margin-top:1rem">Your choices are secret and are not shown again, so nobody can prove how you voted.</p>';
    icons();
  };

  /* ---------- profile ---------- */
  window.renderProfile = function () {
    var u = me(); if (!u) return;
    setText('profileName', u.fullName);
    setText('profStudentId', u.studentId || '\u2014');
    var r = S.roster;
    setText('profileSub', r ? r.department + ' \u2022 ' + ordinal(r.year) + ' Year' : '');
    setText('profDept', r ? r.department : '\u2014');
    setText('profYear', r ? ordinal(r.year) + ' Year' : '\u2014');
    var img = $id('profilePhotoImg');
    if (img) { img.onerror = function () { img.onerror = null; img.src = avatarUri(u.fullName); }; img.src = state.profilePhoto; }
    var box = $id('profileVoteHistory');
    if (box && gate(box)) renderVoteHistory(box);
    if (!r && S.loaded) S.load(true);
    icons();
  };

  // Shrink to 256x256 and re-encode as JPEG (small file, and hidden photo data such as GPS is dropped).
  S.toSquareJpeg = function (file, size) {
    return new Promise(function (resolve, reject) {
      var img = new Image(), url = URL.createObjectURL(file);
      img.onload = function () {
        URL.revokeObjectURL(url);
        var s = Math.min(img.width, img.height), c = document.createElement('canvas');
        c.width = c.height = size;
        c.getContext('2d').drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
        c.toBlob(function (b) { b ? resolve(b) : reject(new Error('image_failed')); }, 'image/jpeg', 0.85);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('image_failed')); };
      img.src = url;
    });
  };

  window.handleProfilePhotoUpload = async function (ev) {
    var input = ev.target, file = input.files && input.files[0]; if (!file) return;
    function done() { S.uploading = false; input.value = ''; }
    if (!/^image\/(jpeg|png|webp)$/.test(file.type)) { showToast('Please choose a JPG, PNG or WebP photo.', 'error'); input.value = ''; return; }
    if (file.size > 5 * 1024 * 1024) { showToast('That photo is too large (maximum 5 MB).', 'error'); input.value = ''; return; }
    if (S.uploading) return;
    S.uploading = true; showToast('Uploading photo...', 'info');
    try {
      var blob = await S.toSquareJpeg(file, 256);
      var up = await Api.uploadAvatar(blob);
      await Api.setAvatarUrl(up.url);
      try { await Api.pruneAvatars(up.path); } catch (e) { /* old photos can be cleaned later */ }
      me().avatarUrl = up.url; state.profilePhoto = photoSrc(up.url, me().fullName);
      var img = $id('profilePhotoImg'); if (img) img.src = state.profilePhoto;
      updateNavbarForLogin();
      showToast('Profile photo updated.', 'success');
    } catch (err) { showToast(friendlyError(err), 'error'); }
    finally { done(); }
  };

  /* ---------- navigation rules for the voting pages ---------- */
  var prevNavigate = window.navigateTo;
  window.navigateTo = function (page) {
    if (state.isLoggedIn) {
      if ((page === 'voting' || page === 'vote-review') && !votingContext()) {
        showToast('Please start from your dashboard.', 'info'); return prevNavigate('dashboard');
      }
      if (page === 'vote-success' && !state.voting.submitted) return prevNavigate('dashboard');
    }
    var r = prevNavigate(page);
    if (state.isLoggedIn && S.pages.indexOf(page) !== -1) S.load(true);     // fresh numbers each visit
    return r;
  };
})();
