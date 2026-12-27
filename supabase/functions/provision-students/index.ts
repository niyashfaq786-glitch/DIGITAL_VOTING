import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  corsHeaders,
  createAdminClient,
  isAllowedRedirectUrl,
  jsonResponse,
  requireActiveAdminMfa,
} from "../_shared/common.ts";

interface StudentImportRow {
  student_id?: string;
  password?: string;
  full_name?: string;
  email?: string;
  department?: string;
  programme?: string;
  academic_year?: string;
  semester?: string;
  batch?: string;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed." }, 405);
  }

  try {
    const admin = createAdminClient();
    const authRes = await requireActiveAdminMfa(req, admin);
    if (authRes instanceof Response) return authRes;

    const body = (await req.json()) as {
      rows?: StudentImportRow[];
      redirect_to?: string;
    };
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (rows.length === 0 || rows.length > 200) {
      return jsonResponse({ error: "Provide between 1 and 200 student rows per batch." }, 400);
    }

    const redirectTo = isAllowedRedirectUrl(body.redirect_to);
    if (body.redirect_to && !redirectTo) {
      return jsonResponse({ error: "Redirect URL is not in the approved allowlist." }, 400);
    }

    // Load configurable college & security policies
    const { data: settingsRows } = await admin
      .from("system_settings")
      .select("key, value")
      .in("key", ["college_identity", "security_policies"]);

    const settingsMap = new Map<string, Record<string, unknown>>();
    for (const s of settingsRows ?? []) {
      settingsMap.set(s.key, (s.value as Record<string, unknown>) ?? {});
    }
    const collegeCfg = settingsMap.get("college_identity") ?? {};
    const secCfg = settingsMap.get("security_policies") ?? {};

    const minDigits = Number(secCfg.min_student_numeric_password_length ?? 10);
    const idRegex = new RegExp(String(collegeCfg.student_id_regex ?? "^[A-Za-z0-9_-]{4,32}$"));
    const allowedDomains = Array.isArray(collegeCfg.allowed_student_email_domains)
      ? (collegeCfg.allowed_student_email_domains as string[]).map((d) => d.toLowerCase())
      : [];

    const seenIds = new Set<string>();
    const seenEmails = new Set<string>();
    const results: Array<{ row_index: number; student_id: string; status: "created" | "failed"; error?: string }> = [];

    let createdCount = 0;
    let failedCount = 0;

    for (let idx = 0; idx < rows.length; idx++) {
      const r = rows[idx];
      const studentId = String(r.student_id ?? "").trim();
      const password = String(r.password ?? "").trim();
      const fullName = String(r.full_name ?? "").trim();
      const email = String(r.email ?? "").trim().toLowerCase();
      const department = String(r.department ?? "").trim();
      const programme = String(r.programme ?? "").trim() || null;
      const academicYear = String(r.academic_year ?? "").trim();
      const semester = String(r.semester ?? "").trim() || null;
      const batch = String(r.batch ?? "").trim() || null;

      const rowNum = idx + 1;
      const errs: string[] = [];

      if (!studentId || !idRegex.test(studentId)) errs.push("Invalid Student ID format");
      if (!fullName) errs.push("Missing full name");
      if (!department) errs.push("Missing department");
      if (!academicYear) errs.push("Missing academic year");
      if (!/^\d+$/.test(password) || password.length < minDigits) {
        errs.push(`Password must be at least ${minDigits} digits`);
      }
      if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        errs.push("Invalid email");
      } else if (allowedDomains.length > 0) {
        const domain = email.split("@")[1] ?? "";
        if (!allowedDomains.includes(domain)) {
          errs.push("Email domain not allowed by college settings");
        }
      }

      if (studentId && seenIds.has(studentId)) errs.push("Duplicate Student ID in batch");
      if (email && seenEmails.has(email)) errs.push("Duplicate email in batch");
      if (studentId) seenIds.add(studentId);
      if (email) seenEmails.add(email);

      if (errs.length > 0) {
        failedCount++;
        results.push({ row_index: rowNum, student_id: studentId || "—", status: "failed", error: errs.join("; ") });
        continue;
      }

      // Check existing DB conflicts
      const { data: conflict } = await admin
        .from("students")
        .select("student_id, registered_email")
        .or(`student_id.eq.${studentId},registered_email.eq.${email}`)
        .limit(1)
        .maybeSingle();

      if (conflict) {
        failedCount++;
        results.push({
          row_index: rowNum,
          student_id: studentId,
          status: "failed",
          error: conflict.student_id === studentId ? "Student ID already exists" : "Email already exists",
        });
        continue;
      }

      // Create Supabase Auth user (password never stored anywhere in app tables or logs)
      const { data: createdAuth, error: authErr } = await admin.auth.admin.createUser({
        email,
        password,
        email_confirm: false,
        app_metadata: { account_type: "student" },
        user_metadata: { full_name: fullName },
      });

      if (authErr || !createdAuth.user) {
        failedCount++;
        results.push({
          row_index: rowNum,
          student_id: studentId,
          status: "failed",
          error: authErr?.message ?? "Account conflict or auth creation error",
        });
        continue;
      }

      const newUserId = createdAuth.user.id;
      const { error: profErr } = await admin.from("profiles").insert({
        id: newUserId,
        full_name: fullName,
        role: "student",
        account_status: "pending_verification",
        department,
      });

      if (profErr) {
        await admin.auth.admin.deleteUser(newUserId);
        failedCount++;
        results.push({ row_index: rowNum, student_id: studentId, status: "failed", error: "Failed to create profile" });
        continue;
      }

      const { error: stuErr } = await admin.from("students").insert({
        user_id: newUserId,
        student_id: studentId,
        registered_email: email,
        department,
        programme,
        academic_year: academicYear,
        semester,
        batch,
        imported_by: authRes.userId,
      });

      if (stuErr) {
        await admin.auth.admin.deleteUser(newUserId);
        failedCount++;
        results.push({ row_index: rowNum, student_id: studentId, status: "failed", error: "Failed to create student record" });
        continue;
      }

      // Trigger Supabase confirmation email
      const anonUrl = Deno.env.get("SUPABASE_URL") ?? "";
      const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
      if (anonUrl && anonKey) {
        await fetch(`${anonUrl}/auth/v1/resend`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            apikey: anonKey,
          },
          body: JSON.stringify({
            type: "signup",
            email,
            ...(redirectTo ? { options: { email_redirect_to: redirectTo } } : {}),
          }),
        }).catch(() => {});
      }

      createdCount++;
      results.push({ row_index: rowNum, student_id: studentId, status: "created" });
    }

    await admin.rpc("dv_service_audit_log", {
      p_actor_user_id: authRes.userId,
      p_actor_role: "admin",
      p_action: "Provisioned student batch",
      p_module: "Students",
      p_outcome: "success",
      p_metadata: { total: rows.length, created: createdCount, failed: failedCount },
    });

    return jsonResponse({
      total: rows.length,
      created: createdCount,
      failed: failedCount,
      results,
    });
  } catch (err) {
    console.error("provision-students error:", err instanceof Error ? err.message : "unknown");
    return jsonResponse({ error: "Unable to provision students." }, 500);
  }
});
