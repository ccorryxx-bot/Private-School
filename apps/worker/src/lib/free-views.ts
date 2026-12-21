/**
 * Free videos (D72): no payment and no preview gate, but once a viewer has watched one to
 * the end it closes for them for FREE_LOCK_SEC, counted from that completion.
 */
export const FREE_LOCK_SEC = 24 * 60 * 60;
/** Watched this share of the duration = watched to the end. */
export const FREE_DONE_RATIO = 0.9;

export function freeLockStatement(db: D1Database, tgId: number, videoId: string): D1PreparedStatement {
  return db
    .prepare("SELECT locked_until FROM free_views WHERE tg_id = ?1 AND video_id = ?2")
    .bind(tgId, videoId);
}

/** Starts a lock. A running lock is never extended, so repeated progress saves are harmless. */
export async function lockFreeView(db: D1Database, tgId: number, videoId: string, now: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO free_views (tg_id, video_id, completed_at, locked_until) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (tg_id, video_id) DO UPDATE
          SET completed_at = excluded.completed_at, locked_until = excluded.locked_until
        WHERE free_views.locked_until <= ?3`,
    )
    .bind(tgId, videoId, now, now + FREE_LOCK_SEC)
    .run();
}
