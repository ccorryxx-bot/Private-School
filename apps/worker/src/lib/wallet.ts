/**
 * The ONLY module allowed to change users.balance_mmk (plan decision 3).
 * Every balance change writes a wallet_entries audit row with the resulting
 * balance; the ledger is the source of truth, the balance column its cache.
 * Top-ups reuse the legacy manual-confirm trust model (txn ref + admin
 * confirm in the bot). Purchases debit atomically via a conditional UPDATE —
 * balance_mmk >= amount is the gate, so concurrent buys cannot overdraw.
 */

import { expireEntitlement } from "./entitlements";
import { firstBonusMmk, getFirstBonusPercent } from "./first-bonus";
import { extendMembership, isMembershipPayment } from "./membership";
import { roomPayStatement } from "./lineup";

/** Sane bounds for a manual top-up (change here + docs if the owner vetoes). */
export const TOPUP_MIN_MMK = 1_000;

/** D93 tip bounds: tokens, 1 token = 300 MMK (ledger stays MMK). */
export const TOKEN_MMK = 300;
export const TIP_MIN_TOKENS = 1;
export const TIP_MAX_TOKENS = 5_000;

export type TipResult =
  | { ok: true; balanceMmk: number }
  | { ok: false; reason: "insufficient_balance"; balanceMmk: number };

export type DebitKind = "tip" | "first_access" | "love_note" | "super_vote" | "all_access" | "more_pass" | "more_sound" | "more_boost";

/**
 * D93/D100: token debit — conditional-UPDATE gate (no overdraw), one ledger
 * row per debit. `record` writes the domain row (tip / note) after the debit
 * and returns its id for the ledger ref; it runs only when the debit landed.
 */
export async function debitTokens(
  db: D1Database,
  input: {
    tgId: number;
    tokens: number;
    now: number;
    kind: DebitKind;
    record?: () => Promise<number>;
  },
): Promise<TipResult> {
  const amountMmk = input.tokens * TOKEN_MMK;
  const debited = await db
    .prepare(
      `UPDATE users SET balance_mmk = balance_mmk - ?2
       WHERE tg_id = ?1 AND balance_mmk >= ?2
       RETURNING balance_mmk`,
    )
    .bind(input.tgId, amountMmk)
    .first<{ balance_mmk: number }>();
  if (!debited) {
    return { ok: false, reason: "insufficient_balance", balanceMmk: await getBalance(db, input.tgId) };
  }
  const refId = input.record ? await input.record() : 0;
  await db
    .prepare(
      `INSERT INTO wallet_entries (tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at)
       VALUES (?1, ?2, ?3, ?4, ?2, ?5, ?6)`,
    )
    .bind(input.tgId, input.kind, -amountMmk, debited.balance_mmk, refId, input.now)
    .run();
  return { ok: true, balanceMmk: debited.balance_mmk };
}

export type CreditKind = "checkin";

/**
 * D121 token credit (check-in reward): balance bump + one ledger row.
 * Caller owns idempotency (the checkins PK claim) — this only moves money.
 */
export async function creditTokens(
  db: D1Database,
  input: { tgId: number; tokens: number; now: number; kind: CreditKind; refId: number },
): Promise<number> {
  const amountMmk = input.tokens * TOKEN_MMK;
  const credited = await db
    .prepare(
      `UPDATE users SET balance_mmk = balance_mmk + ?2 WHERE tg_id = ?1 RETURNING balance_mmk`,
    )
    .bind(input.tgId, amountMmk)
    .first<{ balance_mmk: number }>();
  const balanceAfter = credited?.balance_mmk ?? 0;
  await db
    .prepare(
      `INSERT INTO wallet_entries (tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at)
       VALUES (?1, ?2, ?3, ?4, ?2, ?5, ?6)`,
    )
    .bind(input.tgId, input.kind, amountMmk, balanceAfter, input.refId, input.now)
    .run();
  return balanceAfter;
}

/** D93 tip; D100 records who it was for (Off Show profile, null in-room legacy). */
export async function debitForTip(
  db: D1Database,
  input: { tgId: number; tokens: number; now: number; profileId?: string | null },
): Promise<TipResult> {
  return debitTokens(db, {
    ...input,
    kind: "tip",
    record: async () => {
      const row = await db
        .prepare(
          `INSERT INTO tips (tg_id, profile_id, tokens, created_at)
           VALUES (?1, ?2, ?3, ?4) RETURNING id`,
        )
        .bind(input.tgId, input.profileId ?? null, input.tokens, input.now)
        .first<{ id: number }>();
      return row?.id ?? 0;
    },
  });
}

export const TOPUP_MAX_MMK = 1_000_000;

const TOPUP_RATE_WINDOW_SEC = 60;

/** D75 token packs: [MMK paid, MMK credited]. 1 token = 300 MMK. Keep in step with miniapp lib/tokens.ts. */
const PACK_CREDITS: readonly (readonly [number, number])[] = [
  [25_500, 27_000], [54_000, 60_000], [127_500, 150_000], [240_000, 300_000],
];

/** Server-side bonus. A Stars payment rounds up, so up to 79 MMK above a pack price still matches. */
export function creditFor(paidMmk: number): number {
  const pack = PACK_CREDITS.find(([price]) => paidMmk >= price && paidMmk < price + 80);
  return pack ? pack[1] + (paidMmk - pack[0]) : paidMmk;
}

/** A pending top-up/payment nobody decided within this long is auto-cancelled (D33). */
export const TOPUP_EXPIRY_SEC = 10 * 60;

/** D149: KBZ removed; new requests are Wave / USDT (BEP20) / BTC only. */
export type TopupProvider = "wave" | "usdt" | "btc";
/** Legacy rows may still carry kbz; they confirm as before, never created. */
export type StoredTopupProvider = TopupProvider | "kbz";

export function isTopupProvider(value: unknown): value is TopupProvider {
  return value === "wave" || value === "usdt" || value === "btc";
}

/** Wave receipts are plain numbers; crypto TxIDs are hex (D149). */
const DIGITS_ONLY_PROVIDERS: readonly TopupProvider[] = ["wave"];
/** D150: Myanmar Wave txn ids are exactly 5 digits. */
const DIGITS_TXN_RE = /^\d{5}$/;

export type TopupTxnCheck =
  | { ok: true; txnRef: string }
  | { ok: false; error: "bad_txn_id" | "txn_digits_only" };

/**
 * Validates and normalizes the txn id of a manual payment (CLAUDE rule 7). The mini app also filters
 * the input, but the client is untrusted, so the Worker is the real gate. `txn_digits_only` is a
 * separate code so the app can show "Number သာ ထည့်ပါ"; length problems stay `bad_txn_id`.
 * Surrounding whitespace is trimmed; anything else that is not 0-9 is refused.
 */
export function normalizeTopupTxn(raw: unknown, provider: TopupProvider): TopupTxnCheck {
  if (typeof raw !== "string") return { ok: false, error: "bad_txn_id" };
  const trimmed = raw.trim();
  if (provider === "usdt") {
    return /^0x[0-9a-fA-F]{64}$/.test(trimmed)
      ? { ok: true, txnRef: trimmed.toLowerCase() }
      : { ok: false, error: "bad_txn_id" };
  }
  if (provider === "btc") {
    return /^[0-9a-fA-F]{64}$/.test(trimmed)
      ? { ok: true, txnRef: trimmed.toLowerCase() }
      : { ok: false, error: "bad_txn_id" };
  }
  if (trimmed === "") return { ok: false, error: "bad_txn_id" };
  if (/\D/.test(trimmed)) return { ok: false, error: "txn_digits_only" };
  return DIGITS_TXN_RE.test(trimmed) ? { ok: true, txnRef: trimmed } : { ok: false, error: "bad_txn_id" };
}

/** Everything an admin needs to decide one payment (dashboard card + bot message). */
export interface PendingTopupRow {
  id: number;
  tg_id: number;
  username: string | null;
  first_name: string | null;
  bot_id: number | null;
  amount_mmk: number;
  txn_ref: string;
  created_at: number;
  provider: StoredTopupProvider | null;
  crypto_amount: string | null;
  crypto_rate: string | null;
  video_id: string | null;
  video_title: string | null;
  label: string | null;
  profile_id: string | null;
  profile_name: string | null;
  profile_pic_key: string | null;
}

export interface DecidedTopupRow {
  id: number;
  tg_id: number;
  amount_mmk: number;
  txn_ref: string;
  bot_id: number | null;
  provider: StoredTopupProvider | null;
  video_id: string | null;
  created_at: number;
}

/** Outcome of the buy step that follows confirming a direct video payment. */
export type DirectPurchaseResult =
  | { ok: true; entitlementId: number; balanceMmk: number }
  | { ok: false; reason: "insufficient_balance" | "already_open" };

export type CreateTopupResult =
  | { ok: true; id: number }
  | { ok: false; reason: "duplicate_txn" | "rate_limited" | "already_pending" };

export type DecideTopupResult =
  | {
      ok: true;
      row: DecidedTopupRow;
      balanceAfterMmk: number | null;
      /** D123 first top-up bonus credited by this decision (0 = none). */
      firstBonusMmk: number;
      /** null for wallet top-ups and rejections; set when a direct video payment was confirmed. */
      purchase: DirectPurchaseResult | null;
    }
  | { ok: false; reason: "not_found" | "not_pending"; status?: string };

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
       WHERE tg_id = ?1 AND created_at > ?2 AND status IN ('pending', 'confirmed')`,
    )
    .bind(tgId, now - TOPUP_RATE_WINDOW_SEC)
    .first<{ n: number }>();
  return (row?.n ?? 0) > 0;
}

/**
 * Cancels every pending top-up older than TOPUP_EXPIRY_SEC (system decision:
 * decided_by stays NULL). Lazy by design — no cron: it runs wherever a
 * pending row is read (user poll, admin queue) or decided, so a stale row can
 * never be confirmed after the 10-minute window. Returns how many flipped.
 */
export async function expireStaleTopups(db: D1Database, now: number): Promise<number> {
  const res = await db
    .prepare(
      `UPDATE topups SET status = 'cancelled', decided_at = ?1
       WHERE status = 'pending' AND created_at <= ?2`,
    )
    .bind(now, now - TOPUP_EXPIRY_SEC)
    .run();
  return Number(res.meta?.changes ?? 0);
}

/**
 * Creates a pending top-up or, with videoId, a direct video payment. A txn ref
 * can exist only once among LIVE rows (pending/confirmed) and never alongside a
 * legacy entitlement purchase (global money trail); a rejected/cancelled
 * request frees its txn id for a re-request. One request per user per minute
 * (rejected/cancelled rows do not count, so a declined user may retry at once).
 */
export async function createTopup(
  db: D1Database,
  input: {
    tgId: number;
    amountMmk: number;
    txnRef: string;
    botId: number | null;
    now: number;
    provider: TopupProvider;
    videoId?: string | null;
    /** D149 expected crypto send amount/rate the admin verifies on-chain. */
    cryptoAmount?: string | null;
    cryptoRate?: string | null;
  },
): Promise<CreateTopupResult> {
  await expireStaleTopups(db, input.now);

  const dupTopup = await db
    .prepare(`SELECT id FROM topups WHERE txn_ref = ?1 AND status IN ('pending', 'confirmed')`)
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

  if (input.videoId) {
    const livePay = await db
      .prepare(
        `SELECT id FROM topups WHERE tg_id = ?1 AND video_id = ?2 AND status = 'pending'`,
      )
      .bind(input.tgId, input.videoId)
      .first<{ id: number }>();
    if (livePay) return { ok: false, reason: "already_pending" };
  }

  try {
    const row = await db
      .prepare(
        `INSERT INTO topups (tg_id, bot_id, amount_mmk, txn_ref, status, created_at, provider, video_id, crypto_amount, crypto_rate)
         VALUES (?1, ?2, ?3, ?4, 'pending', ?5, ?6, ?7, ?8, ?9)
         RETURNING id`,
      )
      .bind(
        input.tgId,
        input.botId,
        input.amountMmk,
        input.txnRef,
        input.now,
        input.provider,
        input.videoId ?? null,
        input.cryptoAmount ?? null,
        input.cryptoRate ?? null,
      )
      .first<{ id: number }>();
    return { ok: true, id: row!.id };
  } catch (err) {
    // A racing insert with the same live txn_ref loses on the partial UNIQUE index.
    if (isUniqueViolation(err)) return { ok: false, reason: "duplicate_txn" };
    throw err;
  }
}

const PENDING_TOPUP_SELECT = `
  SELECT t.id, t.tg_id, u.username, u.first_name, t.bot_id, t.amount_mmk, t.txn_ref, t.created_at,
         t.provider, t.crypto_amount, t.crypto_rate, t.video_id, v.title AS video_title, COALESCE(v.label, p.label) AS label,
         p.id AS profile_id, p.name AS profile_name, p.pic_key AS profile_pic_key
  FROM topups t
  JOIN users u ON u.tg_id = t.tg_id
  LEFT JOIN videos v ON v.id = t.video_id
  LEFT JOIN profiles p ON p.id = v.profile_id`;

/** Oldest first; sweeps expired rows before reading so the queue never shows a stale request. */
export async function listPendingTopups(
  db: D1Database,
  now: number,
  limit = 50,
): Promise<PendingTopupRow[]> {
  await expireStaleTopups(db, now);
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
): Promise<{
  id: number;
  status: string;
  amountMmk: number;
  videoId: string | null;
  createdAt: number;
} | null> {
  const row = await db
    .prepare(
      `SELECT id, status, amount_mmk, video_id, created_at FROM topups WHERE id = ?1 AND tg_id = ?2`,
    )
    .bind(id, tgId)
    .first<{ id: number; status: string; amount_mmk: number; video_id: string | null; created_at: number }>();
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    amountMmk: row.amount_mmk,
    videoId: row.video_id,
    createdAt: row.created_at,
  };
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
 * D123: claims the once-only first top-up bonus. The guarded UPDATE is the
 * gate — only the winner may credit a bonus, so concurrent confirms (two
 * top-ups, manual + Stars) grant it exactly once. The NOT EXISTS trio is
 * the hasToppedUp definition (lib/checkin.ts), excluding the payment being
 * decided right now: a user who paid before D123 never wins, and a second
 * in-flight payment sees the first one's confirmed row and loses. A rival
 * payment decided only after this one was created does not block: both
 * confirms may flip before either claims, and the atomic claim then picks
 * the single winner instead of both losing.
 */
async function claimFirstBonus(
  db: D1Database,
  tgId: number,
  now: number,
  exclude: { topupId?: number; starOrderId?: number; selfCreatedAt: number },
): Promise<boolean> {
  const claimed = await db
    .prepare(
      `UPDATE users SET first_bonus_at = ?2
        WHERE tg_id = ?1 AND first_bonus_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM topups
                           WHERE tg_id = ?1 AND status = 'confirmed' AND id <> ?3
                             AND decided_at <= ?5)
          AND NOT EXISTS (SELECT 1 FROM star_orders
                           WHERE tg_id = ?1 AND status = 'paid' AND id <> ?4
                             AND paid_at <= ?5)
          AND NOT EXISTS (SELECT 1 FROM wallet_entries
                           WHERE tg_id = ?1 AND kind = 'topup'
                             AND NOT (ref_type = 'star_order' AND ref_id = ?4))
        RETURNING tg_id`,
    )
    .bind(tgId, now, exclude.topupId ?? -1, exclude.starOrderId ?? -1, exclude.selfCreatedAt)
    .first<{ tg_id: number }>();
  return claimed !== null;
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
  // A row past the 10-minute window is cancelled first, so it can no longer be decided.
  await expireStaleTopups(db, now);
  const row = await db
    .prepare(
      `UPDATE topups SET status = ?2, decided_at = ?3, decided_by = ?4
       WHERE id = ?1 AND status = 'pending'
       RETURNING id, tg_id, amount_mmk, txn_ref, bot_id, provider, video_id, created_at`,
    )
    .bind(id, decision, now, adminId)
    .first<DecidedTopupRow>();
  if (!row) {
    const exists = await db
      .prepare(`SELECT status FROM topups WHERE id = ?1`)
      .bind(id)
      .first<{ status: string }>();
    return exists
      ? { ok: false, reason: "not_pending", status: exists.status }
      : { ok: false, reason: "not_found" };
  }

  if (decision === "rejected") {
    return { ok: true, row, balanceAfterMmk: null, firstBonusMmk: 0, purchase: null };
  }

  // Membership (D77) buys time, not balance, so there is no ledger entry.
  // D123: it earns no first top-up bonus (no tokens credited) but counts as
  // having topped up — same as the check-in gate — so it consumes the claim.
  if (!row.video_id && isMembershipPayment(row.amount_mmk)) {
    await claimFirstBonus(db, row.tg_id, now, { topupId: row.id, selfCreatedAt: row.created_at });
    await extendMembership(db, row.tg_id, now).run();
    return {
      ok: true, row, balanceAfterMmk: await getBalance(db, row.tg_id),
      firstBonusMmk: 0, purchase: null,
    };
  }

  // A direct video payment and a crypto package get no pack bonus (exact tokens).
  const credit =
    row.video_id || row.provider === "usdt" || row.provider === "btc"
      ? row.amount_mmk
      : creditFor(row.amount_mmk);
  // D123: claim before crediting so the bonus lands in the same balance
  // update; percent 0 still consumes the claim (no retro-grant later).
  const percent = await getFirstBonusPercent(db);
  // A legacy direct video payment is not a token top-up: it consumes the
  // claim (it counts as topped up) but earns no bonus, like membership.
  const bonus =
    !row.video_id && (await claimFirstBonus(db, row.tg_id, now, { topupId: row.id, selfCreatedAt: row.created_at }))
      ? firstBonusMmk(credit, percent)
      : 0;
  if (row.video_id) await claimFirstBonus(db, row.tg_id, now, { topupId: row.id, selfCreatedAt: row.created_at });
  const credited = await db
    .prepare(
      `UPDATE users SET balance_mmk = balance_mmk + ?2 WHERE tg_id = ?1 RETURNING balance_mmk`,
    )
    .bind(row.tg_id, credit + bonus)
    .first<{ balance_mmk: number }>();
  const balanceAfter = credited?.balance_mmk ?? 0;
  await db
    .prepare(
      `INSERT INTO wallet_entries (tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at)
       VALUES (?1, 'topup', ?2, ?3, 'topup', ?4, ?5)`,
    )
    .bind(row.tg_id, credit, balanceAfter - bonus, row.id, now)
    .run();
  if (bonus > 0) {
    await db
      .prepare(
        `INSERT INTO wallet_entries (tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at)
         VALUES (?1, 'first_bonus', ?2, ?3, 'topup', ?4, ?5)`,
      )
      .bind(row.tg_id, bonus, balanceAfter, row.id, now)
      .run();
  }

  if (!row.video_id) {
    return { ok: true, row, balanceAfterMmk: balanceAfter, firstBonusMmk: bonus, purchase: null };
  }

  // Direct video payment: spend exactly what was just credited (the amount the user
  // agreed to at request time), so the net balance change is 0 and the video unlocks
  // in the same decision. If the buy cannot complete (e.g. the user already holds an
  // open entitlement) the credit simply stays as balance — money is never lost.
  const buy = await debitForPurchase(db, {
    tgId: row.tg_id,
    videoId: row.video_id,
    price: row.amount_mmk,
    botId: row.bot_id,
    now,
  });
  if (buy.ok) {
    return {
      ok: true,
      row,
      balanceAfterMmk: buy.balanceMmk,
      firstBonusMmk: bonus,
      purchase: { ok: true, entitlementId: buy.entitlementId, balanceMmk: buy.balanceMmk },
    };
  }
  return {
    ok: true,
    row,
    balanceAfterMmk: await getBalance(db, row.tg_id),
    firstBonusMmk: bonus,
    purchase: { ok: false, reason: buy.reason },
  };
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
      // D126: room pay stat in the same batch (profile via the video).
      roomPayStatement(db, input.videoId, input.now),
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

export type ExtraPhotoBuyResult =
  | { ok: true; unlockId: number; balanceMmk: number; already: boolean }
  | { ok: false; reason: "insufficient_balance"; balanceMmk: number };

/**
 * D105: buys one extra photo from balance. Same shape as debitForPurchase —
 * conditional debit (the overdraw gate) -> one D1 batch inserting the unlock
 * row and its 'purchase' ledger row (ref_type 'extra_photo_unlock', ref_id =
 * unlock id, so no wallet_entries kind rebuild is needed). The
 * UNIQUE (tg_id, photo_id) index is the anti-double-buy guard; if the batch
 * loses that race the debit is compensated with a refund credit + ledger row.
 * Unlock is permanent. Free photos (tokens 0) never reach here.
 */
export async function debitForExtraPhoto(
  db: D1Database,
  input: { tgId: number; photoId: string; tokens: number; now: number },
): Promise<ExtraPhotoBuyResult> {
  const existing = await db
    .prepare("SELECT id FROM extra_photo_unlocks WHERE tg_id = ?1 AND photo_id = ?2")
    .bind(input.tgId, input.photoId)
    .first<{ id: number }>();
  if (existing) {
    return { ok: true, unlockId: existing.id, balanceMmk: await getBalance(db, input.tgId), already: true };
  }

  const amountMmk = input.tokens * TOKEN_MMK;
  const debited = await db
    .prepare(
      `UPDATE users SET balance_mmk = balance_mmk - ?2
       WHERE tg_id = ?1 AND balance_mmk >= ?2
       RETURNING balance_mmk`,
    )
    .bind(input.tgId, amountMmk)
    .first<{ balance_mmk: number }>();
  if (!debited) {
    return { ok: false, reason: "insufficient_balance", balanceMmk: await getBalance(db, input.tgId) };
  }
  const balanceAfter = debited.balance_mmk;

  try {
    const results = await db.batch([
      db
        .prepare(
          `INSERT INTO extra_photo_unlocks (tg_id, photo_id, tokens, created_at)
           VALUES (?1, ?2, ?3, ?4)
           RETURNING id`,
        )
        .bind(input.tgId, input.photoId, input.tokens, input.now),
      db
        .prepare(
          `INSERT INTO wallet_entries (tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at)
           VALUES (?1, 'purchase', ?2, ?3, 'extra_photo_unlock',
                   (SELECT id FROM extra_photo_unlocks WHERE tg_id = ?1 AND photo_id = ?4), ?5)`,
        )
        .bind(input.tgId, -amountMmk, balanceAfter, input.photoId, input.now),
    ]);
    const created = (results[0]?.results as Array<{ id: number }> | undefined)?.[0];
    return { ok: true, unlockId: created!.id, balanceMmk: balanceAfter, already: false };
  } catch (err) {
    await compensateDebit(db, input.tgId, amountMmk, input.now);
    const raced = await db
      .prepare("SELECT id FROM extra_photo_unlocks WHERE tg_id = ?1 AND photo_id = ?2")
      .bind(input.tgId, input.photoId)
      .first<{ id: number }>();
    if (raced) {
      return { ok: true, unlockId: raced.id, balanceMmk: await getBalance(db, input.tgId), already: true };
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

export const STAR_RATE_MMK = 80; // owner rate: 50 stars = 4000 MMK
export const STARS_MIN = Math.ceil(TOPUP_MIN_MMK / STAR_RATE_MMK);
export const STARS_MAX = 10_000;
export const starsFor = (mmk: number) => Math.ceil(mmk / STAR_RATE_MMK);

export interface StarOrder {
  id: number; tg_id: number; bot_id: number | null; stars: number; amount_mmk: number;
  video_id: string | null; video_price: number | null; status: "created" | "paid";
  charge_id: string | null; created_at: number;
}

export const findStarOrder = (db: D1Database, id: number) =>
  db.prepare("SELECT * FROM star_orders WHERE id = ?1").bind(id).first<StarOrder>();

/**
 * D123 eligibility inside the settle batch, for the user row being updated:
 * bonus unclaimed and never topped up (hasToppedUp trio), excluding this
 * order itself. Evaluated per statement before the claim stamp lands, so
 * the bonus ledger row, the balance bump and the claim all agree; the batch
 * transaction serializes against a concurrent manual confirm.
 */
const STAR_BONUS_ELIGIBLE = `first_bonus_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM topups
                   WHERE tg_id = users.tg_id AND status = 'confirmed' AND decided_at <= ?6)
  AND NOT EXISTS (SELECT 1 FROM star_orders
                   WHERE tg_id = users.tg_id AND status = 'paid' AND id <> ?1
                     AND paid_at <= ?6)
  AND NOT EXISTS (SELECT 1 FROM wallet_entries
                   WHERE tg_id = users.tg_id AND kind = 'topup'
                     AND NOT (ref_type = 'star_order' AND ref_id = ?1))`;

/** Ledger, balance and status flip in one transaction; a redelivered update is a no-op. */
export async function settleStarOrder(
  db: D1Database,
  order: StarOrder,
  chargeId: string,
  now: number,
): Promise<{ firstBonusMmk: number }> {
  if (order.status === "paid") return { firstBonusMmk: 0 };
  if (!order.video_id && isMembershipPayment(order.amount_mmk)) {
    // D123: membership earns no bonus but consumes the claim (check-in gate
    // counts it as topped up), stamped only while the order is still open.
    await db.batch([
      db.prepare(
        `UPDATE users SET first_bonus_at = ?2 WHERE tg_id = ?3 AND ${STAR_BONUS_ELIGIBLE}
         AND EXISTS (SELECT 1 FROM star_orders WHERE id = ?1 AND status = 'created')`,
      ).bind(order.id, now, order.tg_id, 0, 0, order.created_at),
      extendMembership(db, order.tg_id, now, order.id),
      db.prepare(
        `UPDATE star_orders SET status = 'paid', charge_id = ?2, paid_at = ?3 WHERE id = ?1 AND status = 'created'`,
      ).bind(order.id, chargeId, now),
    ]);
    return { firstBonusMmk: 0 };
  }
  const credit = order.video_id ? order.amount_mmk : creditFor(order.amount_mmk);
  // Legacy direct video pay consumes the claim at 0 bonus (see decideTopup);
  // the batch claim stamp below still runs with bonus = 0.
  const bonus = order.video_id
    ? 0
    : firstBonusMmk(credit, await getFirstBonusPercent(db));
  await db.batch([
    db.prepare(
      `INSERT INTO wallet_entries (tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at)
       SELECT o.tg_id, 'topup', ?3, u.balance_mmk + ?3, 'star_order', o.id, ?2
       FROM star_orders o JOIN users u ON u.tg_id = o.tg_id WHERE o.id = ?1 AND o.status = 'created'`,
    ).bind(order.id, now, credit),
    // D123 bonus ledger row, only when eligible and the percent grants > 0.
    db.prepare(
      `INSERT INTO wallet_entries (tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at)
       SELECT o.tg_id, 'first_bonus', ?4, u.balance_mmk + ?3 + ?4, 'star_order', o.id, ?2
       FROM star_orders o JOIN users u ON u.tg_id = o.tg_id
       WHERE o.id = ?1 AND o.status = 'created' AND ?4 > 0
         AND u.first_bonus_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM topups
                          WHERE tg_id = u.tg_id AND status = 'confirmed'
                            AND decided_at <= ?5)
         AND NOT EXISTS (SELECT 1 FROM star_orders
                          WHERE tg_id = u.tg_id AND status = 'paid' AND id <> ?1
                            AND paid_at <= ?5)
         AND NOT EXISTS (SELECT 1 FROM wallet_entries
                          WHERE tg_id = u.tg_id AND kind = 'topup'
                            AND NOT (ref_type = 'star_order' AND ref_id = ?1))`,
    ).bind(order.id, now, credit, bonus, order.created_at),
    // Balance bump + claim stamp in one row update: the CASE re-checks
    // eligibility on the row itself, so the claim can only win once.
    db.prepare(
      `UPDATE users
          SET balance_mmk = balance_mmk + ?2 + CASE WHEN ${STAR_BONUS_ELIGIBLE} THEN ?4 ELSE 0 END,
              first_bonus_at = CASE WHEN ${STAR_BONUS_ELIGIBLE} THEN ?5 ELSE first_bonus_at END
        WHERE tg_id = ?3
          AND EXISTS (SELECT 1 FROM star_orders WHERE id = ?1 AND status = 'created')`,
    ).bind(order.id, credit, order.tg_id, bonus, now, order.created_at),
    db.prepare(
      `UPDATE star_orders SET status = 'paid', charge_id = ?2, paid_at = ?3 WHERE id = ?1 AND status = 'created'`,
    ).bind(order.id, chargeId, now),
  ]);
  const granted = await db
    .prepare(
      `SELECT amount_mmk FROM wallet_entries
        WHERE kind = 'first_bonus' AND ref_type = 'star_order' AND ref_id = ?1`,
    )
    .bind(order.id)
    .first<{ amount_mmk: number }>();
  // Direct video pay: if this cannot complete, the money stays as balance.
  if (order.video_id && order.video_price) {
    await debitForPurchase(db, {
      tgId: order.tg_id, videoId: order.video_id, price: order.video_price, botId: order.bot_id, now,
    });
  }
  return { firstBonusMmk: granted?.amount_mmk ?? 0 };
}
