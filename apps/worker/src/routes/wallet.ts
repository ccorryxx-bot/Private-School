/**
 * Wallet routes: top-up creation, top-up state polling, and the wallet
 * snapshot (balance + payment info + latest top-up) the mini app renders.
 * Money mechanics live in lib/wallet.ts (CLAUDE rule 10's sibling); this file
 * is validation + admin notification only.
 */

import { notifyAdminsPendingTopup } from "../bot/handlers";
import type { Env } from "../env";
import { deriveUserVideoState } from "../lib/entitlements";
import { requireUser } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import { getPaymentInfo } from "../lib/settings";
import {
  createTopup,
  expireStaleTopups,
  findPendingTopupRow,
  findTopupState,
  getBalance,
  isTopupProvider,
  latestTopup,
  normalizeTopupTxn,
  TOPUP_EXPIRY_SEC,
  TOPUP_MAX_MMK,
  TOPUP_MIN_MMK,
} from "../lib/wallet";
import { VIDEO_ID_RE } from "./stream";
import type { Deps } from "./telegram";

export const TOPUP_STATE_ROUTE_RE = /^\/api\/topups\/(\d{1,12})\/state$/;

/**
 * POST /api/topups { provider, txnId, amountMmk | videoId }
 * Two layers share one table (D33):
 *  - wallet top-up   { provider, txnId, amountMmk }: admin confirm credits the balance.
 *  - direct pay      { provider, txnId, videoId }: the amount is the video's price read
 *    server-side (never trusted from the client); admin confirm credits it AND buys the
 *    video in the same decision, so nothing is left on the account.
 * The user paid KBZ Pay / Wave out of band; only an admin decision (dashboard or the
 * shared admin bot's ps_ok:/ps_no: tap via admin-router, or the main bot's tc:/tr:)
 * moves money, and an undecided request auto-cancels after 10 minutes.
 * KBZ Pay / Wave txn ids are digits only (Worker-enforced, see normalizeTopupTxn). Banned users never reach the body parse (requireUser 403s first).
 */
export async function handleCreateTopup(
  req: Request,
  env: Env,
  now: number,
  deps: Deps,
): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  if (env.MANUAL_PAY_ENABLED === "false") throw new HttpError(403, "manual_pay_off");
  const body = await readJson(req);

  if (!isTopupProvider(body.provider)) throw new HttpError(400, "bad_provider");
  const provider = body.provider;

  let videoId: string | null = null;
  let amountMmk: number;
  if (body.videoId !== undefined && body.videoId !== null) {
    const rawId = typeof body.videoId === "string" ? body.videoId : "";
    if (!VIDEO_ID_RE.test(rawId)) throw new HttpError(404, "not_found");
    const video = await env.DB.prepare("SELECT id, price, ticket_tokens FROM videos WHERE id = ?1 AND is_published = 1")
      .bind(rawId)
      .first<{ id: string; price: number; ticket_tokens: number | null }>();
    if (!video) throw new HttpError(404, "not_found");
    // Ticket Show is bought with tokens only: MMK buys tokens, tokens buy the ticket (POST /api/pay).
    if (video.ticket_tokens !== null) return json({ error: "ticket_tokens_only" }, 409);
    if (user.member_until > now) return json({ error: "already_open", state: "active" }, 409);
    const open = await deriveUserVideoState(env.DB, user.tg_id, video.id, now);
    if (open.state === "active" || open.state === "pending") {
      return json({ error: "already_open", state: open.state }, 409);
    }
    videoId = video.id;
    amountMmk = video.price;
  } else {
    const rawAmount = body.amountMmk;
    if (
      typeof rawAmount !== "number" ||
      !Number.isSafeInteger(rawAmount) ||
      rawAmount < TOPUP_MIN_MMK ||
      rawAmount > TOPUP_MAX_MMK
    ) {
      throw new HttpError(400, "bad_amount");
    }
    amountMmk = rawAmount;
  }

  const txn = normalizeTopupTxn(body.txnId, provider);
  if (!txn.ok) throw new HttpError(400, txn.error);
  const txnRef = txn.txnRef;

  const result = await createTopup(env.DB, {
    tgId: user.tg_id,
    amountMmk,
    txnRef,
    botId: user.last_bot_id,
    now,
    provider,
    videoId,
  });
  if (!result.ok) {
    if (result.reason === "rate_limited") throw new HttpError(429, "rate_limited");
    if (result.reason === "already_pending") return json({ error: "already_pending" }, 409);
    throw new HttpError(409, "duplicate_txn");
  }

  // Best effort — a failed Telegram call must never block the flow (rule 18);
  // admins also see the request in the dashboard queue and via /pending in the bot.
  // The notice goes out through the shared admin bot (admin-router), never the main bot.
  try {
    const pending = await findPendingTopupRow(env.DB, result.id);
    if (pending) await notifyAdminsPendingTopup(deps.routerApi, pending);
  } catch (err) {
    console.warn(
      "topup_notify_failed",
      JSON.stringify({
        topupId: result.id,
        name: err instanceof Error ? err.name : "unknown",
      }),
    );
  }

  return json(
    {
      topupId: result.id,
      status: "pending",
      amountMmk,
      balanceMmk: user.balance_mmk,
      videoId,
      expiresAt: now + TOPUP_EXPIRY_SEC,
    },
    201,
  );
}

/**
 * GET /api/topups/:id/state — ownership-scoped; someone else's top-up 404s.
 * Polling is what drives the 10-minute auto-cancel for an open app: the sweep runs
 * first, so a stale request is reported as "cancelled" (never as pending).
 * For a direct video payment the response also carries the video's state so the
 * client can jump straight to the player once the admin confirms.
 */
export async function handleTopupState(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);

  const match = TOPUP_STATE_ROUTE_RE.exec(new URL(req.url).pathname);
  const id = Number(match?.[1] ?? "");
  if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(404, "not_found");

  await expireStaleTopups(env.DB, now);
  const state = await findTopupState(env.DB, user.tg_id, id);
  if (!state) throw new HttpError(404, "not_found");

  let videoState: string | null = null;
  if (state.videoId && state.status === "confirmed") {
    videoState = (await deriveUserVideoState(env.DB, user.tg_id, state.videoId, now)).state;
  }

  return json({
    topupId: state.id,
    status: state.status,
    amountMmk: state.amountMmk,
    balanceMmk: await getBalance(env.DB, user.tg_id),
    videoId: state.videoId,
    videoState,
    expiresAt: state.createdAt + TOPUP_EXPIRY_SEC,
  });
}

/** GET /api/wallet — balance, dashboard-managed payment info, latest top-up. */
export async function handleWallet(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);

  const [paymentInfo, latest] = await Promise.all([
    getPaymentInfo(env.DB),
    latestTopup(env.DB, user.tg_id),
  ]);

  return json({
    balanceMmk: user.balance_mmk,
    paymentInfo,
    manualPay: env.MANUAL_PAY_ENABLED !== "false",
    latestTopup: latest
      ? { id: latest.id, status: latest.status, amountMmk: latest.amountMmk, createdAt: latest.createdAt }
      : null,
  });
}
