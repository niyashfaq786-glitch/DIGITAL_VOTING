/**
 * Digital Vote Supabase Client Initialization
 * Uses pinned @supabase/supabase-js@2.49.4 loaded in index.html.
 */
(function (global) {
  "use strict";

  const cfg = global.DV_CONFIG;
  if (!cfg || !cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY) {
    console.error("Digital Vote: Missing public Supabase configuration.");
    return;
  }
  if (!global.supabase || typeof global.supabase.createClient !== "function") {
    console.error("Digital Vote: Supabase JS client library failed to load.");
    return;
  }

  // Use window.sessionStorage so each browser tab keeps an isolated session (2+ accounts at once across tabs)
  let tabStorage;
  try {
    tabStorage = global.sessionStorage;
  } catch {
    tabStorage = undefined;
  }

  global.dvSupabase = global.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
    auth: {
      storage: tabStorage,
      storageKey: "dv-auth-tab-session",
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      flowType: "pkce",
    },
  });

  /**
   * Call a Supabase Edge Function with optional bearer token (defaults to current session JWT).
   */
  global.dvInvokeEdge = async function dvInvokeEdge(fnName, body, explicitToken) {
    const sb = global.dvSupabase;
    if (!sb) throw new Error("Backend client is unavailable.");

    let token = explicitToken || null;
    if (!token) {
      const { data } = await sb.auth.getSession();
      token = data?.session?.access_token || null;
    }

    const headers = {
      "Content-Type": "application/json",
      apikey: cfg.SUPABASE_ANON_KEY,
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const res = await fetch(`${cfg.SUPABASE_URL}/functions/v1/${fnName}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body || {}),
    });

    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(payload.error || payload.message || `Request failed (${res.status})`);
      err.status = res.status;
      err.payload = payload;
      throw err;
    }
    return payload;
  };
})(window);
