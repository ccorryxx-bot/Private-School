/**
 * D126 Daily Lineup: one global On Show set per Asia/Yangon day, same for
 * every user (replaces the D62 per-user login rotation — a broadcast can
 * only announce a lineup everyone shares).
 *
 * Generation is lazy + deterministic: the view is computed from batched
 * reads (today/yesterday lineup, yesterday stats, 60d history) and
 * persisted INSERT OR IGNORE, so concurrent first loads of a day converge
 * on identical rows and no cron has to exist for the lineup to be right.
 *
 * Daily rule: carry yesterday's lineup, drop the weakest 1 (X<=4) or 2
 * rooms by score (pay*10 + view*3 + tap), force-rest any room shown 3
 * consecutive days, and fill from the longest-rested rooms (never-shown
 * first). Yesterday's poll winner is pinned first and exempt from rest.
 */

import { isAdmin } from "../config";
import { loungeDay, loungeYesterday } from "./lounge";

export interface LineupRow {
  profile_id: string;
  position: number;
  is_new: number;
  source: string;
}

export interface RoomStatRow {
  profile_id: string;
  taps: number;
  views: number;
  pays: number;
}

export function roomScore(s: { taps: number; views: number; pays: number } | undefined): number {
  return s ? s.pays * 10 + s.views * 3 + s.taps : 0;
}

/** Deterministic per-day shuffle seed (FNV-1a over the day string). */
function seededOrder(ids: string[], day: string): string[] {
  let h = 0x811c9dc5;
  for (let i = 0; i < day.length; i++) h = Math.imul(h ^ day.charCodeAt(i), 0x01000193) >>> 0;
  const rnd = () => {
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
    return ((h ^ (h >>> 12)) >>> 0) / 4294967296;
  };
  const a = [...ids].sort();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

export interface ComputedLineup {
  ids: string[];
  newIds: string[];
  /** Rows to persist (empty when today's stored lineup was used as-is). */
  persist: { profileId: string; position: number; isNew: boolean }[];
}

export function computeLineup(input: {
  day: string;
  pool: string[];
  count: number;
  today: LineupRow[];
  yesterday: LineupRow[];
  yesterdayStats: RoomStatRow[];
  history: { day: string; profile_id: string }[];
  pinnedId: string | null;
}): ComputedLineup {
  const pool = [...new Set(input.pool)].sort();
  const n = Math.min(input.count, pool.length);
  if (n <= 0) return { ids: [], newIds: [], persist: [] };
  const pinned = input.pinnedId && pool.includes(input.pinnedId) ? input.pinnedId : null;
  const yesterdayIds = input.yesterday
    .filter((r) => pool.includes(r.profile_id))
    .sort((a, b) => a.position - b.position)
    .map((r) => r.profile_id);

  // Longest-rested ordering for newcomers: never shown first, then oldest
  // last-shown day; deterministic tie-breaks.
  const lastShown = new Map<string, string>();
  const shownDays = new Map<string, Set<string>>();
  for (const r of input.history) {
    if (!lastShown.has(r.profile_id) || r.day > lastShown.get(r.profile_id)!) {
      lastShown.set(r.profile_id, r.day);
    }
    if (!shownDays.has(r.profile_id)) shownDays.set(r.profile_id, new Set());
    shownDays.get(r.profile_id)!.add(r.day);
  }
  const newcomerOrder = (exclude: Set<string>) =>
    pool
      .filter((id) => !exclude.has(id))
      .sort((a, b) => {
        const la = lastShown.get(a);
        const lb = lastShown.get(b);
        if (!la && lb) return -1;
        if (la && !lb) return 1;
        if (la && lb && la !== lb) return la < lb ? -1 : 1;
        return a < b ? -1 : 1;
      });

  const finish = (ids: string[], persistAll: boolean, storedNew: Set<string>): ComputedLineup => {
    const ordered = pinned ? [pinned, ...ids.filter((id) => id !== pinned)] : ids;
    const newIds = ordered.filter((id) => storedNew.has(id));
    return {
      ids: ordered,
      newIds,
      persist: persistAll
        ? ordered.map((profileId, position) => ({
            profileId,
            position,
            isNew: storedNew.has(profileId),
          }))
        : [],
    };
  };

  // Today's lineup already stored (generated or admin-overridden): use it,
  // topping up only if rooms left the pool or X grew mid-day.
  const todayValid = input.today
    .filter((r) => pool.includes(r.profile_id))
    .sort((a, b) => a.position - b.position);
  if (todayValid.length > 0) {
    const ids = todayValid.map((r) => r.profile_id).slice(0, n);
    const storedNew = new Set(todayValid.filter((r) => r.is_new === 1).map((r) => r.profile_id));
    let persist: ComputedLineup["persist"] = [];
    if (pinned && !ids.includes(pinned)) {
      // Poll promise: pin takes the last slot.
      ids.splice(Math.max(0, n - 1), ids.length >= n ? 1 : 0, pinned);
      storedNew.add(pinned);
      persist = ids.map((profileId, position) => ({
        profileId,
        position,
        isNew: storedNew.has(profileId),
      }));
    } else if (ids.length < n) {
      const fill = newcomerOrder(new Set(ids)).slice(0, n - ids.length);
      for (const id of fill) {
        ids.push(id);
        if (!yesterdayIds.includes(id)) storedNew.add(id);
      }
      persist = fill.map((profileId) => ({
        profileId,
        position: ids.indexOf(profileId),
        isNew: storedNew.has(profileId),
      }));
    }
    const out = finish(ids.slice(0, n), false, storedNew);
    out.persist = persist;
    return out;
  }

  // First ever lineup: seeded pick, nobody is "new".
  if (yesterdayIds.length === 0) {
    const picked = seededOrder(pool, input.day).slice(0, n);
    if (pinned && !picked.includes(pinned)) picked[picked.length - 1] = pinned;
    return finish(picked, true, new Set());
  }

  // Consecutive days ending yesterday, from history (60d window is plenty:
  // the forced-rest rule only cares about >= 3).
  const yesterday = loungeYesterday(Date.parse(`${input.day}T00:00:00Z`) / 1000 + 6.5 * 3600);
  const consecutive = (id: string): number => {
    const days = shownDays.get(id);
    if (!days) return 0;
    let streak = 0;
    let cursor = yesterday;
    while (days.has(cursor)) {
      streak++;
      cursor = loungeYesterday(Date.parse(`${cursor}T00:00:00Z`) / 1000 + 6.5 * 3600);
    }
    return streak;
  };

  const stats = new Map(input.yesterdayStats.map((s) => [s.profile_id, s]));
  const carry = yesterdayIds.slice(0, Math.max(n, yesterdayIds.length));
  const swaps = pool.length <= n ? 0 : n <= 4 ? 1 : 2;

  const forcedOut = new Set(
    pool.length <= n
      ? []
      : carry.filter((id) => id !== pinned && consecutive(id) >= 3),
  );
  // Weakest first: score asc, then longer streak, then id.
  const weakestFirst = [...carry]
    .filter((id) => id !== pinned)
    .sort((a, b) => {
      const d = roomScore(stats.get(a)) - roomScore(stats.get(b));
      if (d !== 0) return d;
      const c = consecutive(b) - consecutive(a);
      if (c !== 0) return c;
      return a < b ? -1 : 1;
    });
  const out = new Set(forcedOut);
  for (const id of weakestFirst) {
    if (out.size >= Math.max(swaps, forcedOut.size)) break;
    out.add(id);
  }
  // Never empty the stage: keep at least one carry room when X >= 1 and
  // there is no newcomer supply problem (pool > n guarantees supply).
  let survivors = carry.filter((id) => !out.has(id));
  if (pinned && !survivors.includes(pinned)) survivors = [pinned, ...survivors];
  survivors = survivors.slice(0, n);
  const fill = newcomerOrder(new Set([...survivors, ...out])).slice(0, n - survivors.length);
  // If rested supply ran out (tiny pool), refill from dropped rooms weakest-last.
  const ids = [...survivors, ...fill];
  if (ids.length < n) {
    for (const id of [...weakestFirst].reverse()) {
      if (ids.length >= n) break;
      if (!ids.includes(id)) ids.push(id);
    }
  }
  const storedNew = new Set(ids.filter((id) => !yesterdayIds.includes(id)));
  return finish(ids.slice(0, n), true, storedNew);
}

/** Statements behind the lineup view; run inside a route's existing batch. */
export function lineupStatements(db: D1Database, now: number): D1PreparedStatement[] {
  const day = loungeDay(now);
  const yesterday = loungeYesterday(now);
  const historyFrom = loungeDay(now - 60 * 24 * 3600);
  return [
    db.prepare(
      "SELECT profile_id, position, is_new, source FROM daily_lineup WHERE day = ?1 ORDER BY position",
    ).bind(day),
    db.prepare(
      "SELECT profile_id, position, is_new, source FROM daily_lineup WHERE day = ?1 ORDER BY position",
    ).bind(yesterday),
    db.prepare("SELECT profile_id, taps, views, pays FROM room_stats WHERE day = ?1").bind(yesterday),
    db.prepare(
      "SELECT day, profile_id FROM daily_lineup WHERE day >= ?1 AND day < ?2",
    ).bind(historyFrom, day),
  ];
}
export const LINEUP_STATEMENT_COUNT = 4;

/** Claim-safe persistence of generated rows (admin rows already exist). */
export async function persistLineup(
  db: D1Database,
  day: string,
  rows: ComputedLineup["persist"],
  now: number,
): Promise<void> {
  if (rows.length === 0) return;
  await db.batch(
    rows.map((r) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO daily_lineup (day, profile_id, position, is_new, source, created_at)
           VALUES (?1, ?2, ?3, ?4, 'auto', ?5)`,
        )
        .bind(day, r.profileId, r.position, r.isNew ? 1 : 0, now),
    ),
  );
}

/**
 * Records one deduped tap/view. Returns true when it counted (first time
 * today for this user+room+kind). Admins never count.
 */
export async function recordRoomStat(
  db: D1Database,
  tgId: number,
  profileId: string,
  kind: "tap" | "view",
  now: number,
): Promise<boolean> {
  if (isAdmin(tgId)) return false;
  const day = loungeDay(now);
  const claimed = await db
    .prepare(
      `INSERT OR IGNORE INTO room_stat_events (day, tg_id, profile_id, kind, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5)`,
    )
    .bind(day, tgId, profileId, kind, now)
    .run();
  if ((claimed.meta?.changes ?? 0) !== 1) return false;
  const col = kind === "tap" ? "taps" : "views";
  await db
    .prepare(
      `INSERT INTO room_stats (day, profile_id, ${col}) VALUES (?1, ?2, 1)
       ON CONFLICT (day, profile_id) DO UPDATE SET ${col} = ${col} + 1`,
    )
    .bind(day, profileId)
    .run();
  return true;
}

/** Server-side pay attribution (successful unlock). Best effort by caller. */
export async function recordRoomPay(
  db: D1Database,
  profileId: string | null | undefined,
  now: number,
): Promise<void> {
  if (!profileId) return;
  await db
    .prepare(
      `INSERT INTO room_stats (day, profile_id, pays) VALUES (?1, ?2, 1)
       ON CONFLICT (day, profile_id) DO UPDATE SET pays = pays + 1`,
    )
    .bind(loungeDay(now), profileId)
    .run();
}

/** Pay statement for inclusion in an existing batch (profile via video). */
export function roomPayStatement(db: D1Database, videoId: string, now: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO room_stats (day, profile_id, pays)
       SELECT ?1, v.profile_id, 1 FROM videos v
        WHERE v.id = ?2 AND v.kind = 'room' AND v.profile_id IS NOT NULL
       ON CONFLICT (day, profile_id) DO UPDATE SET pays = pays + 1`,
    )
    .bind(loungeDay(now), videoId);
}
