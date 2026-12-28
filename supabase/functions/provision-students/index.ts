import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import {
  corsHeaders,
  createAdminClient,
  jsonResponse,
  requireActiveAdminMfa,
} from "../_shared/common.ts";

interface StudentImportRow {
  student_id?: string;
  password?: string;
  full_name?: string;
  department?: string;
  academic_year?: string;
  programme?: string;
  semester?: string;
  batch?: string;
}

function makeInternalAuthEmail(studentId: string): string {
  const slug = studentId.toLowerCase().replace(/[^a-z0-9._-]/g, "_") || "stu";
  const uniq = crypto.randomUUID().slice(0, 8);
  return `stu_${slug}_${uniq}@students.digitalvote.internal`;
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
    };
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (rows.length === 0 || rows.length > 200) {
      return jsonResponse({ error: "Provide between 1 and 200 student rows per batch." }, 400);
    }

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

    const seenIds = new Set<string>();
    const results: Array<{ row_index: number; student_id: string; status: "created" | "failed"; error?: string }> = [];

    let createdCount = 0;
    let failedCount = 0;

    for (let idx = 0; idx < rows.length; idx++) {
      const r = rows[idx];
      const studentId = String(r.student_id ?? "").trim();
      const password = String(r.password ?? "").trim();
      const fullName = String(r.full_name ?? "").trim();
      const department = String(r.department ?? "").trim();
      const academicYear = String(r.academic_year ?? "").trim();
      const programme = String(r.programme ?? "").trim() || null;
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

      if (studentId && seenIds.has(studentId.toLowerCase())) errs.push("Duplicate Student ID in batch");
      if (studentId) seenIds.add(studentId.toLowerCase());

      if (errs.length > 0) {
        failedCount++;
        results.push({ row_index: rowNum, student_id: studentId || "—", status: "failed", error: errs.join("; ") });
        continue;
      }

      const { data: conflict } = await admin
        .from("students")
        .select("student_id")
        .eq("student_id", studentId)
        .limit(1)
        .maybeSingle();

      if (conflict) {
        failedCount++;
        results.push({
          row_index: rowNum,
          student_id: studentId,
          status: "failed",
          error: "Student ID already exists",
        });
        continue;
      }

      // Internal non-routable Auth identifier with email_confirm: true so NO transactional email is ever sent
      const internalEmail = makeInternalAuthEmail(studentId);
      const { data: createdAuth, error: authErr } = await admin.auth.admin.createUser({
        email: internalEmail,
        password,
        email_confirm: true,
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
      const nowIso = new Date().toISOString();

      const { error: profErr } = await admin.from("profiles").insert({
        id: newUserId,
        full_name: fullName,
        role: "student",
        account_status: "active",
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
        registered_email: null,
        department,
        programme,
        academic_year: academicYear,
        semester,
        batch,
        email_verified_at: nowIso,
        imported_by: authRes.userId,
      });

      if (stuErr) {
        await admin.auth.admin.deleteUser(newUserId);
        failedCount++;
        results.push({ row_index: rowNum, student_id: studentId, status: "failed", error: "Failed to create student record" });
        continue;
      }

      createdCount++;
      results.push({ row_index: rowNum, student_id: studentId, status: "created" });
    }

    await admin.rpc("dv_service_audit_log", {
      p_actor_user_id: authRes.userId,
      p_actor_role: "admin",
      p_action: "Provisioned active student batch (no email)",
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
