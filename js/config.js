<<<<<<< HEAD
// Replace these two values with your Supabase project settings.
// Supabase Dashboard -> Project Settings -> API. Never put service_role here.
export const SUPABASE_URL = "https://adntyyuzaeegmxvpxmdr.supabase.co";
export const SUPABASE_ANON_KEY = "sb_publishable_S_eMX6yY0egA3vVrkIa9MA_yzNoJupg";
export const STUDENT_LOGIN_DOMAIN = "digitalvote.local";
=======
// =====================================================================
// Digital Vote - Configuration (Public settings ONLY)
// Supabase Dashboard -> Project Settings -> API
// NEVER put the service_role key or database password in this file.
// =====================================================================
(function () {
  window.DV_CONFIG = {
    SUPABASE_URL: 'https://adntyyuzaeegmxvpxmdr.supabase.co',
    SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFkbnR5eXV6YWVlZ214dnB4bWRyIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTcwODM0NzYsImV4cCI6MjExMjY1OTQ3Nn0.axDESjXSfEdM1WWLf00YpFaQbkfrNnF6YljU5iRKd14',
    STUDENT_LOGIN_DOMAIN: 'digitalvote.local',
    FEATURES: {
      sessionProctoring: true,
      webcamProctoring: false
    },
    isConfigured: function () {
      return (
        Boolean(this.SUPABASE_URL) &&
        Boolean(this.SUPABASE_ANON_KEY) &&
        !this.SUPABASE_URL.includes('YOUR_PROJECT_ID') &&
        !this.SUPABASE_ANON_KEY.includes('YOUR_SUPABASE_ANON_KEY')
      );
    }
  };
})();
>>>>>>> c0163b1 (Phase 3: data layer, auth, TOTP 2FA, and student import script)
