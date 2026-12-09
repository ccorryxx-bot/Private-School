import type { Env } from "../env";
import { listUserEntitlementStates, saveProgress } from "../lib/entitlements";
import { requireUser } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import { getPaymentInfo } from "../lib/settings";
import { VIDEO_ID_RE } from "./stream";

export const POSTER_ROUTE_RE = /^\/poster\/([^/]+)$/;

interface CatalogRow {
  id: string;
  title: string;
  price: number;
  currency: string;
  duration_sec: number;
  preview_sec: number;
  poster_key: string | null;
  position_sec: number | null;
}

/**
 * GET /api/videos
 * Published catalog with the caller's own payment state per video and their
 * resume position. Never exposes storage keys, preview byte limits, or anyone
 * else's entitlement data. paymentInfo is the dashboard-managed settings
 * object (empty strings until the owner fills it in), and balanceMmk is the
 * caller's wallet balance for the catalog header.
 */
export async function handleCatalog(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);

  const videos = await env.DB.prepare(
    `SELECT v.id, v.title, v.price, v.currency, v.duration_sec, v.preview_sec, v.poster_key,
            p.position_sec
       FROM videos v
       LEFT JOIN progress p ON p.video_id = v.id AND p.tg_id = ?1
      WHERE v.is_published = 1
      ORDER BY v.created_at DESC`,
  )
    .bind(user.tg_id)
    .all<CatalogRow>();

  const [states, paymentInfo] = await Promise.all([
    listUserEntitlementStates(env.DB, user.tg_id, now),
    getPaymentInfo(env.DB),
  ]);

  return json({
    videos: videos.results.map((v) => {
      const st = states.get(v.id);
      return {
        id: v.id,
        title: v.title,
        price: v.price,
        currency: v.currency,
        durationSec: v.duration_sec,
        previewSec: v.preview_sec,
        posterUrl: v.poster_key ? `/poster/${v.id}` : null,
        state: st?.state ?? "locked",
        startedAt: st?.startedAt ?? null,
        expiresAt: st?.expiresAt ?? null,
        positionSec: v.position_sec ?? 0,
      };
    }),
    balanceMmk: user.balance_mmk,
    paymentInfo,
  });
}

/**
 * POST /api/progress { videoId, positionSec }
 * Saves the resume position (read back by /play). Positions past the duration
 * are clamped — a player racing the end-of-video event must not 400.
 */
export async function handleProgress(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const body = await readJson(req);

  const videoId = typeof body.videoId === "string" ? body.videoId : "";
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");

  const raw = body.positionSec;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new HttpError(400, "bad_position");
  }

  const video = await env.DB.prepare(
    "SELECT id, duration_sec FROM videos WHERE id = ?1 AND is_published = 1",
  )
    .bind(videoId)
    .first<{ id: string; duration_sec: number }>();
  if (!video) throw new HttpError(404, "not_found");

  await saveProgress(env.DB, user.tg_id, video.id, Math.min(raw, video.duration_sec), now);
  return json({ ok: true });
}

/**
 * GET /poster/:id
 * Public thumbnail for published videos only. A poster is not paid bytes and
 * an <img> tag cannot send the Bearer session header, so this route is
 * unauthenticated by design (unpublished ids 404, so drafts stay hidden).
 */
export async function handlePoster(req: Request, env: Env, videoId: string): Promise<Response> {
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");
  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");

  const video = await env.DB.prepare(
    "SELECT poster_key FROM videos WHERE id = ?1 AND is_published = 1",
  )
    .bind(videoId)
    .first<{ poster_key: string | null }>();
  if (!video?.poster_key) throw new HttpError(404, "not_found");

  const obj = await env.MEDIA.get(video.poster_key);
  if (!obj) throw new HttpError(404, "not_found");

  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Length": String(obj.size),
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
