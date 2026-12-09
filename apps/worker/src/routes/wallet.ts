/**
 * Wallet routes: top-up creation, top-up state polling, and the wallet
 * snapshot (balance + payment info + latest top-up) the mini app renders.
 * Money mechanics live in lib/wallet.ts (CLAUDE rule 10's sibling); this file
 * is validation + admin notification only.
 */

import { notifyAdminsPendingTopup } from "../bot/handlers";
import type { Env } from "../env";
import { normalizeTxnId } from "../lib/entitlements";
import { requireUser } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import { getPaymentInfo } from "../lib/settings";
import {
  createTopup,
  findPendingTopupRow,
  findTopupState,
  getBalance,
  latestTopup,
  TOPUP_MAX_MMK,
  TOPUP_MIN_MMK,
} from "../lib/wallet";
import type { Deps } from "./telegram";

export const TOPUP_STATE_ROUTE_RE = /^\/api\/topups\/(\d{1,12})\/state$/;

/**
 * POST /api/topups { amountMmk, txnId }
 * Creates a pending top-up (legacy manual-confirm trust model): the user paid
 * KBZPay/WavePay out-of-band, an admin confirms in the bot (tc: callback) and
 * only then is the balance credited. Banned users never reach the body parse
 * (requireUser 403s first).
 */
export async function handleCreateTopup(
  req: Request,
  env: Env,
  now: number,
  deps: Deps,
): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const body = await readJson(req);

  const amountMmk = body.amountMmk;
  if (
    typeof amountMmk !== "number" ||
    !Number.isSafeInteger(amountMmk) ||
    amountMmk < TOPUP_MIN_MMK ||
    amountMmk > TOPUP_MAX_MMK
  ) {
    throw new HttpError(400, "bad_amount");
  }

  const txnRef = normalizeTxnId(body.txnId);
  if (!txnRef) throw new HttpError(400, "bad_txn_id");

  const result = await createTopup(env.DB, {
    tgId: user.tg_id,
    amountMmk,
    txnRef,
    botId: user.last_bot_id,
    now,
  });
  if (!result.ok) {
    if (result.reason === "rate_limited") throw new HttpError(429, "rate_limited");
    throw new HttpError(409, "duplicate_txn");
  }

  // Best effort — a failed Telegram call must never block the flow (rule 18);
  // admins also retry via /pending in the bot.
  try {
    const pending = await findPendingTopupRow(env.DB, result.id);
    if (pending) await notifyAdminsPendingTopup(deps.api, pending);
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
    { topupId: result.id, status: "pending", amountMmk, balanceMmk: user.balance_mmk },
    201,
  );
}

/** GET /api/topups/:id/state — ownership-scoped; someone else's top-up 404s. */
export async function handleTopupState(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);

  const match = TOPUP_STATE_ROUTE_RE.exec(new URL(req.url).pathname);
  const id = Number(match?.[1] ?? "");
  if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(404, "not_found");

  const state = await findTopupState(env.DB, user.tg_id, id);
  if (!state) throw new HttpError(404, "not_found");

  return json({
    topupId: state.id,
    status: state.status,
    amountMmk: state.amountMmk,
    balanceMmk: await getBalance(env.DB, user.tg_id),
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
    latestTopup: latest
      ? { id: latest.id, status: latest.status, amountMmk: latest.amountMmk, createdAt: latest.createdAt }
      : null,
  });
}
