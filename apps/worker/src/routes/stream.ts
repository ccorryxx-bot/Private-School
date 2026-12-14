import type { Env } from "../env";
import {
  expireEntitlement,
  findActiveEntitlement,
  startEntitlementWindow,
  WINDOW_SEC,
} from "../lib/entitlements";
import { requireUser } from "../lib/guard";
import { HttpError, json } from "../lib/http";
import { resolveRange } from "../lib/range";
import { streamSecret } from "../lib/secrets";
import {
  claimStreamSession,
  heartbeatStreamSession,
  isValidSessionId,
  releaseStreamSession,
  SESSION_EXPIRES_SEC,
} from "../lib/stream-sessions";
import {
  issueStreamToken,
  verifyStreamToken,
  type StreamKind,
} from "../lib/stream-token";

/** Same id shape the admin routes accept (admin.ts VIDEO_ID_RE). Shared with catalog/pay routes. */
export const VIDEO_ID_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;

export const PLAY_ROUTE_RE = /^\/api\/videos\/([^/]+)\/play$/;
export const STREAM_ROUTE_RE = /^\/stream\/([^/]+)\/(full|blur)$/;
export const STREAM_SESSION_ROUTE_RE = /^\/api\/stream-session\/(heartbeat|release)$/;

/** /play has always been callable with no body; sessionId is optional for old callers. */
async function readOptionalJson(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text().catch(() => "");
  if (!text.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new HttpError(400, "bad_request");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, "bad_request");
  }
}

async function publishedPlayableVideo(env: Env, videoId: string): Promise<PlayableVideoRow | null> {
  return env.DB.prepare(
    `SELECT id, duration_sec, preview_sec, preview_bytes,
            logo_width_pct, logo_height_pct, logo_opacity, logo_bottom_pct, logo_right_pct
       FROM videos
      WHERE id = ?1 AND is_published = 1`,
  )
    .bind(videoId)
    .first<PlayableVideoRow>();
}

interface PlayableVideoRow {
  id: string;
  duration_sec: number;
  preview_sec: number;
  preview_bytes: number;
  /** Per-video glass logo overlay (0010/0011/0012); ?? defaults at the /play response. */
  logo_width_pct: number;
  logo_height_pct: number;
  logo_opacity: number;
  logo_bottom_pct: number;
  logo_right_pct: number;
}

interface StreamVideoRow {
  full_key: string;
  blur_key: string;
  is_published: number;
}

/**
 * POST /api/videos/:id/play
 * Mints signed full + blur stream URLs for the session user. The entitlement
 * is checked once here (roadmap 5.2): without an active one the full token's
 * byte limit is preview_bytes; with one it is unlimited and the 24h window
 * starts on this first full-stream token request (roadmap 6.3).
 */
export async function handlePlay(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);

  const match = PLAY_ROUTE_RE.exec(new URL(req.url).pathname);
  const videoId = match?.[1] ?? "";
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");

  const video = await publishedPlayableVideo(env, videoId);
  if (!video) throw new HttpError(404, "not_found");

  // Phase 6 concurrent limit: claim BEFORE any window start, so a denied
  // second session never starts the 24h entitlement window or gets tokens.
  const body = await readOptionalJson(req);
  let sessionId: string | undefined;
  if (body.sessionId !== undefined) {
    if (!isValidSessionId(body.sessionId)) throw new HttpError(400, "bad_session_id");
    sessionId = body.sessionId;
    const claim = await claimStreamSession(env.DB, {
      sessionId,
      tgId: user.tg_id,
      videoId: video.id,
      now,
    });
    if (!claim.ok) {
      console.warn("stream_in_use", JSON.stringify({ u: user.tg_id, v: video.id }));
      throw new HttpError(409, "stream_in_use");
    }
  }

  let entitled = false;
  let windowStartedAt: number | null = null;
  let windowExpiresAt: number | null = null;
  const entitlement = await findActiveEntitlement(env.DB, user.tg_id, video.id);
  if (entitlement) {
    if (entitlement.expires_at !== null && now >= entitlement.expires_at) {
      await expireEntitlement(env.DB, entitlement.id);
    } else {
      entitled = true;
      windowStartedAt = entitlement.started_at;
      windowExpiresAt = entitlement.expires_at;
      if (entitlement.started_at === null) {
        // First full-stream token request after confirm: start the 24h window.
        // The guarded UPDATE sets it exactly once even under concurrent plays.
        const started = await startEntitlementWindow(env.DB, entitlement.id, now);
        if (started) {
          windowStartedAt = started.started_at;
          windowExpiresAt = started.expires_at;
        } else {
          const fresh = await findActiveEntitlement(env.DB, user.tg_id, video.id);
          windowStartedAt = fresh?.started_at ?? now;
          windowExpiresAt = fresh?.expires_at ?? now + WINDOW_SEC;
        }
      }
    }
  }

  const secret = await streamSecret(env);
  const full = await issueStreamToken(
    {
      u: user.tg_id,
      v: video.id,
      k: "full",
      lim: entitled ? null : video.preview_bytes,
      ...(sessionId ? { s: sessionId } : {}),
    },
    now,
    secret,
    entitled ? windowExpiresAt : null,
  );
  // Blur is watchable while locked, so its token is never entitlement-capped
  // (D20): an entitled user's blur token outliving the window leaks nothing
  // beyond the blurred layer anyone may watch. The entitled full token above
  // stays capped at the window expiry.
  const blur = await issueStreamToken(
    {
      u: user.tg_id,
      v: video.id,
      k: "blur",
      lim: null,
      ...(sessionId ? { s: sessionId } : {}),
    },
    now,
    secret,
  );

  const progress = await env.DB.prepare(
    "SELECT position_sec FROM progress WHERE tg_id = ?1 AND video_id = ?2",
  )
    .bind(user.tg_id, video.id)
    .first<{ position_sec: number }>();

  return json({
    fullUrl: `/stream/${video.id}/full?t=${full.token}`,
    blurUrl: `/stream/${video.id}/blur?t=${blur.token}`,
    tokenExpiresAt: full.claims.exp,
    blurTokenExpiresAt: blur.claims.exp,
    resumePositionSec: progress?.position_sec ?? 0,
    previewSec: video.preview_sec,
    durationSec: video.duration_sec,
    logoWidthPct: video.logo_width_pct ?? 28,
    logoHeightPct: video.logo_height_pct ?? 13,
    logoOpacity: video.logo_opacity ?? 1,
    logoBottomPct: video.logo_bottom_pct ?? 4,
    logoRightPct: video.logo_right_pct ?? 3.5,
    window: { startedAt: windowStartedAt, expiresAt: windowExpiresAt },
  });
}

async function streamSessionBody(
  req: Request,
  env: Env,
  tgId: number,
): Promise<{ sessionId: string; videoId: string }> {
  const body = await readOptionalJson(req);
  const videoId = typeof body.videoId === "string" ? body.videoId : "";
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");
  if (!isValidSessionId(body.sessionId)) throw new HttpError(400, "bad_session_id");
  const video = await publishedPlayableVideo(env, videoId);
  if (!video) throw new HttpError(404, "not_found");
  void tgId;
  return { sessionId: body.sessionId, videoId: video.id };
}

/**
 * POST /api/stream-session/heartbeat { videoId, sessionId }
 * Keeps the claimed slot alive. Never creates a session — an expired/unknown
 * id answers 409 session_expired and the client must re-claim via /play.
 */
export async function handleStreamHeartbeat(
  req: Request,
  env: Env,
  now: number,
): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const { sessionId, videoId } = await streamSessionBody(req, env, user.tg_id);
  const res = await heartbeatStreamSession(env.DB, {
    sessionId,
    tgId: user.tg_id,
    videoId,
    now,
  });
  if (!res.ok) throw new HttpError(409, "session_expired");
  return json({ ok: true, expiresAt: now + SESSION_EXPIRES_SEC });
}

/** POST /api/stream-session/release { videoId, sessionId } — idempotent, frees the slot now. */
export async function handleStreamRelease(
  req: Request,
  env: Env,
  now: number,
): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const { sessionId, videoId } = await streamSessionBody(req, env, user.tg_id);
  await releaseStreamSession(env.DB, { sessionId, tgId: user.tg_id, videoId });
  return json({ ok: true });
}

/**
 * GET /stream/:id/full?t= and /stream/:id/blur?t=
 * The token carries the byte limit, so no entitlement or session lookup happens
 * here (a <video> element sends no credentials). The Range end is clamped to
 * the limit before anything is read from R2, so paid bytes past preview_bytes
 * are never served to a user without an active entitlement.
 */
export async function handleStream(
  req: Request,
  env: Env,
  now: number,
  kind: StreamKind,
  videoId: string,
): Promise<Response> {
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");

  const token = new URL(req.url).searchParams.get("t");
  if (!token) throw new HttpError(401, "unauthorized");
  const claims = await verifyStreamToken(token, await streamSecret(env), now, {
    videoId,
    kind,
  });
  if (!claims) throw new HttpError(401, "unauthorized");

  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");
  const video = await env.DB.prepare(
    "SELECT full_key, blur_key, is_published FROM videos WHERE id = ?1",
  )
    .bind(videoId)
    .first<StreamVideoRow>();
  if (!video || video.is_published !== 1) throw new HttpError(404, "not_found");

  const key = kind === "full" ? video.full_key : video.blur_key;
  const head = await env.MEDIA.head(key);
  if (!head) throw new HttpError(404, "not_found");
  const size = head.size;

  const lim = kind === "blur" ? null : claims.lim;
  const rangeHeader = req.headers.get("Range");
  const resolved = resolveRange(rangeHeader, size, lim);
  if (!resolved.ok) {
    return new Response(null, {
      status: 416,
      headers: {
        "Content-Range": `bytes */${size}`,
        "Content-Length": "0",
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const obj = await env.MEDIA.get(key, {
    range: { offset: resolved.start, length: resolved.end - resolved.start + 1 },
  });
  if (!obj) throw new HttpError(404, "not_found");

  const partial = rangeHeader !== null || resolved.end < size - 1;
  const headers: Record<string, string> = {
    "Content-Type": "video/mp4",
    "Content-Length": String(resolved.end - resolved.start + 1),
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  };
  if (partial) {
    headers["Content-Range"] = `bytes ${resolved.start}-${resolved.end}/${size}`;
  }
  return new Response(obj.body, { status: partial ? 206 : 200, headers });
}
