import type { Env } from "../env";
import { resolveUserVideoState, userVideoStateStatements } from "../lib/entitlements";
import { requireUser, requireUserBatch } from "../lib/guard";
import { isRoomClosedForUser, loadOnShowView, persistOnShowView } from "../lib/onshow";
import { HttpError, json, readJson } from "../lib/http";
import { debitForPurchase } from "../lib/wallet";
import { VIDEO_ID_RE } from "./stream";
import { extraVisibleFor } from "./extra";
import { isAdmin } from "../config";

export const STATE_ROUTE_RE = /^\/api\/videos\/([^/]+)\/state$/;

interface PricedVideoRow {
  kind: string;
  ticket_tokens: number | null;
  access: string;
  id: string;
  price: number;
  profile_id: string | null;
}

async function publishedVideo(db: D1Database, videoId: string): Promise<PricedVideoRow | null> {
  return db
    .prepare("SELECT id, price, profile_id, access, ticket_tokens, kind FROM videos WHERE id = ?1 AND is_published = 1")
    .bind(videoId)
    .first<PricedVideoRow>();
}

/**
 * POST /api/pay { videoId }
 * Wallet buy (owner decision 2026-12-09): deducts the video price from the
 * caller's balance and activates the entitlement immediately — the 24h window
 * still starts on first play issuance. The legacy per-video txn-id path is
 * retired; legacy pending rows still derive and decide via cf:/rj:.
 * Insufficient balance → 402 carrying balance + price so the UI routes to
 * top-up. The endpoint kept its name (mini app ships with the worker deploy).
 */
export async function handlePay(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const body = await readJson(req);

  const videoId = typeof body.videoId === "string" ? body.videoId : "";
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");

  const video = await publishedVideo(env.DB, videoId);
  if (!video) throw new HttpError(404, "not_found");

  if (video.access === "free") return json({ error: "free_video" }, 409);

  // D105 extra video: buyable only while the room is Offline for this buyer
  // (admins may buy anytime for preview); membership already opens it.
  if (video.kind === "extra") {
    if (user.member_until > now || isAdmin(user.tg_id)) {
      return json({ error: "already_open", state: "active" }, 409);
    }
    if (!video.profile_id || !(await extraVisibleFor(env, user.tg_id, video.profile_id, now))) {
      throw new HttpError(403, "extra_offline_only");
    }
  }

  // Closed room (D62): nothing can be bought from a room that is not On Show for this user.
  if (video.profile_id && video.ticket_tokens === null) {
    const onShow = await loadOnShowView(env.DB, user.tg_id, now);
    await persistOnShowView(env.DB, user.tg_id, onShow, now);
    if (isRoomClosedForUser(onShow, video.profile_id, user.tg_id)) throw new HttpError(403, "show_over");
  }

  if (video.ticket_tokens === null && user.member_until > now) return json({ error: "already_open", state: "active" }, 409);
  // D120: an active pass already opens this paid room — never sell it twice.
  if (video.kind !== "extra" && video.ticket_tokens === null && user.pass_until > now) {
    return json({ error: "already_open", state: "active" }, 409);
  }

  const result = await debitForPurchase(env.DB, {
    tgId: user.tg_id,
    videoId: video.id,
    price: video.price,
    botId: user.last_bot_id,
    now,
  });
  if (!result.ok) {
    if (result.reason === "insufficient_balance") {
      return json(
        { error: "insufficient_balance", balanceMmk: result.balanceMmk, priceMmk: video.price },
        402,
      );
    }
    return json({ error: "already_open", state: result.state }, 409);
  }

  return json(
    {
      entitlementId: result.entitlementId,
      videoId: video.id,
      state: "active",
      balanceMmk: result.balanceMmk,
    },
    201,
  );
}

/** GET /api/videos/:id/state — payment state for one video (locked/pending/active/expired/rejected). */
export async function handleState(req: Request, env: Env, now: number): Promise<Response> {
  const match = STATE_ROUTE_RE.exec(new URL(req.url).pathname);
  const videoId = match?.[1] ?? "";

  // The guard, the video and this viewer's entitlement rows in ONE D1 round trip (D46).
  // This route is polled while a payment is confirming, so each trip from Myanmar to the
  // database region delays the moment the unlock shows up.
  const { user, results } = await requireUserBatch(req, env, now, (tgId) => [
    env.DB.prepare("SELECT id, price, kind, ticket_tokens, access FROM videos WHERE id = ?1 AND is_published = 1").bind(videoId),
    ...userVideoStateStatements(env.DB, tgId, videoId),
  ]);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");

  const video = (results[0]?.results as PricedVideoRow[] | undefined)?.[0];
  if (!video) throw new HttpError(404, "not_found");

  const state = await resolveUserVideoState(
    env.DB,
    (results[1]?.results as Parameters<typeof resolveUserVideoState>[1][] | undefined)?.[0] ?? null,
    (results[2]?.results as Parameters<typeof resolveUserVideoState>[2][] | undefined)?.[0] ?? null,
    now,
  );
  // D120: the pass reads as active on paid-show rooms (never ticket/extra).
  const passActive =
    video.kind !== "extra" &&
    video.ticket_tokens === null &&
    video.access !== "free" &&
    user.pass_until > now;
  return json({
    videoId: video.id,
    state: passActive ? "active" : state.state,
    entitlementId: state.entitlementId,
    startedAt: state.startedAt,
    expiresAt: passActive
      ? Math.max(user.pass_until, state.expiresAt ?? 0)
      : state.expiresAt,
    confirmedAt: state.confirmedAt,
  });
}
