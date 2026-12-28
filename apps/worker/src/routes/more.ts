import type { Env } from "../env";
import { requireUser } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import {
  parseMoreFeed,
  pickNextMoreModel,
  type MoreFeed,
  type MoreLiveModel,
} from "../lib/more-live";
import {
  MORE_BOOST_SEC,
  MORE_USERNAME_RE,
  getMorePrices,
  loadActiveBoosts,
} from "../lib/more-token";
import { debitTokens, getBalance, TOKEN_MMK, type DebitKind } from "../lib/wallet";
import { normalizeCommentBody } from "./comments";

/**
 * D135 "More" tab (owner mockup A Live Grid): ~20 third-party live rooms
 * (preview, name, viewers) rotating while open; D136 tap opens the room
 * in-app via the official Player widget behind a D139 click shield.
 * D141 token features, D142 reversal (owner): fullscreen and sound are
 * FREE for everyone — no Watch Pass, no Sound Unlock. Only Boost (pin
 * to grid top) costs tokens. Tokens unlock OUR app features only;
 * nothing is paid/tipped to the model and copy never implies otherwise.
 *
 * Why a Worker proxy (probed 2026-12-28): the public models feed sends
 * no CORS header, so a browser fetch from the mini-app origin is blocked.
 * One 30s cache serves every viewer (D147; the feed itself refreshes
 * ~30s). Trade-off: model country-blocks
 * apply to the Worker's egress geo, not the viewer's. Accepted.
 * Upstream stripchat.com first, xhamsterlive.com identical-feed fallback.
 */

const UPSTREAMS = [
  "https://stripchat.com/api/front/models?limit=60&offset=0&primaryTag=girls",
  "https://xhamsterlive.com/api/front/models?limit=60&offset=0&primaryTag=girls",
];
/** D147: 30s freshness (was 60s) so private/ticket rooms leave fast. */
export const MORE_FRESH_MS = 30_000;
const STALE_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 8_000;
/** Parse wider than the grid so a boosted model outside the viewer top-20 still pins. */
const PARSE_LIMIT = 60;
const GRID_LIMIT = 20;

interface CacheEntry {
  atMs: number;
  feed: MoreFeed;
}

let cache: CacheEntry | null = null;
let inflight: Promise<MoreFeed> | null = null;

/** Test seam: drop the module cache between cases. */
export function resetMoreLiveCache(): void {
  cache = null;
  inflight = null;
}

async function fetchUpstream(): Promise<MoreFeed> {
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
      const feed = parseMoreFeed(await res.json(), PARSE_LIMIT);
      if (feed.models.length === 0) throw new Error("upstream empty");
      return feed;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error("upstream unavailable");
}

async function loadFeed(nowMs: number): Promise<{ feed: MoreFeed; stale: boolean }> {
  if (cache && nowMs - cache.atMs < MORE_FRESH_MS) return { feed: cache.feed, stale: false };
  if (!inflight) {
    inflight = fetchUpstream()
      .then((feed) => {
        cache = { atMs: Date.now(), feed };
        return feed;
      })
      .finally(() => {
        inflight = null;
      });
  }
  try {
    return { feed: await inflight, stale: false };
  } catch {
    if (cache && nowMs - cache.atMs < STALE_MS) return { feed: cache.feed, stale: true };
    throw new HttpError(502, "live_unavailable");
  }
}

/** GET /api/more/live — grid + boosts + Boost price. */
export async function handleMoreLive(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const [{ feed, stale }, boosts, prices] = await Promise.all([
    loadFeed(Date.now()),
    // (feed.models below; statuses stay server-side for D147 lookups)
    loadActiveBoosts(env.DB, now, user.tg_id),
    getMorePrices(env.DB),
  ]);
  const enriched = feed.models.map((model) => {
    const boost = boosts.get(model.username.toLowerCase());
    return {
      ...model,
      boosted: !!boost,
      boostTokens: boost?.totalTokens ?? 0,
      boostExpiresAt: boost?.expiresAt ?? null,
      topSupporter: boost?.topSupporter ?? null,
      topIsMe: boost?.topIsMe ?? false,
      _boostLatest: boost?.latestAt ?? 0,
    };
  });
  enriched.sort((a, b) => {
    if (a.boosted !== b.boosted) return a.boosted ? -1 : 1;
    if (a.boosted && b.boosted) {
      return b.boostTokens - a.boostTokens || b._boostLatest - a._boostLatest || b.viewers - a.viewers;
    }
    return b.viewers - a.viewers;
  });
  const grid = enriched.slice(0, GRID_LIMIT).map(({ _boostLatest, ...model }) => model);
  return json({
    models: grid,
    stale,
    fetchedAt: cache ? Math.floor(cache.atMs / 1000) : now,
    prices,
  });
}

/** GET /api/more/status?model= — D147 in-room / tap revalidation lookup.
 * Same 30s cached feed as the grid; non-public models are never in the
 * grid payload, only their normalized status is reported here. A model
 * absent from the feed is honestly "unknown" (public:false), never
 * guessed private/offline. `next` is the busiest other public room. */
export async function handleMoreStatus(req: Request, env: Env, now: number): Promise<Response> {
  const model = parseModelParam(new URL(req.url).searchParams.get("model"));
  await requireUser(req, env, now);
  const { feed, stale } = await loadFeed(Date.now());
  const status = feed.statuses.get(model.toLowerCase()) ?? "unknown";
  const isPublic = status === "public";
  const next = isPublic ? null : pickNextMoreModel(feed.models, model);
  return json({
    model,
    status,
    public: isPublic,
    stale,
    next: next
      ? {
          ...next,
          boosted: false,
          boostTokens: 0,
          boostExpiresAt: null,
          topSupporter: null,
          topIsMe: false,
        }
      : null,
  });
}

// --- D141 Boost purchase (D142: pass/sound sales removed) -------------------
// Claim-first like All-Access (D120): the more_purchases row is inserted
// under UNIQUE(tg_id, request_id) before the debit, so a double tap or
// retry replays the original result and never debits twice. Insufficient
// balance releases the claim and answers 402 for the Top Up route.

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const CLAIM_STALE_SEC = 120;

interface ClaimRow {
  id: number;
  tokens: number;
  created_at: number;
  expires_at: number | null;
}

async function claimPurchase(
  db: D1Database,
  input: {
    tgId: number;
    requestId: string;
    kind: DebitKind;
    tokens: number;
    username: string | null;
    tier: string | null;
    now: number;
  },
): Promise<{ claim: ClaimRow } | { replayExpiresAt: number; tokens: number }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const claim = await db
      .prepare(
        `INSERT OR IGNORE INTO more_purchases (tg_id, request_id, kind, tokens, username, tier, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL)
         RETURNING id, tokens, created_at, expires_at`,
      )
      .bind(input.tgId, input.requestId, input.kind, input.tokens, input.username, input.tier, input.now)
      .first<ClaimRow>();
    if (claim) return { claim };

    const find = () =>
      db
        .prepare(
          "SELECT id, tokens, created_at, expires_at FROM more_purchases WHERE tg_id = ?1 AND request_id = ?2",
        )
        .bind(input.tgId, input.requestId)
        .first<ClaimRow>();
    let existing = await find();
    for (let i = 0; existing && existing.expires_at === null && i < 20; i++) {
      if (existing.created_at <= input.now - CLAIM_STALE_SEC) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
      existing = await find();
    }
    if (existing && existing.expires_at !== null) {
      return { replayExpiresAt: existing.expires_at, tokens: existing.tokens };
    }
    if (existing && existing.created_at <= input.now - CLAIM_STALE_SEC) {
      await db.prepare("DELETE FROM more_purchases WHERE id = ?1 AND expires_at IS NULL").bind(existing.id).run();
      continue;
    }
    throw new HttpError(409, "purchase_pending");
  }
  throw new HttpError(409, "purchase_pending");
}

async function runPurchase(
  env: Env,
  input: {
    tgId: number;
    requestId: string;
    kind: DebitKind;
    tokens: number;
    username: string | null;
    tier: string | null;
    now: number;
    apply: () => Promise<number>; // returns resulting expiry
  },
): Promise<Response> {
  const claimed = await claimPurchase(env.DB, input);
  if ("replayExpiresAt" in claimed) {
    return json({
      activeUntil: claimed.replayExpiresAt,
      priceTokens: claimed.tokens,
      balanceMmk: await getBalance(env.DB, input.tgId),
      replayed: true,
    });
  }
  const claim = claimed.claim;
  let activeUntil = 0;
  const result = await debitTokens(env.DB, {
    tgId: input.tgId,
    tokens: input.tokens,
    now: input.now,
    kind: input.kind,
    record: async () => {
      activeUntil = await input.apply();
      await env.DB.prepare("UPDATE more_purchases SET expires_at = ?2 WHERE id = ?1")
        .bind(claim.id, activeUntil)
        .run();
      return claim.id;
    },
  });
  if (!result.ok) {
    await env.DB.prepare("DELETE FROM more_purchases WHERE id = ?1 AND expires_at IS NULL").bind(claim.id).run();
    return json(
      { error: result.reason, balanceMmk: result.balanceMmk, priceMmk: input.tokens * TOKEN_MMK },
      402,
    );
  }
  return json({ activeUntil, priceTokens: input.tokens, balanceMmk: result.balanceMmk }, 201);
}

function parseRequestId(body: Record<string, unknown>): string {
  const requestId = typeof body.requestId === "string" ? body.requestId : "";
  if (!REQUEST_ID_RE.test(requestId)) throw new HttpError(400, "bad_request_id");
  return requestId;
}

function parseUsername(body: Record<string, unknown>): string {
  const username = typeof body.username === "string" ? body.username : "";
  if (!MORE_USERNAME_RE.test(username)) throw new HttpError(400, "bad_username");
  return username;
}

/** POST /api/more/boost {requestId, username} — pin model to grid top 1h. */
export async function handleMoreBoost(req: Request, env: Env, now: number): Promise<Response> {
  const body = await readJson(req, 1024);
  const requestId = parseRequestId(body);
  const username = parseUsername(body);
  const { user } = await requireUser(req, env, now);
  const prices = await getMorePrices(env.DB);
  return runPurchase(env, {
    tgId: user.tg_id,
    requestId,
    kind: "more_boost",
    tokens: prices.boost,
    username,
    tier: null,
    now,
    apply: async () => {
      // Stacking extends the pin: base is the model's current pin expiry.
      const current = await env.DB.prepare(
        "SELECT MAX(expires_at) AS until FROM more_boosts WHERE username_lower = ?1 AND expires_at > ?2",
      )
        .bind(username.toLowerCase(), now)
        .first<{ until: number | null }>();
      const expiresAt = Math.max(now, current?.until ?? 0) + MORE_BOOST_SEC;
      await env.DB.prepare(
        `INSERT INTO more_boosts (tg_id, username_lower, username, tokens, created_at, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      )
        .bind(user.tg_id, username.toLowerCase(), username, prices.boost, now, expiresAt)
        .run();
      return expiresAt;
    },
  });
}

// --- D146 own-UI Live Chat --------------------------------------------------
// Owner picked mockup A: Private-School users comment under the More room
// in OUR UI. No Stripchat chat is fetched (their chat has no public API /
// widget event); comments are per model username, stored in more_comments.

export const MORE_COMMENT_MAX_LEN = 300;
export const MORE_COMMENT_RATE_MAX = 10;
export const MORE_COMMENT_RATE_WINDOW_SEC = 60;
export const MORE_COMMENT_LIST_LIMIT = 100;
const MORE_COMMENT_LINK_RE = /(https?:\/\/|www\.|t\.me\/|telegram\.me\/)/i;

interface MoreCommentRow {
  id: number;
  display_name: string;
  body: string;
  created_at: number;
  tg_id: number;
}

function moreCommentDto(row: MoreCommentRow, viewerId: number) {
  return {
    id: row.id,
    username: row.display_name?.trim() || "Guest",
    text: row.body,
    createdAt: row.created_at,
    mine: row.tg_id === viewerId,
  };
}

function parseModelParam(raw: unknown): string {
  const model = typeof raw === "string" ? raw : "";
  if (!MORE_USERNAME_RE.test(model)) throw new HttpError(400, "bad_username");
  return model;
}

/** GET /api/more/comments?model= — latest 100 for that model, oldest first. */
export async function handleMoreComments(req: Request, env: Env, now: number): Promise<Response> {
  const model = parseModelParam(new URL(req.url).searchParams.get("model"));
  const { user } = await requireUser(req, env, now);
  const [list, count] = await env.DB.batch([
    env.DB.prepare(
      `SELECT id, display_name, body, created_at, tg_id FROM more_comments
        WHERE model_lower = ?1 ORDER BY id DESC LIMIT ?2`,
    ).bind(model.toLowerCase(), MORE_COMMENT_LIST_LIMIT),
    env.DB.prepare("SELECT COUNT(*) AS n FROM more_comments WHERE model_lower = ?1").bind(
      model.toLowerCase(),
    ),
  ]);
  const rows = ((list?.results as MoreCommentRow[] | undefined) ?? []).slice().reverse();
  const total = (count?.results as { n: number }[] | undefined)?.[0]?.n ?? rows.length;
  return json({ comments: rows.map((row) => moreCommentDto(row, user.tg_id)), total });
}

/** POST /api/more/comments {model, text} — 300-char cap, 10/min, no links. */
export async function handlePostMoreComment(req: Request, env: Env, now: number): Promise<Response> {
  const body = await readJson(req, 2048);
  const model = parseModelParam(body.model);
  const { user } = await requireUser(req, env, now);

  const text = normalizeCommentBody(body.text);
  if (!text) throw new HttpError(400, "bad_comment");
  if (text.length > MORE_COMMENT_MAX_LEN) throw new HttpError(400, "comment_too_long");
  if (MORE_COMMENT_LINK_RE.test(text)) throw new HttpError(400, "links_not_allowed");

  const recent = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM more_comments WHERE tg_id = ?1 AND created_at > ?2",
  )
    .bind(user.tg_id, now - MORE_COMMENT_RATE_WINDOW_SEC)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= MORE_COMMENT_RATE_MAX) throw new HttpError(429, "rate_limited");

  const display = user.first_name?.trim() || user.username?.trim() || "Guest";
  const row = await env.DB.prepare(
    `INSERT INTO more_comments (model_username, model_lower, tg_id, display_name, body, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     RETURNING id, display_name, body, created_at, tg_id`,
  )
    .bind(model, model.toLowerCase(), user.tg_id, display, text, now)
    .first<MoreCommentRow>();
  if (!row) throw new Error("more_comment_insert_failed");
  return json({ comment: moreCommentDto(row, user.tg_id) }, 201);
}
