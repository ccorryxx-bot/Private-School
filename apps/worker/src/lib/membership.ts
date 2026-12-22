/** D77: $25 at 4,600 MMK, 30 days, no auto-renew. Keep in step with miniapp lib/tokens.ts. */
export const MEMBERSHIP_MMK = 115_000;
export const MEMBERSHIP_SEC = 30 * 24 * 60 * 60;

/** A Stars payment rounds up, so up to 79 MMK above the price still matches. */
export const isMembershipPayment = (mmk: number) => mmk >= MEMBERSHIP_MMK && mmk < MEMBERSHIP_MMK + 80;

/** Renewing early adds to the time left. `guard` ties it to a still-open order so it applies once. */
export function extendMembership(db: D1Database, tgId: number, now: number, starOrderId?: number): D1PreparedStatement {
  const sql = "UPDATE users SET member_until = MAX(member_until, ?2) + ?3 WHERE tg_id = ?1";
  return starOrderId === undefined
    ? db.prepare(sql).bind(tgId, now, MEMBERSHIP_SEC)
    : db
        .prepare(`${sql} AND EXISTS (SELECT 1 FROM star_orders WHERE id = ?4 AND status = 'created')`)
        .bind(tgId, now, MEMBERSHIP_SEC, starOrderId);
}
