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
  if (row) return { ok: true, row };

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
export async function findActiveEntitlement(
  db: D1Database,
  tgId: number,
  videoId: string,
): Promise<ActiveEntitlementRow | null> {
  return db
    .prepare(
      `SELECT id, tg_id, video_id, started_at, expires_at
         FROM entitlements
        WHERE tg_id = ?1 AND video_id = ?2 AND status = 'active'`,
    )
    .bind(tgId, videoId)
    .first<ActiveEntitlementRow>();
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
  active: number;
  videos: number;
}

export async function getStats(db: D1Database): Promise<Stats> {
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM users) AS users,
              (SELECT COUNT(*) FROM entitlements WHERE status = 'pending') AS pending,
              (SELECT COUNT(*) FROM entitlements WHERE status = 'active') AS active,
              (SELECT COUNT(*) FROM videos WHERE is_published = 1) AS videos`,
    )
    .first<Stats>();
  return row ?? { users: 0, pending: 0, active: 0, videos: 0 };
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
  active: number;
  pending: number;
}

export async function getUserSummary(db: D1Database, tgId: number): Promise<UserSummary | null> {
  return db
    .prepare(
      `SELECT u.tg_id, u.username, u.first_seen_at, u.age_confirmed_at, u.is_banned, u.last_bot_id,
              (SELECT COUNT(*) FROM entitlements e WHERE e.tg_id = u.tg_id AND e.status = 'active') AS active,
              (SELECT COUNT(*) FROM entitlements e WHERE e.tg_id = u.tg_id AND e.status = 'pending') AS pending
         FROM users u WHERE u.tg_id = ?1`,
    )
    .bind(tgId)
    .first<UserSummary>();
}
