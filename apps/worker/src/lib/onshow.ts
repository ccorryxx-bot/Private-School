/**
 * "On Show" rooms, decided by the server (D62; D126 global daily lineup).
 *
 * One lineup of rooms per Asia/Yangon day, the same for every user —
 * generated lazily and deterministically from yesterday's lineup, room
 * stats and rest history (see lib/lineup.ts). Rooms not in today's lineup
 * are closed for videos the user has not bought (403 show_over); bought,
 * pass and membership access bypass as before.
 *
 * Reads are plain statements so a route can run them inside the batch it
 * already makes (D46); the pure computation lives in lib/lineup.ts.
 */

import { isAdmin } from "../config";
import { ensurePollWinner, loungeDay, loungeYesterday } from "./lounge";
import {
  computeLineup,
  LINEUP_STATEMENT_COUNT,
  lineupStatements,
  persistLineup,
  type ComputedLineup,
  type LineupRow,
  type RoomStatRow,
} from "./lineup";

export const ON_SHOW_DEFAULT_COUNT = 2;
export const ON_SHOW_MAX_COUNT = 50;

export interface OnShowSettings {
  enabled: boolean;
  count: number;
}

export interface OnShowView {
  enabled: boolean;
  count: number;
  /** Rooms that exist: profiles with at least one published paid room video. */
  pool: string[];
  /** Today's global lineup, in position order. Empty when disabled. */
  ids: string[];
  /** Entrants that were not in yesterday's lineup (NEW badge). */
  newIds: string[];
  /** D116: yesterday's Daily Poll winner, pinned first for every viewer. */
  pinnedId: string | null;
  /** Yangon day this lineup belongs to. */
  day: string;
  /** Generated rows to persist claim-safe; empty when stored rows were used. */
  persist: ComputedLineup["persist"];
}

export const ON_SHOW_STATEMENT_COUNT = 3 + LINEUP_STATEMENT_COUNT;

export function onShowStatements(db: D1Database, _tgId: number, now: number): D1PreparedStatement[] {
  return [
    db.prepare("SELECT key, value FROM settings WHERE key IN ('on_show_enabled', 'on_show_count')"),
    db.prepare(
      `SELECT DISTINCT v.profile_id AS id
         FROM videos v JOIN profiles p ON p.id = v.profile_id
        WHERE v.is_published = 1 AND v.kind = 'room' AND v.access = 'paid' AND v.ticket_tokens IS NULL`,
    ),
    // D116: yesterday's poll winner is pinned into today's lineup.
    db.prepare("SELECT profile_id FROM lounge_poll_winners WHERE day = ?1").bind(loungeYesterday(now)),
    ...lineupStatements(db, now),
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

type BatchResult = { results?: unknown[] } | undefined;

/** Builds today's lineup view from onShowStatements() results at `offset`. */
export function onShowViewFromResults(
  results: BatchResult[],
  offset: number,
  now: number = Math.floor(Date.now() / 1000),
): OnShowView {
  const settings = parseOnShowSettings(
    (results[offset]?.results ?? []) as { key: string; value: string }[],
  );
  const pool = ((results[offset + 1]?.results ?? []) as { id: string }[]).map((r) => r.id).sort();
  const pinnedRaw =
    ((results[offset + 2]?.results as { profile_id: string }[] | undefined)?.[0]?.profile_id) ?? null;
  const day = loungeDay(now);
  const base: OnShowView = {
    enabled: settings.enabled,
    count: settings.count,
    pool,
    ids: [],
    newIds: [],
    pinnedId: null,
    day,
    persist: [],
  };
  if (!settings.enabled || pool.length === 0) return base;
  const computed = computeLineup({
    day,
    pool,
    count: settings.count,
    today: (results[offset + 3]?.results ?? []) as LineupRow[],
    yesterday: (results[offset + 4]?.results ?? []) as LineupRow[],
    yesterdayStats: (results[offset + 5]?.results ?? []) as RoomStatRow[],
    history: (results[offset + 6]?.results ?? []) as { day: string; profile_id: string }[],
    pinnedId: pinnedRaw,
  });
  return {
    ...base,
    ids: computed.ids,
    newIds: computed.newIds,
    pinnedId: pinnedRaw && pool.includes(pinnedRaw) ? pinnedRaw : null,
    persist: computed.persist,
  };
}

/** Persists generated lineup rows claim-safe (no-op when stored rows were used). */
export async function persistOnShowView(
  db: D1Database,
  _tgId: number,
  view: OnShowView,
  now: number,
): Promise<void> {
  await persistLineup(db, view.day, view.persist, now);
}

export async function loadOnShowView(db: D1Database, tgId: number, now: number): Promise<OnShowView> {
  const results = await db.batch(onShowStatements(db, tgId, now));
  const view = onShowViewFromResults(results as BatchResult[], 0, now);
  await persistOnShowView(db, tgId, view, now);
  return view;
}

/**
 * Login hook (was D62 per-user rotation): settle yesterday's poll and make
 * sure today's global lineup exists. Never blocks login on failure (caller).
 */
export async function rotateOnShow(db: D1Database, tgId: number, now: number): Promise<string[]> {
  await ensurePollWinner(db, now);
  const view = await loadOnShowView(db, tgId, now);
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
