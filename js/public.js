/* public.js - the public pages (Landing, Elections, Public Results) with REAL data.
   Loaded after auth.js. It replaces the demo render functions of the prototype and
   keeps the prototype's `elections` list as a "view model" so the old code still works. */
(function () {
  'use strict';
  var REFRESH_MS = 30000;       // live numbers refresh while a public page is open
  var PUBLIC_PAGES = ['landing', 'elections', 'results-public', 'results'];

  var P = window.Public = {
    loaded: false, loading: false, error: null, lastLoad: 0,
    summary: null, filter: 'all', selectedResults: null, resultsCache: {},
    idMap: {}, nextId: 0                 // each election keeps the same small number for the whole visit
  };

  /* ---------- small helpers ---------- */
  function $id(id) { return document.getElementById(id); }
  function icons() { setTimeout(function () { if (window.lucide) lucide.createIcons(); }, 50); }
  function pct1(n) { return (Math.round(n * 10) / 10).toString(); }

  function stateCard(icon, title, text, retry) {
    return '<div class="glass-solid" style="padding:3rem 2rem;text-align:center;grid-column:1/-1">' +
      '<div style="width:64px;height:64px;border-radius:50%;background:var(--warning-bg);color:var(--warning);display:flex;align-items:center;justify-content:center;margin:0 auto 1.25rem">' +
      '<i data-lucide="' + icon + '" style="width:28px;height:28px"></i></div>' +
      '<h3 style="margin-bottom:0.5rem">' + esc(title) + '</h3>' +
      '<p class="text-muted" style="max-width:420px;margin:0 auto">' + esc(text) + '</p>' +
      (retry ? '<button class="btn btn-outline btn-sm" style="margin-top:1rem" onclick="' + (retry === true ? 'Public.reload()' : retry) + '">Try again</button>' : '') +
      '</div>';
  }
  function loadingCard() { return stateCard('loader', 'Loading...', 'Please wait a moment.', false); }
  function errorCard() { return stateCard('wifi-off', 'Could not load data', P.error || 'Please try again.', true); }

  /* ---------- turn database rows into the prototype's "elections" shape ---------- */
  function uiStatus(r) {
    var now = Date.now();
    if (r.status === 'closed' || r.status === 'published') return 'closed';
    if (r.status === 'active') {
      if (now > new Date(r.end_at).getTime()) return 'closed';
      if (now < new Date(r.start_at).getTime()) return 'upcoming';
      return 'active';
    }
    return 'upcoming';
  }

  function buildModel(data, stats, fixed) {
    var statBy = {}; stats.forEach(function (s) { statBy[s.election_id] = s; });
    (fixed || []).forEach(function (s) { statBy[s.election_id] = s; });      // published elections use their fixed snapshot
    var candCount = {}; data.candidates.forEach(function (c) { candCount[c.election_id] = (candCount[c.election_id] || 0) + 1; });
    var posBy = {}; data.positions.forEach(function (p) { (posBy[p.election_id] = posBy[p.election_id] || []).push(p); });
    return data.elections.map(function (r, i) {
      var st = statBy[r.id] || {};
      return {
        id: (P.idMap[r.id] = P.idMap[r.id] || ++P.nextId),   // small number used in onclick handlers (never text from the database)
        uuid: r.id,
        title: r.title || '', description: r.description || '',
        status: uiStatus(r), dbStatus: r.status, published: r.status === 'published',
        startDate: r.start_at, endDate: r.end_at,
        candidateCount: candCount[r.id] || 0, candidates: candCount[r.id] || 0,
        votes: Number(st.voted_count || 0), eligible: Number(st.eligible_count || 0),
        turnoutPct: Number(st.turnout_pct || 0), progress: Math.round(Number(st.turnout_pct || 0)),
        posList: (posBy[r.id] || []).map(function (p) { return p.title; })
      };
    });
  }

  /* ---------- load ---------- */
  P.reload = function () { return P.load(true); };
  P.load = function (force) {
    if (P.loading) return P.promise;
    if (!force && P.loaded && Date.now() - P.lastLoad < 15000) return Promise.resolve();
    if (window.dvConfigError) { P.error = 'The site is not configured yet. Please contact the administrator.'; rerender(); return Promise.resolve(); }
    P.loading = true;
    P.promise = (async function () {
      try {
        var all = await Promise.all([
          Api.getPublicElections(), Api.getElectionStats(),
          Api.getPublicSummary().catch(function () { return null; }),   // optional: page still works without it
          Api.getResultSummaries().catch(function () { return []; })
        ]);
        elections = buildModel(all[0], all[1], all[3]);                         // replaces the prototype's demo list
        P.summary = all[2];
        P.error = null; P.loaded = true; P.lastLoad = Date.now();
      } catch (err) {
        P.error = friendlyError(err);
      } finally { P.loading = false; }
      rerender();
    })();
    rerender();                                                          // show "loading" right away
    return P.promise;
  };

  function rerender() {
    var page = state.currentPage;
    if (page === 'landing') initLanding();
    else if (page === 'elections') renderElectionCards($id('allElections'), elections);
    else if (page === 'results-public') renderPublicResults();
    else if (page === 'results') renderResultsPage();
    else if (window.Student && Student.pages.indexOf(page) !== -1) Student.render(page);
  }
  P.stateCard = stateCard;

  /* ---------- election cards ---------- */
  function cardHtml(e) {
    var desc = e.description.length > 100 ? e.description.slice(0, 100) + '...' : e.description;
    var button;
    if (e.status === 'active') button = '<button class="btn btn-primary btn-sm" onclick="event.stopPropagation();publicVoteNow(' + e.id + ')">Vote Now <i data-lucide="arrow-right" style="width:14px;height:14px"></i></button>';
    else if (e.status === 'closed' && e.published) button = '<button class="btn btn-outline btn-sm" onclick="event.stopPropagation();Public.openResults(' + e.id + ')">View Results</button>';
    else if (e.status === 'closed') button = '<span class="text-sm text-muted">Results pending</span>';
    else button = '<button class="btn btn-outline btn-sm" onclick="event.stopPropagation()">Starts ' + esc(formatDateTime(e.startDate)) + '</button>';
    return '<div class="glass election-card" onclick="openElectionDetail(' + e.id + ')" style="cursor:pointer">' +
      '<div class="ec-header"><div class="ec-icon"><i data-lucide="vote" style="width:22px;height:22px"></i></div>' +
      '<div style="flex:1"><div style="display:flex;align-items:center;gap:0.5rem;margin-bottom:0.25rem">' + getStatusBadge(e.status) + '</div>' +
      '<div class="ec-title">' + esc(e.title) + '</div></div></div>' +
      (desc ? '<div class="ec-desc">' + esc(desc) + '</div>' : '') +
      '<div class="ec-positions">' + e.posList.slice(0, 3).map(function (p) { return '<span class="ec-pos-tag">' + esc(p) + '</span>'; }).join('') +
      (e.posList.length > 3 ? '<span class="ec-pos-tag">+' + (e.posList.length - 3) + '</span>' : '') + '</div>' +
      '<div class="ec-meta"><span><i data-lucide="calendar" style="width:13px;height:13px;display:inline;vertical-align:-2px"></i> Ends: ' + esc(formatDateTime(e.endDate)) + '</span>' +
      '<span>' + e.candidates + ' candidates</span></div>' +
      (e.status === 'active' ? '<div class="ec-progress"><div class="ec-progress-bar" style="width:' + e.progress + '%"></div></div><div style="font-size:0.75rem;color:var(--text-muted);margin-top:0.25rem">' + e.progress + '% voted</div>' : '') +
      '<div class="ec-footer"><span class="text-sm text-muted">' + e.votes.toLocaleString() + ' votes</span>' + button + '</div></div>';
  }

  window.renderElectionCards = function (c, list) {
    if (!c) return;
    if (!P.loaded) { c.innerHTML = P.error ? errorCard() : loadingCard(); icons(); return; }
    if (c.id === 'allElections') {                       // the Elections page uses the selected filter
      list = P.filter === 'all' ? elections : elections.filter(function (e) { return e.status === P.filter; });
    }
    if (!list.length) { c.innerHTML = stateCard('inbox', 'No Elections Found', 'Nothing to show here yet.', false); icons(); return; }
    c.innerHTML = list.map(cardHtml).join('');
    icons();
  };

  window.filterElections = function (f, btn) {
    P.filter = f;
    if (btn) { btn.parentElement.querySelectorAll('.btn').forEach(function (b) { b.className = 'btn btn-outline btn-sm'; }); btn.className = 'btn btn-primary btn-sm'; }
    renderElectionCards($id('allElections'), elections);
  };

  window.publicVoteNow = function (id) {
    if (!state.isLoggedIn) { showToast('Please log in to vote.', 'info'); navigateTo('login'); return; }
    openElectionDetail(id);
  };

  P.openResults = function (id) {
    var e = elections.find(function (x) { return x.id === id; });
    if (e) P.selectedResults = e.uuid;
    navigateTo('results-public');
  };

  // keep the candidate numbers from the database (the old code recounted from an empty demo list)
  window.updateCandidateCounts = function () {
    elections.forEach(function (e) {
      var n = candidates.filter(function (c) { return c.electionId === e.id; }).length;
      e.candidates = n || e.candidateCount || 0;
    });
  };

  /* ---------- landing page numbers ---------- */
  function countTo(el, target, suffix) {
    var t = Number(target), c = 0, step = Math.max(1, Math.ceil(t / 40)); suffix = suffix || '';
    if (el._timer) clearInterval(el._timer);
    el._timer = setInterval(function () { c += step; if (c >= t) { c = t; clearInterval(el._timer); } el.textContent = c.toLocaleString() + suffix; }, 25);
  }
  function setNum(id, value, suffix) {
    var el = $id(id); if (!el) return;
    if (value === null || value === undefined || isNaN(value)) { el.textContent = '\u2013'; return; }
    countTo(el, value, suffix);
  }

  window.animateCounters = function () {};            // old demo counters (hardcoded data-count) are disabled

  window.initLanding = function () {
    var box = $id('landingElections');
    var s = P.summary, ready = P.loaded;
    setNum('statActive', ready && s ? Number(s.active_elections) : null);
    setNum('statStudents', ready && s ? Number(s.registered_students) : null);
    setNum('statCandidates', ready && s ? Number(s.candidates) : null);
    setNum('statVotes', ready && s ? Number(s.votes_cast) : null);
    setNum('heroRegistered', ready && s ? Number(s.registered_students) : null);
    var started = elections.filter(function (e) { return e.dbStatus !== 'upcoming'; });
    var votes = started.reduce(function (a, e) { return a + e.votes; }, 0);
    var elig = started.reduce(function (a, e) { return a + e.eligible; }, 0);
    setNum('heroOverallTurnout', ready && elig ? Math.round(100 * votes / elig) : null, '%');
    if (ready) animateHeroTurnout();
    var rank = { active: 0, upcoming: 1, closed: 2 };
    var featured = elections.slice().sort(function (a, b) { return rank[a.status] - rank[b.status]; }).slice(0, 3);
    renderElectionCards(box, featured);
  };

  /* ---------- public results ---------- */
  window.renderPublicResults = function () { renderResultsTo($id('publicResultsContent')); };

  P.pickResults = function (id) {
    var e = elections.find(function (x) { return x.id === id; });
    if (e) P.selectedResults = e.uuid;
    rerender();
  };

  // Numbers come from the snapshot taken at publishing time (they never change afterwards).
  // Older elections without a snapshot fall back to today's numbers.
  function figures(e, d) {
    var s = d.summary;
    return s ? { eligible: Number(s.eligible_count), voted: Number(s.voted_count), turnout: Number(s.turnout_pct), at: s.published_at, fixed: true }
             : { eligible: e.eligible, voted: e.votes, turnout: e.turnoutPct, at: null, fixed: false };
  }
  function chartCard(title, key, extra) {
    return '<div class="glass-solid" style="padding:1.25rem"><h3 style="font-size:1rem;margin-bottom:0.75rem">' + esc(title) + '</h3>' +
      '<div style="position:relative;height:240px"><canvas data-chart="' + key + '" role="img" aria-label="' + esc(title) + '"></canvas></div>' + (extra || '') + '</div>';
  }
  function deptText(d) {
    return '<p class="text-sm text-muted" style="margin-top:0.75rem">' + d.departments.map(function (x) {
      return esc(x.department) + ': ' + Number(x.voted) + ' of ' + Number(x.eligible) + ' (' + (Number(x.eligible) ? Math.round(1000 * Number(x.voted) / Number(x.eligible)) / 10 : 0) + '%)';
    }).join(' \u00b7 ') + '<br>Groups with fewer than 5 students are combined or left out to protect privacy.</p>';
  }
  function destroyCharts() { (P.charts || []).forEach(function (c) { try { c.destroy(); } catch (x) { /* already gone */ } }); P.charts = []; }
  function drawCharts(container, e, d) {
    destroyCharts(); if (!window.Chart) return;
    var f = figures(e, d), tick = '#64748B';
    var dn = container.querySelector('canvas[data-chart="donut"]');
    if (dn) P.charts.push(new Chart(dn, { type: 'doughnut',
      data: { labels: ['Voted', 'Did not vote'], datasets: [{ data: [f.voted, Math.max(0, f.eligible - f.voted)], backgroundColor: ['rgba(16,185,129,0.85)', 'rgba(148,163,184,0.35)'], borderWidth: 0 }] },
      options: { responsive: true, maintainAspectRatio: false, cutout: '68%', plugins: { legend: { position: 'bottom', labels: { color: tick, padding: 14 } } } } }));
    var dp = container.querySelector('canvas[data-chart="dept"]');
    if (dp) P.charts.push(new Chart(dp, { type: 'bar',
      data: { labels: d.departments.map(function (x) { return x.department; }),
        datasets: [{ label: 'Turnout %', data: d.departments.map(function (x) { return Number(x.eligible) ? Math.round(1000 * Number(x.voted) / Number(x.eligible)) / 10 : 0; }), backgroundColor: 'rgba(15,122,85,0.75)', borderRadius: 6 }] },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } },
        scales: { y: { beginAtZero: true, max: 100, ticks: { color: tick, callback: function (v) { return v + '%'; } } }, x: { ticks: { color: tick } } } } }));
  }

  function resultsHtml(e, d) {
    var candBy = {}; d.candidates.forEach(function (c) { candBy[c.id] = c; });
    var f = figures(e, d);
    var html = '<div class="results-summary">' +
      '<div class="glass ed-stat"><div class="ed-num">' + f.eligible.toLocaleString() + '</div><div class="ed-label">Total Eligible</div></div>' +
      '<div class="glass ed-stat"><div class="ed-num">' + f.voted.toLocaleString() + '</div><div class="ed-label">Votes Cast</div></div>' +
      '<div class="glass ed-stat"><div class="ed-num" style="color:var(--success)">' + pct1(f.turnout) + '%</div><div class="ed-label">Turnout</div></div>' +
      '<div class="glass ed-stat"><div class="ed-num">' + d.positions.length + '</div><div class="ed-label">Positions</div></div></div>' +
      '<p style="font-size:0.875rem;color:var(--text-muted);margin-bottom:2rem"><i data-lucide="info" style="width:14px;height:14px;display:inline;vertical-align:-2px"></i> Results are official and published by the Election Administration' + (f.at ? ' on ' + esc(formatDateTime(f.at)) : '') + '.</p>' +
      '<div class="results-charts" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:1.25rem;margin-bottom:2rem">' +
      chartCard('Participation', 'donut') + (d.departments.length ? chartCard('Turnout by department', 'dept', deptText(d)) : '') + '</div>';
    d.positions.forEach(function (pos) {
      var rows = d.results.filter(function (r) { return r.position_id === pos.id && candBy[r.candidate_id]; })
        .map(function (r) { return { c: candBy[r.candidate_id], votes: Number(r.vote_count) }; })
        .sort(function (a, b) { return b.votes - a.votes || String(a.c.full_name).localeCompare(String(b.c.full_name)); });
      var total = rows.reduce(function (a, r) { return a + r.votes; }, 0);
      var top = rows.length ? rows[0].votes : 0;
      var tied = rows.filter(function (r) { return r.votes === top; }).length > 1;
      html += '<div class="result-position"><h3>' + esc(pos.title) + '</h3>';
      rows.forEach(function (r, i) {
        var isTop = top > 0 && r.votes === top;
        var cls = isTop ? 'winner-1' : i === 1 ? 'winner-2' : i === 2 ? 'winner-3' : '';
        var share = total ? Math.round(1000 * r.votes / total) / 10 : 0;
        html += '<div class="result-candidate ' + cls + '">' +
          (isTop ? '<div class="winner-badge"><i data-lucide="trophy" style="width:12px;height:12px"></i> ' + (tied ? 'TIE' : 'WINNER') + '</div>' : '') +
          '<div class="rc-rank">' + (i + 1) + '</div>' +
          '<img src="' + esc(photoSrc(r.c.photo_url, r.c.full_name)) + '" alt="' + esc(r.c.full_name) + '" class="rc-photo">' +
          '<div class="rc-info"><div class="rc-name">' + esc(r.c.full_name) + '</div><div class="rc-dept">' + esc(r.c.department_or_class || '') + '</div>' +
          '<div class="rc-bar"><div class="rc-bar-fill" style="width:0%" data-width="' + share + '%"></div></div></div>' +
          '<div><div class="rc-votes">' + r.votes.toLocaleString() + '</div><div class="rc-pct">' + share + '%</div></div></div>';
      });
      html += '</div>';
    });
    return html;
  }

  window.renderResultsTo = function (container) {
    if (!container) return;
    if (!P.loaded) { container.innerHTML = P.error ? errorCard() : loadingCard(); icons(); return; }
    var pubs = elections.filter(function (e) { return e.published; });
    if (!pubs.length) {
      container.innerHTML = stateCard('clock', 'Results Not Yet Published', 'The Election Administration has not published results for this election yet. Check back once counting and verification are complete.', false);
      icons(); return;
    }
    var sel = pubs.filter(function (e) { return e.uuid === P.selectedResults; })[0] || pubs[0];
    P.selectedResults = sel.uuid;
    var picker = pubs.length > 1 ? '<div class="seg-control" style="margin-bottom:1.5rem">' + pubs.map(function (e) {
      return '<button class="btn ' + (e.uuid === sel.uuid ? 'btn-primary' : 'btn-outline') + ' btn-sm" onclick="Public.pickResults(' + e.id + ')">' + esc(e.title) + '</button>';
    }).join('') + '</div>' : '';
    var token = (P.token = (P.token || 0) + 1);
    function paint(inner, data) {
      if (token !== P.token) return;                    // a newer request replaced this one
      destroyCharts();
      container.innerHTML = picker + '<h2 style="margin-bottom:1rem">' + esc(sel.title) + '</h2>' + inner;
      if (data) drawCharts(container, sel, data);
      setTimeout(function () {
        if (window.lucide) lucide.createIcons();
        container.querySelectorAll('.rc-bar-fill').forEach(function (b) { setTimeout(function () { b.style.width = b.dataset.width; }, 200); });
      }, 50);
    }
    if (P.resultsCache[sel.uuid]) { paint(resultsHtml(sel, P.resultsCache[sel.uuid]), P.resultsCache[sel.uuid]); return; }
    paint(loadingCard());
    Api.getPublishedResults(sel.uuid).then(function (d) {
      P.resultsCache[sel.uuid] = d; paint(resultsHtml(sel, d), d);
    }).catch(function (err) { P.error = friendlyError(err); paint(errorCard()); P.error = null; });
  };

  // The student results page used to have two fixed chart boxes with demo data. The real charts now
  // appear inside the results (same as on the public page), so the old boxes stay hidden.
  window.renderResultsCharts = function () {
    var sec = document.querySelector('#page-results .results-chart-section');
    if (sec) sec.style.display = 'none';
  };

  /* ---------- hook into navigation + live refresh ---------- */
  var prevNavigate = window.navigateTo;
  window.navigateTo = function (page) {
    var r = prevNavigate(page);
    if (PUBLIC_PAGES.indexOf(page) !== -1) P.load(false);
    return r;
  };
  setInterval(function () {
    if (document.hidden || PUBLIC_PAGES.indexOf(state.currentPage) === -1) return;
    P.load(true);
  }, REFRESH_MS);

  document.addEventListener('DOMContentLoaded', function () { P.load(true); });
})();
