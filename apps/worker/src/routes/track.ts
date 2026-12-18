import type { Env } from "../env";
import { HttpError, readJson } from "../lib/http";
import {
  allowTrackingBurst,
  MAX_EVENTS_PER_REQUEST,
  parseClientEvent,
  storeClientEvents,
} from "../lib/client-events";

const MAX_BODY_BYTES = 4 * 1024;

/**
 * POST /track (D51). Public on purpose: the boot beacon fires before login, and a failed
 * login is exactly what it must report. The body is `{events:[...]}` sent as text/plain so
 * the browser needs no CORS preflight. Always 204 once the input is well formed, even if
 * storage fails, so the client never retries a flood into a struggling database.
 */
export async function handleTrack(req: Request, env: Env, now: number): Promise<Response> {
  const body = await readJson(req, MAX_BODY_BYTES);
  const list = body.events;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_EVENTS_PER_REQUEST) {
    throw new HttpError(400, "bad_request");
  }

  const ip = req.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!allowTrackingBurst(ip, list.length, now)) throw new HttpError(429, "rate_limited");

  const rows = list.flatMap((raw) => {
    const row = parseClientEvent(raw, now);
    return row ? [row] : [];
  });

  const cf = (req as Request & { cf?: { colo?: string; country?: string } }).cf;
  await storeClientEvents(env, rows, cf?.colo ?? null, cf?.country ?? null);
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
