import type { Env } from "../env";
import {
  activeEntitlementStatement,
  type ActiveEntitlementRow,
  deriveUserVideoState,
  expireEntitlement,
  findActiveEntitlement,
  startEntitlementWindow,
  WINDOW_SEC,
} from "../lib/entitlements";
import { requireUser, requireUserBatch } from "../lib/guard";
import {
  isRoomClosed,
  isRoomClosedForUser,
  ON_SHOW_STATEMENT_COUNT,
  onShowStatements,
  onShowViewFromResults,
  persistOnShowView,
} from "../lib/onshow";
import { parseRungs } from "../lib/hls";
import { canUserSeek } from "./auth";
import { freeLockStatement } from "../lib/free-views";
import { isAdmin } from "../config";
import { memoGet, memoOf, memoSet } from "../lib/memo";
import { HttpError, json } from "../lib/http";
import { resolveRange } from "../lib/range";
import { streamSecret } from "../lib/secrets";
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

function publishedPlayableVideoStatement(env: Env, videoId: string): D1PreparedStatement {
  return env.DB.prepare(
    `SELECT id, profile_id, duration_sec, preview_sec, preview_bytes,
            logo_width_pct, logo_height_pct, logo_opacity, logo_bottom_pct, logo_right_pct,
            fs_orientation, access, ticket_tokens, kind,
            hls_prefix, hls_seg_sec, hls_preview_segs, hls_renditions, hls_rollout
       FROM videos
      WHERE id = ?1 AND is_published = 1`,
  ).bind(videoId);
}

interface PlayableVideoRow {
  kind: string;
  ticket_tokens: number | null;
  id: string;
  profile_id: string | null;
  duration_sec: number;
  preview_sec: number;
  preview_bytes: number;
  /** Per-video glass logo overlay (0010/0011/0012); ?? defaults at the /play response. */
  logo_width_pct: number;
  logo_height_pct: number;
  logo_opacity: number;
  logo_bottom_pct: number;
  logo_right_pct: number;
  /** Fullscreen orientation (0020): 'auto' | 'landscape'; anything else reads as 'auto'. */
  fs_orientation: string;
  /** 0021: 'free' = no payment, locks per viewer after a full watch. */
  access: string;
  /** HLS ladder (0015, D38): null until the processor registers one. */
  hls_prefix: string | null;
  hls_seg_sec: number | null;
  hls_preview_segs: number | null;
  hls_renditions: string | null;
  hls_rollout: "off" | "testers" | "on";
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
  const match = PLAY_ROUTE_RE.exec(new URL(req.url).pathname);
  const videoId = match?.[1] ?? "";

  // One D1 round trip for the guard, the video, this viewer's entitlement and resume
  // position (D46); these were four sequential trips from Myanmar. The id is bound as
  // a parameter, so an unvalidated id is harmless here and the 401-before-404 order
  // is kept: the guard's failures come first, the id check right after.
  const { user, results } = await requireUserBatch(req, env, now, (tgId) => [
    publishedPlayableVideoStatement(env, videoId),
    activeEntitlementStatement(env.DB, tgId, videoId),
    env.DB.prepare("SELECT position_sec FROM progress WHERE tg_id = ?1 AND video_id = ?2").bind(
      tgId,
      videoId,
    ),
    freeLockStatement(env.DB, tgId, videoId),
    // On Show (D62): same round trip, so a closed room costs no extra trip.
    ...onShowStatements(env.DB, tgId, now),
  ]);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");

  const video = (results[0]?.results as PlayableVideoRow[] | undefined)?.[0];
  if (!video) throw new HttpError(404, "not_found");

  // No concurrent-stream limit (owner decision, 2026-12-15): a video plays on
  // any device at any time. A sessionId in the body (older cached mini app) is ignored.

  let entitled = false;
  let windowStartedAt: number | null = null;
  let windowExpiresAt: number | null = null;
  const entitlement = (results[1]?.results as ActiveEntitlementRow[] | undefined)?.[0] ?? null;
  if (entitlement) {
    if (entitlement.expires_at !== null && now >= entitlement.expires_at) {
      await expireEntitlement(env.DB, entitlement.id);
    } else {
      entitled = true;
      windowStartedAt = entitlement.started_at;
      windowExpiresAt = entitlement.expires_at;
      // D105: extra unlock is permanent — the 24h window never starts, so
      // started_at/expires_at stay NULL and the one-open index blocks re-buy.
      if (entitlement.started_at === null && video.kind !== "extra") {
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

  // Member (D77): every video, also in a closed room. The token never outlives the membership.
  // D105: membership also opens extra videos (Fan Club style); a Ticket Show
  // room stays member-excluded. Admins may preview an extra without buying.
  const isTicket = video.ticket_tokens !== null;
  const isExtra = video.kind === "extra";
  if (!entitled && isExtra && isAdmin(user.tg_id)) {
    entitled = true;
    windowStartedAt = now;
    windowExpiresAt = null;
  }
  if (!entitled && (!isTicket || isExtra) && user.member_until > now) {
    entitled = true;
    windowStartedAt = now;
    windowExpiresAt = Math.min(user.member_until, now + WINDOW_SEC);
  }

  // D120 All-Access Pass: paid-show rooms only — never Ticket Shows, extras
  // or free videos. The full token is capped at the pass expiry, so a pass
  // expiring mid-watch lands on the wall exactly like an entitlement expiry.
  if (!entitled && !isTicket && !isExtra && video.access !== "free" && user.pass_until > now) {
    entitled = true;
    windowStartedAt = now;
    windowExpiresAt = user.pass_until;
  }

  // Free video (D72): everyone is entitled unless their own post-watch lock is running.
  // A paid window bought before the video became free is honoured above.
  if (!entitled && video.access === "free") {
    const lock = (results[3]?.results as { locked_until: number }[] | undefined)?.[0];
    if (lock && lock.locked_until > now && !isAdmin(user.tg_id)) throw new HttpError(403, "free_locked");
    entitled = true;
    windowStartedAt = now;
    windowExpiresAt = now + WINDOW_SEC;
  }

  // Closed room (D62): a room that is not On Show for this viewer serves nothing, not even the
  // preview, unless they already bought the video or their payment is waiting for approval.
  const onShow = onShowViewFromResults(results, results.length - ON_SHOW_STATEMENT_COUNT, now);
  await persistOnShowView(env.DB, user.tg_id, onShow, now);
  // D105: a locked extra serves nothing while the room is On Show for this
  // viewer (bought/member/admin playback above stays allowed anytime).
  if (isExtra && !entitled && !isAdmin(user.tg_id) && !isRoomClosed(onShow, video.profile_id)) {
    throw new HttpError(403, "extra_offline_only");
  }
  if (!entitled && !isTicket && isRoomClosedForUser(onShow, video.profile_id, user.tg_id)) {
    const open = await deriveUserVideoState(env.DB, user.tg_id, video.id, now);
    if (open.state !== "pending") throw new HttpError(403, "show_over");
  }

  const secret = await streamSecret(env);
  const full = await issueStreamToken(
    {
      u: user.tg_id,
      v: video.id,
      k: "full",
      lim: entitled ? null : isTicket ? 0 : video.preview_bytes,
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
    },
    now,
    secret,
  );

  // HLS (D38): only when a ladder is registered AND the rollout reaches this viewer.
  // The progressive MP4 urls above stay in the response as the client's fallback.
  let hls: Record<string, unknown> | null = null;
  const rungs = parseRungs(video.hls_renditions);
  const rolloutOpen =
    video.hls_rollout === "on" ||
    (video.hls_rollout === "testers" && canUserSeek(env, user.tg_id));
  if (!isExtra && video.hls_prefix && rungs && video.hls_seg_sec && video.hls_preview_segs !== null && rolloutOpen && (entitled || !isTicket)) {
    const hlsToken = await issueStreamToken(
      {
        u: user.tg_id,
        v: video.id,
        k: "hls",
        lim: entitled ? null : video.hls_preview_segs,
      },
      now,
      secret,
      entitled ? windowExpiresAt : null,
    );
    hls = {
      url: `/hls/${video.id}/master.m3u8?t=${hlsToken.token}`,
      tokenExpiresAt: hlsToken.claims.exp,
      segSec: video.hls_seg_sec,
      /** The effective free preview on the segment grid (may be up to one segment short of previewSec). */
      previewSec: video.hls_preview_segs * video.hls_seg_sec,
      rungs,
    };
  }

  const progress = (results[2]?.results as { position_sec: number }[] | undefined)?.[0] ?? null;

  return json({
    fullUrl: `/stream/${video.id}/full?t=${full.token}`,
    blurUrl: `/stream/${video.id}/blur?t=${blur.token}`,
    /** Server clock (epoch sec) so the client schedules refreshes without trusting its own clock. */
    now,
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
    fsOrientation: video.fs_orientation === "landscape" ? "landscape" : "auto",
    window: { startedAt: windowStartedAt, expiresAt: windowExpiresAt },
    hls,
  });
}

/**
 * The concurrent-stream limit is gone (owner decision, 2026-12-15). These two
 * routes stay as authenticated no-ops so an older cached mini app that still
 * heartbeats/releases keeps working instead of erroring.
 */
export async function handleStreamHeartbeat(
  req: Request,
  env: Env,
  now: number,
): Promise<Response> {
  await requireUser(req, env, now);
  return json({ ok: true, expiresAt: now + 60 });
}

export async function handleStreamRelease(
  req: Request,
  env: Env,
  now: number,
): Promise<Response> {
  await requireUser(req, env, now);
  return json({ ok: true });
}

interface StreamTiming {
  dbMs: number;
  dbHit: boolean;
  headMs: number;
  headHit: boolean;
  getMs?: number;
}

/** Server-Timing for the stream response: milliseconds only, no ids, no tokens. */
function serverTiming(t: StreamTiming): string {
  const parts = [
    `db;desc="${t.dbHit ? "memo" : "d1"}";dur=${t.dbMs}`,
    `head;desc="${t.headHit ? "memo" : "r2"}";dur=${t.headMs}`,
  ];
  if (t.getMs !== undefined) parts.push(`get;desc="r2";dur=${t.getMs}`);
  return parts.join(", ");
}

const SLOW_STREAM_MS = 1500;
const STREAM_LOG_SAMPLE = 0.05;

/**
 * Phase 0 measurement (D34): one JSON line for ~5% of stream requests and for
 * every slow one, readable in Workers Logs. Carries the serving colo and the
 * viewer's country so the real path (Myanmar -> which edge -> which region) is
 * visible. Never logs a video id, a token or a user id.
 */
function logStream(
  req: Request,
  kind: StreamKind,
  status: number,
  bytes: number,
  t: StreamTiming,
  totalMs: number,
): void {
  if (totalMs < SLOW_STREAM_MS && Math.random() >= STREAM_LOG_SAMPLE) return;
  console.log(
    JSON.stringify({
      ev: "stream",
      kind,
      status,
      colo: req.cf?.colo,
      country: req.cf?.country,
      dbHit: t.dbHit,
      headHit: t.headHit,
      dbMs: t.dbMs,
      headMs: t.headMs,
      getMs: t.getMs,
      totalMs,
      bytes,
    }),
  );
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
  const t0 = Date.now();
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");

  const token = new URL(req.url).searchParams.get("t");
  if (!token) throw new HttpError(401, "unauthorized");
  const claims = await verifyStreamToken(token, await streamSecret(env), now, {
    videoId,
    kind,
  });
  if (!claims) throw new HttpError(401, "unauthorized");

  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");

  const dbStart = Date.now();
  let video = memoGet<StreamVideoRow>(env.DB, `row:${videoId}`, now);
  const dbHit = video !== undefined;
  if (video === undefined) {
    const row = await env.DB.prepare(
      "SELECT full_key, blur_key, is_published FROM videos WHERE id = ?1",
    )
      .bind(videoId)
      .first<StreamVideoRow>();
    if (!row || row.is_published !== 1) throw new HttpError(404, "not_found");
    video = row;
    memoSet(env.DB, `row:${videoId}`, row, now);
  }
  const dbMs = Date.now() - dbStart;

  const key = kind === "full" ? video.full_key : video.blur_key;
  const headStart = Date.now();
  let size = memoGet<number>(env.MEDIA, `size:${key}`, now);
  const headHit = size !== undefined;
  if (size === undefined) {
    const head = await env.MEDIA.head(key);
    if (!head) throw new HttpError(404, "not_found");
    size = head.size;
    memoSet(env.MEDIA, `size:${key}`, size, now);
  }
  const headMs = Date.now() - headStart;
  const timing: StreamTiming = { dbMs, dbHit, headMs, headHit };

  const lim = kind === "blur" ? null : claims.lim;
  // Locked Ticket Show: not a single full-quality byte.
  if (lim === 0) throw new HttpError(403, "ticket_required");
  const rangeHeader = req.headers.get("Range");
  // A capped stream is presented as a complete file of `total` bytes (D47). Naming the
  // real object size made browsers ask for the next byte after the cap; the 416 that
  // followed broke playback on phones and the player reloaded in a loop.
  const total = lim === null ? size : Math.min(lim, size);
  const resolved = resolveRange(rangeHeader, total, null);
  if (!resolved.ok) {
    logStream(req, kind, 416, 0, timing, Date.now() - t0);
    return new Response(null, {
      status: 416,
      headers: {
        "Content-Range": `bytes */${total}`,
        "Content-Length": "0",
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Server-Timing": serverTiming(timing),
        "Timing-Allow-Origin": "*",
      },
    });
  }

  const getStart = Date.now();
  const obj = await env.MEDIA.get(key, {
    range: { offset: resolved.start, length: resolved.end - resolved.start + 1 },
  });
  if (!obj) {
    memoOf(env.MEDIA).delete(`size:${key}`);
    throw new HttpError(404, "not_found");
  }
  timing.getMs = Date.now() - getStart;

  const length = resolved.end - resolved.start + 1;
  const partial = rangeHeader !== null;
  const headers: Record<string, string> = {
    "Content-Type": "video/mp4",
    "Content-Length": String(length),
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Server-Timing": serverTiming(timing),
    "Timing-Allow-Origin": "*",
  };
  if (partial) {
    headers["Content-Range"] = `bytes ${resolved.start}-${resolved.end}/${total}`;
  }
  logStream(req, kind, partial ? 206 : 200, length, timing, Date.now() - t0);
  return new Response(obj.body, { status: partial ? 206 : 200, headers });
}
