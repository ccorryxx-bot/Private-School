import type { Env } from "../env";
import { notifyAdminsPending } from "../bot/handlers";
import {
  createPendingEntitlement,
  deriveUserVideoState,
  findPendingRow,
  normalizeTxnId,
} from "../lib/entitlements";
import { requireUser } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import type { Deps } from "./telegram";
import { VIDEO_ID_RE } from "./stream";

export const STATE_ROUTE_RE = /^\/api\/videos\/([^/]+)\/state$/;

interface PricedVideoRow {
  id: string;
  price: number;
}

async function publishedVideo(db: D1Database, videoId: string): Promise<PricedVideoRow | null> {
  return db
    .prepare("SELECT id, price FROM videos WHERE id = ?1 AND is_published = 1")
    .bind(videoId)
    .first<PricedVideoRow>();
}

/**
 * POST /api/pay { videoId, txnId }
 * Creates a pending entitlement from a manually submitted wallet txn id.
 * The amount always comes from the videos row; the caller-supplied bot id is
 * never trusted — bot_id is the server-side users.last_bot_id from verified auth.
 */
export async function handlePay(req: Request, env: Env, now: number, deps: Deps): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const body = await readJson(req);

  const videoId = typeof body.videoId === "string" ? body.videoId : "";
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");

  const txnId = normalizeTxnId(body.txnId);
  if (!txnId) throw new HttpError(400, "bad_txn_id");

  const video = await publishedVideo(env.DB, videoId);
  if (!video) throw new HttpError(404, "not_found");

  const result = await createPendingEntitlement(env.DB, {
    tgId: user.tg_id,
    videoId: video.id,
    txnId,
    amount: video.price,
    botId: user.last_bot_id,
    now,
  });
  if (!result.ok) {
    if (result.reason === "rate_limited") throw new HttpError(429, "rate_limited");
    if (result.reason === "duplicate_txn") throw new HttpError(409, "duplicate_txn");
    const current = await deriveUserVideoState(env.DB, user.tg_id, video.id, now);
    return json({ error: "already_open", state: current.state }, 409);
  }

  // Roadmap wording: call notifyAdminsPending after insert. Best effort —
  // a failed Telegram call must never block the unlock flow (CLAUDE rule 18).
  try {
    const pending = await findPendingRow(env.DB, result.id);
    if (pending) await notifyAdminsPending(deps.api, pending);
  } catch (err) {
    // admins retry via /pending in the bot; never block the unlock flow (rule 18)
    console.warn(
      "pay_notify_failed",
      JSON.stringify({
        entitlementId: result.id,
        name: err instanceof Error ? err.name : "unknown",
      }),
    );
  }

  return json({ entitlementId: result.id, videoId: video.id, state: "pending" }, 201);
}

/** GET /api/videos/:id/state — payment state for one video (locked/pending/active/expired/rejected). */
export async function handleState(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);

  const match = STATE_ROUTE_RE.exec(new URL(req.url).pathname);
  const videoId = match?.[1] ?? "";
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");

  const video = await publishedVideo(env.DB, videoId);
  if (!video) throw new HttpError(404, "not_found");

  const state = await deriveUserVideoState(env.DB, user.tg_id, video.id, now);
  return json({
    videoId: video.id,
    state: state.state,
    entitlementId: state.entitlementId,
    startedAt: state.startedAt,
    expiresAt: state.expiresAt,
    confirmedAt: state.confirmedAt,
  });
}
