/**
 * D122 Top Tipper Leaderboard (owner placement A+B): real tips only,
 * Asia/Yangon calendar week (Monday 00:00 to Sunday end). Two scopes from
 * the same aggregation: per-profile Top Fans (room panel, top 3) and the
 * global Lounge board (top 5 + the viewer's own rank). Names are masked
 * server-side before they leave the Worker; tg ids and full names never
 * reach the client. An empty week yields empty boards and the UI hides
 * both surfaces — no fake rows.
 */

const YANGON_OFFSET_SEC = 6.5 * 3600;
const DAY_SEC = 24 * 3600;
const WEEK_SEC = 7 * DAY_SEC;

export const TOP_FANS_LIMIT = 3;
export const LEADERBOARD_LIMIT = 5;

/** Epoch second of Monday 00:00 Asia/Yangon of the week containing `now`. */
export function yangonWeekStart(now: number): number {
  const localDay = Math.floor((now + YANGON_OFFSET_SEC) / DAY_SEC);
  // Epoch day 0 (1970-01-01) was a Thursday; Monday = 0 .. Sunday = 6.
  const dow = (((localDay + 3) % 7) + 7) % 7;
  return (localDay - dow) * DAY_SEC - YANGON_OFFSET_SEC;
}

/**
 * First 3 code points + "***" (e.g. "Aung***"). Code points, not UTF-16
 * units, so emoji/Myanmar names never split a surrogate pair. Short names
 * keep what they have ("Ko***"); empty falls back to "Guest***".
 */
export function maskTipperName(raw: string | null | undefined): string {
  const name = (raw ?? "").trim();
  if (!name) return "Guest***";
  return `${[...name].slice(0, 3).join("")}***`;
}

export interface TipperRow {
  tg_id: number;
  total: number;
  first_tip: number;
  first_name: string | null;
  username: string | null;
}

export interface LeaderboardEntry {
  rank: number;
  name: string;
  tokens: number;
  isMe: boolean;
}

export interface LeaderboardDto {
  top: LeaderboardEntry[];
  me: { rank: number; tokens: number; toNext: number | null } | null;
}

function entry(row: TipperRow, rank: number, viewerId: number): LeaderboardEntry {
  const isMe = row.tg_id === viewerId;
  return {
    rank,
    // The viewer's own row is labelled, never named.
    name: isMe ? "You" : maskTipperName(row.first_name?.trim() || row.username),
    tokens: row.total,
    isMe,
  };
}

/**
 * Builds the board from rows already ordered total DESC, first_tip ASC
 * (ties go to whoever tipped first this week). `me.toNext` is the tokens
 * to reach the total of the rank above (the mockup's arithmetic); a tie
 * lost on first-tip order needs 1 tk to pass. Null when #1 or no tips.
 */
export function leaderboardDto(rows: TipperRow[], viewerId: number): LeaderboardDto {
  const top = rows.slice(0, LEADERBOARD_LIMIT).map((row, i) => entry(row, i + 1, viewerId));
  const myIndex = rows.findIndex((row) => row.tg_id === viewerId);
  if (myIndex < 0) return { top, me: null };
  const mine = rows[myIndex] as TipperRow;
  const above = myIndex > 0 ? (rows[myIndex - 1] as TipperRow) : null;
  return {
    top,
    me: {
      rank: myIndex + 1,
      tokens: mine.total,
      toNext: above === null ? null : Math.max(1, above.total - mine.total),
    },
  };
}

/** Per-profile Top Fans (top 3) from ordered rows. */
export function topFansDto(rows: TipperRow[], viewerId: number): LeaderboardEntry[] {
  return rows.slice(0, TOP_FANS_LIMIT).map((row, i) => entry(row, i + 1, viewerId));
}

const AGGREGATE = `
  SELECT t.tg_id AS tg_id, SUM(t.tokens) AS total, MIN(t.created_at) AS first_tip,
         u.first_name AS first_name, u.username AS username
    FROM tips t
    JOIN users u ON u.tg_id = t.tg_id
   WHERE t.created_at >= ?1 AND t.created_at < ?2`;

/**
 * Global board statement for the Lounge batch. No LIMIT: the viewer's rank
 * can sit anywhere, and weekly tipper counts are small. Revisit with a
 * rank-count query if weekly tippers ever reach thousands.
 */
export function leaderboardStatement(db: D1Database, now: number): D1PreparedStatement {
  const start = yangonWeekStart(now);
  return db
    .prepare(`${AGGREGATE} GROUP BY t.tg_id ORDER BY total DESC, first_tip ASC, t.tg_id ASC`)
    .bind(start, start + WEEK_SEC);
}

/**
 * Top Fans for the profile owning a video, resolved in SQL so it can ride
 * the comments batch (the profile id is not known client-side round-trip
 * free). A video without a profile yields no rows.
 */
export function topFansStatement(db: D1Database, videoId: string, now: number): D1PreparedStatement {
  const start = yangonWeekStart(now);
  return db
    .prepare(
      `${AGGREGATE}
         AND t.profile_id = (SELECT profile_id FROM videos WHERE id = ?3)
       GROUP BY t.tg_id
       ORDER BY total DESC, first_tip ASC, t.tg_id ASC
       LIMIT ${TOP_FANS_LIMIT}`,
    )
    .bind(start, start + WEEK_SEC, videoId);
}
