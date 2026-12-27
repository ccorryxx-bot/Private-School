/**
 * "On Show" rooms, decided by the server (D62).
 *
 * Every user has a set of rooms (profiles) that are On Show for them. A login starts a new
 * visit and rotates that set: each room gets one turn per cycle and, when there are enough
 * rooms, two back-to-back visits never share a room. Rooms that are not On Show are closed
 * for videos the user has not bought (play / pay / star order answer 403 show_over).
 *
 * Reads are plain statements so a route can run them inside the batch it already makes (D46);
 * the pure functions below turn those rows into a view and are unit-tested.
 */

import { isAdmin } from "../config";
import { ensurePollWinner, loungeYesterday } from "./lounge";

export const ON_SHOW_DEFAULT_COUNT = 2;
export const ON_SHOW_MAX_COUNT = 50;

export interface OnShowSettings {
  enabled: boolean;
  count: number;
}

export interface OnShowStored {
  /** Rooms On Show for this user right now. */
  current: string[];
  /** Rooms already shown in the current cycle. */
  seen: string[];
  /** Rooms shown on the previous visit. */
  last: string[];
}

export interface OnShowView {
  enabled: boolean;
  count: number;
  /** Rooms that exist: profiles with at least one published video. */
  pool: string[];
  /** Rooms On Show for this user. Empty when disabled. */
  ids: string[];
  /** D116: yesterday's Daily Poll winner, pinned first for every viewer. */
  pinnedId: string | null;
  /** True when `stored` differs from what the database holds and should be saved. */
  changed: boolean;
  stored: OnShowStored;
}

export const ON_SHOW_STATEMENT_COUNT = 4;

export function onShowStatements(db: D1Database, tgId: number, now: number): D1PreparedStatement[] {
  return [
    db.prepare("SELECT key, value FROM settings WHERE key IN ('on_show_enabled', 'on_show_count')"),
    db.prepare(
      `SELECT DISTINCT v.profile_id AS id
         FROM videos v JOIN profiles p ON p.id = v.profile_id
        WHERE v.is_published = 1 AND v.kind = 'room' AND v.access = 'paid' AND v.ticket_tokens IS NULL`,
    ),
    db.prepare("SELECT current, seen, last FROM user_on_show WHERE tg_id = ?1").bind(tgId),
    // D116: yesterday's poll winner is pinned into today's set.
    db.prepare("SELECT profile_id FROM lounge_poll_winners WHERE day = ?1").bind(loungeYesterday(now)),
  ];
}

export function parseOnShowSettings(rows: { key: string; value: string }[]): OnShowSettings {
  let enabled = true;
  let count = ON_SHOW_DEFAULT_COUNT;
  for (const row of rows) {
    if (row.key === "on_show_enabled") enabled = row.value !== "0";
    if (row.key === "on_show_count") {
      const n = Number(row.value);
      if (Number.isSafeInteger(n) && n >= 1 && n <= ON_SHOW_MAX_COUNT) count = n;
    }
  }
  return { enabled, count };
}

function parseIds(text: unknown): string[] {
  if (typeof text !== "string") return [];
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parseStored(row: { current: string; seen: string; last: string } | null | undefined): OnShowStored {
  return row
    ? { current: parseIds(row.current), seen: parseIds(row.seen), last: parseIds(row.last) }
    : { current: [], seen: [], last: [] };
}

function shuffled<T>(list: T[], rnd: () => number): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/**
 * Picks `count` rooms for a visit. Each room is shown once per cycle, and two consecutive
 * visits never share a room when enough rooms exist (the same rule the mini app used before D62).
 */
export function pickOnShow(
  ids: string[],
  state: { seen: string[]; last: string[] },
  count: number,
  rnd: () => number = Math.random,
): { picked: string[]; state: { seen: string[]; last: string[] } } {
  const n = Math.min(count, ids.length);
  if (n <= 0) return { picked: [], state: { seen: [], last: [] } };
  let seen = state.seen.filter((id) => ids.includes(id));
  const last = state.last.filter((id) => ids.includes(id));
  const pool = ids.filter((id) => !seen.includes(id) && !last.includes(id));
  let picked = shuffled(pool, rnd).slice(0, n);
  if (picked.length < n) {
    // Cycle exhausted: start a new one, topping up from rooms not shown last visit.
    seen = [];
    const rest = ids.filter((id) => !picked.includes(id));
    const fresh = rest.filter((id) => !last.includes(id));
    const filler = [...shuffled(fresh, rnd), ...shuffled(rest.filter((id) => last.includes(id)), rnd)];
    picked = picked.concat(filler.slice(0, n - picked.length));
  }
  return { picked, state: { seen: [...seen, ...picked], last: picked } };
}

function baseView(
  settingsRows: { key: string; value: string }[],
  poolRows: { id: string }[],
  storedRow: { current: string; seen: string; last: string } | null | undefined,
): OnShowView {
  const settings = parseOnShowSettings(settingsRows);
  const pool = poolRows.map((r) => r.id).sort();
  return {
    enabled: settings.enabled,
    count: settings.count,
    pool,
    ids: [],
    pinnedId: null,
    changed: false,
    stored: parseStored(storedRow),
  };
}

/**
 * The user's current set. A missing or stale row (first visit, a room appeared or vanished,
 * the owner changed the count) is repaired by keeping the still-valid rooms and topping up.
 * D116: yesterday's poll winner (pinnedId, when it is in the pool) always
 * holds the first slot — that is the promise a Super Vote pays for.
 */
export function buildOnShowView(
  settingsRows: { key: string; value: string }[],
  poolRows: { id: string }[],
  storedRow: { current: string; seen: string; last: string } | null | undefined,
  rnd: () => number = Math.random,
  pinnedId: string | null = null,
): OnShowView {
  const view = baseView(settingsRows, poolRows, storedRow);
  if (!view.enabled || view.pool.length === 0) return view;
  const pinned = pinnedId && view.pool.includes(pinnedId) ? pinnedId : null;

  const n = Math.min(view.count, view.pool.length);
  const keep = [
    ...(pinned ? [pinned] : []),
    ...[...new Set(view.stored.current.filter((id) => view.pool.includes(id) && id !== pinned))],
  ].slice(0, n);
  if (storedRow && keep.length === n && (!pinned || view.stored.current[0] === pinned)) {
    return { ...view, ids: keep, pinnedId: pinned };
  }

  const topped = pickOnShow(
    view.pool.filter((id) => !keep.includes(id)),
    { seen: view.stored.seen, last: view.stored.last },
    n - keep.length,
    rnd,
  );
  const ids = [...keep, ...topped.picked];
  return {
    ...view,
    ids,
    pinnedId: pinned,
    changed: true,
    stored: { current: ids, seen: topped.state.seen, last: storedRow ? view.stored.last : ids },
  };
}

/** A new visit: pick a fresh set for the user (poll winner pinned first, D116). */
export function rotateOnShowView(
  settingsRows: { key: string; value: string }[],
  poolRows: { id: string }[],
  storedRow: { current: string; seen: string; last: string } | null | undefined,
  rnd: () => number = Math.random,
  pinnedId: string | null = null,
): OnShowView {
  const view = baseView(settingsRows, poolRows, storedRow);
  if (!view.enabled || view.pool.length === 0) return view;
  const pinned = pinnedId && view.pool.includes(pinnedId) ? pinnedId : null;
  const rest = pinned ? view.pool.filter((id) => id !== pinned) : view.pool;
  const picked = pickOnShow(
    rest,
    { seen: view.stored.seen, last: view.stored.last },
    Math.max(0, view.count - (pinned ? 1 : 0)),
    rnd,
  );
  const ids = [...(pinned ? [pinned] : []), ...picked.picked];
  return {
    ...view,
    ids,
    pinnedId: pinned,
    changed: true,
    stored: { current: ids, seen: picked.state.seen, last: ids },
  };
}

type BatchResult = { results?: unknown[] } | undefined;

/** Builds the view from the four results of onShowStatements(), starting at `offset`. */
export function onShowViewFromResults(
  results: BatchResult[],
  offset: number,
  rnd: () => number = Math.random,
): OnShowView {
  const settings = (results[offset]?.results ?? []) as { key: string; value: string }[];
  const pool = (results[offset + 1]?.results ?? []) as { id: string }[];
  const row = ((results[offset + 2]?.results ?? []) as { current: string; seen: string; last: string }[])[0] ?? null;
  const pinned =
    ((results[offset + 3]?.results as { profile_id: string }[] | undefined)?.[0]?.profile_id) ?? null;
  return buildOnShowView(settings, pool, row, rnd, pinned);
}

export function saveOnShowStatement(
  db: D1Database,
  tgId: number,
  stored: OnShowStored,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO user_on_show (tg_id, current, seen, last, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (tg_id) DO UPDATE SET current = excluded.current, seen = excluded.seen,
                                         last = excluded.last, updated_at = excluded.updated_at`,
    )
    .bind(tgId, JSON.stringify(stored.current), JSON.stringify(stored.seen), JSON.stringify(stored.last), now);
}

/** Saves the view when a repair or rotation changed it. */
export async function persistOnShowView(db: D1Database, tgId: number, view: OnShowView, now: number): Promise<void> {
  if (!view.changed) return;
  await saveOnShowStatement(db, tgId, view.stored, now).run();
}

export async function loadOnShowView(db: D1Database, tgId: number, now: number): Promise<OnShowView> {
  const results = await db.batch(onShowStatements(db, tgId, now));
  return onShowViewFromResults(results as BatchResult[], 0);
}

/** Login = a new visit: rotate this user's On Show rooms. */
export async function rotateOnShow(db: D1Database, tgId: number, now: number): Promise<string[]> {
  // D116: settle yesterday's poll before picking, so the winner pins today.
  await ensurePollWinner(db, now);
  const [settingsRes, poolRes, rowRes, winnerRes] = (await db.batch(
    onShowStatements(db, tgId, now),
  )) as BatchResult[];
  const view = rotateOnShowView(
    (settingsRes?.results ?? []) as { key: string; value: string }[],
    (poolRes?.results ?? []) as { id: string }[],
    ((rowRes?.results ?? []) as { current: string; seen: string; last: string }[])[0] ?? null,
    Math.random,
    ((winnerRes?.results as { profile_id: string }[] | undefined)?.[0]?.profile_id) ?? null,
  );
  await persistOnShowView(db, tgId, view, now);
  return view.ids;
}

/** True when `profileId` is a room that is closed for this user right now. */
export function isRoomClosed(view: OnShowView, profileId: string | null | undefined): boolean {
  return view.enabled && !!profileId && view.pool.includes(profileId) && !view.ids.includes(profileId);
}

/**
 * Same as isRoomClosed, except admins are never shut out (owner decision): they can open,
 * play and buy in every room. The id comes from the verified session, never from the client.
 */
export function isRoomClosedForUser(
  view: OnShowView,
  profileId: string | null | undefined,
  tgId: number,
): boolean {
  return !isAdmin(tgId) && isRoomClosed(view, profileId);
}

// ---- owner settings (dashboard) ----

export async function getOnShowSettings(db: D1Database): Promise<OnShowSettings & { rooms: number }> {
  const [settingsRes, poolRes] = (await db.batch([
    db.prepare("SELECT key, value FROM settings WHERE key IN ('on_show_enabled', 'on_show_count')"),
    db.prepare(
      `SELECT COUNT(DISTINCT v.profile_id) AS n
         FROM videos v JOIN profiles p ON p.id = v.profile_id
        WHERE v.is_published = 1 AND v.kind = 'room' AND v.access = 'paid' AND v.ticket_tokens IS NULL`,
    ),
  ])) as BatchResult[];
  const settings = parseOnShowSettings((settingsRes?.results ?? []) as { key: string; value: string }[]);
  const rooms = ((poolRes?.results ?? []) as { n: number }[])[0]?.n ?? 0;
  return { ...settings, rooms };
}

export function parseOnShowSettingsInput(body: Record<string, unknown>): OnShowSettings | null {
  const enabled = body.enabled;
  const count = body.count;
  if (typeof enabled !== "boolean") return null;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > ON_SHOW_MAX_COUNT) return null;
  return { enabled, count };
}

export async function updateOnShowSettings(db: D1Database, settings: OnShowSettings, now: number): Promise<void> {
  const upsert = (key: string, value: string) =>
    db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(key, value, now);
  await db.batch([
    upsert("on_show_enabled", settings.enabled ? "1" : "0"),
    upsert("on_show_count", String(settings.count)),
  ]);
}
