/* config.js - the ONLY place with settings.
   It is PUBLIC (anyone can read it on the live site), so it may hold ONLY:
     - the Supabase Project URL
     - the Supabase "anon" (public / publishable) key
   NEVER put the service_role key, the database password, or any private token here. */
window.DV_CONFIG = Object.freeze({
  SUPABASE_URL: 'https://adntyyuzaeegmxvpxmdr.supabase.co',
  SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFkbnR5eXV6YWVlZ214dnB4bWRyIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTcwODM0NzYsImV4cCI6MjExMjY1OTQ3Nn0.axDESjXSfEdM1WWLf00YpFaQbkfrNnF6YljU5iRKd14',

  // Students log in with Student ID; the site turns it into <id>@<this domain>.
  // These are login names only - no email is ever sent. Must match the
  // STUDENT_EMAIL_DOMAIN secret of the import-students Edge Function.
  STUDENT_EMAIL_DOMAIN: 'students.dv.local',

  // Choices shown in the admin forms. Departments you add here appear in the dropdowns
  // next to any department already in the student list. Example: ['Computer Hardware Engineering', 'Electronics']
  DEPARTMENTS: [
    'Civil Engineering',
    'Computer Science & Technology',
    'Electrical and Electronics Engineering',
    'Electronics Engineering',
    'Instrumentation Engineering',
    'Mechanical Engineering'
  ],
  YEARS: [1, 2, 3, 4, 5, 6],

  // Automatic logout after this many minutes without activity.
  STUDENT_IDLE_MINUTES: 15,
  ADMIN_IDLE_MINUTES: 30,

  // false = login ends when the browser tab/window is closed (recommended for shared computers).
  KEEP_LOGIN_AFTER_CLOSE: false
});