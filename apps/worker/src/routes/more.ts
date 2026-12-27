import type { Env } from "../env";
import { requireUser } from "../lib/guard";
import { HttpError, json } from "../lib/http";
import { parseMoreLive, type MoreLiveModel } from "../lib/more-live";

/**
 * D135 "More" tab (owner mockup A Live Grid): a non-commercial alive-feel
 * destination — ~20 third-party live rooms (preview, name, viewers) that
 * rotate while the tab is open; a tap opens the room externally. Income
 * stays our own videos: no affiliate account, no commission, no tip box,
 * no in-app third-party video.
 *
 * Why a Worker proxy instead of a client fetch (probed 2026-12-28): the
 * public models feed sends no CORS header, so a browser fetch from the
 * mini-app origin is blocked outright. The proxy also lets one 60s cache
 * serve every viewer instead of each phone polling upstream. Trade-off,
 * stated plainly: model country-blocks then apply to the Worker's egress
 * geo, not the viewer's — a room blocked for the viewer may still list
 * here and simply not play after the tap. Accepted for a link-out grid.
 *
 * Upstream: stripchat.com first; xhamsterlive.com serves the identical
 * platform feed (same model ids/usernames, probed) and is the fallback
 * when the first host refuses the Worker's egress (403 seen from a
 * datacenter IP during the probe). Room links always point at stripchat.
 */

const UPSTREAMS = [
  "https://stripchat.com/api/front/models?limit=60&offset=0&primaryTag=girls",
  "https://xhamsterlive.com/api/front/models?limit=60&offset=0&primaryTag=girls",
];
const FRESH_MS = 60_000;
/** Serve the last good list through an upstream outage, but not forever. */
const STALE_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 8_000;

interface CacheEntry {
  atMs: number;
  models: MoreLiveModel[];
}

let cache: CacheEntry | null = null;
let inflight: Promise<MoreLiveModel[]> | null = null;

/** Test seam: drop the module cache between cases. */
export function resetMoreLiveCache(): void {
  cache = null;
  inflight = null;
}

async function fetchUpstream(): Promise<MoreLiveModel[]> {
  let lastError: unknown = null;
  for (const url of UPSTREAMS) {
    try {
      const res = await fetch(url, {
        headers: {
          Accept: "application/json",
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36",
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`upstream ${res.status}`);
      const models = parseMoreLive(await res.json());
      if (models.length === 0) throw new Error("upstream empty");
      return models;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error("upstream unavailable");
}

async function loadModels(nowMs: number): Promise<{ models: MoreLiveModel[]; stale: boolean }> {
  if (cache && nowMs - cache.atMs < FRESH_MS) return { models: cache.models, stale: false };
  if (!inflight) {
    inflight = fetchUpstream()
      .then((models) => {
        cache = { atMs: Date.now(), models };
        return models;
      })
      .finally(() => {
        inflight = null;
      });
  }
  try {
    return { models: await inflight, stale: false };
  } catch {
    if (cache && nowMs - cache.atMs < STALE_MS) return { models: cache.models, stale: true };
    throw new HttpError(502, "live_unavailable");
  }
}

/** GET /api/more/live — authenticated like every other mini-app endpoint. */
export async function handleMoreLive(req: Request, env: Env, now: number): Promise<Response> {
  await requireUser(req, env, now);
  const { models, stale } = await loadModels(Date.now());
  return json({ models, stale, fetchedAt: cache ? Math.floor(cache.atMs / 1000) : now });
}
