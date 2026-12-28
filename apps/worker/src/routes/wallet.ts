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
import { getFirstBonusInfo } from "../lib/first-bonus";
import { getPaymentInfo } from "../lib/settings";
import {
  consumeBtcQuote,
  createBtcQuote,
  CRYPTO_MAX_TOKENS,
  CRYPTO_MIN_TOKENS,
  fetchBtcUsd,
  findLiveBtcQuote,
  TOKEN_MMK_CRYPTO,
  usdtForTokens,
} from "../lib/crypto-topup";
import {
  createTopup,
  debitForTip,
  TIP_MAX_TOKENS,
  TIP_MIN_TOKENS,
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
import type { Deps } from "./telegram";

export const TOPUP_STATE_ROUTE_RE = /^\/api\/topups\/(\d{1,12})\/state$/;

/**
 * POST /api/topups { provider, txnId, amountMmk }
 * D86: wallet top-up only — MMK buys tokens, tokens buy videos (POST /api/pay).
 * A body carrying videoId (the old D33 direct pay) is rejected tokens_only.
 * Legacy pending direct-pay rows still confirm through decideTopup, so money
 * already sent is never stranded. D149: Wave / USDT (BEP20) / BTC paid out
 * of band; only an admin decision moves money, and an undecided request
 * auto-cancels after 10 minutes. Crypto sends { tokens } (BTC also quoteId)
 * and the Worker derives amountMmk + expected crypto amount. Banned users
 * never reach the body parse (requireUser 403s first).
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

  // D86: no direct MMK video payment, whatever the client sends.
  if (body.videoId !== undefined && body.videoId !== null) {
    return json({ error: "tokens_only" }, 409);
  }
  const videoId: string | null = null;
  let amountMmk: number;
  let cryptoAmount: string | null = null;
  let cryptoRate: string | null = null;
  let btcQuoteId: string | null = null;
  if (provider === "usdt" || provider === "btc") {
    const tokens = body.tokens;
    if (
      typeof tokens !== "number" || !Number.isSafeInteger(tokens) ||
      tokens < CRYPTO_MIN_TOKENS || tokens > CRYPTO_MAX_TOKENS
    ) throw new HttpError(400, "bad_amount");
    const info = await getPaymentInfo(env.DB);
    amountMmk = tokens * TOKEN_MMK_CRYPTO;
    if (provider === "usdt") {
      if (!info.usdtAddress) throw new HttpError(403, "method_unavailable");
      cryptoAmount = usdtForTokens(tokens, info.usdtRateMmk);
      cryptoRate = String(info.usdtRateMmk);
    } else {
      if (!info.btcAddress) throw new HttpError(403, "method_unavailable");
      if (typeof body.quoteId !== "string") throw new HttpError(400, "quote_expired");
      const quote = await findLiveBtcQuote(env.DB, body.quoteId, user.tg_id, now);
      if (!quote || quote.tokens !== tokens) throw new HttpError(400, "quote_expired");
      cryptoAmount = quote.amountBtc;
      cryptoRate = quote.rateUsd;
      btcQuoteId = quote.id;
    }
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
    cryptoAmount,
    cryptoRate,
  });
  if (result.ok && btcQuoteId) await consumeBtcQuote(env.DB, btcQuoteId, now);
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

/** POST /api/topups/btc-quote { tokens } — 15-min locked BTC amount (D149). */
export async function handleBtcQuote(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  if (env.MANUAL_PAY_ENABLED === "false") throw new HttpError(403, "manual_pay_off");
  const body = await readJson(req);
  const tokens = body.tokens;
  if (
    typeof tokens !== "number" || !Number.isSafeInteger(tokens) ||
    tokens < CRYPTO_MIN_TOKENS || tokens > CRYPTO_MAX_TOKENS
  ) throw new HttpError(400, "bad_amount");
  const info = await getPaymentInfo(env.DB);
  if (!info.btcAddress) throw new HttpError(403, "method_unavailable");
  let btcUsd: number;
  try {
    btcUsd = await fetchBtcUsd(Date.now());
  } catch {
    throw new HttpError(503, "btc_unavailable");
  }
  const quote = await createBtcQuote(env.DB, { tgId: user.tg_id, tokens, usdtRate: info.usdtRateMmk, btcUsd, now });
  return json({
    quoteId: quote.id, tokens, amountBtc: quote.amountBtc, rateUsd: Number(quote.rateUsd),
    address: info.btcAddress, expiresAt: quote.expiresAt,
  });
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

  const bonusRow =
    state.status === "confirmed"
      ? await env.DB.prepare(
          `SELECT amount_mmk FROM wallet_entries
            WHERE kind = 'first_bonus' AND ref_type = 'topup' AND ref_id = ?1`,
        )
          .bind(state.id)
          .first<{ amount_mmk: number }>()
      : null;
  return json({
    firstBonusMmk: bonusRow?.amount_mmk ?? 0,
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

  const [paymentInfo, latest, firstBonus] = await Promise.all([
    getPaymentInfo(env.DB),
    latestTopup(env.DB, user.tg_id),
    getFirstBonusInfo(env.DB, user.tg_id),
  ]);

  return json({
    balanceMmk: user.balance_mmk,
    paymentInfo,
    manualPay: env.MANUAL_PAY_ENABLED !== "false",
    firstBonus,
    latestTopup: latest
      ? { id: latest.id, status: latest.status, amountMmk: latest.amountMmk, createdAt: latest.createdAt }
      : null,
  });
}

/**
 * POST /api/tip { tokens, profileId? }
 * D93: in-room tip. D100: the Off Show profile sends profileId so the tip is
 * attributed to her. Debits tokens*300 MMK through the wallet ledger;
 * insufficient balance is a 409 the sheet turns into the buy step.
 */
export async function handleTip(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const body = await readJson(req);
  const tokens = body.tokens;
  if (
    typeof tokens !== "number" ||
    !Number.isSafeInteger(tokens) ||
    tokens < TIP_MIN_TOKENS ||
    tokens > TIP_MAX_TOKENS
  ) {
    throw new HttpError(400, "bad_amount");
  }
  let profileId: string | null = null;
  if (body.profileId !== undefined && body.profileId !== null) {
    if (typeof body.profileId !== "string" || body.profileId.length > 64) {
      throw new HttpError(400, "bad_profile");
    }
    const profile = await env.DB.prepare("SELECT id FROM profiles WHERE id = ?1")
      .bind(body.profileId)
      .first<{ id: string }>();
    if (!profile) throw new HttpError(404, "not_found");
    profileId = profile.id;
  }
  const result = await debitForTip(env.DB, { tgId: user.tg_id, tokens, now, profileId });
  if (!result.ok) return json({ error: result.reason, balanceMmk: result.balanceMmk }, 409);
  return json({ tokens, balanceMmk: result.balanceMmk });
}
