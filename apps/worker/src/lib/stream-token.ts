import {
  base64UrlDecode,
  base64UrlEncode,
  hmacSha256,
  timingSafeEqual,
  utf8,
  utf8Decode,
} from "./encoding";

const VERSION = "v1";

/** Stream URL tokens live 3 minutes; the client refreshes through /play before expiry (roadmap 5.2). */
export const STREAM_TOKEN_TTL_SEC = 180;

export type StreamKind = "full" | "blur";

export interface StreamClaims {
  /** Telegram user id the token was issued to */
  u: number;
  /** video id */
  v: string;
  /** which stream this token unlocks */
  k: StreamKind;
  /** byte limit of the full file (preview_bytes) or null for unlimited. Always null for blur. */
  lim: number | null;
  /** expires at (unix seconds); never exceeds the entitlement expires_at when capped */
  exp: number;
  /** Playback session id this token was minted for (Phase 6). Absent on pre-Phase-6 tokens. */
  s?: string;
}

async function mac(secret: string, message: string): Promise<Uint8Array> {
  return hmacSha256(utf8(secret), utf8(message));
}

export async function signStreamToken(claims: StreamClaims, secret: string): Promise<string> {
  const body = base64UrlEncode(utf8(JSON.stringify(claims)));
  const sig = base64UrlEncode(await mac(secret, `${VERSION}.${body}`));
  return `${VERSION}.${body}.${sig}`;
}

/**
 * Mints a token expiring at now + TTL, capped at the entitlement expiry when
 * one is given, so a token can never outlive the 24h window (roadmap 5.2).
 */
export async function issueStreamToken(
  input: { u: number; v: string; k: StreamKind; lim: number | null; s?: string },
  now: number,
  secret: string,
  entitlementExpiresAt: number | null = null,
): Promise<{ token: string; claims: StreamClaims }> {
  const exp =
    entitlementExpiresAt === null
      ? now + STREAM_TOKEN_TTL_SEC
      : Math.min(now + STREAM_TOKEN_TTL_SEC, entitlementExpiresAt);
  const claims: StreamClaims = { u: input.u, v: input.v, k: input.k, lim: input.lim, exp };
  if (input.s !== undefined) claims.s = input.s;
  return { token: await signStreamToken(claims, secret), claims };
}

export interface StreamTokenExpectation {
  videoId?: string;
  kind?: StreamKind;
  /** When set, the token must have been issued to this user. The stream endpoint
   *  cannot check this (a <video> element sends no credentials), so it is the
   *  binding check for callers that do know the expected user. */
  userId?: number;
  /** When set, the token must carry exactly this playback session id. */
  sessionId?: string;
}

export async function verifyStreamToken(
  token: string,
  secret: string,
  now: number,
  expected: StreamTokenExpectation = {},
): Promise<StreamClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== VERSION) return null;
  const body = parts[1] ?? "";
  const sig = base64UrlDecode(parts[2] ?? "");
  if (!sig) return null;

  const expectedSig = await mac(secret, `${VERSION}.${body}`);
  if (!timingSafeEqual(sig, expectedSig)) return null;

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
  const { u, v, k, lim, exp, s } = c;
  if (!Number.isSafeInteger(u) || (u as number) <= 0) return null;
  if (typeof v !== "string" || v.length === 0) return null;
  if (k !== "full" && k !== "blur") return null;
  if (lim !== null && (!Number.isSafeInteger(lim) || (lim as number) < 0)) return null;
  if (!Number.isSafeInteger(exp)) return null;
  if (s !== undefined && (typeof s !== "string" || s.length === 0 || s.length > 64)) return null;

  const claims: StreamClaims = {
    u: u as number,
    v,
    k: k as StreamKind,
    lim: lim as number | null,
    exp: exp as number,
    ...(s !== undefined ? { s: s as string } : {}),
  };
  if (now >= claims.exp) return null;
  if (expected.videoId !== undefined && claims.v !== expected.videoId) return null;
  if (expected.kind !== undefined && claims.k !== expected.kind) return null;
  if (expected.userId !== undefined && claims.u !== expected.userId) return null;
  if (expected.sessionId !== undefined && claims.s !== expected.sessionId) return null;
  return claims;
}
