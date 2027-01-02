import type { Env } from "./env";
import { redispatchStalledQueue } from "./lib/queue-retry";
import { corsHeaders, HttpError, json } from "./lib/http";
import { handleAgeConfirm, handleAuth, handleMe, handleRefresh } from "./routes/auth";
import { handleAdmin } from "./routes/admin";
import { handleCreateStarOrder, handleStarOrderState, STAR_ORDER_ROUTE_RE } from "./routes/stars";
import { handlePay, handleState, STATE_ROUTE_RE } from "./routes/payments";
import {
  COMMENTS_ROUTE_RE,
  handleListComments,
  handlePostComment,
} from "./routes/comments";
import { handleBtcQuote, handleCreateTopup, handleTip, handleTopupState, handleWallet, TOPUP_STATE_ROUTE_RE } from "./routes/wallet";
import { handleFirstAccess, handleLoveNote } from "./routes/offshow";
import { handleLounge, handleLoungeCheckin, handleLoungePollVote, handleLoungeRemind, handleLoungeSuperVote, handleRoomStat } from "./routes/lounge";
import { handlePassBuy } from "./routes/pass";
import { createTgApi } from "./bot/tg-api";
import { dispatchShowReminders } from "./lib/showtime";
import {
  deletePreviousBroadcasts,
  dispatchBroadcast,
  inBroadcastDeleteWindow,
  inBroadcastWindow,
} from "./lib/broadcast";
import { loadOnShowView } from "./lib/onshow";
import { ensurePollWinner, loungeDay } from "./lib/lounge";
import { mainBotId } from "./lib/bots";
import {
  EXTRA_LIST_ROUTE_RE,
  EXTRA_PHOTO_FULL_ROUTE_RE,
  EXTRA_PHOTO_THUMB_ROUTE_RE,
  EXTRA_PHOTO_UNLOCK_ROUTE_RE,
  handleExtraList,
  handleExtraPhotoFull,
  handleExtraPhotoThumb,
  handleExtraPhotoUnlock,
} from "./routes/extra";
import {
  CLIP_ROUTE_RE,
  handleCatalog,
  handleRoomSkip,
  handleClip,
  handlePoster,
  handleProfilePic,
  handleProgress,
  POSTER_ROUTE_RE,
  PROFILE_PIC_ROUTE_RE,
  PROFILE_BG_ROUTE_RE,
} from "./routes/videos";
import {
  handlePlay,
  handleStream,
  handleStreamHeartbeat,
  handleStreamRelease,
  PLAY_ROUTE_RE,
  STREAM_ROUTE_RE,
  STREAM_SESSION_ROUTE_RE,
} from "./routes/stream";
import type { StreamKind } from "./lib/stream-token";
import { apiServerTiming, logApiTiming, withDbMetrics, type DbMetrics } from "./lib/db-metrics";
import { handleHls, HLS_ROUTE_RE } from "./routes/hls";
import { handleTrack } from "./routes/track";
import {
  handleMoreBoost,
  handleMoreComments,
  handleMoreLive,
  handleMoreStatus,
  handlePostMoreComment,
} from "./routes/more";
import { handleSupportChat, handleSupportChip } from "./routes/support";
import { purgeClientEvents } from "./lib/client-events";
import {
  defaultDeps,
  handleRouterAdminActions,
  handleSetup,
  handleWebhook,
  type Deps,
} from "./routes/telegram";

type Handler = (req: Request, env: Env, now: number, deps: Deps) => Promise<Response>;

const routes: Record<string, Handler> = {
  "POST /api/auth": handleAuth,
  "POST /api/session/refresh": handleRefresh,
  "GET /api/me": handleMe,
  "POST /api/age-confirm": handleAgeConfirm,
  "POST /api/pay": handlePay,
  "POST /api/topups": handleCreateTopup,
  "POST /api/topups/btc-quote": handleBtcQuote,
  "POST /api/tip": handleTip,
  "POST /api/first-access": handleFirstAccess,
  "POST /api/love-note": handleLoveNote,
  "GET /api/lounge": handleLounge,
  // D135 More tab live grid; D141 Boost (D142: fullscreen+sound free).
  "GET /api/more/live": handleMoreLive,
  // D147 private/ticket handling: room status lookup + tap revalidate.
  "GET /api/more/status": handleMoreStatus,
  "POST /api/more/boost": handleMoreBoost,
  // D146 own-UI Live Chat under the More room (our users only).
  "GET /api/more/comments": handleMoreComments,
  "POST /api/more/comments": handlePostMoreComment,
  // D143 Support FAB chat (Workers AI, FAQ-grounded, graceful fallback).
  "POST /api/support/chat": handleSupportChat,
  // D153 quick-chip auto-replies: record-only, never calls the AI.
  "POST /api/support/chip": handleSupportChip,
  "POST /api/lounge/poll/vote": handleLoungePollVote,
  "POST /api/lounge/poll/super-vote": handleLoungeSuperVote,
  "POST /api/lounge/remind": handleLoungeRemind,
  "POST /api/lounge/checkin": handleLoungeCheckin,
  "POST /api/pass/buy": handlePassBuy,
  "POST /api/rooms/stat": handleRoomStat,
  "GET /api/wallet": handleWallet,
  "POST /api/stars/orders": handleCreateStarOrder,
  "POST /api/progress": handleProgress,
  "GET /api/videos": handleCatalog,
  "POST /api/room/skip": handleRoomSkip,
  // D51: public client tracking beacon (no auth, strict validation, always 204).
  "POST /track": handleTrack,
  "GET /tg/setup": handleSetup,
  // admin-router forwards payment-notice taps here (header-secret protected).
  "POST /api/telegram/admin-actions": handleRouterAdminActions,
};

const WEBHOOK_PREFIX = "/tg/webhook/";

function misconfigured(env: Env): boolean {
  if (!env.BOT_TOKEN) return true;
  // SESSION_SECRET is optional (derived from BOT_TOKEN). If given, it must be strong.
  return Boolean(env.SESSION_SECRET) && (env.SESSION_SECRET as string).length < 32;
}

export async function handle(
  req: Request,
  env: Env,
  now: number,
  deps?: Deps,
): Promise<Response> {
  const cors = corsHeaders(req, env);

  try {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    if (misconfigured(env)) {
      console.error("misconfigured: BOT_TOKEN missing, or SESSION_SECRET shorter than 32 chars");
      throw new HttpError(500, "misconfigured");
    }

    const resolved = deps ?? defaultDeps(env);
    const { pathname } = new URL(req.url);

    // D46: count the sequential D1 round trips of every /api/* request. Media routes keep
    // the raw binding (their memo is keyed by it) and have their own Server-Timing.
    const startedAt = Date.now();
    const apiRoute = pathname.startsWith("/api/");
    const metrics: DbMetrics = { calls: 0, ms: 0 };
    const apiEnv = apiRoute ? withDbMetrics(env, metrics) : env;

    let res: Response;
    if (req.method === "POST" && pathname.startsWith(WEBHOOK_PREFIX)) {
      res = await handleWebhook(req, env, now, resolved, pathname.slice(WEBHOOK_PREFIX.length));
    } else if (pathname === "/admin" || pathname.startsWith("/admin/")) {
      res = await handleAdmin(req, env, now, pathname, resolved);
    } else if (
      req.method === "POST" &&
      PLAY_ROUTE_RE.test(pathname)
    ) {
      res = await handlePlay(req, apiEnv, now);
    } else if (req.method === "POST" && STREAM_SESSION_ROUTE_RE.test(pathname)) {
      const action = STREAM_SESSION_ROUTE_RE.exec(pathname)?.[1];
      res =
        action === "release"
          ? await handleStreamRelease(req, apiEnv, now)
          : await handleStreamHeartbeat(req, apiEnv, now);
    } else if (req.method === "GET" && STREAM_ROUTE_RE.test(pathname)) {
      const streamMatch = STREAM_ROUTE_RE.exec(pathname);
      res = await handleStream(
        req,
        env,
        now,
        (streamMatch?.[2] ?? "full") as StreamKind,
        streamMatch?.[1] ?? "",
      );
    } else if (req.method === "GET" && HLS_ROUTE_RE.test(pathname)) {
      const hlsMatch = HLS_ROUTE_RE.exec(pathname);
      res = await handleHls(req, env, now, hlsMatch?.[1] ?? "", hlsMatch?.[2] ?? "");
    } else if (req.method === "GET" && EXTRA_LIST_ROUTE_RE.test(pathname)) {
      res = await handleExtraList(req, apiEnv, now);
    } else if (req.method === "POST" && EXTRA_PHOTO_UNLOCK_ROUTE_RE.test(pathname)) {
      res = await handleExtraPhotoUnlock(req, apiEnv, now);
    } else if (req.method === "GET" && EXTRA_PHOTO_THUMB_ROUTE_RE.test(pathname)) {
      res = await handleExtraPhotoThumb(req, env, EXTRA_PHOTO_THUMB_ROUTE_RE.exec(pathname)?.[1] ?? "");
    } else if (req.method === "GET" && EXTRA_PHOTO_FULL_ROUTE_RE.test(pathname)) {
      res = await handleExtraPhotoFull(req, env, now, EXTRA_PHOTO_FULL_ROUTE_RE.exec(pathname)?.[1] ?? "");
    } else if (req.method === "GET" && STATE_ROUTE_RE.test(pathname)) {
      res = await handleState(req, apiEnv, now);
    } else if (req.method === "GET" && COMMENTS_ROUTE_RE.test(pathname)) {
      res = await handleListComments(req, apiEnv, now);
    } else if (req.method === "POST" && COMMENTS_ROUTE_RE.test(pathname)) {
      res = await handlePostComment(req, apiEnv, now);
    } else if (req.method === "GET" && TOPUP_STATE_ROUTE_RE.test(pathname)) {
      res = await handleTopupState(req, apiEnv, now);
    } else if (req.method === "GET" && STAR_ORDER_ROUTE_RE.test(pathname)) {
      res = await handleStarOrderState(req, apiEnv, now);
    } else if (req.method === "GET" && POSTER_ROUTE_RE.test(pathname)) {
      res = await handlePoster(req, env, POSTER_ROUTE_RE.exec(pathname)?.[1] ?? "");
    } else if (req.method === "GET" && CLIP_ROUTE_RE.test(pathname)) {
      res = await handleClip(req, env, CLIP_ROUTE_RE.exec(pathname)?.[1] ?? "");
    } else if (req.method === "GET" && PROFILE_PIC_ROUTE_RE.test(pathname)) {
      res = await handleProfilePic(req, env, PROFILE_PIC_ROUTE_RE.exec(pathname)?.[1] ?? "");
    } else if (req.method === "GET" && PROFILE_BG_ROUTE_RE.test(pathname)) {
      res = await handleProfilePic(req, env, PROFILE_BG_ROUTE_RE.exec(pathname)?.[1] ?? "", "bg_key");
    } else {
      const handler = routes[`${req.method} ${pathname}`];
      if (!handler) throw new HttpError(404, "not_found");
      res = await handler(req, apiEnv, now, resolved);
    }

    if (apiRoute) {
      const totalMs = Date.now() - startedAt;
      res.headers.set("Server-Timing", apiServerTiming(metrics, totalMs));
      res.headers.set("Timing-Allow-Origin", "*");
      logApiTiming(req, pathname, res.status, metrics, totalMs);
    }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.code }, err.status, cors);
    // Pathname only: the query string carries stream tokens and must never be logged.
    const path = (() => {
      try {
        return new URL(req.url).pathname;
      } catch {
        return "unparseable";
      }
    })();
    console.error(
      "unhandled",
      JSON.stringify({
        method: req.method,
        path,
        name: err instanceof Error ? err.name : "unknown",
        message: err instanceof Error ? err.message.slice(0, 300) : undefined,
      }),
    );
    return json({ error: "internal" }, 500, cors);
  }
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    return handle(req, env, Math.floor(Date.now() / 1000));
  },
  /** Cron (wrangler.toml [triggers]): retry a lost processor dispatch (D36). */
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    try {
      const result = await redispatchStalledQueue(env, Math.floor(Date.now() / 1000));
      if (result !== "idle") console.log("queue_retry", result);
    } catch (err) {
      console.error("queue_retry_error", err instanceof Error ? err.message.slice(0, 200) : "unknown");
    }
    try {
      // D119: showtime reminders due in this cron window (claim-first, no duplicates).
      const reminders = await dispatchShowReminders(
        env.DB,
        createTgApi(env.BOT_TOKEN),
        Math.floor(Date.now() / 1000),
        env.MINI_APP_URL,
      );
      if (reminders.claimed > 0) console.log("show_reminders", JSON.stringify(reminders));
    } catch (err) {
      console.error("show_reminder_error", err instanceof Error ? err.message.slice(0, 200) : "unknown");
    }
    try {
      // D126: pre-generate today's lineup; 19:00-21:00 Yangon broadcast window.
      const now = Math.floor(Date.now() / 1000);
      await ensurePollWinner(env.DB, now);
      await loadOnShowView(env.DB, 0, now);
      // D132: from 18:50 Yangon (10 min before the broadcast) delete
      // yesterday's broadcast messages. Runs before the dispatch check so
      // the old message is gone before the new one lands; day<today guard
      // makes later ticks harmless leftover sweeps.
      if (inBroadcastDeleteWindow(now)) {
        try {
          const del = await deletePreviousBroadcasts(
            env.DB,
            createTgApi(env.BOT_TOKEN),
            loungeDay(now),
            now,
          );
          if (del.deleted > 0 || del.failed > 0) {
            console.log("broadcast_delete", JSON.stringify(del));
          }
        } catch (err) {
          // A deletion failure must never block the 19:00 broadcast below.
          console.error(
            "broadcast_delete_error",
            err instanceof Error ? err.message.slice(0, 200) : "unknown",
          );
        }
      }
      if (inBroadcastWindow(now)) {
        const b = await dispatchBroadcast(env.DB, createTgApi(env.BOT_TOKEN), now, {
          miniAppUrl: env.MINI_APP_URL,
          mainBotId: mainBotId(env),
        });
        if (b.claimed > 0 || b.status === "already_done") {
          console.log("lineup_broadcast", JSON.stringify(b));
        }
      }
    } catch (err) {
      console.error("lineup_broadcast_error", err instanceof Error ? err.message.slice(0, 200) : "unknown");
    }
    try {
      const removed = await purgeClientEvents(env, Math.floor(Date.now() / 1000));
      if (removed > 0) console.log("client_events_purged", removed);
    } catch (err) {
      console.error("client_events_purge_error", err instanceof Error ? err.message.slice(0, 200) : "unknown");
    }
  },
} satisfies ExportedHandler<Env>;
