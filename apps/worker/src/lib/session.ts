import {
  base64UrlDecode,
  base64UrlEncode,
  hmacSha256,
  timingSafeEqual,
  utf8,
  utf8Decode,
} from "./encoding";

const VERSION = "v1";

/**
 * A session token lives 1 hour and can be refreshed indefinitely — there is
 * no absolute max age (owner decision, 2026-12-10: enter whenever, stay as
 * long as needed). `oiat` stays in the claims for format compatibility and
 * observability, but nothing enforces a ceiling on it any more. Trade-off:
 * a leaked session string stays usable until the session secret rotates;
 * banned users are still blocked per request (see lib/guard.ts).
 */
export const SESSION_TTL_SEC = 60 * 60;
const CLOCK_SKEW_SEC = 60;

export interface SessionClaims {
  /** Telegram user id */
  u: number;
  /** issued at (unix seconds) */
  iat: number;
  /** expires at (unix seconds) */
  exp: number;
  /** original login time (unix seconds), carried over on refresh */
  oiat: number;
}

async function mac(secret: string, message: string): Promise<Uint8Array> {
  return hmacSha256(utf8(secret), utf8(message));
}

export async function signSession(claims: SessionClaims, secret: string): Promise<string> {
  const body = base64UrlEncode(utf8(JSON.stringify(claims)));
  const sig = base64UrlEncode(await mac(secret, `${VERSION}.${body}`));
  return `${VERSION}.${body}.${sig}`;
}

export async function verifySession(
  token: string,
  secret: string,
  now: number,
): Promise<SessionClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== VERSION) return null;
  const body = parts[1] ?? "";
  const sig = base64UrlDecode(parts[2] ?? "");
  if (!sig) return null;

  const expected = await mac(secret, `${VERSION}.${body}`);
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
  const { u, iat, exp, oiat } = c;
  if (
    !Number.isSafeInteger(u) ||
    !Number.isSafeInteger(iat) ||
    !Number.isSafeInteger(exp) ||
    !Number.isSafeInteger(oiat)
  ) {
    return null;
  }
  const claims = { u, iat, exp, oiat } as SessionClaims;

  if (now >= claims.exp) return null;
  if (claims.iat > now + CLOCK_SKEW_SEC) return null;
  return claims;
}

export async function issueSession(
  tgId: number,
  now: number,
  secret: string,
  originalIat: number = now,
): Promise<{ token: string; claims: SessionClaims }> {
  const claims: SessionClaims = {
    u: tgId,
    iat: now,
    exp: now + SESSION_TTL_SEC,
    oiat: originalIat,
  };
  return { token: await signSession(claims, secret), claims };
}
