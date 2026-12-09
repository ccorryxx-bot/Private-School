/**
 * The ONLY module allowed to change users.balance_mmk (plan decision 3).
 * Every balance change writes a wallet_entries audit row with the resulting
 * balance; the ledger is the source of truth, the balance column its cache.
 * Top-ups reuse the legacy manual-confirm trust model (txn ref + admin
 * confirm in the bot). Purchases debit atomically via a conditional UPDATE —
 * balance_mmk >= amount is the gate, so concurrent buys cannot overdraw.
 */

import { expireEntitlement } from "./entitlements";

/** Sane bounds for a manual top-up (change here + docs if the owner vetoes). */
export const TOPUP_MIN_MMK = 1_000;
export const TOPUP_MAX_MMK = 1_000_000;

const TOPUP_RATE_WINDOW_SEC = 60;

export interface PendingTopupRow {
  id: number;
  tg_id: number;
  username: string | null;
  bot_id: number | null;
  amount_mmk: number;
  txn_ref: string;
  created_at: number;
}

export interface DecidedTopupRow {
  id: number;
  tg_id: number;
  amount_mmk: number;
  txn_ref: string;
  bot_id: number | null;
}

export type CreateTopupResult =
  | { ok: true; id: number }
  | { ok: false; reason: "duplicate_txn" | "rate_limited" };

export type DecideTopupResult =
  | { ok: true; row: DecidedTopupRow; balanceAfterMmk: number | null }
  | { ok: false; reason: "not_found" | "not_pending" };

export type BuyResult =
  | { ok: true; entitlementId: number; balanceMmk: number }
  | { ok: false; reason: "insufficient_balance"; balanceMmk: number }
  | { ok: false; reason: "already_open"; state: string };

export async function getBalance(db: D1Database, tgId: number): Promise<number> {
  const row = await db
    .prepare(`SELECT balance_mmk FROM users WHERE tg_id = ?1`)
    .bind(tgId)
    .first<{ balance_mmk: number }>();
  return row?.balance_mmk ?? 0;
}

async function topupRateLimited(db: D1Database, tgId: number, now: number): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM topups
       WHERE tg_id = ?1 AND created_at > ?2`,
    )
    .bind(tgId, now - TOPUP_RATE_WINDOW_SEC)
    .first<{ n: number }>();
  return (row?.n ?? 0) > 0;
}

/**
 * Creates a pending top-up. The same normalized txn ref can never exist twice
 * across topups OR legacy entitlement purchases (global money trail). One
 * top-up per user per minute, mirroring the legacy pay rate limit.
 */
export async function createTopup(
  db: D1Database,
  input: { tgId: number; amountMmk: number; txnRef: string; botId: number | null; now: number },
): Promise<CreateTopupResult> {
  const dupTopup = await db
    .prepare(`SELECT id FROM topups WHERE txn_ref = ?1`)
    .bind(input.txnRef)
    .first<{ id: number }>();
  if (dupTopup) return { ok: false, reason: "duplicate_txn" };

  const dupLegacy = await db
    .prepare(`SELECT id FROM entitlements WHERE txn_id = ?1`)
    .bind(input.txnRef)
    .first<{ id: number }>();
  if (dupLegacy) return { ok: false, reason: "duplicate_txn" };

  if (await topupRateLimited(db, input.tgId, input.now)) {
    return { ok: false, reason: "rate_limited" };
  }

  try {
    const row = await db
      .prepare(
        `INSERT INTO topups (tg_id, bot_id, amount_mmk, txn_ref, status, created_at)
         VALUES (?1, ?2, ?3, ?4, 'pending', ?5)
         RETURNING id`,
      )
      .bind(input.tgId, input.botId, input.amountMmk, input.txnRef, input.now)
      .first<{ id: number }>();
    return { ok: true, id: row!.id };
  } catch (err) {
    // A racing insert with the same txn_ref loses on the UNIQUE constraint.
    if (isUniqueViolation(err)) return { ok: false, reason: "duplicate_txn" };
    throw err;
  }
}

const PENDING_TOPUP_SELECT = `
  SELECT t.id, t.tg_id, u.username, t.bot_id, t.amount_mmk, t.txn_ref, t.created_at
  FROM topups t JOIN users u ON u.tg_id = t.tg_id`;

export async function listPendingTopups(db: D1Database, limit = 10): Promise<PendingTopupRow[]> {
  const res = await db
    .prepare(`${PENDING_TOPUP_SELECT} WHERE t.status = 'pending' ORDER BY t.created_at ASC, t.id ASC LIMIT ?1`)
    .bind(limit)
    .all<PendingTopupRow>();
  return res.results;
}

export async function findPendingTopupRow(db: D1Database, id: number): Promise<PendingTopupRow | null> {
  return db
    .prepare(`${PENDING_TOPUP_SELECT} WHERE t.id = ?1 AND t.status = 'pending'`)
    .bind(id)
    .first<PendingTopupRow>();
}

/** Ownership-scoped top-up state for the mini app's waiting poll. */
export async function findTopupState(
  db: D1Database,
  tgId: number,
  id: number,
): Promise<{ id: number; status: string; amountMmk: number } | null> {
  const row = await db
    .prepare(`SELECT id, status, amount_mmk FROM topups WHERE id = ?1 AND tg_id = ?2`)
    .bind(id, tgId)
    .first<{ id: number; status: string; amount_mmk: number }>();
  if (!row) return null;
  return { id: row.id, status: row.status, amountMmk: row.amount_mmk };
}

export async function latestTopup(
  db: D1Database,
  tgId: number,
): Promise<{ id: number; status: string; amountMmk: number; createdAt: number } | null> {
  const row = await db
    .prepare(
      `SELECT id, status, amount_mmk, created_at FROM topups
       WHERE tg_id = ?1 ORDER BY id DESC LIMIT 1`,
    )
    .bind(tgId)
    .first<{ id: number; status: string; amount_mmk: number; created_at: number }>();
  if (!row) return null;
  return { id: row.id, status: row.status, amountMmk: row.amount_mmk, createdAt: row.created_at };
}

/**
 * Admin decision on a top-up. Exactly-once: the guarded pending→decided flip
 * is the gate; only the winner credits the balance (confirm) and writes the
 * ledger row. A second tap reports not_pending without touching money.
 */
export async function decideTopup(
  db: D1Database,
  id: number,
  decision: "confirmed" | "rejected",
  adminId: number,
  now: number,
): Promise<DecideTopupResult> {
  const row = await db
    .prepare(
      `UPDATE topups SET status = ?2, decided_at = ?3, decided_by = ?4
       WHERE id = ?1 AND status = 'pending'
       RETURNING id, tg_id, amount_mmk, txn_ref, bot_id`,
    )
    .bind(id, decision, now, adminId)
    .first<DecidedTopupRow>();
  if (!row) {
    const exists = await db.prepare(`SELECT id FROM topups WHERE id = ?1`).bind(id).first<{ id: number }>();
    return exists ? { ok: false, reason: "not_pending" } : { ok: false, reason: "not_found" };
  }

  if (decision === "rejected") {
    return { ok: true, row, balanceAfterMmk: null };
  }

  const credited = await db
    .prepare(
      `UPDATE users SET balance_mmk = balance_mmk + ?2 WHERE tg_id = ?1 RETURNING balance_mmk`,
    )
    .bind(row.tg_id, row.amount_mmk)
    .first<{ balance_mmk: number }>();
  const balanceAfter = credited?.balance_mmk ?? 0;
  await db
    .prepare(
      `INSERT INTO wallet_entries (tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at)
       VALUES (?1, 'topup', ?2, ?3, 'topup', ?4, ?5)`,
    )
    .bind(row.tg_id, row.amount_mmk, balanceAfter, row.id, now)
    .run();
  return { ok: true, row, balanceAfterMmk: balanceAfter };
}

/** Synthetic entitlement txn id for balance buys (legacy column is NOT NULL UNIQUE). */
function syntheticTxnId(): string {
  return `BAL-${crypto.randomUUID().replace(/-/g, "").slice(0, 24).toUpperCase()}`;
}

async function findOpenEntitlement(
  db: D1Database,
  tgId: number,
  videoId: string,
): Promise<{ id: number; status: string; started_at: number | null; expires_at: number | null } | null> {
  return db
    .prepare(
      `SELECT id, status, started_at, expires_at FROM entitlements
       WHERE tg_id = ?1 AND video_id = ?2 AND status IN ('pending', 'active')`,
    )
    .bind(tgId, videoId)
    .first<{ id: number; status: string; started_at: number | null; expires_at: number | null }>();
}

/**
 * Buys a video from balance: conditional debit (the overdraw gate) → one D1
 * batch inserting the ACTIVE entitlement and its purchase ledger row. The
 * 24h window still starts on first play issuance, exactly like the legacy
 * confirm path. If the batch loses a race the debit is compensated with a
 * refund credit + ledger row, so money never moves without an entitlement.
 */
export async function debitForPurchase(
  db: D1Database,
  input: { tgId: number; videoId: string; price: number; botId: number | null; now: number },
): Promise<BuyResult> {
  const open = await findOpenEntitlement(db, input.tgId, input.videoId);
  if (open) {
    if (open.status === "active" && open.expires_at !== null && open.expires_at <= input.now) {
      await expireEntitlement(db, open.id);
    } else {
      return { ok: false, reason: "already_open", state: open.status };
    }
  }

  const debited = await db
    .prepare(
      `UPDATE users SET balance_mmk = balance_mmk - ?2
       WHERE tg_id = ?1 AND balance_mmk >= ?2
       RETURNING balance_mmk`,
    )
    .bind(input.tgId, input.price)
    .first<{ balance_mmk: number }>();
  if (!debited) {
    return { ok: false, reason: "insufficient_balance", balanceMmk: await getBalance(db, input.tgId) };
  }
  const balanceAfter = debited.balance_mmk;
  const txnId = syntheticTxnId();

  try {
    const results = await db.batch([
      db
        .prepare(
          `INSERT INTO entitlements (tg_id, video_id, bot_id, txn_id, amount, status, created_at, confirmed_at)
           VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, ?6)
           RETURNING id`,
        )
        .bind(input.tgId, input.videoId, input.botId, txnId, input.price, input.now),
      db
        .prepare(
          `INSERT INTO wallet_entries (tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at)
           VALUES (?1, 'purchase', ?2, ?3, 'entitlement',
                   (SELECT id FROM entitlements WHERE txn_id = ?4), ?5)`,
        )
        .bind(input.tgId, -input.price, balanceAfter, txnId, input.now),
    ]);
    const created = (results[0]?.results as Array<{ id: number }> | undefined)?.[0];
    return { ok: true, entitlementId: created!.id, balanceMmk: balanceAfter };
  } catch (err) {
    // Batch failed (e.g. the one-open index raced): give the debit back with
    // its own refund ledger row, then report the open entitlement if one won.
    await compensateDebit(db, input.tgId, input.price, input.now);
    const raced = await findOpenEntitlement(db, input.tgId, input.videoId);
    if (raced && !(raced.status === "active" && raced.expires_at !== null && raced.expires_at <= input.now)) {
      return { ok: false, reason: "already_open", state: raced.status };
    }
    throw err;
  }
}

/** Credits a botched purchase debit back; ledger kind 'refund'. Runbook documents the manual path too. */
async function compensateDebit(db: D1Database, tgId: number, amountMmk: number, now: number): Promise<void> {
  const credited = await db
    .prepare(`UPDATE users SET balance_mmk = balance_mmk + ?2 WHERE tg_id = ?1 RETURNING balance_mmk`)
    .bind(tgId, amountMmk)
    .first<{ balance_mmk: number }>();
  const balanceAfter = credited?.balance_mmk ?? 0;
  await db
    .prepare(
      `INSERT INTO wallet_entries (tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at)
       VALUES (?1, 'refund', ?2, ?3, 'buy_compensation', 0, ?4)`,
    )
    .bind(tgId, amountMmk, balanceAfter, now)
    .run();
}

function isUniqueViolation(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /unique|constraint/i.test(message);
}
