// =====================================================================
// Digital Vote - Supabase Client Singleton (UMD global build)
// =====================================================================
(function () {
  let clientInstance = null;

  function getSupabaseClient() {
    if (clientInstance) return clientInstance;
    const cfg = window.DV_CONFIG;
    if (!cfg || !cfg.isConfigured()) {
      return null;
    }
    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
      console.error('Supabase UMD library failed to load.');
      return null;
    }
    clientInstance = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: false
      }
    });
    return clientInstance;
  }

  function requireSupabaseClient() {
    const client = getSupabaseClient();
    if (!client) {
      throw new Error('Supabase is not configured yet. Update js/config.js with your Project URL and public anon key.');
    }
    return client;
  }

  window.getSupabaseClient = getSupabaseClient;
  window.requireSupabaseClient = requireSupabaseClient;
})();
