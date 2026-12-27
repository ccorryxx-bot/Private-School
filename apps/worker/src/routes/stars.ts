import type { Env } from "../env";
import { deriveUserVideoState } from "../lib/entitlements";
import { requireUser } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import { findStarOrder, getBalance, STAR_RATE_MMK, STARS_MAX, STARS_MIN } from "../lib/wallet";
import type { Deps } from "./telegram";

export const STAR_ORDER_ROUTE_RE = /^\/api\/stars\/orders\/(\d{1,12})$/;

/** POST /api/stars/orders { stars }. D86: Stars buy tokens only; a videoId body is rejected. */
export async function handleCreateStarOrder(req: Request, env: Env, now: number, deps: Deps): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const body = await readJson(req);
  // D86: no direct Stars video purchase, whatever the client sends.
  if (body.videoId !== undefined && body.videoId !== null) {
    return json({ error: "tokens_only" }, 409);
  }
  const videoId: string | null = null;
  const price: number | null = null;
  let stars: number;
  {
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
    "Top Up",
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
  const bonusRow =
    order.status === "paid"
      ? await env.DB.prepare(
          `SELECT amount_mmk FROM wallet_entries
            WHERE kind = 'first_bonus' AND ref_type = 'star_order' AND ref_id = ?1`,
        )
          .bind(order.id)
          .first<{ amount_mmk: number }>()
      : null;
  return json({
    status: order.status,
    balanceMmk: await getBalance(env.DB, user.tg_id),
    firstBonusMmk: bonusRow?.amount_mmk ?? 0,
    videoId: order.video_id,
    videoState,
  });
}
