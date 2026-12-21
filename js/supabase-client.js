/* supabase-client.js - creates the one Supabase connection (window.sb). */
(function () {
  'use strict';
  var c = window.DV_CONFIG;
  var lib = window.supabase; // global created by the Supabase UMD script
  if (!lib || !c || /YOUR-/.test(c.SUPABASE_URL + c.SUPABASE_ANON_KEY)) {
    window.dvConfigError = true;
    console.error('Digital Vote: edit js/config.js with your Supabase URL and anon key.');
    return;
  }
  window.sb = lib.createClient(c.SUPABASE_URL, c.SUPABASE_ANON_KEY, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
      storage: c.KEEP_LOGIN_AFTER_CLOSE ? window.localStorage : window.sessionStorage
    }
  });
})();
