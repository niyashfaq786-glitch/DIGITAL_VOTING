// =====================================================================
// Digital Vote - Data & Auth API Layer (No DOM manipulation here)
// =====================================================================
(function () {
  function mapStudentIdToEmail(studentId) {
    const clean = String(studentId || '').trim().toLowerCase();
    const domain = (window.DV_CONFIG && window.DV_CONFIG.STUDENT_LOGIN_DOMAIN) || 'digitalvote.local';
    return clean.includes('@') ? clean : `${clean}@${domain}`;
  }

  async function fetchOwnProfile(client, userId) {
    const { data, error } = await client
      .from('profiles')
      .select('id, role, student_id, full_name, email, avatar_url, preferences, created_at')
      .eq('id', userId)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  async function fetchOwnRoster(client, studentId) {
    const { data, error } = await client
      .from('students')
      .select('id, student_id, full_name, department, year, email, active')
      .eq('student_id', studentId)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  async function signOut() {
    const client = window.getSupabaseClient();
    if (!client) return;
    const { error } = await client.auth.signOut({ scope: 'global' });
    if (error) throw error;
  }

  async function signInStudent(studentId, password) {
    const client = window.requireSupabaseClient();
    const email = mapStudentIdToEmail(studentId);
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw error;

    const profile = await fetchOwnProfile(client, data.user.id);
    if (!profile || profile.role !== 'student' || !profile.student_id) {
      await client.auth.signOut({ scope: 'global' });
      throw new Error('This account is not registered as a student voter.');
    }

    const roster = await fetchOwnRoster(client, profile.student_id);
    if (!roster || roster.active !== true) {
      await client.auth.signOut({ scope: 'global' });
      throw new Error('Your student account is inactive or not on the authorized roster.');
    }

    return { session: data.session, profile, roster };
  }

  async function getMfaStatus(client) {
    const [{ data: aal, error: aalErr }, { data: factors, error: facErr }] = await Promise.all([
      client.auth.mfa.getAuthenticatorAssuranceLevel(),
      client.auth.mfa.listFactors()
    ]);
    if (aalErr) throw aalErr;
    if (facErr) throw facErr;
    const totpFactors = (factors && factors.totp ? factors.totp : []).filter((f) => f.status === 'verified');
    return {
      currentLevel: aal ? aal.currentLevel : 'aal1',
      nextLevel: aal ? aal.nextLevel : 'aal1',
      totpFactors
    };
  }

  async function signInAdmin(email, password) {
    const client = window.requireSupabaseClient();
    const { data, error } = await client.auth.signInWithPassword({
      email: String(email || '').trim(),
      password
    });
    if (error) throw error;

    const profile = await fetchOwnProfile(client, data.user.id);
    if (!profile || profile.role !== 'admin') {
      await client.auth.signOut({ scope: 'global' });
      throw new Error('This account does not have administrator access.');
    }

    const mfa = await getMfaStatus(client);
    return { session: data.session, profile, mfa };
  }

  async function verifyAdminTotp(factorId, code) {
    const client = window.requireSupabaseClient();
    const cleanCode = String(code || '').replace(/\s+/g, '');
    const { data: challenge, error: chErr } = await client.auth.mfa.challenge({ factorId });
    if (chErr) throw chErr;
    const { data, error } = await client.auth.mfa.verify({
      factorId,
      challengeId: challenge.id,
      code: cleanCode
    });
    if (error) throw error;
    return data;
  }

  async function enrollAdminTotp() {
    const client = window.requireSupabaseClient();
    const { data, error } = await client.auth.mfa.enroll({
      factorType: 'totp',
      friendlyName: 'Digital Vote Admin'
    });
    if (error) throw error;
    return data;
  }

  async function completeAdminTotpEnrollment(factorId, code) {
    const client = window.requireSupabaseClient();
    const cleanCode = String(code || '').replace(/\s+/g, '');
    const { data, error } = await client.auth.mfa.challengeAndVerify({
      factorId,
      code: cleanCode
    });
    if (error) throw error;
    return data;
  }

  async function restoreCurrentUser() {
    const client = window.getSupabaseClient();
    if (!client) return null;

    const { data, error } = await client.auth.getSession();
    if (error || !data || !data.session) return null;

    const profile = await fetchOwnProfile(client, data.session.user.id);
    if (!profile) {
      await client.auth.signOut({ scope: 'global' });
      return null;
    }

    if (profile.role === 'student') {
      if (!profile.student_id) {
        await client.auth.signOut({ scope: 'global' });
        return null;
      }
      const roster = await fetchOwnRoster(client, profile.student_id);
      if (!roster || roster.active !== true) {
        await client.auth.signOut({ scope: 'global' });
        return null;
      }
      return { session: data.session, profile, roster, requiresMfa: false };
    }

    if (profile.role === 'admin') {
      const mfa = await getMfaStatus(client);
      const requiresMfa = mfa.totpFactors.length > 0 && mfa.currentLevel !== 'aal2';
      return { session: data.session, profile, roster: null, mfa, requiresMfa };
    }

    await client.auth.signOut({ scope: 'global' });
    return null;
  }

  function onAuthStateChange(callback) {
    const client = window.getSupabaseClient();
    if (!client) return null;
    return client.auth.onAuthStateChange(callback);
  }

  async function updateMyPassword(newPassword) {
    const client = window.requireSupabaseClient();
    const { error } = await client.auth.updateUser({ password: newPassword });
    if (error) throw error;
  }

  async function getElectionStats() {
    const client = window.requireSupabaseClient();
    const { data, error } = await client.rpc('get_election_stats');
    if (error) throw error;
    return data || [];
  }

  async function startVoting(electionId) {
    const client = window.requireSupabaseClient();
    const { data, error } = await client.rpc('start_voting', { p_election_id: electionId });
    if (error) throw error;
    return data;
  }

  async function submitBallot(electionId, choices) {
    const client = window.requireSupabaseClient();
    const { data, error } = await client.rpc('submit_ballot', {
      p_election_id: electionId,
      p_choices: choices
    });
    if (error) throw error;
    return data;
  }

  window.dvApi = {
    mapStudentIdToEmail,
    signInStudent,
    signInAdmin,
    verifyAdminTotp,
    enrollAdminTotp,
    completeAdminTotpEnrollment,
    restoreCurrentUser,
    onAuthStateChange,
    signOut,
    updateMyPassword,
    getElectionStats,
    startVoting,
    submitBallot
  };
})();
