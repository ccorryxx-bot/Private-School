/**
 * D135 "More" live grid: parse the third-party public models feed into the
 * 20 public live rooms the mini app shows. Pure and testable — the route
 * owns fetching/caching, this module owns trust: every field is validated
 * before it reaches the client (username charset, preview host allowlist,
 * viewer count a sane integer). No stream URLs ever leave this module:
 * More is preview + link-out only, never in-app third-party video.
 */

export interface MoreLiveModel {
  username: string;
  viewers: number;
  previewUrl: string | null;
  /** External room page the tap opens. Built here, never taken from upstream. */
  url: string;
}

export const MORE_LIVE_LIMIT = 20;

/**
 * D147 room status, normalized from the upstream feed. Only "public" is a
 * free room the grid may show; private/group/ticket/offline are explicit
 * non-public states, anything unrecognized (or absent from the feed) is
 * "unknown" — never guessed into a scarier label.
 */
export type MoreRoomStatus = "public" | "private" | "groupShow" | "ticketShow" | "offline" | "unknown";

export function normalizeMoreStatus(raw: Record<string, unknown>): MoreRoomStatus {
  switch (raw.status) {
    case "private":
    case "privateShow":
      return "private";
    case "groupShow":
      return "groupShow";
    case "ticketShow":
    case "ticket":
      return "ticketShow";
    case "off":
    case "offline":
      return "offline";
    case "public":
      return raw.isLive === false || raw.isOnline === false ? "offline" : "public";
    default:
      return raw.isLive === false || raw.isOnline === false ? "offline" : "unknown";
  }
}

export interface MoreFeed {
  /** Public free rooms only, busiest first — the grid source. */
  models: MoreLiveModel[];
  /** Every valid username in the feed -> normalized status (D147 lookup). */
  statuses: Map<string, MoreRoomStatus>;
}

/** First public model that is not the current room (D147 "Next live model"). */
export function pickNextMoreModel(models: MoreLiveModel[], current: string): MoreLiveModel | null {
  const key = current.toLowerCase();
  return models.find((m) => m.username.toLowerCase() !== key) ?? null;
}

const USERNAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Preview/avatar images are served from the platform's static proxy only. */
const PREVIEW_HOSTS = new Set(["static-proxy.strpst.com"]);

function previewUrlOf(raw: Record<string, unknown>): string | null {
  for (const key of ["previewUrlThumbSmall", "avatarUrl"]) {
    const value = raw[key];
    if (typeof value !== "string" || !value) continue;
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && PREVIEW_HOSTS.has(url.hostname)) return url.toString();
    } catch {
      // malformed upstream URL — fall through to the next candidate
    }
  }
  return null;
}

/**
 * Upstream shape (probed 2026-12-28): `{ models: [...] }` where each model
 * carries username, viewersCount, status ("public" | "groupShow" | ...),
 * isLive, broadcastGender ("female" | "group" | ...) and
 * previewUrlThumbSmall/avatarUrl. Anything unexpected is dropped, never
 * guessed: a quiet or broken feed yields an honest empty list.
 */
export function parseMoreFeed(payload: unknown, limit: number = MORE_LIVE_LIMIT): MoreFeed {
  const empty: MoreFeed = { models: [], statuses: new Map() };
  if (payload === null || typeof payload !== "object") return empty;
  const models = (payload as { models?: unknown }).models;
  if (!Array.isArray(models)) return empty;

  const seen = new Set<string>();
  const out: MoreLiveModel[] = [];
  const statuses = new Map<string, MoreRoomStatus>();
  for (const entry of models) {
    if (entry === null || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    const username = raw.username;
    if (typeof username !== "string" || !USERNAME_RE.test(username)) continue;
    // D147: remember every room's status for the in-room lookup, even the
    // non-public ones the grid must never show. First row wins.
    const statusKey = username.toLowerCase();
    if (!statuses.has(statusKey)) statuses.set(statusKey, normalizeMoreStatus(raw));
    // Public free rooms only: private/group/ticket/offline never show.
    if (raw.status !== "public") continue;
    if (raw.isLive === false || raw.isOnline === false) continue;
    // Girls feed, solo rooms: couples/groups ride the same tag upstream.
    if (raw.broadcastGender !== undefined && raw.broadcastGender !== "female") continue;
    const key = username.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const viewersRaw = raw.viewersCount;
    const viewers =
      typeof viewersRaw === "number" && Number.isFinite(viewersRaw) && viewersRaw > 0
        ? Math.floor(viewersRaw)
        : 0;
    out.push({
      username,
      viewers,
      previewUrl: previewUrlOf(raw),
      url: `https://stripchat.com/${username}`,
    });
  }
  // Upstream order is not viewer order (probed) — busiest rooms first.
  out.sort((a, b) => b.viewers - a.viewers);
  return { models: out.slice(0, Math.max(0, limit)), statuses };
}

export function parseMoreLive(payload: unknown, limit: number = MORE_LIVE_LIMIT): MoreLiveModel[] {
  return parseMoreFeed(payload, limit).models;
}
