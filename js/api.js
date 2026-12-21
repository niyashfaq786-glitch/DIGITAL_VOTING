/* api.js - EVERY call to Supabase lives here. Page code calls Api.something(), never sb.* directly.
   Each function either returns data or THROWS; the caller shows friendlyError(err). */
window.Api = (function () {
  'use strict';

  function check(res) { if (res.error) throw res.error; return res.data; }
  function normId(id) { return String(id || '').trim().toLowerCase(); }

  // Student ID -> login name. Must match the Edge Function's rule.
  function studentEmail(id) {
    var n = normId(id);
    if (!/^[a-z0-9._-]{3,30}$/.test(n)) throw new Error('bad_student_id');
    return n + '@' + window.DV_CONFIG.STUDENT_EMAIL_DOMAIN;
  }

  /* ---------- sign in / out ---------- */
  async function signInStudent(studentId, password) {
    var res = await sb.auth.signInWithPassword({ email: studentEmail(studentId), password: password });
    return check(res).session;
  }

  // Returns { needsMfa, factorId, hasMfa }.
  async function signInAdmin(email, password) {
    check(await sb.auth.signInWithPassword({ email: String(email).trim(), password: password }));
    var aal = check(await sb.auth.mfa.getAuthenticatorAssuranceLevel());
    var factors = check(await sb.auth.mfa.listFactors());
    var totp = (factors.totp || []).filter(function (f) { return f.status === 'verified'; })[0];
    var needs = aal.nextLevel === 'aal2' && aal.currentLevel !== 'aal2';
    return { needsMfa: needs, factorId: totp ? totp.id : null, hasMfa: !!totp };
  }

  async function signOut() { await sb.auth.signOut(); }
  async function getSession() { return check(await sb.auth.getSession()).session; }
  async function getAssurance() { return check(await sb.auth.mfa.getAuthenticatorAssuranceLevel()); }

  /* ---------- two-factor (TOTP) ---------- */
  async function verifyMfa(factorId, code) {
    var ch = check(await sb.auth.mfa.challenge({ factorId: factorId }));
    return check(await sb.auth.mfa.verify({ factorId: factorId, challengeId: ch.id, code: code }));
  }
  async function enrollTotp() {
    return check(await sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'Digital Vote admin ' + Date.now() }));
  }
  async function unenrollFactor(factorId) { return check(await sb.auth.mfa.unenroll({ factorId: factorId })); }
  async function listVerifiedFactors() {
    var f = check(await sb.auth.mfa.listFactors());
    return (f.totp || []).filter(function (x) { return x.status === 'verified'; });
  }

  /* ---------- who am I ---------- */
  async function getMyProfile() {
    var u = check(await sb.auth.getUser()).user;
    return check(await sb.from('profiles')
      .select('id, role, student_id, full_name, email, avatar_url, preferences')
      .eq('id', u.id).maybeSingle());
  }
  // RLS lets a student read ONLY their own roster row.
  async function getMyRosterRow(studentId) {
    return check(await sb.from('students')
      .select('student_id, department, year, active').eq('student_id', studentId).maybeSingle());
  }

  /* ---------- admin: import students through the Edge Function ---------- */
  async function importStudents(rows, resetExisting) {
    var res = await sb.functions.invoke('import-students', { body: { students: rows, resetExisting: !!resetExisting } });
    if (res.error) {
      var detail = '';
      try { var j = await res.error.context.json(); detail = j.error || ''; } catch (e) { /* ignore */ }
      throw new Error(detail || res.error.message);
    }
    return res.data;
  }

  /* ---------- public pages (no login needed; RLS decides what a visitor may see) ---------- */
  async function getPublicElections() {
    var r = await Promise.all([
      sb.from('elections').select('id, title, description, start_at, end_at, status').order('start_at', { ascending: false }),
      sb.from('positions').select('id, election_id, title, sort_order').order('sort_order'),
      sb.from('candidates').select('id, election_id')
    ]);
    return { elections: check(r[0]), positions: check(r[1]), candidates: check(r[2]) };
  }
  // counts only: eligible, voted, turnout per election
  async function getElectionStats() { return (await rpc('get_election_stats')) || []; }
  // fixed numbers of PUBLISHED elections (the database only returns published ones)
  async function getResultSummaries() {
    var r = await sb.from('result_summaries').select('election_id, eligible_count, voted_count, turnout_pct');
    return r.error ? [] : (r.data || []);
  }
  // counts only: active elections, registered students, candidates, votes cast
  async function getPublicSummary() { var d = await rpc('get_public_summary'); return d && d[0] ? d[0] : null; }
  // the results table only returns rows for PUBLISHED elections (database rule)
  async function getPublishedResults(electionId) {
    var r = await Promise.all([
      sb.from('results').select('position_id, candidate_id, vote_count').eq('election_id', electionId),
      sb.from('candidates').select('id, position_id, full_name, department_or_class, photo_url').eq('election_id', electionId),
      sb.from('positions').select('id, title, sort_order').eq('election_id', electionId).order('sort_order'),
      // the fixed snapshot taken when the results were published (older databases may not have it yet)
      sb.from('result_summaries').select('eligible_count, voted_count, turnout_pct, published_at').eq('election_id', electionId).maybeSingle(),
      sb.from('result_departments').select('department, eligible, voted').eq('election_id', electionId).order('department')
    ]);
    return { results: check(r[0]), candidates: check(r[1]), positions: check(r[2]),
             summary: r[3].error ? null : r[3].data, departments: r[4].error ? [] : (r[4].data || []) };
  }

  /* ---------- student portal: ballot data, voting, profile photo ---------- */
  async function getElectionBallot(electionId) {
    var r = await Promise.all([
      sb.from('positions').select('id, title, sort_order').eq('election_id', electionId).order('sort_order'),
      sb.from('candidates').select('id, position_id, full_name, department_or_class, photo_url, description')
        .eq('election_id', electionId).order('full_name')
    ]);
    return { positions: check(r[0]), candidates: check(r[1]) };
  }
  // RLS returns ONLY the logged-in student's own rows. It says WHO voted, never WHAT.
  async function getMyVoteStatus() {
    return check(await sb.from('voter_status').select('election_id, state, updated_at'));
  }
  async function startVoting(electionId) { return rpc('start_voting', { p_election_id: electionId }); }
  async function submitBallot(electionId, choices) { return rpc('submit_ballot', { p_election_id: electionId, p_choices: choices }); }
  async function cancelVoting(electionId, reason) { return rpc('cancel_voting', { p_election_id: electionId, p_reason: reason }); }
  async function logProctoringEvent(electionId, type, details) {
    return rpc('log_proctoring_event', { p_election_id: electionId, p_event_type: type, p_details: details || null });
  }
  async function uploadAvatar(blob) {
    var u = check(await sb.auth.getUser()).user;
    var path = u.id + '/avatar-' + Date.now() + '.jpg';            // a new name each time (no overwrite)
    check(await sb.storage.from('avatars').upload(path, blob, { contentType: 'image/jpeg', upsert: false }));
    return { path: path, url: sb.storage.from('avatars').getPublicUrl(path).data.publicUrl };
  }
  async function setAvatarUrl(url) {
    var u = check(await sb.auth.getUser()).user;
    check(await sb.from('profiles').update({ avatar_url: url }).eq('id', u.id));
  }
  async function pruneAvatars(keepPath) {                           // delete this student's older photos
    var u = check(await sb.auth.getUser()).user;
    var files = check(await sb.storage.from('avatars').list(u.id));
    var old = files.map(function (f) { return u.id + '/' + f.name; }).filter(function (p) { return p !== keepPath; });
    if (old.length) await sb.storage.from('avatars').remove(old);
  }

  /* ---------- admin portal ---------- */
  // PostgREST returns at most 1000 rows per request: read big tables page by page.
  async function fetchAll(make) {
    var out = [], from = 0, size = 1000;
    for (;;) {
      var rows = check(await make().range(from, from + size - 1));
      out = out.concat(rows);
      if (rows.length < size) break;
      from += size;
    }
    return out;
  }
  async function adminLoadCore() {
    var r = await Promise.all([
      sb.from('elections').select('id, title, description, start_at, end_at, status').order('start_at', { ascending: false }),
      sb.from('positions').select('id, election_id, title, sort_order').order('sort_order'),
      sb.from('candidates').select('id, election_id, position_id, full_name, department_or_class, photo_url, description').order('full_name'),
      rpc('get_election_stats'),
      rpc('get_admin_summary')
    ]);
    return { elections: check(r[0]), positions: check(r[1]), candidates: check(r[2]), stats: r[3] || [], summary: (r[4] || [])[0] || null };
  }
  function adminListStudents() {
    return fetchAll(function () { return sb.from('students').select('student_id, full_name, department, year, active').order('student_id'); });
  }
  function adminEligibleIds(electionId) {
    return fetchAll(function () { return sb.from('election_eligibility').select('student_id').eq('election_id', electionId).order('student_id'); });
  }
  function adminVoterStates(electionId) {          // WHO voted / is voting / was cancelled. Never what.
    return fetchAll(function () { return sb.from('voter_status').select('user_id, state, cancel_reason, updated_at').eq('election_id', electionId).order('user_id'); });
  }
  function adminProfileMap() {
    return fetchAll(function () { return sb.from('profiles').select('id, student_id, full_name').eq('role', 'student').order('id'); });
  }
  async function adminCreateElection(row) { return check(await sb.from('elections').insert(row).select('id').single()).id; }
  async function adminUpdateElection(id, row) { check(await sb.from('elections').update(row).eq('id', id)); }
  async function adminDeleteElection(id) { check(await sb.from('elections').delete().eq('id', id)); }
  async function adminInsertPositions(rows) { if (rows.length) check(await sb.from('positions').insert(rows)); }
  async function adminUpdatePosition(id, row) { check(await sb.from('positions').update(row).eq('id', id)); }
  async function adminDeletePosition(id) { check(await sb.from('positions').delete().eq('id', id)); }
  async function adminInsertCandidates(rows) { if (rows.length) check(await sb.from('candidates').insert(rows)); }   // one request = all or nothing
  async function adminUpdateCandidate(id, row) { check(await sb.from('candidates').update(row).eq('id', id)); }
  async function adminDeleteCandidate(id) { check(await sb.from('candidates').delete().eq('id', id)); }
  async function adminSetStudentActive(studentId, active) { check(await sb.from('students').update({ active: active }).eq('student_id', studentId)); }
  function adminSetEligibility(electionId, mode, dept, year) {
    return rpc('set_election_eligibility', { p_election_id: electionId, p_mode: mode, p_department: dept || null, p_year: year || null });
  }
  function adminElectionAction(name, electionId) { return rpc(name, { p_election_id: electionId }); }   // activate_election | close_election | publish_results
  async function adminMonitor(electionId) { return ((await rpc('get_monitor_stats', { p_election_id: electionId })) || [])[0] || null; }
  async function adminActivity(electionId) { return (await rpc('get_voting_activity', { p_election_id: electionId })) || []; }
  async function adminDeptTurnout(electionId) { return (await rpc('get_department_turnout', { p_election_id: electionId })) || []; }
  async function adminLiveResults(electionId) { return (await rpc('get_live_results', { p_election_id: electionId })) || []; }
  async function adminVerifyResults(electionId) { return (await rpc('verify_results', { p_election_id: electionId })) || []; }
  function adminResetVoter(electionId, userId, reason) { return rpc('admin_reset_voter', { p_election_id: electionId, p_user_id: userId, p_reason: reason }); }
  async function adminAttention(electionId) {       // voters who are mid-vote or were cancelled
    return check(await sb.from('voter_status').select('user_id, state, cancel_reason, updated_at')
      .eq('election_id', electionId).in('state', ['voting', 'cancelled']).order('updated_at', { ascending: false }).limit(200));
  }
  async function adminAuditLogs() {
    return check(await sb.from('audit_logs').select('id, at, actor_id, actor_role, action, module, related_record, details, status')
      .order('id', { ascending: false }).limit(200));
  }
  async function adminNames(ids) {
    if (!ids.length) return [];
    return check(await sb.from('profiles').select('id, full_name, student_id').in('id', ids));
  }
  async function uploadCandidatePhoto(blob) {
    var name = (window.crypto && crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2)) + '.jpg';
    check(await sb.storage.from('candidate-photos').upload(name, blob, { contentType: 'image/jpeg', upsert: false }));
    return sb.storage.from('candidate-photos').getPublicUrl(name).data.publicUrl;
  }
  async function removeCandidatePhoto(url) {        // only files that live in our own bucket
    var m = String(url || '').match(/\/storage\/v1\/object\/public\/candidate-photos\/([^?]+)$/);
    if (m) await sb.storage.from('candidate-photos').remove([decodeURIComponent(m[1])]);
  }
  async function changePassword(newPassword, currentPassword) {
    check(await sb.auth.updateUser({ password: newPassword, current_password: currentPassword }));
  }

  // Generic helper for later phases: call a database function.
  async function rpc(name, args) { return check(await sb.rpc(name, args || {})); }

  return {
    studentEmail: studentEmail, signInStudent: signInStudent, signInAdmin: signInAdmin,
    signOut: signOut, getSession: getSession, getAssurance: getAssurance,
    verifyMfa: verifyMfa, enrollTotp: enrollTotp, unenrollFactor: unenrollFactor,
    listVerifiedFactors: listVerifiedFactors,
    getMyProfile: getMyProfile, getMyRosterRow: getMyRosterRow,
    getPublicElections: getPublicElections, getElectionStats: getElectionStats,
    getPublicSummary: getPublicSummary, getResultSummaries: getResultSummaries, getPublishedResults: getPublishedResults,
    getElectionBallot: getElectionBallot, getMyVoteStatus: getMyVoteStatus,
    startVoting: startVoting, submitBallot: submitBallot, cancelVoting: cancelVoting,
    logProctoringEvent: logProctoringEvent,
    uploadAvatar: uploadAvatar, setAvatarUrl: setAvatarUrl, pruneAvatars: pruneAvatars,
    adminLoadCore: adminLoadCore, adminListStudents: adminListStudents, adminEligibleIds: adminEligibleIds,
    adminVoterStates: adminVoterStates, adminProfileMap: adminProfileMap,
    adminCreateElection: adminCreateElection, adminUpdateElection: adminUpdateElection, adminDeleteElection: adminDeleteElection,
    adminInsertPositions: adminInsertPositions, adminUpdatePosition: adminUpdatePosition, adminDeletePosition: adminDeletePosition,
    adminInsertCandidates: adminInsertCandidates, adminUpdateCandidate: adminUpdateCandidate, adminDeleteCandidate: adminDeleteCandidate,
    adminSetStudentActive: adminSetStudentActive, adminSetEligibility: adminSetEligibility, adminElectionAction: adminElectionAction,
    adminMonitor: adminMonitor, adminActivity: adminActivity, adminDeptTurnout: adminDeptTurnout, adminLiveResults: adminLiveResults,
    adminVerifyResults: adminVerifyResults, adminResetVoter: adminResetVoter, adminAttention: adminAttention, adminAuditLogs: adminAuditLogs, adminNames: adminNames,
    uploadCandidatePhoto: uploadCandidatePhoto, removeCandidatePhoto: removeCandidatePhoto, changePassword: changePassword,
    importStudents: importStudents, rpc: rpc
  };
})();
