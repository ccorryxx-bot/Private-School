import type { Env } from "../env";
import { base64UrlDecode, timingSafeEqual, utf8, utf8Decode } from "./encoding";
import { HttpError } from "./http";

/**
 * Cloudflare Access JWT verification for the admin dashboard.
 * Access terminates the login (email OTP / IdP) at its edge and injects a
 * signed RS256 JWT; the Worker re-verifies signature (JWKS), audience and
 * expiry, then applies the ADMIN_EMAILS allowlist. Telegram initData is
 * never accepted here — the dashboard is a different trust boundary.
 */

export interface AccessIdentity {
  email: string;
  dev: boolean;
}

interface AccessJwk extends JsonWebKey {
  kid?: string;
}

interface JwkSet {
  keys: AccessJwk[];
}

let jwksCache: { url: string; at: number; set: JwkSet } | null = null;
const JWKS_CACHE_TTL_SEC = 300;
const CLOCK_SKEW_SEC = 60;

/** Dev bypass is honored only with the explicit flag and never in production. */
export function isDevMode(env: Env): boolean {
  return env.ADMIN_DEV_MODE === "true" && env.ENVIRONMENT !== "production";
}

export function parseAdminEmails(env: Env): string[] {
  return (env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.length > 0);
}

function teamDomain(env: Env): string | null {
  const raw = env.ACCESS_TEAM_DOMAIN?.trim();
  if (!raw) return null;
  return raw.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

function jwksUrl(env: Env): string | null {
  if (env.ACCESS_JWKS_URL) return env.ACCESS_JWKS_URL;
  const team = teamDomain(env);
  return team ? `https://${team}/cdn-cgi/access/certs` : null;
}

async function loadJwks(env: Env, now: number): Promise<JwkSet | null> {
  // Test/offline override (never set in production): a literal JWKS document.
  if (env.ACCESS_JWKS_JSON) {
    try {
      const parsed = JSON.parse(env.ACCESS_JWKS_JSON) as JwkSet;
      return parsed && Array.isArray(parsed.keys) ? parsed : null;
    } catch {
      return null;
    }
  }
  const url = jwksUrl(env);
  if (!url) return null;
  if (jwksCache && jwksCache.url === url && now - jwksCache.at < JWKS_CACHE_TTL_SEC) {
    return jwksCache.set;
  }
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const set = (await res.json()) as JwkSet;
    if (!set || !Array.isArray(set.keys)) return null;
    jwksCache = { url, at: now, set };
    return set;
  } catch {
    return null;
  }
}

function decodeJsonPart(part: string): Record<string, unknown> | null {
  const bytes = base64UrlDecode(part);
  if (!bytes) return null;
  try {
    const parsed: unknown = JSON.parse(utf8Decode(bytes));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Verifies one Access JWT. Returns the admin email, or null for any failure. */
export async function verifyAccessToken(
  token: string,
  env: Env,
  now: number,
): Promise<{ email: string } | null> {
  const aud = env.ACCESS_AUD?.trim();
  if (!aud) return null;

  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const header = decodeJsonPart(parts[0] ?? "");
  const payload = decodeJsonPart(parts[1] ?? "");
  if (!header || !payload) return null;
  if (header.alg !== "RS256" || typeof header.kid !== "string") return null;

  const signature = base64UrlDecode(parts[2] ?? "");
  if (!signature) return null;

  const jwks = await loadJwks(env, now);
  const jwk = jwks?.keys.find((k) => k.kid === header.kid);
  if (!jwk) return null;

  let verified = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      signature as BufferSource,
      utf8(`${parts[0]}.${parts[1]}`) as BufferSource,
    );
  } catch {
    return null;
  }
  if (!verified) return null;

  const exp = payload.exp;
  if (typeof exp !== "number" || now > exp + CLOCK_SKEW_SEC) return null;
  const nbf = payload.nbf;
  if (typeof nbf === "number" && now + CLOCK_SKEW_SEC < nbf) return null;

  const tokenAud = payload.aud;
  const audOk =
    typeof tokenAud === "string"
      ? tokenAud === aud
      : Array.isArray(tokenAud) && tokenAud.some((a) => a === aud);
  if (!audOk) return null;

  const team = teamDomain(env);
  if (team && typeof payload.iss === "string" && payload.iss !== `https://${team}`) {
    return null;
  }

  const email = payload.email;
  if (typeof email !== "string" || email.trim() === "") return null;
  return { email: email.trim().toLowerCase() };
}

function bearerToken(req: Request): string | null {
  const access = req.headers.get("cf-access-jwt-assertion");
  if (access) return access;
  const match = /^Bearer (.+)$/.exec(req.headers.get("Authorization") ?? "");
  return match?.[1] ?? null;
}

/**
 * Resolves the dashboard admin. Local dev (ADMIN_DEV_MODE=true, not production)
 * skips Access entirely. Otherwise: verified JWT + email allowlist, fail closed.
 */
export async function requireAdmin(
  req: Request,
  env: Env,
  now: number,
): Promise<AccessIdentity> {
  if (isDevMode(env)) {
    return { email: (env.ADMIN_DEV_EMAIL?.trim().toLowerCase() || "dev@localhost"), dev: true };
  }
  if (!env.ACCESS_AUD?.trim()) throw new HttpError(500, "access_not_configured");

  const token = bearerToken(req);
  if (!token) throw new HttpError(401, "unauthorized");

  const identity = await verifyAccessToken(token, env, now);
  if (!identity) throw new HttpError(401, "unauthorized");

  const allowlist = parseAdminEmails(env);
  if (!allowlist.includes(identity.email)) throw new HttpError(403, "forbidden");
  return { email: identity.email, dev: false };
}

async function sha256(text: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", utf8(text) as BufferSource);
  return new Uint8Array(digest);
}

/** Constant-time processor-token check (hash first so length does not leak). */
export async function requireProcessor(req: Request, env: Env): Promise<void> {
  const expected = env.PROCESSOR_TOKEN?.trim();
  if (!expected) throw new HttpError(500, "processor_not_configured");

  const header = req.headers.get("X-Processor-Token")?.trim();
  const match = /^Bearer (.+)$/.exec(req.headers.get("Authorization") ?? "");
  const provided = header || match?.[1]?.trim() || "";
  if (!provided) throw new HttpError(401, "unauthorized");

  const [a, b] = await Promise.all([sha256(provided), sha256(expected)]);
  if (!timingSafeEqual(a, b)) throw new HttpError(401, "unauthorized");
}

