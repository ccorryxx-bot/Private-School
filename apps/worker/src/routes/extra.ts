/**
 * D105 Extra Videos & Photos (owner request, 2026-12-24).
 *
 * Extra media shows ONLY while the room is Offline (closed for this viewer):
 * the list, the photo unlock and a locked extra play all enforce that on the
 * server, not just by hiding tabs in the mini app. Admins may always list
 * (preview). Extra videos are videos rows with kind='extra' (ticket_tokens =
 * the admin-set token price, fully paid, 3s hover clip teaser); they are
 * bought through the existing POST /api/pay and played through
 * POST /api/videos/:id/play, both with extra gates in payments.ts/stream.ts.
 * Unlock is permanent and Unlimited Membership opens extras (Fan Club style).
 * Extra photos live in extra_photos: a blurred thumb object is the public
 * teaser, the full image is served only with a signed photo token.
 */

import type { Env } from "../env";
import { isAdmin } from "../config";
import { requireUser } from "../lib/guard";
import { HttpError, json } from "../lib/http";
import { isRoomClosed, loadOnShowView, persistOnShowView } from "../lib/onshow";
import { streamSecret } from "../lib/secrets";
import { issueStreamToken, verifyStreamToken } from "../lib/stream-token";
import { debitForExtraPhoto, getBalance, TOKEN_MMK } from "../lib/wallet";
import { PROFILE_ID_RE } from "./videos";
import { VIDEO_ID_RE } from "./stream";

export const EXTRA_LIST_ROUTE_RE = /^\/api\/profiles\/([^/]+)\/extra$/;
export const EXTRA_PHOTO_UNLOCK_ROUTE_RE = /^\/api\/extra-photos\/([^/]+)\/unlock$/;
export const EXTRA_PHOTO_THUMB_ROUTE_RE = /^\/extra-photo\/([^/]+)\/thumb$/;
export const EXTRA_PHOTO_FULL_ROUTE_RE = /^\/extra-photo\/([^/]+)\/full$/;

interface ExtraVideoRow {
  id: string;
  title: string;
  ticket_tokens: number | null;
  duration_sec: number;
  poster_key: string | null;
  clip_key: string | null;
  owned: number;
}

interface ExtraPhotoRow {
  id: string;
  profile_id: string;
  caption: string;
  token_price: number;
  image_key: string;
  thumb_key: string;
  width: number | null;
  height: number | null;
  is_published: number;
  owned: number;
}

/**
 * True when extras may be shown/bought for this profile by this viewer:
 * the room is closed (Offline) for them, or they are an admin previewing.
 * When On Show is disabled nothing is ever closed, so extras stay hidden —
 * that is the spec ("Offline ဖြစ်နေချိန်မှသာ ပြရမယ်"), not a bug.
 */
export async function extraVisibleFor(
  env: Env,
  tgId: number,
  profileId: string,
  now: number,
): Promise<boolean> {
  if (isAdmin(tgId)) return true;
  const view = await loadOnShowView(env.DB, tgId, now);
  await persistOnShowView(env.DB, tgId, view, now);
  return isRoomClosed(view, profileId);
}

async function photoFullUrl(env: Env, tgId: number, photoId: string, now: number): Promise<string> {
  const { token } = await issueStreamToken(
    { u: tgId, v: photoId, k: "photo", lim: null },
    now,
    await streamSecret(env),
  );
  return `/extra-photo/${photoId}/full?t=${token}`;
}

/**
 * GET /api/profiles/:id/extra
 * Published extra videos + photos for one profile, with this viewer's owned
 * state. 403 extra_offline_only while the room is On Show for the caller, so
 * captions/prices/ids never reach an online viewer. Not folded into the
 * catalog payload: the mini app fetches it only on the Off Show profile.
 */
export async function handleExtraList(req: Request, env: Env, now: number): Promise<Response> {
  const profileId = EXTRA_LIST_ROUTE_RE.exec(new URL(req.url).pathname)?.[1] ?? "";
  const { user } = await requireUser(req, env, now);
  if (!PROFILE_ID_RE.test(profileId)) throw new HttpError(404, "not_found");

  const profile = await env.DB.prepare("SELECT id FROM profiles WHERE id = ?1")
    .bind(profileId)
    .first<{ id: string }>();
  if (!profile) throw new HttpError(404, "not_found");

  if (!(await extraVisibleFor(env, user.tg_id, profileId, now))) {
    throw new HttpError(403, "extra_offline_only");
  }

  const member = user.member_until > now;
  const admin = isAdmin(user.tg_id);

  const [videosRes, photosRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT v.id, v.title, v.ticket_tokens, v.duration_sec, v.poster_key, v.clip_key,
              EXISTS(SELECT 1 FROM entitlements e
                      WHERE e.video_id = v.id AND e.tg_id = ?2 AND e.status = 'active'
                        AND (e.expires_at IS NULL OR e.expires_at > ?3)) AS owned
         FROM videos v
        WHERE v.profile_id = ?1 AND v.kind = 'extra' AND v.is_published = 1
        ORDER BY v.created_at DESC, v.id DESC`,
    ).bind(profileId, user.tg_id, now),
    env.DB.prepare(
      `SELECT p.id, p.profile_id, p.caption, p.token_price, p.image_key, p.thumb_key,
              p.width, p.height, p.is_published,
              EXISTS(SELECT 1 FROM extra_photo_unlocks u
                      WHERE u.photo_id = p.id AND u.tg_id = ?2) AS owned
         FROM extra_photos p
        WHERE p.profile_id = ?1 AND p.is_published = 1
        ORDER BY p.created_at DESC, p.id DESC`,
    ).bind(profileId, user.tg_id),
  ]);

  const videos = ((videosRes?.results ?? []) as ExtraVideoRow[]).map((v) => {
    const owned = v.owned === 1;
    return {
      id: v.id,
      caption: v.title,
      tokens: v.ticket_tokens ?? 0,
      durationSec: v.duration_sec,
      posterUrl: v.poster_key ? `/poster/${v.id}` : null,
      clipUrl: v.clip_key ? `/clip/${v.id}` : null,
      owned,
      unlocked: owned || member || admin,
    };
  });

  const photos = [];
  for (const p of (photosRes?.results ?? []) as ExtraPhotoRow[]) {
    const owned = p.owned === 1;
    const unlocked = owned || member || admin || p.token_price === 0;
    photos.push({
      id: p.id,
      caption: p.caption,
      tokens: p.token_price,
      thumbUrl: `/extra-photo/${p.id}/thumb`,
      fullUrl: unlocked ? await photoFullUrl(env, user.tg_id, p.id, now) : null,
      width: p.width,
      height: p.height,
      owned,
      unlocked,
    });
  }

  return json({
    profileId,
    member,
    balanceMmk: user.balance_mmk,
    videos,
    photos,
  });
}

/**
 * POST /api/extra-photos/:id/unlock
 * Permanent per-photo unlock at the admin-set token price. Free photos,
 * members, admins and repeat unlocks are free and idempotent. A locked photo
 * can only be bought while the room is Offline for the buyer. Insufficient
 * balance -> 402 with balance + price so the mini app routes to the Top Up
 * page (D101: no popup outside the live room).
 */
export async function handleExtraPhotoUnlock(req: Request, env: Env, now: number): Promise<Response> {
  const photoId = EXTRA_PHOTO_UNLOCK_ROUTE_RE.exec(new URL(req.url).pathname)?.[1] ?? "";
  const { user } = await requireUser(req, env, now);
  if (!VIDEO_ID_RE.test(photoId)) throw new HttpError(404, "not_found");

  const photo = await env.DB.prepare(
    `SELECT p.id, p.profile_id, p.caption, p.token_price, p.image_key, p.thumb_key,
            p.width, p.height, p.is_published,
            EXISTS(SELECT 1 FROM extra_photo_unlocks u
                    WHERE u.photo_id = p.id AND u.tg_id = ?2) AS owned
       FROM extra_photos p
      WHERE p.id = ?1 AND p.is_published = 1`,
  )
    .bind(photoId, user.tg_id)
    .first<ExtraPhotoRow>();
  if (!photo) throw new HttpError(404, "not_found");

  const member = user.member_until > now;
  const free = photo.token_price === 0 || member || isAdmin(user.tg_id) || photo.owned === 1;
  if (free) {
    return json({
      photoId: photo.id,
      unlocked: true,
      already: true,
      balanceMmk: await getBalance(env.DB, user.tg_id),
      fullUrl: await photoFullUrl(env, user.tg_id, photo.id, now),
    });
  }

  if (!(await extraVisibleFor(env, user.tg_id, photo.profile_id, now))) {
    throw new HttpError(403, "extra_offline_only");
  }

  const result = await debitForExtraPhoto(env.DB, {
    tgId: user.tg_id,
    photoId: photo.id,
    tokens: photo.token_price,
    now,
  });
  if (!result.ok) {
    return json(
      {
        error: "insufficient_balance",
        balanceMmk: result.balanceMmk,
        priceMmk: photo.token_price * TOKEN_MMK,
        tokens: photo.token_price,
      },
      402,
    );
  }
  return json(
    {
      photoId: photo.id,
      unlocked: true,
      already: result.already,
      balanceMmk: result.balanceMmk,
      fullUrl: await photoFullUrl(env, user.tg_id, photo.id, now),
    },
    result.already ? 200 : 201,
  );
}

/**
 * GET /extra-photo/:id/thumb
 * Public blurred teaser for a published extra photo (like /poster/:id: an
 * <img> sends no Bearer header, and the thumb object is blurred by
 * construction, so it leaks no paid bytes). Drafts 404.
 */
export async function handleExtraPhotoThumb(req: Request, env: Env, photoId: string): Promise<Response> {
  void req;
  if (!VIDEO_ID_RE.test(photoId)) throw new HttpError(404, "not_found");
  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");
  const photo = await env.DB.prepare(
    "SELECT thumb_key FROM extra_photos WHERE id = ?1 AND is_published = 1",
  )
    .bind(photoId)
    .first<{ thumb_key: string }>();
  if (!photo?.thumb_key) throw new HttpError(404, "not_found");
  const obj = await env.MEDIA.get(photo.thumb_key);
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
 * GET /extra-photo/:id/full?t=
 * The paid image. The signed photo token (bound to user + photo, 2h) is the
 * entitlement check, exactly like a stream token: no token, no bytes.
 * private/no-store, never shared-cached.
 */
export async function handleExtraPhotoFull(req: Request, env: Env, now: number, photoId: string): Promise<Response> {
  if (!VIDEO_ID_RE.test(photoId)) throw new HttpError(404, "not_found");
  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");
  const token = new URL(req.url).searchParams.get("t") ?? "";
  const claims = await verifyStreamToken(token, await streamSecret(env), now, {
    videoId: photoId,
    kind: "photo",
  });
  if (!claims) throw new HttpError(403, "photo_locked");
  const photo = await env.DB.prepare(
    "SELECT image_key FROM extra_photos WHERE id = ?1 AND is_published = 1",
  )
    .bind(photoId)
    .first<{ image_key: string }>();
  if (!photo?.image_key) throw new HttpError(404, "not_found");
  const obj = await env.MEDIA.get(photo.image_key);
  if (!obj) throw new HttpError(404, "not_found");
  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": "image/jpeg",
      "Content-Length": String(obj.size),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
