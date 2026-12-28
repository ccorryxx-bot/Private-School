import type { Env } from "../env";
import { requireUser } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import { parseMoreLive, type MoreLiveModel } from "../lib/more-live";
import {
  MORE_BOOST_SEC,
  MORE_PASS_TIERS,
  MORE_SOUND_SEC,
  MORE_USERNAME_RE,
  getMorePrices,
  loadActiveBoosts,
  morePassExpiry,
  nextYangon6am,
  type MorePassTier,
} from "../lib/more-token";
import { debitTokens, getBalance, TOKEN_MMK, type DebitKind } from "../lib/wallet";

/**
 * D135 "More" tab (owner mockup A Live Grid): ~20 third-party live rooms
 * (preview, name, viewers) rotating while open; D136 tap opens the room
 * in-app via the official Player widget behind a D139 click shield.
 * D141 (owner approved all-in-one mockup): token features on top —
 * Watch Pass (fullscreen+sound, all models), Sound Unlock (per model),
 * Boost (pin to grid top). Tokens unlock OUR app features only; nothing
 * is paid/tipped to the model and copy never implies otherwise.
 *
 * Why a Worker proxy (probed 2026-12-28): the public models feed sends
 * no CORS header, so a browser fetch from the mini-app origin is blocked.
 * One 60s cache serves every viewer. Trade-off: model country-blocks
 * apply to the Worker's egress geo, not the viewer's. Accepted.
 * Upstream stripchat.com first, xhamsterlive.com identical-feed fallback.
 */

const UPSTREAMS = [
  "https://stripchat.com/api/front/models?limit=60&offset=0&primaryTag=girls",
  "https://xhamsterlive.com/api/front/models?limit=60&offset=0&primaryTag=girls",
];
const FRESH_MS = 60_000;
const STALE_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 8_000;
/** Parse wider than the grid so a boosted model outside the viewer top-20 still pins. */
const PARSE_LIMIT = 60;
const GRID_LIMIT = 20;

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
      const models = parseMoreLive(await res.json(), PARSE_LIMIT);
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

interface ViewerState {
  morePassUntil: number;
  allAccessUntil: number;
  sound: Record<string, number>;
}

async function loadViewerState(db: D1Database, tgId: number, passUntil: number, now: number): Promise<ViewerState> {
  const [userRow, soundRes] = await db.batch([
    db.prepare("SELECT more_pass_until FROM users WHERE tg_id = ?1").bind(tgId),
    db
      .prepare("SELECT username_lower, expires_at FROM more_sound WHERE tg_id = ?1 AND expires_at > ?2")
      .bind(tgId, now),
  ]);
  const morePassUntil = (userRow?.results?.[0] as { more_pass_until?: number } | undefined)?.more_pass_until ?? 0;
  const sound: Record<string, number> = {};
  for (const row of (soundRes?.results ?? []) as { username_lower: string; expires_at: number }[]) {
    sound[row.username_lower] = row.expires_at;
  }
  return {
    morePassUntil: morePassUntil > now ? morePassUntil : 0,
    allAccessUntil: passUntil > now ? passUntil : 0,
    sound,
  };
}

/** GET /api/more/live — grid + boosts + viewer entitlements + prices. */
export async function handleMoreLive(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const [{ models, stale }, boosts, viewer, prices] = await Promise.all([
    loadModels(Date.now()),
    loadActiveBoosts(env.DB, now, user.tg_id),
    loadViewerState(env.DB, user.tg_id, user.pass_until, now),
    getMorePrices(env.DB),
  ]);
  const enriched = models.map((model) => {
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
    viewer,
    prices,
  });
}

// --- D141 purchases ---------------------------------------------------------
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

/** POST /api/more/pass {requestId, tier} — Watch Pass; All-Access holders free. */
export async function handleMorePassBuy(req: Request, env: Env, now: number): Promise<Response> {
  const body = await readJson(req, 1024);
  const requestId = parseRequestId(body);
  const tier = body.tier as MorePassTier;
  if (!(tier in MORE_PASS_TIERS)) throw new HttpError(400, "bad_tier");
  const { user } = await requireUser(req, env, now);
  const viewer = await loadViewerState(env.DB, user.tg_id, user.pass_until, now);
  if (viewer.allAccessUntil > now) {
    return json({
      activeUntil: Math.max(viewer.allAccessUntil, viewer.morePassUntil),
      priceTokens: 0,
      balanceMmk: await getBalance(env.DB, user.tg_id),
      free: true,
    });
  }
  const prices = await getMorePrices(env.DB);
  const tokens = prices[MORE_PASS_TIERS[tier].priceKey];
  return runPurchase(env, {
    tgId: user.tg_id,
    requestId,
    kind: "more_pass",
    tokens,
    username: null,
    tier,
    now,
    apply: async () => {
      const row =
        tier === "tonight"
          ? await env.DB.prepare(
              `UPDATE users SET more_pass_until = MAX(more_pass_until, ?2)
                WHERE tg_id = ?1 RETURNING more_pass_until`,
            )
              .bind(user.tg_id, nextYangon6am(now))
              .first<{ more_pass_until: number }>()
          : await env.DB.prepare(
              `UPDATE users SET more_pass_until = MAX(more_pass_until, ?2) + ?3
                WHERE tg_id = ?1 RETURNING more_pass_until`,
            )
              .bind(user.tg_id, now, MORE_PASS_TIERS[tier].sec)
              .first<{ more_pass_until: number }>();
      return row?.more_pass_until ?? morePassExpiry(tier, viewer.morePassUntil, now);
    },
  });
}

/** POST /api/more/sound {requestId, username} — 1h sound; pass holders free. */
export async function handleMoreSoundBuy(req: Request, env: Env, now: number): Promise<Response> {
  const body = await readJson(req, 1024);
  const requestId = parseRequestId(body);
  const username = parseUsername(body);
  const { user } = await requireUser(req, env, now);
  const viewer = await loadViewerState(env.DB, user.tg_id, user.pass_until, now);
  const passUntil = Math.max(viewer.morePassUntil, viewer.allAccessUntil);
  if (passUntil > now) {
    return json({
      activeUntil: passUntil,
      priceTokens: 0,
      balanceMmk: await getBalance(env.DB, user.tg_id),
      free: true,
    });
  }
  const prices = await getMorePrices(env.DB);
  return runPurchase(env, {
    tgId: user.tg_id,
    requestId,
    kind: "more_sound",
    tokens: prices.sound,
    username,
    tier: null,
    now,
    apply: async () => {
      const row = await env.DB.prepare(
        `INSERT INTO more_sound (tg_id, username_lower, username, expires_at)
         VALUES (?1, ?2, ?3, ?4 + ?5)
         ON CONFLICT (tg_id, username_lower) DO UPDATE SET
           username = excluded.username,
           expires_at = MAX(more_sound.expires_at, ?4) + ?5
         RETURNING expires_at`,
      )
        .bind(user.tg_id, username.toLowerCase(), username, now, MORE_SOUND_SEC)
        .first<{ expires_at: number }>();
      return row?.expires_at ?? now + MORE_SOUND_SEC;
    },
  });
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
