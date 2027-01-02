import type { Env } from "../env";

/** D51: validation, storage and retention for client-side tracking events. Best effort, never blocks anything. */

export const CLIENT_EVENT_NAMES = [
  "boot",
  "ready",
  "slow_boot",
  "res_fail",
  "js_error",
  "boot_error",
  "api_fail",
  // D158 conversion instrumentation (detail carries ids/amounts only).
  "watch_for_click",
  "topup_view",
  "pack_select",
] as const;
export type ClientEventName = (typeof CLIENT_EVENT_NAMES)[number];

export const MAX_EVENTS_PER_REQUEST = 10;
export const MAX_DETAIL_CHARS = 300;
/** Queued (offline) events older than this are stored with this age at most. */
export const MAX_AGO_SEC = 7 * 24 * 3600;
export const RETENTION_SEC = 30 * 24 * 3600;
export const PURGE_BATCH = 2000;

const SID_RE = /^[a-z0-9]{8,24}$/;
const HOST_RE = /^[a-z0-9.:-]{1,80}$/i;
const NETS = new Set(["slow-2g", "2g", "3g", "4g"]);

export interface ClientEventRow {
  at: number;
  ev: ClientEventName;
  sid: string;
  host: string | null;
  tgId: number | null;
  ms: number | null;
  net: string | null;
  online: number | null;
  late: number;
  detail: string | null;
}

function int(value: unknown, min: number, max: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

/** Cuts every query string / fragment (stream tokens live there) and control characters, then caps the length. */
export function cleanDetail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value
    .replace(/[?#]\S*/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, MAX_DETAIL_CHARS);
  return cleaned === "" ? null : cleaned;
}

/** One event from the client; anything malformed is dropped (null), never stored half-valid. */
export function parseClientEvent(raw: unknown, now: number): ClientEventRow | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  if (typeof e.ev !== "string" || !(CLIENT_EVENT_NAMES as readonly string[]).includes(e.ev)) return null;
  if (typeof e.sid !== "string" || !SID_RE.test(e.sid)) return null;
  const ago = int(e.ago, 0, MAX_AGO_SEC) ?? 0;
  return {
    at: now - ago,
    ev: e.ev as ClientEventName,
    sid: e.sid,
    host: typeof e.host === "string" && HOST_RE.test(e.host) ? e.host.toLowerCase() : null,
    tgId: int(e.tg, 1, Number.MAX_SAFE_INTEGER),
    ms: int(e.ms, 0, 600_000),
    net: typeof e.net === "string" && NETS.has(e.net) ? e.net : null,
    online: typeof e.online === "boolean" ? (e.online ? 1 : 0) : null,
    late: e.late === true || ago > 60 ? 1 : 0,
    detail: cleanDetail(e.detail),
  };
}

/** Best-effort per-isolate limiter (a Worker has no shared memory): stops one noisy client from flooding D1. */
const WINDOW_SEC = 60;
const MAX_PER_WINDOW = 60;
const buckets = new Map<string, { start: number; count: number }>();

export function allowTrackingBurst(key: string, events: number, now: number): boolean {
  if (buckets.size > 2000) {
    for (const [k, b] of buckets) if (now - b.start >= WINDOW_SEC) buckets.delete(k);
    if (buckets.size > 2000) buckets.clear();
  }
  const b = buckets.get(key);
  if (!b || now - b.start >= WINDOW_SEC) {
    buckets.set(key, { start: now, count: events });
    return true;
  }
  b.count += events;
  return b.count <= MAX_PER_WINDOW;
}

/** One D1 round trip for the whole batch. Failure is logged and swallowed: tracking must never break the app. */
export async function storeClientEvents(
  env: Env,
  rows: ClientEventRow[],
  colo: string | null,
  country: string | null,
): Promise<void> {
  if (rows.length === 0) return;
  try {
    const stmt = env.DB.prepare(
      `INSERT INTO client_events (at, ev, sid, host, tg_id, ms, net, online, late, colo, country, detail)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)`,
    );
    await env.DB.batch(
      rows.map((r) =>
        stmt.bind(r.at, r.ev, r.sid, r.host, r.tgId, r.ms, r.net, r.online, r.late, colo, country, r.detail),
      ),
    );
  } catch (err) {
    console.error("client_events_store_error", err instanceof Error ? err.message.slice(0, 200) : "unknown");
  }
}

/** Cron: delete expired rows in small batches so one run never holds D1 for long. Returns rows removed. */
export async function purgeClientEvents(env: Env, now: number): Promise<number> {
  const res = await env.DB.prepare(
    `DELETE FROM client_events
     WHERE id IN (SELECT id FROM client_events WHERE at < ?1 LIMIT ?2)`,
  )
    .bind(now - RETENTION_SEC, PURGE_BATCH)
    .run();
  return res.meta?.changes ?? 0;
}
