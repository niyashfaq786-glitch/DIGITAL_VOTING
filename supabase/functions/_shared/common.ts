import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.49.4";

export const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

export function createAdminClient(): SupabaseClient {
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!url || !serviceKey) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.");
  }
  return createClient(url, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

export function createAnonClient(): SupabaseClient {
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  if (!url || !anonKey) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_ANON_KEY.");
  }
  return createClient(url, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

export function getClientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for") ?? "";
  const first = fwd.split(",")[0]?.trim();
  return first || req.headers.get("cf-connecting-ip") || "unknown";
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const json = atob(padded);
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function requireActiveAdminMfa(
  req: Request,
  adminClient: SupabaseClient,
): Promise<{ userId: string } | Response> {
  const authHeader = req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    return jsonResponse({ error: "Missing authorization token." }, 401);
  }
  const token = authHeader.slice(7).trim();
  const { data: userData, error: userErr } = await adminClient.auth.getUser(token);
  if (userErr || !userData.user) {
    return jsonResponse({ error: "Invalid or expired session." }, 401);
  }
  if (!userData.user.email_confirmed_at) {
    return jsonResponse({ error: "Verify your email address first." }, 403);
  }

  const userId = userData.user.id;
  const { data: profile, error: profErr } = await adminClient
    .from("profiles")
    .select("role, account_status")
    .eq("id", userId)
    .single();

  if (profErr || !profile || profile.role !== "admin" || profile.account_status !== "active") {
    return jsonResponse({ error: "Active administrator access required." }, 403);
  }

  const { data: secSetting } = await adminClient
    .from("system_settings")
    .select("value")
    .eq("key", "security_policies")
    .maybeSingle();

  const requireMfa = (secSetting?.value as Record<string, unknown> | undefined)?.require_admin_totp_mfa !== false;
  if (requireMfa) {
    const claims = decodeJwtPayload(token);
    if (claims?.aal !== "aal2") {
      return jsonResponse({ error: "Two-factor authentication (TOTP MFA) is required." }, 403);
    }
  }

  return { userId };
}

export function isAllowedRedirectUrl(candidate: string | undefined): string | null {
  if (!candidate) return null;
  try {
    const parsed = new URL(candidate);
    const rawAllowlist = Deno.env.get("ALLOWED_REDIRECT_ORIGINS") ?? "";
    const configuredOrigins = rawAllowlist
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const siteUrl = Deno.env.get("SITE_URL")?.trim();
    if (siteUrl) {
      try {
        configuredOrigins.push(new URL(siteUrl).origin);
      } catch {
        // Ignore malformed SITE_URL
      }
    }

    // In local development allow http://localhost and http://127.0.0.1; otherwise require HTTPS + exact origin match
    const isLocalhost =
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") &&
      (parsed.protocol === "http:" || parsed.protocol === "https:");

    if (isLocalhost) return parsed.toString();
    if (parsed.protocol !== "https:") return null;
    if (configuredOrigins.includes(parsed.origin)) return parsed.toString();
    return null;
  } catch {
    return null;
  }
}

export async function sleepProgressiveDelay(attempts: number): Promise<void> {
  if (attempts <= 1) return;
  const delayMs = Math.min(4000, (attempts - 1) * 600);
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}
