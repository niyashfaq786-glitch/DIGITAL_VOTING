/* ui-helpers.js - small safe helpers used by every other file. No database calls here. */
(function () {
  'use strict';

  // Escape text before it is placed inside innerHTML. Use on EVERY database/user value.
  window.esc = function (v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/`/g, '&#96;');
  };

  // Safe replacement for the prototype's showToast (which put the message into innerHTML).
  window.showToast = function (msg, type) {
    var icons = { success: 'check-circle', error: 'alert-circle', info: 'info' };
    var box = document.getElementById('toastContainer');
    if (!box) { box = document.createElement('div'); box.id = 'toastContainer'; document.body.appendChild(box); }
    var t = document.createElement('div');
    t.className = 'toast toast-' + (type || 'info');
    var i = document.createElement('i');
    i.setAttribute('data-lucide', icons[type] || 'info');
    i.className = 'toast-icon';
    var s = document.createElement('span');
    s.textContent = String(msg);              // textContent = can never run HTML/JS
    t.appendChild(i); t.appendChild(s);
    box.appendChild(t);
    if (window.lucide && window.lucide.createIcons) window.lucide.createIcons({ nodes: [t] });
    setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 4200);
  };

  // Disable a button while something is loading.
  window.setBusy = function (btn, busy, busyText) {
    if (!btn) return;
    if (busy) { btn.dataset.label = btn.textContent; btn.textContent = busyText || 'Please wait...'; btn.disabled = true; }
    else { if (btn.dataset.label) btn.textContent = btn.dataset.label; btn.disabled = false; }
  };

  // Plain-language messages. Students never see raw database errors.
  var MESSAGES = {
    // our own database / function codes
    not_authenticated: 'Please log in again.',
    not_a_student: 'This account is not a student account.',
    not_on_roster: 'Your Student ID is not on the active voter list. Please contact the election office.',
    election_not_found: 'That election could not be found.',
    election_not_open: 'This election is not open for voting right now.',
    not_eligible: 'You are not eligible to vote in this election.',
    already_voted: 'You have already voted in this election.',
    voting_cancelled: 'Your voting session was cancelled. Please contact the invigilator.',
    voting_not_started: 'Your voting session has not started. Please go back and start again.',
    incomplete_ballot: 'Please choose a candidate for every position.',
    invalid_candidate: 'One of your choices is not valid. Please review your ballot.',
    invalid_ballot: 'Your ballot could not be read. Please try again.',
    not_admin: 'You do not have permission to do this.',
    reason_required: 'Please type a reason.',
    election_locked: 'This election can no longer be changed.',
    cannot_reset_voted: 'A voter who has already voted cannot be reset.',
    election_not_active: 'This election is not active.',
    election_not_closed: 'The election must be closed first.',
    no_positions: 'Add at least one position first.',
    position_without_candidates: 'Every position needs at least one candidate.',
    rate_limited: 'Too many requests. Please slow down.',
    // app-level codes (auth.js)
    no_profile: 'Your account is not set up for Digital Vote. Please contact the election office.',
    not_admin_account: 'This is not an administrator account.',
    is_admin_account: 'This is an administrator account. Please use Admin Login.',
    mfa_required: 'Two-factor code required. Please log in again.',
    bad_student_id: 'Please enter a valid Student ID.',
    election_not_upcoming: 'This can only be changed before the election starts.',
    invalid_mode: 'Please choose who may vote.',
    department_required: 'Please choose a department.',
    year_required: 'Please choose a year.',
    no_matching_students: 'No active students match that choice, so nothing was changed.',
    election_already_ended: 'The end time has already passed. Edit the election first.',
    'ballots_candidate_id_fkey': 'This candidate has received votes and cannot be deleted.',
    'ballots_election_id_fkey': 'This election has votes and cannot be deleted.',
    'ballots_position_id_fkey': 'This position has votes and cannot be deleted.',
    'positions_election_id_title_key': 'That position already exists in this election.',
    'elections_check': 'The end time must be after the start time.',
    'duplicate key value': 'That already exists.',
    'foreign key constraint': 'This item is still in use, so it cannot be deleted.',
    'row-level security': 'You do not have permission to do this.',
    'permission denied': 'You do not have permission to do this.',
    image_failed: 'That image could not be read. Please choose a JPG, PNG or WebP photo.',
    results_mismatch: 'The vote counts do not add up, so nothing was published. Please contact the developer.',
    voter_not_found: 'That voter was not found.',
    // Supabase Auth
    'Invalid login credentials': 'Incorrect Student ID / email or password.',
    'Invalid TOTP code': 'That code is not correct. Please try again.',
    'Email not confirmed': 'This account is not activated yet. Please contact the election office.',
    'Failed to fetch': 'Cannot reach the server. Please check your internet connection.',
    'NetworkError': 'Cannot reach the server. Please check your internet connection.'
  };

  window.friendlyError = function (err) {
    if (err && err.userMessage) return err.userMessage;           // a sentence written for the person, shown as is
    var msg = (err && (err.message || err.error_description || err.msg)) || String(err || '');
    if (err && err.status === 429) return 'Too many attempts. Please wait a minute and try again.';
    if (/rate limit|too many/i.test(msg)) return 'Too many attempts. Please wait a minute and try again.';
    // longest code first, so "not_admin_account" is never mistaken for "not_admin"
    var keys = Object.keys(MESSAGES).sort(function (a, b) { return b.length - a.length; });
    for (var i = 0; i < keys.length; i++) { if (msg.indexOf(keys[i]) !== -1) return MESSAGES[keys[i]]; }
    console.error('Digital Vote error:', err); // for the developer only
    return 'Something went wrong. Please try again.';
  };

  // Only images stored in OUR Supabase Storage are shown; anything else falls back to an initials avatar.
  window.safeImgUrl = function (u) {
    try {
      var x = new URL(String(u)), base = new URL(window.DV_CONFIG.SUPABASE_URL);
      if (x.protocol === 'https:' && x.host === base.host && x.pathname.indexOf('/storage/v1/') === 0) return x.href;
    } catch (e) { /* not a valid URL */ }
    return null;
  };
  // Neutral picture with the person's initials (letters only, so it can never carry code).
  window.avatarUri = function (name) {
    var ini = String(name || '').trim().split(/\s+/).slice(0, 2).map(function (w) {
      var ch = Array.from(w)[0] || ''; return /\p{L}/u.test(ch) ? ch.toUpperCase() : '';
    }).join('') || '?';
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect width="96" height="96" fill="#e2f3ec"/>' +
      '<text x="50%" y="54%" text-anchor="middle" dominant-baseline="middle" font-family="Arial,sans-serif" font-size="36" font-weight="700" fill="#0f7a55">' + ini + '</text></svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  };
  window.photoSrc = function (url, name) { return window.safeImgUrl(url) || window.avatarUri(name); };

  window.formatDateTime2 = function (iso) {
    var d = new Date(iso);
    if (isNaN(d)) return '';
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) +
           ', ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  };
})();
