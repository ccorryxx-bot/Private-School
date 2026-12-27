import { roomPayStatement } from "./lineup";
export interface DecidedRow {
  id: number;
  tg_id: number;
  video_id: string;
  amount: number;
  txn_id: string;
  bot_id: number | null;
}

export type DecideResult =
  | { ok: true; row: DecidedRow }
  | { ok: false; reason: "not_found" | "not_pending" };

/**
 * pending -> active | rejected. One atomic UPDATE guarded by status = 'pending',
 * so a double tap or two admins acting at once cannot apply a decision twice.
 */
export async function decideEntitlement(
  db: D1Database,
  id: number,
  decision: "active" | "rejected",
  adminId: number,
  now: number,
): Promise<DecideResult> {
  const row = await db
    .prepare(
      `UPDATE entitlements
          SET status = ?1, confirmed_at = ?2, confirmed_by = ?3
        WHERE id = ?4 AND status = 'pending'
    RETURNING id, tg_id, video_id, amount, txn_id, bot_id`,
    )
    .bind(decision, now, adminId, id)
    .first<DecidedRow>();
  if (row) {
    // D126: legacy manual confirm is a successful unlock — attribute the pay.
    if (decision === "active") {
      try {
        await roomPayStatement(db, row.video_id, now).run();
      } catch { /* stats never block an unlock */ }
    }
    return { ok: true, row };
  }

  const existing = await db
    .prepare("SELECT status FROM entitlements WHERE id = ?1")
    .bind(id)
    .first<{ status: string }>();
  return { ok: false, reason: existing ? "not_pending" : "not_found" };
}

/** Paid access lasts 24 hours from the first full-stream token request (roadmap 6.3). */
export const WINDOW_SEC = 24 * 60 * 60;

export interface ActiveEntitlementRow {
  id: number;
  tg_id: number;
  video_id: string;
  started_at: number | null;
  expires_at: number | null;
}

/** The user's active entitlement for a video, if any. The partial unique index
 *  (one open entitlement per user per video) guarantees at most one row. */
/** The statement behind findActiveEntitlement, so a route can run it inside one batch (D46). */
export function activeEntitlementStatement(
  db: D1Database,
  tgId: number,
  videoId: string,
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT id, tg_id, video_id, started_at, expires_at
         FROM entitlements
        WHERE tg_id = ?1 AND video_id = ?2 AND status = 'active'`,
    )
    .bind(tgId, videoId);
}

export async function findActiveEntitlement(
  db: D1Database,
  tgId: number,
  videoId: string,
): Promise<ActiveEntitlementRow | null> {
  return activeEntitlementStatement(db, tgId, videoId).first<ActiveEntitlementRow>();
}

/**
 * Starts the 24h window exactly once: the UPDATE only lands while started_at
 * is still null, so concurrent first-play requests cannot move the window.
 * Returns the window timestamps when this call won the race, null when the
 * window was already running (re-read the row for the existing values).
 */
export async function startEntitlementWindow(
  db: D1Database,
  id: number,
  now: number,
): Promise<{ started_at: number; expires_at: number } | null> {
  return db
    .prepare(
      `UPDATE entitlements
          SET started_at = ?1, expires_at = ?2
        WHERE id = ?3 AND status = 'active' AND started_at IS NULL
      RETURNING started_at, expires_at`,
    )
    .bind(now, now + WINDOW_SEC, id)
    .first<{ started_at: number; expires_at: number }>();
}

/** active -> expired once the wall clock passes expires_at. Guarded by status,
 *  so calling it repeatedly (or after a window start) is a no-op. */
export async function expireEntitlement(db: D1Database, id: number): Promise<void> {
  await db
    .prepare(
      `UPDATE entitlements SET status = 'expired'
        WHERE id = ?1 AND status = 'active'`,
    )
    .bind(id)
    .run();
}

export interface PendingRow {
  id: number;
  tg_id: number;
  username: string | null;
  video_id: string;
  title: string;
  amount: number;
  currency: string;
  txn_id: string;
  created_at: number;
}

export async function listPending(db: D1Database, limit = 10): Promise<PendingRow[]> {
  const res = await db
    .prepare(
      `SELECT e.id, e.tg_id, u.username, e.video_id, v.title, e.amount, v.currency, e.txn_id, e.created_at
         FROM entitlements e
         JOIN users u ON u.tg_id = e.tg_id
         JOIN videos v ON v.id = e.video_id
        WHERE e.status = 'pending'
        ORDER BY e.created_at ASC
        LIMIT ?1`,
    )
    .bind(limit)
    .all<PendingRow>();
  return res.results;
}

export interface Stats {
  users: number;
  pending: number;
  pendingTopups: number;
  active: number;
  videos: number;
}

export async function getStats(db: D1Database): Promise<Stats> {
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM users) AS users,
              (SELECT COUNT(*) FROM entitlements WHERE status = 'pending') AS pending,
              (SELECT COUNT(*) FROM topups WHERE status = 'pending') AS pendingTopups,
              (SELECT COUNT(*) FROM entitlements WHERE status = 'active') AS active,
              (SELECT COUNT(*) FROM videos WHERE is_published = 1) AS videos`,
    )
    .first<Stats>();
  return row ?? { users: 0, pending: 0, pendingTopups: 0, active: 0, videos: 0 };
}

export async function setBanned(db: D1Database, tgId: number, banned: boolean): Promise<boolean> {
  const res = await db
    .prepare("UPDATE users SET is_banned = ?1 WHERE tg_id = ?2")
    .bind(banned ? 1 : 0, tgId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export interface UserSummary {
  tg_id: number;
  username: string | null;
  first_seen_at: number;
  age_confirmed_at: number | null;
  is_banned: number;
  last_bot_id: number | null;
  balance_mmk: number;
  active: number;
  pending: number;
}

export type EntitlementState = "locked" | "pending" | "active" | "expired" | "rejected";

export interface UserVideoState {
  state: EntitlementState;
  entitlementId: number | null;
  createdAt: number | null;
  confirmedAt: number | null;
  startedAt: number | null;
  expiresAt: number | null;
}

const TXN_ID_RE = /^[A-Z0-9_-]{4,64}$/;

/** Txn ids are matched against the wallet record, so normalize before the unique check (roadmap 6.4). */
export function normalizeTxnId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toUpperCase();
  return TXN_ID_RE.test(normalized) ? normalized : null;
}

/** Boring D1 rate limit for /api/pay: at most one entitlement creation per user per minute (roadmap 6.4). */
export async function payRateLimited(db: D1Database, tgId: number, now: number): Promise<boolean> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM entitlements WHERE tg_id = ?1 AND created_at > ?2")
    .bind(tgId, now - 60)
    .first<{ n: number }>();
  return (row?.n ?? 0) > 0;
}

export type CreatePendingResult =
  | { ok: true; id: number }
  | { ok: false; reason: "duplicate_txn" | "already_open" | "rate_limited" };

interface OpenRow {
  id: number;
  status: string;
  expires_at: number | null;
}

/**
 * Creates a pending entitlement for a submitted txn id. Amount is always the
 * server-side video price. Pre-checks give friendly 409s; the UNIQUE txn id and
 * the one-open partial index remain the real guards against races/replays.
 */
export async function createPendingEntitlement(
  db: D1Database,
  input: { tgId: number; videoId: string; txnId: string; amount: number; botId: number | null; now: number },
): Promise<CreatePendingResult> {
  const dup = await db
    .prepare("SELECT id FROM entitlements WHERE txn_id = ?1")
    .bind(input.txnId)
    .first<{ id: number }>();
  if (dup) return { ok: false, reason: "duplicate_txn" };

  const open = await db
    .prepare(
      `SELECT id, status, expires_at FROM entitlements
        WHERE tg_id = ?1 AND video_id = ?2 AND status IN ('pending', 'active')`,
    )
    .bind(input.tgId, input.videoId)
    .first<OpenRow>();
  if (open) {
    if (open.status === "active" && open.expires_at !== null && input.now >= open.expires_at) {
      await expireEntitlement(db, open.id);
    } else {
      return { ok: false, reason: "already_open" };
    }
  }

  if (await payRateLimited(db, input.tgId, input.now)) {
    return { ok: false, reason: "rate_limited" };
  }

  try {
    const row = await db
      .prepare(
        `INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, bot_id, created_at)
         VALUES (?1, ?2, 'pending', ?3, ?4, ?5, ?6)
         RETURNING id`,
      )
      .bind(input.tgId, input.videoId, input.txnId, input.amount, input.botId, input.now)
      .first<{ id: number }>();
    if (!row) return { ok: false, reason: "already_open" };
    return { ok: true, id: row.id };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (/unique|constraint/i.test(msg)) {
      const raced = await db
        .prepare("SELECT id FROM entitlements WHERE txn_id = ?1")
        .bind(input.txnId)
        .first<{ id: number }>();
      return { ok: false, reason: raced ? "duplicate_txn" : "already_open" };
    }
    throw err;
  }
}

/** One pending row in the shape notifyAdminsPending expects, or null. */
export async function findPendingRow(db: D1Database, id: number): Promise<PendingRow | null> {
  return db
    .prepare(
      `SELECT e.id, e.tg_id, u.username, e.video_id, v.title, e.amount, v.currency, e.txn_id, e.created_at
         FROM entitlements e
         JOIN users u ON u.tg_id = e.tg_id
         JOIN videos v ON v.id = e.video_id
        WHERE e.id = ?1 AND e.status = 'pending'`,
    )
    .bind(id)
    .first<PendingRow>();
}

interface StateRow {
  id: number;
  status: string;
  created_at: number;
  confirmed_at: number | null;
  started_at: number | null;
  expires_at: number | null;
}

function toUserVideoState(row: StateRow, stateFlow: EntitlementState): UserVideoState {
  return {
    state: stateFlow,
    entitlementId: row.id,
    createdAt: row.created_at,
    confirmedAt: row.confirmed_at,
    startedAt: row.started_at,
    expiresAt: row.expires_at,
  };
}

/**
 * Single source of truth for a user's payment state on one video (catalog,
 * /state, pay re-check). An overdue active entitlement is lazily expired here,
 * matching the play path, so every surface agrees on the 24h window.
 */
/** The two reads behind deriveUserVideoState: [open, closed]. One batch = one round trip (D46). */
export function userVideoStateStatements(
  db: D1Database,
  tgId: number,
  videoId: string,
): [D1PreparedStatement, D1PreparedStatement] {
  return [
    db
      .prepare(
        `SELECT id, status, created_at, confirmed_at, started_at, expires_at
           FROM entitlements
          WHERE tg_id = ?1 AND video_id = ?2 AND status IN ('pending', 'active')`,
      )
      .bind(tgId, videoId),
    db
      .prepare(
        `SELECT id, status, created_at, confirmed_at, started_at, expires_at
           FROM entitlements
          WHERE tg_id = ?1 AND video_id = ?2 AND status IN ('expired', 'rejected')
          ORDER BY id DESC LIMIT 1`,
      )
      .bind(tgId, videoId),
  ];
}

export async function deriveUserVideoState(
  db: D1Database,
  tgId: number,
  videoId: string,
  now: number,
): Promise<UserVideoState> {
  const [open, closed] = await db.batch<StateRow>(userVideoStateStatements(db, tgId, videoId));
  return resolveUserVideoState(db, open?.results?.[0] ?? null, closed?.results?.[0] ?? null, now);
}

/** Picks the state from the open and closed rows; an active row past its window is expired (a write). */
export async function resolveUserVideoState(
  db: D1Database,
  open: StateRow | null,
  closed: StateRow | null,
  now: number,
): Promise<UserVideoState> {
  if (open) {
    if (open.status === "active" && open.expires_at !== null && now >= open.expires_at) {
      await expireEntitlement(db, open.id);
      return toUserVideoState(open, "expired");
    }
    return toUserVideoState(open, open.status as EntitlementState);
  }

  if (closed) return toUserVideoState(closed, closed.status as EntitlementState);

  return { state: "locked", entitlementId: null, createdAt: null, confirmedAt: null, startedAt: null, expiresAt: null };
}

/**
 * Catalog variant of deriveUserVideoState for every video the user has touched.
 * Open rows win; otherwise the latest closed row per video is the state.
 * Fine at pre-launch volume (tens of videos); revisit if the catalog grows large.
 */
type StateRowWithVideo = StateRow & { video_id: string };

/** The two reads behind listUserEntitlementStates: [closed, open]. One batch = one round trip (D46). */
export function entitlementStateStatements(
  db: D1Database,
  tgId: number,
): [D1PreparedStatement, D1PreparedStatement] {
  return [
    db
      .prepare(
        `SELECT id, video_id, status, created_at, confirmed_at, started_at, expires_at
           FROM entitlements
          WHERE tg_id = ?1 AND status IN ('expired', 'rejected')
          ORDER BY id DESC`,
      )
      .bind(tgId),
    db
      .prepare(
        `SELECT id, video_id, status, created_at, confirmed_at, started_at, expires_at
           FROM entitlements
          WHERE tg_id = ?1 AND status IN ('pending', 'active')`,
      )
      .bind(tgId),
  ];
}

export async function listUserEntitlementStates(
  db: D1Database,
  tgId: number,
  now: number,
): Promise<Map<string, UserVideoState>> {
  const [closed, open] = await db.batch<StateRowWithVideo>(entitlementStateStatements(db, tgId));
  return buildEntitlementStates(db, closed?.results ?? [], open?.results ?? [], now);
}

/** Turns the two result sets into per-video states; an active row past its window is expired (a write). */
export async function buildEntitlementStates(
  db: D1Database,
  closedRows: StateRowWithVideo[],
  openRows: StateRowWithVideo[],
  now: number,
): Promise<Map<string, UserVideoState>> {
  const states = new Map<string, UserVideoState>();
  for (const row of closedRows) {
    if (!states.has(row.video_id)) states.set(row.video_id, toUserVideoState(row, row.status as EntitlementState));
  }
  for (const row of openRows) {
    if (row.status === "active" && row.expires_at !== null && now >= row.expires_at) {
      await expireEntitlement(db, row.id);
      states.set(row.video_id, toUserVideoState(row, "expired"));
    } else {
      states.set(row.video_id, toUserVideoState(row, row.status as EntitlementState));
    }
  }
  return states;
}

/** Resume position write. Play reads this back as resumePositionSec. */
export async function saveProgress(
  db: D1Database,
  tgId: number,
  videoId: string,
  positionSec: number,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO progress (tg_id, video_id, position_sec, updated_at)
       VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (tg_id, video_id) DO UPDATE SET
         position_sec = excluded.position_sec,
         updated_at = excluded.updated_at`,
    )
    .bind(tgId, videoId, positionSec, now)
    .run();
}

export async function getUserSummary(db: D1Database, tgId: number): Promise<UserSummary | null> {
  return db
    .prepare(
      `SELECT u.tg_id, u.username, u.first_seen_at, u.age_confirmed_at, u.is_banned, u.last_bot_id, u.balance_mmk,
              (SELECT COUNT(*) FROM entitlements e WHERE e.tg_id = u.tg_id AND e.status = 'active') AS active,
              (SELECT COUNT(*) FROM entitlements e WHERE e.tg_id = u.tg_id AND e.status = 'pending') AS pending
         FROM users u WHERE u.tg_id = ?1`,
    )
    .bind(tgId)
    .first<UserSummary>();
}
