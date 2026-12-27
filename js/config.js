/**
 * Digital Vote Public Runtime Configuration
 *
 * SECURITY: Only the public Supabase project URL and public anon/publishable key
 * may appear in browser-side configuration. Never place service_role keys,
 * database passwords, SMTP credentials, or bootstrap secrets here.
 */
(function (global) {
  "use strict";

  const runtimeOverrides = global.__DV_ENV__ || {};

  global.DV_CONFIG = Object.freeze({
    SUPABASE_URL: runtimeOverrides.SUPABASE_URL || "https://adntyyuzaeegmxvpxmdr.supabase.co",
    SUPABASE_ANON_KEY:
      runtimeOverrides.SUPABASE_ANON_KEY ||
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFkbnR5eXV6YWVlZ214dnB4bWRyIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTcwODM0NzYsImV4cCI6MjExMjY1OTQ3Nn0.axDESjXSfEdM1WWLf00YpFaQbkfrNnF6YljU5iRKd14",
    APP_NAME: "Digital Vote",
    MIN_ADMIN_PASSWORD_LENGTH: 10,
  });
})(window);
