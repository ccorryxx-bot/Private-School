import type { Env } from "../env";
import {
  buildEntitlementStates,
  entitlementStateStatements,
  saveProgress,
} from "../lib/entitlements";
import { requireUser, requireUserBatch } from "../lib/guard";
import { FREE_DONE_RATIO, lockFreeView } from "../lib/free-views";
import { isAdmin } from "../config";
import { HttpError, json, readJson } from "../lib/http";
import { parsePaymentInfo, paymentInfoStatement } from "../lib/settings";
import { parsePassPrice, passDto, passPriceStatement } from "../lib/all-access";
import {
  parseWatermarkDefault,
  resolveWatermark,
  watermarkDefaultStatement,
  WATERMARK_URL,
} from "../lib/watermark";
import {
  ON_SHOW_STATEMENT_COUNT,
  loadOnShowView,
  onShowStatements,
  onShowViewFromResults,
  persistOnShowView,
} from "../lib/onshow";
import { profilePicUrl } from "../lib/profile-pic";
import { loungeDay, loungeYesterday } from "../lib/lounge";
import { MAX_SKIPS_PER_DAY, nextRoomAfterSkip, resolveAssignment, type AssignmentRow } from "../lib/assigned-room";
import { resolveRange } from "../lib/range";
import { VIDEO_ID_RE } from "./stream";

export const POSTER_ROUTE_RE = /^\/poster\/([^/]+)$/;
export const CLIP_ROUTE_RE = /^\/clip\/([^/]+)$/;
export const PROFILE_PIC_ROUTE_RE = /^\/profile-pic\/([^/]+)$/;
export const PROFILE_BG_ROUTE_RE = /^\/profile-bg\/([^/]+)$/;
export const PROFILE_ID_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;
/** Synthetic catalog group id for published videos without a profile (D15). */
export const ALL_VIDEOS_PROFILE_ID = "__all__";
export const ALL_VIDEOS_PROFILE_NAME = "ဗီဒီယိုအားလုံး";

/** Content labels (0009): one optional label per profile/video, NULL = unlabeled. */
export type ContentLabel = "ai-generation" | "classic" | "honors";
export const CONTENT_LABELS: ContentLabel[] = ["ai-generation", "classic", "honors"];

export function isContentLabel(value: unknown): value is ContentLabel {
  return value === "ai-generation" || value === "classic" || value === "honors";
}

interface CatalogRow {
  access: string;
  ticket_tokens: number | null;
  locked_until: number | null;
  id: string;
  title: string;
  price: number;
  currency: string;
  duration_sec: number;
  preview_sec: number;
  poster_key: string | null;
  clip_key: string | null;
  profile_id: string | null;
  label: string | null;
  created_at: number;
  position_sec: number | null;
  /** Per-video glass logo overlay (0010/0011/0012), sized as % of the video frame. */
  logo_width_pct: number;
  logo_height_pct: number;
  logo_opacity: number;
  logo_bottom_pct: number;
  logo_right_pct: number;
  /** Per-video watermark override (0016); NULL = follow the saved default. */
  wm_opacity: number | null;
  wm_logo_pct: number | null;
  wm_url_pct: number | null;
  /** Fullscreen orientation (0020): 'auto' | 'landscape'. */
  fs_orientation: string;
}

interface CatalogVideo {
  /** Ticket Show price in tokens; null for every other video. */
  ticketTokens: number | null;
  id: string;
  title: string;
  price: number;
  currency: string;
  durationSec: number;
  previewSec: number;
  posterUrl: string | null;
  /** Silent 3-6 s loop for On Show rooms (0018); null = none (older videos). */
  clipUrl: string | null;
  profileId: string | null;
  label: ContentLabel | null;
  createdAt: number;
  state: string;
  startedAt: number | null;
  expiresAt: number | null;
  /** D124 My Shows: individually bought (own entitlement), as opposed to
   * pass/membership coverage folded into state/expiresAt above. */
  owned: boolean;
  /** Own entitlement expiry; null while owned but window not started. */
  ownedExpiresAt: number | null;
  positionSec: number;
  logoWidthPct: number;
  logoHeightPct: number;
  logoOpacity: number;
  logoBottomPct: number;
  logoRightPct: number;
  /** D39 side-alternating watermark, already resolved (override ?? default). */
  watermark: { opacity: number; logoPct: number; urlPct: number; url: string };
  /** 'landscape' = the player locks the screen to landscape in fullscreen; 'auto' = as before. */
  fsOrientation: "auto" | "landscape";
  /** D72: 'free' videos have no price or preview gate. */
  access: "paid" | "free";
  /** Seconds until this viewer may watch a free video again; 0 = open. */
  freeLockSec: number;
}

/**
 * GET /api/videos
 * Published catalog with the caller's own payment state per video and their
 * resume position. Never exposes storage keys, preview byte limits, or anyone
 * else's entitlement data. paymentInfo is the dashboard-managed settings
 * object (empty strings until the owner fills it in), and balanceMmk is the
 * caller's wallet balance for the catalog header.
 */
export async function handleCatalog(req: Request, env: Env, now: number): Promise<Response> {
  // One D1 round trip for the guard AND every read the catalog needs (D46). It used to
  // be guard -> videos -> (entitlements closed -> open) in sequence: four long trips
  // from Myanmar to the database region before the first byte.
  const { user, results } = await requireUserBatch(req, env, now, (tgId) => [
    env.DB.prepare(
      `SELECT v.id, v.title, v.price, v.currency, v.duration_sec, v.preview_sec, v.poster_key, v.clip_key,
              v.profile_id, v.label, v.created_at, p.position_sec,
              v.logo_width_pct, v.logo_height_pct, v.logo_opacity, v.logo_bottom_pct, v.logo_right_pct,
              v.wm_opacity, v.wm_logo_pct, v.wm_url_pct, v.fs_orientation, v.access, v.ticket_tokens, f.locked_until
         FROM videos v
         LEFT JOIN free_views f ON f.video_id = v.id AND f.tg_id = ?1
         LEFT JOIN progress p ON p.video_id = v.id AND p.tg_id = ?1
        WHERE v.is_published = 1 AND v.kind = 'room'
        ORDER BY v.created_at DESC`,
    ).bind(tgId),
    env.DB.prepare(
      "SELECT id, name, pic_key, bg_key, label, bio, last_seen_at FROM profiles ORDER BY sort_order ASC, created_at ASC, id ASC",
    ),
    // D100: which profiles this user already bought First Access for.
    env.DB.prepare("SELECT profile_id FROM first_access WHERE tg_id = ?1").bind(tgId),
    ...entitlementStateStatements(env.DB, tgId),
    paymentInfoStatement(env.DB),
    watermarkDefaultStatement(env.DB),
    passPriceStatement(env.DB),
    // D158: today's + yesterday's assigned room (one statement, same batch).
    env.DB.prepare(
      "SELECT day, profile_id, skips_used FROM room_assignments WHERE tg_id = ?1 AND day IN (?2, ?3)",
    ).bind(tgId, loungeDay(now), loungeYesterday(now)),
    ...onShowStatements(env.DB, tgId, now),
  ]);
  const [videosRes, profilesRes, firstAccessRes, closedRes, openRes, paymentRes, wmRes, passRes, assignRes] = results;
  const firstAccessIds = new Set(
    ((firstAccessRes?.results ?? []) as { profile_id: string }[]).map((r) => r.profile_id),
  );
  // On Show (D62): which rooms are On Show for this user, from the same round trip.
  const onShow = onShowViewFromResults(results, results.length - ON_SHOW_STATEMENT_COUNT, now);
  await persistOnShowView(env.DB, user.tg_id, onShow, now);
  const videos = { results: (videosRes?.results ?? []) as CatalogRow[] };
  const profileRows = (profilesRes?.results ?? []) as {
    id: string;
    name: string;
    pic_key: string | null;
    label: string | null;
    bg_key: string | null;
    bio: string | null;
    last_seen_at: number | null;
  }[];
  const states = await buildEntitlementStates(
    env.DB,
    (closedRes?.results ?? []) as Parameters<typeof buildEntitlementStates>[1],
    (openRes?.results ?? []) as Parameters<typeof buildEntitlementStates>[2],
    now,
  );
  const paymentInfo = parsePaymentInfo((paymentRes?.results ?? []) as { key: string; value: string }[]);
  const wmDefault = parseWatermarkDefault((wmRes?.results ?? []) as { key: string; value: string }[]);
  const wmUrl = WATERMARK_URL;

  const catalogVideos: CatalogVideo[] = videos.results.map((v) => {
    const st = states.get(v.id);
    const member = v.ticket_tokens === null && user.member_until > now;
    // D120: pass opens paid-show rooms in the catalog exactly like membership,
    // but never Ticket Shows (and catalog rows are room kind only).
    const pass = v.ticket_tokens === null && v.access !== "free" && user.pass_until > now;
    return {
      ticketTokens: v.ticket_tokens,
      id: v.id,
      title: v.title,
      price: v.price,
      currency: v.currency,
      durationSec: v.duration_sec,
      previewSec: v.preview_sec,
      posterUrl: v.poster_key ? `/poster/${v.id}` : null,
      clipUrl: v.clip_key ? `/clip/${v.id}` : null,
      profileId: v.profile_id ?? null,
      label: isContentLabel(v.label) ? v.label : null,
      createdAt: v.created_at,
      state: member || pass ? "active" : (st?.state ?? "locked"),
      owned: st?.state === "active",
      ownedExpiresAt: st?.state === "active" ? st.expiresAt : null,
      startedAt: st?.startedAt ?? null,
      expiresAt: member
        ? user.member_until
        : pass
          ? Math.max(user.pass_until, st?.expiresAt ?? 0)
          : (st?.expiresAt ?? null),
      positionSec: v.position_sec ?? 0,
      logoWidthPct: v.logo_width_pct ?? 28,
      logoHeightPct: v.logo_height_pct ?? 13,
      logoOpacity: v.logo_opacity ?? 1,
      logoBottomPct: v.logo_bottom_pct ?? 4,
      logoRightPct: v.logo_right_pct ?? 3.5,
      watermark: (({ opacity, logoPct, urlPct, url }) => ({ opacity, logoPct, urlPct, url }))(
        resolveWatermark(
          {
            wm_opacity: v.wm_opacity ?? null,
            wm_logo_pct: v.wm_logo_pct ?? null,
            wm_url_pct: v.wm_url_pct ?? null,
          },
          wmDefault,
          wmUrl,
        ),
      ),
      fsOrientation: v.fs_orientation === "landscape" ? "landscape" : "auto",
      access: v.access === "free" ? "free" : "paid",
      freeLockSec:
        v.access === "free" && !member && st?.state !== "active" && !isAdmin(user.tg_id)
          ? Math.max(0, (v.locked_until ?? 0) - now)
          : 0,
    };
  });

  // D15 grouping: profiles with at least one published video, plus a synthetic
  // "All Videos" group holding every published video without a (matched)
  // profile — published videos must never be silently hidden.
  const groups = new Map<
    string,
    {
      id: string;
      name: string;
      picUrl: string | null;
      bgUrl: string | null;
      label: ContentLabel | null;
      bio: string | null;
      lastSeenAt: number | null;
      videos: CatalogVideo[];
    }
  >();
  for (const p of profileRows) {
    groups.set(p.id, {
      id: p.id,
      name: p.name,
      picUrl: profilePicUrl(p.id, p.pic_key),
      bgUrl: profilePicUrl(p.id, p.bg_key, "profile-bg"),
      label: isContentLabel(p.label) ? p.label : null,
      bio: p.bio,
      lastSeenAt: p.last_seen_at,
      videos: [],
    });
  }
  const unassigned: CatalogVideo[] = [];
  for (const video of catalogVideos) {
    const group = video.profileId ? groups.get(video.profileId) : undefined;
    if (group) group.videos.push(video);
    else unassigned.push(video);
  }
  const profiles = [...groups.values()]
    .filter((g) => g.videos.length > 0)
    .map((g) => ({
      id: g.id,
      name: g.name,
      picUrl: g.picUrl,
      bgUrl: g.bgUrl,
      label: g.label,
      bio: g.bio,
      // Real last-seen only (D81): admin-set stamp, else her newest video.
      lastSeenAt: g.lastSeenAt ?? g.videos[0]?.createdAt ?? null,
      firstAccess: firstAccessIds.has(g.id),
      // Only sent while the feature is on; the mini app treats a missing flag as "not decided".
      ...(onShow.enabled
        ? {
            onShow: g.videos.every((v) => v.ticketTokens !== null)
              ? true
              : g.videos.every((v) => v.access === "free")
              ? g.videos.some((v) => v.freeLockSec === 0)
              : onShow.ids.includes(g.id),
            // D126: entrant not in yesterday's lineup.
            isNew: onShow.newIds.includes(g.id),
          }
        : {}),
      videoCount: g.videos.length,
      videos: g.videos,
    }));
  if (unassigned.length > 0) {
    profiles.push({
      id: ALL_VIDEOS_PROFILE_ID,
      name: ALL_VIDEOS_PROFILE_NAME,
      picUrl: null,
      bgUrl: null,
      label: null,
      bio: null,
      lastSeenAt: null,
      firstAccess: false,
      ...(onShow.enabled ? { onShow: false } : {}),
      videoCount: unassigned.length,
      videos: unassigned,
    });
  }

  // D158 1-user-1-room: assigned room from today's lineup. Null (lineup
  // empty / On Show off) = mini app falls back to the previous rooms list.
  const lineupIds = onShow.enabled
    ? onShow.ids.filter((id) => profiles.some((g) => g.id === id))
    : [];
  const assigned = resolveAssignment({
    lineupIds,
    tgId: user.tg_id,
    day: loungeDay(now),
    rows: (assignRes?.results ?? []) as AssignmentRow[],
  });
  if (assigned?.persist) {
    await env.DB.prepare(
      `INSERT INTO room_assignments (tg_id, day, profile_id, skips_used, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (tg_id, day) DO UPDATE SET profile_id = excluded.profile_id, updated_at = excluded.updated_at`,
    ).bind(user.tg_id, loungeDay(now), assigned.profileId, MAX_SKIPS_PER_DAY - assigned.skipsLeft, now).run();
  }

  return json({
    assignedRoom: assigned
      ? { profileId: assigned.profileId, skipsLeft: assigned.skipsLeft, lineupIds }
      : null,
    videos: catalogVideos,
    profiles,
    onShowEnabled: onShow.enabled,
    pass: passDto(
      parsePassPrice((passRes?.results ?? []) as { key: string; value: string }[]),
      user.pass_until,
      now,
    ),
    // D124: membership banner on My Shows (null = no active membership).
    memberUntil: user.member_until > now ? user.member_until : null,
    balanceMmk: user.balance_mmk,
    paymentInfo,
  });
}

/**
 * POST /api/progress { videoId, positionSec }
 * Saves the resume position (read back by /play). Positions past the duration
 * are clamped — a player racing the end-of-video event must not 400.
 */
export async function handleProgress(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const body = await readJson(req);

  const videoId = typeof body.videoId === "string" ? body.videoId : "";
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");

  const raw = body.positionSec;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new HttpError(400, "bad_position");
  }

  const video = await env.DB.prepare(
    `SELECT id, duration_sec, access,
            EXISTS(SELECT 1 FROM entitlements e WHERE e.video_id = videos.id AND e.tg_id = ?2
                      AND e.status = 'active' AND (e.expires_at IS NULL OR e.expires_at > ?3)) AS bought
       FROM videos WHERE id = ?1 AND is_published = 1`,
  )
    .bind(videoId, user.tg_id, now)
    .first<{ id: string; duration_sec: number; access: string; bought: number }>();
  if (!video) throw new HttpError(404, "not_found");

  let position = Math.min(raw, video.duration_sec);
  // Free video watched to the end (D72): lock it and reset resume, so the next round starts at 0.
  if (video.access === "free" && !video.bought && user.member_until <= now && !isAdmin(user.tg_id) && position >= video.duration_sec * FREE_DONE_RATIO) {
    await lockFreeView(env.DB, user.tg_id, video.id, now);
    position = 0;
  }
  await saveProgress(env.DB, user.tg_id, video.id, position, now);
  return json({ ok: true });
}

/**
 * GET /poster/:id
 * Public thumbnail for published videos only. A poster is not paid bytes and
 * an <img> tag cannot send the Bearer session header, so this route is
 * unauthenticated by design (unpublished ids 404, so drafts stay hidden).
 */
export async function handlePoster(req: Request, env: Env, videoId: string): Promise<Response> {
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");
  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");

  const video = await env.DB.prepare(
    "SELECT poster_key FROM videos WHERE id = ?1 AND is_published = 1",
  )
    .bind(videoId)
    .first<{ poster_key: string | null }>();
  if (!video?.poster_key) throw new HttpError(404, "not_found");

  const obj = await env.MEDIA.get(video.poster_key);
  if (!obj) throw new HttpError(404, "not_found");

  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Length": String(obj.size),
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * GET /clip/:id
 * Public silent 3-6 s loop for a published video (0018), shown on top of the poster in
 * "On Show" rooms. Like the poster it is a teaser, not paid bytes, and a <video> tag sends
 * no Bearer header, so it is unauthenticated (drafts 404). iPhone WebViews refuse to play
 * a <video> whose server ignores Range, so this honours Range (206) even though the file
 * is tiny; no Range header gets the whole file with 200.
 */
export async function handleClip(req: Request, env: Env, videoId: string): Promise<Response> {
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");
  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");

  const video = await env.DB.prepare(
    "SELECT clip_key FROM videos WHERE id = ?1 AND is_published = 1",
  )
    .bind(videoId)
    .first<{ clip_key: string | null }>();
  if (!video?.clip_key) throw new HttpError(404, "not_found");

  const head = await env.MEDIA.head(video.clip_key);
  if (!head) throw new HttpError(404, "not_found");

  const base = {
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Cache-Control": "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  };
  const rangeHeader = req.headers.get("Range");
  const resolved = resolveRange(rangeHeader, head.size, null);
  if (!resolved.ok) {
    return new Response(null, {
      status: 416,
      headers: { ...base, "Content-Range": `bytes */${head.size}`, "Content-Length": "0" },
    });
  }

  const length = resolved.end - resolved.start + 1;
  const obj = await env.MEDIA.get(video.clip_key, { range: { offset: resolved.start, length } });
  if (!obj) throw new HttpError(404, "not_found");

  const partial = rangeHeader !== null;
  return new Response(obj.body, {
    status: partial ? 206 : 200,
    headers: {
      ...base,
      "Content-Length": String(length),
      ...(partial ? { "Content-Range": `bytes ${resolved.start}-${resolved.end}/${head.size}` } : {}),
    },
  });
}

const PIC_CONTENT_TYPE_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/**
 * GET /profile-pic/:id
 * Public profile picture, same rationale as /poster/:id: a picture is not
 * paid bytes and an <img> tag cannot send the Bearer session header. Ids are
 * unguessable slugs; unknown profiles and profiles without a pic 404. The
 * content type comes from the stored key's extension (chosen server-side at
 * upload from the validated upload type), never from the client.
 */
export async function handleProfilePic(
  req: Request,
  env: Env,
  profileId: string,
  column: "pic_key" | "bg_key" = "pic_key",
): Promise<Response> {
  if (!PROFILE_ID_RE.test(profileId)) throw new HttpError(404, "not_found");
  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");

  const profile = await env.DB.prepare(`SELECT ${column} AS pic_key FROM profiles WHERE id = ?1`)
    .bind(profileId)
    .first<{ pic_key: string | null }>();
  if (!profile?.pic_key) throw new HttpError(404, "not_found");

  const obj = await env.MEDIA.get(profile.pic_key);
  if (!obj) throw new HttpError(404, "not_found");

  const dot = profile.pic_key.lastIndexOf(".");
  const ext = dot >= 0 ? profile.pic_key.slice(dot).toLowerCase() : "";
  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": PIC_CONTENT_TYPE_BY_EXT[ext] ?? "application/octet-stream",
      "Content-Length": String(obj.size),
      // Every pic URL the apps use carries ?v=<hash of the object key> (lib/profile-pic.ts) and
      // every upload gets a new key, so a given URL never changes content: cache it for good (D65).
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * POST /api/room/skip (D158): use today's one skip to move to the next
 * lineup room. Idempotent past the limit: skipsLeft 0 = stays put.
 */
export async function handleRoomSkip(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const day = loungeDay(now);
  const [onShow, rowsRes] = await Promise.all([
    loadOnShowView(env.DB, user.tg_id, now),
    env.DB.prepare(
      "SELECT day, profile_id, skips_used FROM room_assignments WHERE tg_id = ?1 AND day IN (?2, ?3)",
    ).bind(user.tg_id, day, loungeYesterday(now)).all<AssignmentRow>(),
  ]);
  const lineupIds = onShow.enabled ? onShow.ids : [];
  const current = resolveAssignment({ lineupIds, tgId: user.tg_id, day, rows: rowsRes.results ?? [] });
  if (!current) return json({ assignedRoom: null });
  if (current.skipsLeft <= 0) {
    return json({ assignedRoom: { profileId: current.profileId, skipsLeft: 0, lineupIds } });
  }
  const next = nextRoomAfterSkip(lineupIds, current.profileId);
  if (!next) {
    return json({ assignedRoom: { profileId: current.profileId, skipsLeft: current.skipsLeft, lineupIds } });
  }
  await env.DB.prepare(
    `INSERT INTO room_assignments (tg_id, day, profile_id, skips_used, updated_at)
     VALUES (?1, ?2, ?3, 1, ?4)
     ON CONFLICT (tg_id, day) DO UPDATE SET profile_id = excluded.profile_id,
       skips_used = room_assignments.skips_used + 1, updated_at = excluded.updated_at`,
  ).bind(user.tg_id, day, next, now).run();
  return json({
    assignedRoom: { profileId: next, skipsLeft: current.skipsLeft - 1, lineupIds },
  });
}
