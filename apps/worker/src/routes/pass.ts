import type { Env } from "../env";
import { getPassPrice, PASS_SEC } from "../lib/all-access";
import { requireUser } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import { debitTokens, getBalance, TOKEN_MMK } from "../lib/wallet";

/**
 * POST /api/pass/buy { requestId } — D120 All-Access Pass (24h, all paid
 * shows; Ticket Shows not included). Claim-first like Super Vote: the
 * purchase row is inserted under UNIQUE(tg_id, request_id) before the
 * debit, so a double tap or retry with the same requestId replays the
 * original result and never debits twice. Buying while active stacks
 * +24h onto the current expiry (atomic MAX(pass_until, now) + 24h).
 * Insufficient balance releases the claim and answers 402 with balance +
 * price, the same shape as /api/pay, so the mini app routes to Top Up.
 */

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** A claim still pending after this long lost its buyer mid-flight; free it. */
const CLAIM_STALE_SEC = 120;

interface ClaimRow {
  id: number;
  tokens: number;
  purchased_at: number;
  expires_at: number | null;
}

async function findClaim(db: D1Database, tgId: number, requestId: string): Promise<ClaimRow | null> {
  return db
    .prepare(
      "SELECT id, tokens, purchased_at, expires_at FROM all_access_passes WHERE tg_id = ?1 AND request_id = ?2",
    )
    .bind(tgId, requestId)
    .first<ClaimRow>();
}

export async function handlePassBuy(req: Request, env: Env, now: number): Promise<Response> {
  const body = await readJson(req, 1024);
  const requestId = typeof body.requestId === "string" ? body.requestId : "";
  if (!REQUEST_ID_RE.test(requestId)) throw new HttpError(400, "bad_request_id");

  const { user } = await requireUser(req, env, now);
  const priceTokens = await getPassPrice(env.DB);

  let claim: ClaimRow | null = null;
  for (let attempt = 0; attempt < 2 && !claim; attempt++) {
    claim = await env.DB.prepare(
      `INSERT OR IGNORE INTO all_access_passes (tg_id, request_id, tokens, purchased_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, NULL)
       RETURNING id, tokens, purchased_at, expires_at`,
    )
      .bind(user.tg_id, requestId, priceTokens, now)
      .first<ClaimRow>();
    if (claim) break;

    // Same requestId already claimed: replay it (waiting briefly for a
    // concurrent double tap to finish), or free a stale pending claim.
    let existing = await findClaim(env.DB, user.tg_id, requestId);
    for (let i = 0; existing && existing.expires_at === null && i < 20; i++) {
      if (existing.purchased_at <= now - CLAIM_STALE_SEC) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
      existing = await findClaim(env.DB, user.tg_id, requestId);
    }
    if (existing && existing.expires_at !== null) {
      return json({
        activeUntil: existing.expires_at,
        priceTokens: existing.tokens,
        balanceMmk: await getBalance(env.DB, user.tg_id),
        replayed: true,
      });
    }
    if (existing && existing.purchased_at <= now - CLAIM_STALE_SEC) {
      await env.DB.prepare(
        "DELETE FROM all_access_passes WHERE id = ?1 AND expires_at IS NULL",
      )
        .bind(existing.id)
        .run();
      continue;
    }
    throw new HttpError(409, "pass_pending");
  }
  if (!claim) throw new HttpError(409, "pass_pending");

  let activeUntil = 0;
  const result = await debitTokens(env.DB, {
    tgId: user.tg_id,
    tokens: priceTokens,
    now,
    kind: "all_access",
    record: async () => {
      // Stacking is atomic: concurrent buys each add their own 24h.
      const extended = await env.DB.prepare(
        `UPDATE users SET pass_until = MAX(pass_until, ?2) + ?3
          WHERE tg_id = ?1
          RETURNING pass_until`,
      )
        .bind(user.tg_id, now, PASS_SEC)
        .first<{ pass_until: number }>();
      activeUntil = extended?.pass_until ?? now + PASS_SEC;
      await env.DB.prepare("UPDATE all_access_passes SET expires_at = ?2 WHERE id = ?1")
        .bind(claim!.id, activeUntil)
        .run();
      return claim!.id;
    },
  });
  if (!result.ok) {
    await env.DB.prepare("DELETE FROM all_access_passes WHERE id = ?1 AND expires_at IS NULL")
      .bind(claim.id)
      .run();
    return json(
      { error: result.reason, balanceMmk: result.balanceMmk, priceMmk: priceTokens * TOKEN_MMK },
      402,
    );
  }

  return json({ activeUntil, priceTokens, balanceMmk: result.balanceMmk }, 201);
}
