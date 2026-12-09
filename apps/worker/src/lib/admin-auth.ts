import type { Env } from "../env";
import {
  base64UrlDecode,
  base64UrlEncode,
  hmacSha256,
  timingSafeEqual,
  utf8,
  utf8Decode,
} from "./encoding";
import { HttpError } from "./http";
import { adminSessionSecret } from "./secrets";

/**
 * Dashboard auth (password-only) and processor-token auth.
 *  - Browser admin: POST /admin/login checks ADMIN_DASHBOARD_PASSWORD and
 *    issues a 12h HMAC session token. The signing key derives from BOT_TOKEN
 *    plus the stored password digest, so rotating the password invalidates
 *    every outstanding session (ADMIN_SESSION_SECRET overrides the key).
 *  - Local processor: PROCESSOR_TOKEN bearer on /admin/jobs/* only. A browser
 *    session token never authorizes job claim/complete/fail.
 * No email, no username, no Cloudflare Access, no Telegram initData here.
 */

export const ADMIN_SESSION_TTL_SEC = 12 * 60 * 60;
const VERSION = "v1";
const CLOCK_SKEW_SEC = 60;

export interface AdminIdentity {
  /** True only for the local ADMIN_DEV_MODE bypass. */
  dev: boolean;
  /** Recorded as upload_jobs.created_by. Password auth has no per-admin identity. */
  createdBy: string;
}

export interface AdminClaims {
  purpose: "admin-session";
  iat: number;
  exp: number;
}

/** Dev bypass is honored only with the explicit flag and never in production. */
export function isDevMode(env: Env): boolean {
  return env.ADMIN_DEV_MODE === "true" && env.ENVIRONMENT !== "production";
}

export async function sha256Digest(text: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", utf8(text) as BufferSource);
  return new Uint8Array(digest);
}

/**
 * Constant-time dashboard-password check: SHA-256 both sides first so the
 * comparison itself never leaks length. False when no password is configured.
 */
export async function verifyDashboardPassword(provided: string, env: Env): Promise<boolean> {
  const expected = env.ADMIN_DASHBOARD_PASSWORD ?? "";
  if (!expected) return false;
  const [a, b] = await Promise.all([sha256Digest(provided), sha256Digest(expected)]);
  return timingSafeEqual(a, b);
}

export async function issueAdminToken(
  secret: string,
  now: number,
): Promise<{ token: string; claims: AdminClaims }> {
  const claims: AdminClaims = {
    purpose: "admin-session",
    iat: now,
    exp: now + ADMIN_SESSION_TTL_SEC,
  };
  const body = base64UrlEncode(utf8(JSON.stringify(claims)));
  const sig = base64UrlEncode(await hmacSha256(utf8(secret), utf8(`${VERSION}.${body}`)));
  return { token: `${VERSION}.${body}.${sig}`, claims };
}

/** Verifies signature, purpose and expiry. Any failure returns null. */
export async function verifyAdminToken(
  token: string,
  secret: string,
  now: number,
): Promise<AdminClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== VERSION) return null;
  const body = parts[1] ?? "";
  const sig = base64UrlDecode(parts[2] ?? "");
  if (!sig) return null;

  const expected = await hmacSha256(utf8(secret), utf8(`${VERSION}.${body}`));
  if (!timingSafeEqual(sig, expected)) return null;

  const raw = base64UrlDecode(body);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decode(raw));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const c = parsed as Record<string, unknown>;
  if (c.purpose !== "admin-session") return null;
  if (!Number.isSafeInteger(c.iat) || !Number.isSafeInteger(c.exp)) return null;
  const claims: AdminClaims = { purpose: "admin-session" as const, iat: c.iat as number, exp: c.exp as number };
  if (now >= claims.exp) return null;
  if (claims.iat > now + CLOCK_SKEW_SEC) return null;
  return claims;
}

function bearerToken(req: Request): string | null {
  const match = /^Bearer (.+)$/.exec(req.headers.get("Authorization") ?? "");
  return match?.[1]?.trim() || null;
}

/**
 * Resolves the browser admin. Local dev (ADMIN_DEV_MODE=true, not production)
 * skips the password entirely. Otherwise a valid session token is required;
 * a missing dashboard password is a server misconfiguration (500), and any
 * token problem is a generic 401.
 */
export async function requireAdmin(req: Request, env: Env, now: number): Promise<AdminIdentity> {
  if (isDevMode(env)) {
    return { dev: true, createdBy: "dev" };
  }
  if (!env.ADMIN_DASHBOARD_PASSWORD) throw new HttpError(500, "dashboard_not_configured");

  const secret = await adminSessionSecret(env);
  if (!secret) throw new HttpError(500, "dashboard_not_configured");

  const token = bearerToken(req);
  if (!token) throw new HttpError(401, "unauthorized");
  const claims = await verifyAdminToken(token, secret, now);
  if (!claims) throw new HttpError(401, "unauthorized");
  return { dev: false, createdBy: "admin" };
}

/** Constant-time processor-token check (hash first so length does not leak). */
export async function requireProcessor(req: Request, env: Env): Promise<void> {
  const expected = env.PROCESSOR_TOKEN?.trim();
  if (!expected) throw new HttpError(500, "processor_not_configured");

  const header = req.headers.get("X-Processor-Token")?.trim();
  const provided = header || bearerToken(req) || "";
  if (!provided) throw new HttpError(401, "unauthorized");

  const [a, b] = await Promise.all([sha256Digest(provided), sha256Digest(expected)]);
  if (!timingSafeEqual(a, b)) throw new HttpError(401, "unauthorized");
}
