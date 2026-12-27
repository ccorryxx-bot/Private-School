/**
 * D115/D116 Lounge day math + Daily Poll winner.
 * The poll runs on the Asia/Yangon calendar (UTC+6:30, no DST): a poll day
 * flips at Yangon midnight, and yesterday's winner is pinned into today's
 * On Show set for every viewer ("Tonight's Pick") — the paid consequence
 * that makes a Super Vote worth buying. Winner computation is lazy and
 * idempotent (INSERT OR IGNORE), run on login rotation and Lounge load,
 * so no cron has to exist for the promise to hold.
 */

/** Asia/Yangon calendar day (YYYY-MM-DD) for an epoch-second instant. */
export function loungeDay(now: number): string {
  return new Date((now + 6.5 * 3600) * 1000).toISOString().slice(0, 10);
}

/** The Yangon day before the current one. */
export function loungeYesterday(now: number): string {
  return loungeDay(now - 24 * 3600);
}

/**
 * Records yesterday's poll winner if it is not recorded yet. Totals are
 * free votes + bought Super Vote weight; ties go to the earlier option.
 * A day with no votes records nothing (no fake winner).
 */
export async function ensurePollWinner(db: D1Database, now: number): Promise<void> {
  const day = loungeYesterday(now);
  await db
    .prepare(
      `INSERT OR IGNORE INTO lounge_poll_winners (day, profile_id, total_votes, created_at)
       SELECT ?1, profile_id, total, ?2 FROM (
         SELECT o.profile_id AS profile_id, o.position AS position,
                (SELECT COUNT(*) FROM lounge_poll_votes v
                  WHERE v.day = o.day AND v.profile_id = o.profile_id)
                + COALESCE((SELECT SUM(b.votes) FROM lounge_poll_boosts b
                             WHERE b.day = o.day AND b.profile_id = o.profile_id), 0) AS total
           FROM lounge_poll_options o
          WHERE o.day = ?1
       )
       WHERE total > 0
       ORDER BY total DESC, position ASC
       LIMIT 1`,
    )
    .bind(day, now)
    .run();
}
