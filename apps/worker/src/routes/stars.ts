import type { Env } from "../env";
import { deriveUserVideoState } from "../lib/entitlements";
import { requireUser } from "../lib/guard";
import { isRoomClosedForUser, loadOnShowView, persistOnShowView } from "../lib/onshow";
import { HttpError, json, readJson } from "../lib/http";
import { findStarOrder, getBalance, STAR_RATE_MMK, STARS_MAX, STARS_MIN, starsFor } from "../lib/wallet";
import { VIDEO_ID_RE } from "./stream";
import type { Deps } from "./telegram";

export const STAR_ORDER_ROUTE_RE = /^\/api\/stars\/orders\/(\d{1,12})$/;

/** POST /api/stars/orders { stars } | { videoId }. The server computes every amount. */
export async function handleCreateStarOrder(req: Request, env: Env, now: number, deps: Deps): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const body = await readJson(req);
  let stars: number;
  let videoId: string | null = null;
  let price: number | null = null;

  if (typeof body.videoId === "string") {
    if (!VIDEO_ID_RE.test(body.videoId)) throw new HttpError(404, "not_found");
    const video = await env.DB.prepare("SELECT id, price, profile_id, access, ticket_tokens FROM videos WHERE id = ?1 AND is_published = 1")
      .bind(body.videoId).first<{ id: string; price: number; profile_id: string | null; access: string; ticket_tokens: number | null }>();

    if (!video) throw new HttpError(404, "not_found");
    if (video.ticket_tokens !== null) return json({ error: "ticket_tokens_only" }, 409);
    if (video.access === "free") return json({ error: "free_video" }, 409);
    if (user.member_until > now) return json({ error: "already_open" }, 409);
    const open = await deriveUserVideoState(env.DB, user.tg_id, video.id, now);
    if (open.state === "active" || open.state === "pending") return json({ error: "already_open" }, 409);
    // Closed room (D62): nothing can be bought from a room that is not On Show for this user.
    if (video.profile_id) {
      const onShow = await loadOnShowView(env.DB, user.tg_id);
      await persistOnShowView(env.DB, user.tg_id, onShow, now);
      if (isRoomClosedForUser(onShow, video.profile_id, user.tg_id)) throw new HttpError(403, "show_over");
    }
    videoId = video.id;
    price = video.price;
    stars = starsFor(video.price);
  } else {
    const n = body.stars;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < STARS_MIN || n > STARS_MAX) {
      throw new HttpError(400, "bad_amount");
    }
    stars = n;
  }

  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM star_orders WHERE tg_id = ?1 AND created_at > ?2")
    .bind(user.tg_id, now - 60).first<{ n: number }>();
  if ((recent?.n ?? 0) >= 5) throw new HttpError(429, "rate_limited");

  const row = await env.DB.prepare(
    `INSERT INTO star_orders (tg_id, bot_id, stars, amount_mmk, video_id, video_price, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) RETURNING id`,
  ).bind(user.tg_id, user.last_bot_id, stars, stars * STAR_RATE_MMK, videoId, price, now).first<{ id: number }>();

  const invoiceUrl = await deps.api.createStarsInvoice(
    videoId ? "Video unlock" : "Top Up",
    `${(stars * STAR_RATE_MMK).toLocaleString("en-US")} MMK`,
    `star:${row!.id}`,
    stars,
  );
  return json({ orderId: row!.id, stars, invoiceUrl }, 201);
}

export async function handleStarOrderState(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const id = Number(STAR_ORDER_ROUTE_RE.exec(new URL(req.url).pathname)?.[1]);
  const order = await findStarOrder(env.DB, id);
  if (!order || order.tg_id !== user.tg_id) throw new HttpError(404, "not_found");
  const videoState = order.video_id
    ? (await deriveUserVideoState(env.DB, user.tg_id, order.video_id, now)).state
    : null;
  return json({ status: order.status, balanceMmk: await getBalance(env.DB, user.tg_id), videoId: order.video_id, videoState });
}
