/** One live playback session per user per video (roadmap §6.4/§7 heartbeat item, Phase 6). */

/** Client heartbeat cadence while the player is mounted. */
export const HEARTBEAT_INTERVAL_SEC = 20;

/** A session is live until this long after its last heartbeat (3 missed beats). */
export const SESSION_STALE_SEC = 60;

/** Bookkeeping horizon stored in expires_at; staleness is judged by last_seen_at. */
export const SESSION_EXPIRES_SEC = SESSION_STALE_SEC;

/** Opaque client session ids: bounded, URL/body-safe. Server never generates these. */
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function isValidSessionId(v: unknown): v is string {
  return typeof v === "string" && SESSION_ID_RE.test(v);
}

export type ClaimResult = { ok: true } | { ok: false; reason: "in_use" };

interface SessionRow {
  session_id: string;
  tg_id: number;
  video_id: string;
  last_seen_at: number;
}

/**
 * Claims (or refreshes) the caller's playback session for a video.
 * - Same session id refreshing (the ~150s token-refresh /play) touches the row.
 * - A different live session for the same user+video denies the claim.
 * - Stale rows for this user+video are swept on the way in.
 * - A session id owned by another user/video can never be stolen or refreshed cross-owner.
 */
export async function claimStreamSession(
  db: D1Database,
  input: { sessionId: string; tgId: number; videoId: string; now: number },
): Promise<ClaimResult> {
  const { sessionId, tgId, videoId, now } = input;
  const existing = await db
    .prepare("SELECT session_id, tg_id, video_id, last_seen_at FROM stream_sessions WHERE session_id = ?1")
    .bind(sessionId)
    .first<SessionRow>();
  if (existing) {
    if (existing.tg_id !== tgId || existing.video_id !== videoId) {
      return { ok: false, reason: "in_use" };
    }
    await db
      .prepare(
        "UPDATE stream_sessions SET last_seen_at = ?1, expires_at = ?2 WHERE session_id = ?3",
      )
      .bind(now, now + SESSION_EXPIRES_SEC, sessionId)
      .run();
    return { ok: true };
  }

  await purgeStaleStreamSessions(db, tgId, videoId, now);

  const live = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM stream_sessions
        WHERE tg_id = ?1 AND video_id = ?2 AND session_id != ?3 AND last_seen_at > ?4`,
    )
    .bind(tgId, videoId, sessionId, now - SESSION_STALE_SEC)
    .first<{ n: number }>();
  if ((live?.n ?? 0) >= 1) return { ok: false, reason: "in_use" };

  try {
    await db
      .prepare(
        `INSERT INTO stream_sessions (session_id, tg_id, video_id, created_at, last_seen_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?4, ?5)`,
      )
      .bind(sessionId, tgId, videoId, now, now + SESSION_EXPIRES_SEC)
      .run();
  } catch (err) {
    // A racing claim won the primary key between the read and the insert.
    const msg = err instanceof Error ? err.message : "";
    if (/unique|constraint/i.test(msg)) return { ok: false, reason: "in_use" };
    throw err;
  }
  return { ok: true };
}

export type HeartbeatResult = { ok: true } | { ok: false; reason: "session_expired" };

/**
 * Heartbeat touches a live, owned session only. It never creates one:
 * an unknown, released, stale-swept, or cross-owner id must re-claim via /play.
 */
export async function heartbeatStreamSession(
  db: D1Database,
  input: { sessionId: string; tgId: number; videoId: string; now: number },
): Promise<HeartbeatResult> {
  const { sessionId, tgId, videoId, now } = input;
  const row = await db
    .prepare("SELECT session_id, tg_id, video_id, last_seen_at FROM stream_sessions WHERE session_id = ?1")
    .bind(sessionId)
    .first<SessionRow>();
  if (!row || row.tg_id !== tgId || row.video_id !== videoId) {
    return { ok: false, reason: "session_expired" };
  }
  if (row.last_seen_at <= now - SESSION_STALE_SEC) {
    await db.prepare("DELETE FROM stream_sessions WHERE session_id = ?1").bind(sessionId).run();
    return { ok: false, reason: "session_expired" };
  }
  await db
    .prepare("UPDATE stream_sessions SET last_seen_at = ?1, expires_at = ?2 WHERE session_id = ?3")
    .bind(now, now + SESSION_EXPIRES_SEC, sessionId)
    .run();
  return { ok: true };
}

/** Releases only the caller's own session row. Idempotent: absent rows are fine. */
export async function releaseStreamSession(
  db: D1Database,
  input: { sessionId: string; tgId: number; videoId: string },
): Promise<void> {
  await db
    .prepare("DELETE FROM stream_sessions WHERE session_id = ?1 AND tg_id = ?2 AND video_id = ?3")
    .bind(input.sessionId, input.tgId, input.videoId)
    .run();
}

/** Deletes stale rows for one user+video. Other users' rows are swept by their own claims. */
export async function purgeStaleStreamSessions(
  db: D1Database,
  tgId: number,
  videoId: string,
  now: number,
): Promise<void> {
  await db
    .prepare(
      "DELETE FROM stream_sessions WHERE tg_id = ?1 AND video_id = ?2 AND last_seen_at <= ?3",
    )
    .bind(tgId, videoId, now - SESSION_STALE_SEC)
    .run();
}
