import type { Env } from "../env";
import {
  isDevMode,
  issueAdminToken,
  requireAdmin,
  requireProcessor,
  verifyDashboardPassword,
} from "../lib/admin-auth";
import {
  handleAdminBotStats,
  handleAdminLoveNotes,
  handleAdminSupportConversations,
  handleAdminSupportThread,
  handleAdminTracking,
  handleAdminUsers,
} from "./admin-insights";
import { bytesToHex } from "../lib/encoding";
import { dispatchProcessPendingWorkflow } from "../lib/github-dispatch";
import { HLS_MAX_RUNGS, HLS_PREFIX_RE, HLS_RUNG_RE, previewSegments } from "../lib/hls";
import { HttpError, json, readJson } from "../lib/http";
import {
  abortMultipartUpload,
  completeMultipartUpload,
  createMultipartUpload,
  normalizeEtag,
  PART_SIZE_BYTES,
  presignUploadPart,
  S3Error,
  s3ConfigFromEnv,
  type CompletedPart,
} from "../lib/s3";
import { notifyTopupDecided } from "../bot/handlers";
import { adminSessionSecret } from "../lib/secrets";
import { profilePicUrl } from "../lib/profile-pic";
import { isValidShowtimeMin } from "../lib/showtime";
import {
  getOnShowSettings,
  loadOnShowView,
  parseOnShowSettingsInput,
  updateOnShowSettings,
} from "../lib/onshow";
import { roomScore } from "../lib/lineup";
import { loungeDay, loungeYesterday } from "../lib/lounge";
import { dispatchBroadcast, sendTestBroadcast } from "../lib/broadcast";
import { ADMIN_IDS } from "../config";
import { createTgApi } from "../bot/tg-api";
import { mainBotId } from "../lib/bots";
import { getPassPrice, parsePassPriceInput, updatePassPrice } from "../lib/all-access";
import { getCheckinRewards, parseCheckinRewardsInput, updateCheckinRewards } from "../lib/checkin";
import {
  getFirstBonusPercent,
  parseFirstBonusPercentInput,
  updateFirstBonusPercent,
} from "../lib/first-bonus";
import { getPaymentInfo, parsePaymentInfoInput, updatePaymentInfo } from "../lib/settings";
import { getMorePrices, parseMorePricesInput, updateMorePrices } from "../lib/more-token";
import {
  getWatermarkDefault,
  parseWatermarkInput,
  resolveWatermark,
  watermarkDefaultStatements,
  WATERMARK_URL,
  type WatermarkConfig,
} from "../lib/watermark";
import { decideTopup, listPendingTopups, TOKEN_MMK, TOPUP_EXPIRY_SEC, type PendingTopupRow } from "../lib/wallet";
import type { Deps } from "./telegram";
import { isContentLabel, PROFILE_ID_RE, type ContentLabel } from "./videos";

/**
 * Phase 2 admin dashboard API (/admin/*).
 * Two trust boundaries share this router:
 *  - Browser dashboard (login/me/videos/uploads/publish/retry): password login
 *    session token (see lib/admin-auth.ts).
 *  - Local processor calls (jobs/next, complete, fail): PROCESSOR_TOKEN bearer.
 * The Worker is the control plane; ffmpeg runs only on the owner's PC.
 */

const VIDEO_ID_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;
const CURRENCY_RE = /^[A-Z]{3,5}$/;
const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const ERROR_TEXT_MAX = 2000;
/** Profile pics are tiny: worker-proxied multipart, hard 5MB cap on the file itself. */
const MAX_PIC_BYTES = 5 * 1024 * 1024;
const PIC_EXT_BY_TYPE: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

interface VideoRow {
  kind: string;
  ticket_tokens: number | null;
  id: string;
  title: string;
  price: number;
  currency: string;
  duration_sec: number;
  preview_sec: number;
  preview_bytes: number;
  full_key: string;
  blur_key: string;
  poster_key: string | null;
  profile_id: string | null;
  label: string | null;
  is_published: number;
  created_at: number;
  /** Per-video glass logo overlay (0010/0011/0012); ?? defaults in toVideoDto cover pre-migration rows. */
  logo_width_pct: number;
  logo_height_pct: number;
  logo_opacity: number;
  logo_bottom_pct: number;
  logo_right_pct: number;
  /** Per-video watermark override (0016); NULL = follow the saved default. */
  wm_opacity: number | null;
  wm_logo_pct: number | null;
  wm_url_pct: number | null;
  /** Thumbnail preview clip (0018): owner-picked cut + the object the processor produced. */
  clip_start_sec: number | null;
  clip_len_sec: number | null;
  clip_key: string | null;
  /** Fullscreen orientation (0020): 'auto' = as before, 'landscape' = lock landscape in fullscreen. */
  fs_orientation: string;
  /** 0021: 'paid' | 'free', and when the AI content declaration was made. */
  access: string;
  ai_declared_at: number | null;
}

interface ProfileRow {
  id: string;
  name: string;
  pic_key: string | null;
  label: string | null;
  sort_order: number;
  created_at: number;
  mark_key: string | null;
  bg_key: string | null;
  is_pre: number;
  showtime_min: number | null;
  bio: string | null;
  last_seen_at: number | null;
  /** D129 list-only counts (absent on single-profile returns). */
  room_videos?: number;
  extra_videos?: number;
  extra_photos?: number;
}

interface JobRow {
  id: string;
  video_id: string;
  raw_key: string;
  status: string;
  error_text: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  finished_at: number | null;
}

const VIDEO_COLS =
  "id, title, price, currency, duration_sec, preview_sec, preview_bytes, full_key, blur_key, poster_key, profile_id, label, is_published, created_at, logo_width_pct, logo_height_pct, logo_opacity, logo_bottom_pct, logo_right_pct, wm_opacity, wm_logo_pct, wm_url_pct, clip_start_sec, clip_len_sec, clip_key, fs_orientation, access, ai_declared_at, ticket_tokens, kind";
const PROFILE_COLS = "id, name, pic_key, mark_key, bg_key, is_pre, label, sort_order, created_at, showtime_min, bio, last_seen_at";

/** Optional `label` body field (0009): absent/empty = NULL, anything else must be a known label. */
function parseLabelInput(body: Record<string, unknown>): ContentLabel | null {
  const raw = typeof body.label === "string" ? body.label.trim() : "";
  if (raw === "") return null;
  if (!isContentLabel(raw)) throw new HttpError(400, "bad_label");
  return raw;
}
const JOB_COLS =
  "id, video_id, raw_key, status, error_text, created_by, created_at, updated_at, started_at, finished_at";

function toJobDto(job: JobRow): Record<string, unknown> {
  return {
    id: job.id,
    videoId: job.video_id,
    rawKey: job.raw_key,
    status: job.status,
    errorText: job.error_text,
    createdBy: job.created_by,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
    startedAt: job.started_at,
    finishedAt: job.finished_at,
  };
}

/** Default + host needed to resolve each video's effective watermark (D39). */
interface WmContext {
  def: WatermarkConfig;
  url: string;
}

async function wmContext(env: Env): Promise<WmContext> {
  return { def: await getWatermarkDefault(env.DB), url: WATERMARK_URL };
}

function toVideoDto(video: VideoRow, job: JobRow | null, wm: WmContext): Record<string, unknown> {
  const displayStatus = video.is_published ? "published" : job?.status ?? "draft";
  return {
    id: video.id,
    title: video.title,
    price: video.price,
    currency: video.currency,
    previewSec: video.preview_sec,
    durationSec: video.duration_sec,
    previewBytes: video.preview_bytes,
    fullKey: video.full_key,
    blurKey: video.blur_key,
    posterKey: video.poster_key,
    profileId: video.profile_id ?? null,
    label: isContentLabel(video.label) ? video.label : null,
    isPublished: video.is_published === 1,
    // Per-video glass logo overlay (0010); defaults = approved mockup values.
    logoWidthPct: video.logo_width_pct ?? 28,
    logoHeightPct: video.logo_height_pct ?? 13,
    logoOpacity: video.logo_opacity ?? 1,
    logoBottomPct: video.logo_bottom_pct ?? 4,
    logoRightPct: video.logo_right_pct ?? 3.5,
    // D39 side-alternating watermark: effective values (override ?? default) + a custom flag.
    watermark: resolveWatermark(
      {
        wm_opacity: video.wm_opacity ?? null,
        wm_logo_pct: video.wm_logo_pct ?? null,
        wm_url_pct: video.wm_url_pct ?? null,
      },
      wm.def,
      wm.url,
    ),
    // Thumbnail preview clip (0018). Only the pick + a flag go to the dashboard.
    // D105: kind 'extra' = Off Show extra video; ticketTokens is its token price.
    kind: video.kind === "extra" ? "extra" : "room",
    ticketTokens: video.ticket_tokens ?? null,
    clipStartSec: video.clip_start_sec ?? null,
    clipLenSec: video.clip_len_sec ?? null,
    hasClip: !!video.clip_key,
    // Fullscreen orientation (0020): anything unknown reads as 'auto' (pre-migration safe).
    fsOrientation: isFsOrientation(video.fs_orientation) ? video.fs_orientation : "auto",
    access: video.access === "free" ? "free" : "paid",
    createdAt: video.created_at,
    displayStatus,
    job: job ? toJobDto(job) : null,
  };
}

async function getVideo(env: Env, id: string): Promise<VideoRow | null> {
  return env.DB.prepare(`SELECT ${VIDEO_COLS} FROM videos WHERE id = ?1`).bind(id).first<VideoRow>();
}

function toProfileDto(profile: ProfileRow): Record<string, unknown> {
  return {
    id: profile.id,
    name: profile.name,
    picKey: profile.pic_key,
    picUrl: profilePicUrl(profile.id, profile.pic_key),
    // D79: only a change marker. The image itself is served by the admin-only mark route.
    markKey: profile.mark_key,
    bgUrl: profilePicUrl(profile.id, profile.bg_key, "profile-bg"),
    isPre: profile.is_pre === 1,
    label: isContentLabel(profile.label) ? profile.label : null,
    // D119: daily showtime (minutes after midnight Asia/Yangon) or null.
    showtimeMin: profile.showtime_min ?? null,
    bio: profile.bio ?? null,
    lastSeenAt: profile.last_seen_at ?? null,
    // D129: present only on the list endpoint (counts subqueries).
    ...(profile.room_videos !== undefined
      ? {
          roomVideos: profile.room_videos,
          extraVideos: profile.extra_videos ?? 0,
          extraPhotos: profile.extra_photos ?? 0,
        }
      : {}),
    sortOrder: profile.sort_order,
    createdAt: profile.created_at,
  };
}

async function getProfile(env: Env, id: string): Promise<ProfileRow | null> {
  return env.DB.prepare(`SELECT ${PROFILE_COLS} FROM profiles WHERE id = ?1`).bind(id).first<ProfileRow>();
}

async function getJob(env: Env, id: string): Promise<JobRow | null> {
  return env.DB.prepare(`SELECT ${JOB_COLS} FROM upload_jobs WHERE id = ?1`).bind(id).first<JobRow>();
}

async function latestJob(env: Env, videoId: string): Promise<JobRow | null> {
  return env.DB.prepare(
    `SELECT ${JOB_COLS} FROM upload_jobs WHERE video_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 1`,
  )
    .bind(videoId)
    .first<JobRow>();
}

/** Accepts snake_case or camelCase body keys; returns null when absent/non-integer. */
function intValue(body: Record<string, unknown>, ...names: string[]): number | null {
  for (const name of names) {
    const value = body[name];
    if (value !== undefined) {
      const n = Number(value);
      return Number.isSafeInteger(n) ? n : null;
    }
  }
  return null;
}

function stringValue(body: Record<string, unknown>, ...names: string[]): string | null {
  for (const name of names) {
    const value = body[name];
    if (typeof value === "string") return value;
    if (value !== undefined && value !== null) return null;
  }
  return null;
}

function slugBase(title: string, fallback = "video"): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug || fallback;
}

function randomSuffix(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(4)));
}

function paramId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * POST /admin/login {password} -> {token, expiresAt}
 * Password-only (no email/username). Generic 401 on any mismatch; the
 * password is never logged or returned. Missing server-side password config
 * is a 500 here and on every browser route — processor routes unaffected.
 * In local dev (ADMIN_DEV_MODE, never production) returns a null token and
 * the dev bypass on requireAdmin carries the session.
 */
async function handleLogin(req: Request, env: Env, now: number): Promise<Response> {
  if (isDevMode(env)) {
    return json({ token: null, expiresAt: null, dev: true });
  }
  if (!env.ADMIN_DASHBOARD_PASSWORD) throw new HttpError(500, "dashboard_not_configured");

  const body = await readJson(req);
  const provided = typeof body.password === "string" ? body.password : "";
  const ok = await verifyDashboardPassword(provided, env);
  if (!ok) throw new HttpError(401, "unauthorized");

  const secret = await adminSessionSecret(env);
  if (!secret) throw new HttpError(500, "dashboard_not_configured");
  const { token, claims } = await issueAdminToken(secret, now);
  return json({ token, expiresAt: claims.exp });
}

/** GET /admin/me */
async function handleMe(req: Request, env: Env, now: number): Promise<Response> {
  const admin = await requireAdmin(req, env, now);
  return json({ admin: true, dev: admin.dev, devMode: isDevMode(env) });
}

/** GET /admin/videos — every video with its latest upload job. */
async function handleListVideos(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  type Joined = VideoRow & {
    job_id: string | null;
    job_video_id: string | null;
    job_raw_key: string | null;
    job_status: string | null;
    job_error_text: string | null;
    job_created_by: string | null;
    job_created_at: number | null;
    job_updated_at: number | null;
    job_started_at: number | null;
    job_finished_at: number | null;
  };
  const { results } = await env.DB.prepare(
    `SELECT v.id, v.title, v.price, v.currency, v.duration_sec, v.preview_sec, v.ticket_tokens, v.kind,
            v.preview_bytes, v.full_key, v.blur_key, v.poster_key, v.profile_id, v.label, v.is_published, v.created_at,
            v.logo_width_pct, v.logo_height_pct, v.logo_opacity, v.logo_bottom_pct, v.logo_right_pct,
            v.wm_opacity, v.wm_logo_pct, v.wm_url_pct, v.clip_start_sec, v.clip_len_sec, v.clip_key,
            v.fs_orientation, v.access, v.ai_declared_at,
            j.id AS job_id, j.video_id AS job_video_id, j.raw_key AS job_raw_key,
            j.status AS job_status, j.error_text AS job_error_text,
            j.created_by AS job_created_by, j.created_at AS job_created_at,
            j.updated_at AS job_updated_at, j.started_at AS job_started_at,
            j.finished_at AS job_finished_at
     FROM videos v
     LEFT JOIN upload_jobs j ON j.id = (
       SELECT id FROM upload_jobs WHERE video_id = v.id ORDER BY created_at DESC, id DESC LIMIT 1
     )
     ORDER BY v.created_at DESC, v.id DESC`,
  ).all<Joined>();

  const wm = await wmContext(env);
  const videos = results.map((row) => {
    const job: JobRow | null =
      row.job_id === null
        ? null
        : {
            id: row.job_id,
            video_id: row.job_video_id ?? row.id,
            raw_key: row.job_raw_key ?? "",
            status: row.job_status ?? "",
            error_text: row.job_error_text,
            created_by: row.job_created_by ?? "",
            created_at: row.job_created_at ?? 0,
            updated_at: row.job_updated_at ?? 0,
            started_at: row.job_started_at,
            finished_at: row.job_finished_at,
          };
    return toVideoDto(row, job, wm);
  });
  return json({ videos });
}

/** POST /admin/videos {title, price, currency?, preview_sec, profileId?, label?, id?} — creates the draft row. */
async function handleCreateVideo(req: Request, env: Env, now: number): Promise<Response> {
  const admin = await requireAdmin(req, env, now);
  const body = await readJson(req);

  const title = stringValue(body, "title")?.trim() ?? "";
  if (title.length < 1 || title.length > 200) throw new HttpError(400, "bad_title");

  const access = stringValue(body, "access") ?? "paid";
  if (access !== "paid" && access !== "free") throw new HttpError(400, "bad_access");
  const free = access === "free";

  // Ticket Show: the price is derived from tokens (1 token = 300 MMK) so the wallet ledger is reused.
  const isTicket = body.ticketTokens !== undefined && body.ticketTokens !== null;
  const tickets = isTicket ? intValue(body, "ticketTokens") : null;
  if (isTicket && (tickets === null || tickets < 1 || tickets > 1000 || free)) throw new HttpError(400, "bad_ticket_tokens");
  if (isTicket && body.consentDeclared !== true) throw new HttpError(400, "consent_declaration_required");

  // Free rows keep placeholders: price 1 (CHECK price > 0, never charged), preview 1s (poster frame).
  const price = free ? 1 : tickets !== null ? tickets * 300 : intValue(body, "price");
  if (price === null || price <= 0) throw new HttpError(400, "bad_price");

  const previewSec = free || isTicket ? 1 : intValue(body, "preview_sec", "previewSec");
  if (previewSec === null || previewSec < 0 || previewSec > 86400) {
    throw new HttpError(400, "bad_preview_sec");
  }

  const currencyRaw = stringValue(body, "currency");
  const currency = (currencyRaw?.trim().toUpperCase() || "MMK") as string;
  if (!CURRENCY_RE.test(currency)) throw new HttpError(400, "bad_currency");
  // D114: an MMK price that is not a whole-token multiple displays as
  // ceil(price/300) tk while the balance displays floor(balance/300) tk, so a
  // user holding exactly the price sees themselves 1 tk short. Reject it here;
  // the dashboard suggests the nearest token price instead.
  if (!free && tickets === null && currency === "MMK" && price % TOKEN_MMK !== 0) {
    throw new HttpError(400, "price_not_token_multiple");
  }

  const requestedId = stringValue(body, "id")?.trim();
  // Optional profile link (D15). Absent/null = unassigned, shown under
  // "All Videos" in the mini app. Provided ids must exist.
  const profileIdRaw = stringValue(body, "profileId", "profile_id")?.trim() || null;
  let profileId: string | null = null;
  if (profileIdRaw !== null) {
    if (!PROFILE_ID_RE.test(profileIdRaw)) throw new HttpError(400, "bad_profile_id");
    if (!(await getProfile(env, profileIdRaw))) throw new HttpError(400, "bad_profile_id");
    profileId = profileIdRaw;
  }
  // Optional content label (0009). Absent = NULL; the processor's complete-job
  // UPDATE never touches this column, so the draft value survives processing.
  const label = parseLabelInput(body);
  if (free) {
    const profile = profileId ? await getProfile(env, profileId) : null;
    if (label !== "ai-generation" || (profile?.label && profile.label !== "ai-generation")) {
      throw new HttpError(400, "free_requires_ai");
    }
  }
  if (label === "ai-generation" && body.aiDeclared !== true) {
    throw new HttpError(400, "ai_declaration_required");
  }
  const clip = parseClipInput(body);
  let id: string;
  if (requestedId) {
    if (!VIDEO_ID_RE.test(requestedId)) throw new HttpError(400, "bad_id");
    if (await getVideo(env, requestedId)) throw new HttpError(409, "video_exists");
    id = requestedId;
  } else {
    id = `${slugBase(title)}-${randomSuffix()}`;
    for (let attempt = 0; attempt < 5 && (await getVideo(env, id)); attempt++) {
      id = `${slugBase(title)}-${randomSuffix()}`;
    }
    if (await getVideo(env, id)) throw new HttpError(409, "video_exists");
  }

  // 0001 makes duration/full/blur NOT NULL, so a draft carries inert placeholders
  // (duration_sec = 1 sentinel, empty keys, preview_bytes = 0) until a ready job
  // fills the real values. Publish is gated on a ready job, so placeholders never ship.
  const video = await env.DB.prepare(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec,
                         preview_bytes, full_key, blur_key, poster_key, profile_id, is_published, created_at, label,
                         clip_start_sec, clip_len_sec, access, ai_declared_at, ticket_tokens)
     VALUES (?1, ?2, ?3, ?4, 1, ?5, 0, '', '', NULL, ?6, 0, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
     RETURNING ${VIDEO_COLS}`,
  )
    .bind(id, title, price, currency, previewSec, profileId, now, label, clip.startSec, clip.lenSec, access, label === "ai-generation" ? now : null, tickets)
    .first<VideoRow>();
  if (!video) throw new HttpError(500, "video_create_failed");

  void admin;
  return json({ video: toVideoDto(video, null, await wmContext(env)) }, 201);
}

const CLIP_DEFAULT_LEN_SEC = 4;

/**
 * Optional thumbnail clip pick for a new video (0018). Absent / null / "" start = no clip.
 * A start must be a whole second 0..86400 and the length 3..6 s (default 4): the processor
 * clamps the cut to the real duration, so only sanity bounds are checked here.
 */
function parseClipInput(body: Record<string, unknown>): { startSec: number | null; lenSec: number | null } {
  const raw = body.clipStartSec ?? body.clip_start_sec;
  if (raw === undefined || raw === null || raw === "") return { startSec: null, lenSec: null };
  const startSec = intValue(body, "clipStartSec", "clip_start_sec");
  if (startSec === null || startSec < 0 || startSec > 86400) throw new HttpError(400, "bad_clip_start_sec");
  const lenRaw = body.clipLenSec ?? body.clip_len_sec;
  if (lenRaw === undefined || lenRaw === null || lenRaw === "") {
    return { startSec, lenSec: CLIP_DEFAULT_LEN_SEC };
  }
  const lenSec = intValue(body, "clipLenSec", "clip_len_sec");
  if (lenSec === null || lenSec < 3 || lenSec > 6) throw new HttpError(400, "bad_clip_len_sec");
  return { startSec, lenSec };
}

function maxUploadBytes(env: Env): number {
  const n = Number(env.MAX_UPLOAD_BYTES ?? "");
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_MAX_UPLOAD_BYTES;
}

function rawKeyFor(videoId: string): string {
  return `raw/${videoId}/source.mp4`;
}

async function activeJob(env: Env, videoId: string): Promise<JobRow | null> {
  return env.DB.prepare(
    `SELECT ${JOB_COLS} FROM upload_jobs
     WHERE video_id = ?1 AND status IN ('queued', 'processing')
     ORDER BY created_at DESC, id DESC LIMIT 1`,
  )
    .bind(videoId)
    .first<JobRow>();
}

/** Optional declared size: null when absent, throws on invalid/oversized values. */
function declaredSize(body: Record<string, unknown>, env: Env): number | null {
  const raw = body.size;
  if (raw === undefined || raw === null) return null;
  const size = Number(raw);
  if (!Number.isSafeInteger(size) || size <= 0) throw new HttpError(400, "empty_upload");
  if (size > maxUploadBytes(env)) throw new HttpError(413, "payload_too_large");
  return size;
}

function uploadIdValue(body: Record<string, unknown>): string | null {
  const value = stringValue(body, "uploadId", "upload_id");
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= 1024 ? trimmed : null;
}

/**
 * POST /admin/videos/:id/uploads/init {size?, contentType?, uploadId?}
 * Starts (or, when uploadId is given, re-presigns) a browser -> R2 multipart
 * upload for raw/{id}/source.mp4 and returns one presigned PUT URL per part.
 * Bytes never pass through this Worker: workers.dev caps request bodies at
 * 100 MB, which is exactly what broke the old PUT /raw proxy.
 */
async function handleInitUpload(
  req: Request,
  env: Env,
  now: number,
  videoIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const videoId = paramId(videoIdRaw);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(400, "bad_id");

  const video = await getVideo(env, videoId);
  if (!video) throw new HttpError(404, "not_found");

  const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
  const size = declaredSize(body, env);
  const partCount = size === null ? 1 : Math.ceil(size / PART_SIZE_BYTES);
  if (partCount > 10000) throw new HttpError(413, "payload_too_large");

  if (await activeJob(env, videoId)) throw new HttpError(409, "upload_in_progress");

  const config = s3ConfigFromEnv(env);
  if (!config) throw new HttpError(500, "upload_not_configured");

  const key = rawKeyFor(videoId);
  const at = new Date(now * 1000);
  const resumeId = uploadIdValue(body);
  let uploadId: string;
  try {
    uploadId = resumeId ?? (await createMultipartUpload(config, key, at));
  } catch (err) {
    if (err instanceof S3Error) console.error("s3_create_failed", err.status, err.code);
    throw new HttpError(502, "storage_create_failed");
  }

  const parts: { partNumber: number; url: string }[] = [];
  for (let partNumber = 1; partNumber <= partCount; partNumber++) {
    parts.push({ partNumber, url: await presignUploadPart(config, key, uploadId, partNumber, at) });
  }
  return json({ uploadId, key, partSize: PART_SIZE_BYTES, parts });
}

function parseCompletedParts(raw: unknown): CompletedPart[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 10000) return null;
  const seen = new Set<number>();
  const parts: CompletedPart[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    const partNumber = Number(rec.partNumber ?? rec.part_number);
    const etag = typeof rec.etag === "string" ? rec.etag.trim() : "";
    if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10000) return null;
    if (etag.length < 1 || etag.length > 256 || seen.has(partNumber)) return null;
    seen.add(partNumber);
    parts.push({ partNumber, etag: normalizeEtag(etag) });
  }
  return parts.sort((a, b) => a.partNumber - b.partNumber);
}

/**
 * POST /admin/videos/:id/uploads/complete {uploadId, parts:[{partNumber, etag}], size?}
 * Completes the R2 multipart upload, verifies the object exists with the
 * expected size via the MEDIA binding, then queues exactly one job.
 * Idempotent: an already-active job is returned instead of duplicated, and a
 * retry after a partial failure recovers through the HEAD check when R2 has
 * already consumed the upload id.
 */
async function handleCompleteUpload(
  req: Request,
  env: Env,
  now: number,
  videoIdRaw: string,
): Promise<Response> {
  const admin = await requireAdmin(req, env, now);
  const videoId = paramId(videoIdRaw);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(400, "bad_id");

  const video = await getVideo(env, videoId);
  if (!video) throw new HttpError(404, "not_found");

  const body = await readJson(req, 1024 * 1024);
  const uploadId = uploadIdValue(body);
  if (!uploadId) throw new HttpError(400, "bad_upload_id");
  const parts = parseCompletedParts(body.parts);
  if (!parts) throw new HttpError(400, "bad_parts");
  const size = declaredSize(body, env);
  const key = rawKeyFor(videoId);

  const existing = await activeJob(env, videoId);
  if (existing) {
    return json({ job: toJobDto(existing), videoId, rawKey: existing.raw_key });
  }

  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");
  const config = s3ConfigFromEnv(env);
  if (!config) throw new HttpError(500, "upload_not_configured");

  const verifyHead = async (): Promise<void> => {
    const head = await env.MEDIA!.head(key);
    if (!head || !(head.size > 0)) throw new HttpError(422, "upload_incomplete");
    if (size !== null && head.size !== size) throw new HttpError(422, "upload_size_mismatch");
  };

  try {
    await completeMultipartUpload(config, key, uploadId, parts, new Date(now * 1000));
  } catch (err) {
    if (err instanceof S3Error) {
      console.error("s3_complete_failed", err.status, err.code);
      // The upload may already be complete (retry after a lost response):
      // the HEAD check below is the recovery path. Anything else is a 502.
      if (err.status !== 404) throw new HttpError(502, "storage_complete_failed");
      await verifyHead();
      return queueCompletedUpload(env, admin.createdBy, now, videoId, key);
    }
    throw new HttpError(502, "storage_complete_failed");
  }

  await verifyHead();
  return queueCompletedUpload(env, admin.createdBy, now, videoId, key);
}

/** Inserts the queued job unless an active one appeared meanwhile (race guard). */
async function queueCompletedUpload(
  env: Env,
  createdBy: string,
  now: number,
  videoId: string,
  key: string,
): Promise<Response> {
  const jobId = crypto.randomUUID();
  const job = await env.DB.prepare(
    `INSERT INTO upload_jobs (id, video_id, raw_key, status, error_text, created_by,
                              created_at, updated_at, started_at, finished_at)
     SELECT ?1, ?2, ?3, 'queued', NULL, ?4, ?5, ?5, NULL, NULL
     WHERE NOT EXISTS (
       SELECT 1 FROM upload_jobs WHERE video_id = ?2 AND status IN ('queued', 'processing')
     )
     RETURNING ${JOB_COLS}`,
  )
    .bind(jobId, videoId, key, createdBy, now)
    .first<JobRow>();
  if (!job) {
    const active = await activeJob(env, videoId);
    if (active) return json({ job: toJobDto(active), videoId, rawKey: active.raw_key });
    throw new HttpError(500, "job_create_failed");
  }

  // A fresh upload must never inherit a previous publish decision.
  await env.DB.prepare("UPDATE videos SET is_published = 0 WHERE id = ?1").bind(videoId).run();

  // Event pickup: wake the processor now that the queued job exists. Never
  // throws and never fails this response (missing token = silent skip; the
  // Worker cron (lib/queue-retry.ts) re-fires a lost dispatch within ~10 min).
  await dispatchProcessPendingWorkflow(env);

  return json({ job: toJobDto(job), videoId, rawKey: key }, 201);
}

/** POST /admin/videos/:id/uploads/abort {uploadId} — discards partial parts. */
async function handleAbortUpload(
  req: Request,
  env: Env,
  now: number,
  videoIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const videoId = paramId(videoIdRaw);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(400, "bad_id");

  const video = await getVideo(env, videoId);
  if (!video) throw new HttpError(404, "not_found");

  const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
  const uploadId = uploadIdValue(body);
  if (!uploadId) throw new HttpError(400, "bad_upload_id");

  const config = s3ConfigFromEnv(env);
  if (!config) throw new HttpError(500, "upload_not_configured");

  try {
    await abortMultipartUpload(config, rawKeyFor(videoId), uploadId, new Date(now * 1000));
  } catch (err) {
    if (err instanceof S3Error && err.status === 404) return json({ aborted: true });
    if (err instanceof S3Error) console.error("s3_abort_failed", err.status, err.code);
    throw new HttpError(502, "storage_abort_failed");
  }
  return json({ aborted: true });
}

/** GET /admin/jobs/next — processor claims the oldest queued job atomically. */
async function handleClaimNext(req: Request, env: Env, now: number): Promise<Response> {
  await requireProcessor(req, env);

  const job = await env.DB.prepare(
    `UPDATE upload_jobs
     SET status = 'processing', started_at = ?1, updated_at = ?1, error_text = NULL
     WHERE id = (
       SELECT id FROM upload_jobs WHERE status = 'queued' ORDER BY created_at ASC, id ASC LIMIT 1
     )
     RETURNING ${JOB_COLS}`,
  )
    .bind(now)
    .first<JobRow>();
  if (!job) return json({ job: null });

  const video = await getVideo(env, job.video_id);
  return json({
    job: {
      ...toJobDto(job),
      title: video?.title ?? null,
      previewSec: video?.preview_sec ?? null,
      ticket: (video?.ticket_tokens ?? null) !== null,
      kind: video?.kind === "extra" ? "extra" : "room",
      clipStartSec: video?.clip_start_sec ?? null,
      clipLenSec: video?.clip_len_sec ?? null,
    },
  });
}

/**
 * POST /admin/jobs/:id/complete — processor reports processed outputs.
 * Keys must be exactly this video's full/blur/poster keys; preview must be
 * shorter than the duration and preview_bytes must be positive.
 */
async function handleCompleteJob(
  req: Request,
  env: Env,
  now: number,
  jobIdRaw: string,
): Promise<Response> {
  await requireProcessor(req, env);
  const jobId = paramId(jobIdRaw);
  const body = await readJson(req);

  const job = await getJob(env, jobId);
  if (!job) throw new HttpError(404, "not_found");
  if (job.status !== "processing") throw new HttpError(409, "job_not_processing");

  const video = await getVideo(env, job.video_id);
  if (!video) throw new HttpError(404, "not_found");

  // An outdated processor would publish a clear poster for a Ticket Show: refuse it.
  if (video.ticket_tokens !== null && body.blurred_preview !== true) throw new HttpError(400, "ticket_needs_blurred_preview");

  const durationSec = intValue(body, "duration_sec", "durationSec");
  if (durationSec === null || durationSec <= 0) throw new HttpError(400, "bad_duration_sec");

  const previewBytes = intValue(body, "preview_bytes", "previewBytes");
  if (previewBytes === null || previewBytes <= 0) throw new HttpError(400, "bad_preview_bytes");

  const fullKey = stringValue(body, "full_key", "fullKey");
  if (fullKey !== `full/${video.id}.mp4`) throw new HttpError(400, "bad_full_key");

  const blurKey = stringValue(body, "blur_key", "blurKey");
  if (blurKey !== `blur/${video.id}.mp4`) throw new HttpError(400, "bad_blur_key");

  const posterRaw = body.poster_key ?? body.posterKey;
  let posterKey: string | null = null;
  if (posterRaw !== undefined && posterRaw !== null && posterRaw !== "") {
    if (posterRaw !== `poster/${video.id}.jpg`) throw new HttpError(400, "bad_poster_key");
    posterKey = posterRaw as string;
  }

  // Optional thumbnail clip (0018): only accepted when the owner asked for one, and only
  // at this video's own key. A failed cut simply omits it (the job still succeeds).
  const clipRaw = body.clip_key ?? body.clipKey;
  let clipKey: string | null = null;
  if (clipRaw !== undefined && clipRaw !== null && clipRaw !== "") {
    if (clipRaw !== `clip/${video.id}.mp4` || video.clip_start_sec === null) {
      throw new HttpError(400, "bad_clip_key");
    }
    clipKey = clipRaw as string;
  }

  if (!(video.preview_sec < durationSec)) {
    throw new HttpError(400, "preview_not_shorter_than_duration");
  }

  await env.DB.prepare(
    `UPDATE videos SET duration_sec = ?1, preview_bytes = ?2, full_key = ?3,
                       blur_key = ?4, poster_key = ?5, clip_key = ?6
     WHERE id = ?7`,
  )
    .bind(durationSec, previewBytes, fullKey, blurKey, posterKey, clipKey, video.id)
    .run();

  const done = await env.DB.prepare(
    `UPDATE upload_jobs SET status = 'ready', error_text = NULL, updated_at = ?1, finished_at = ?1
     WHERE id = ?2 AND status = 'processing'
     RETURNING ${JOB_COLS}`,
  )
    .bind(now, job.id)
    .first<JobRow>();
  if (!done) throw new HttpError(409, "job_not_processing");

  const updatedVideo = await getVideo(env, video.id);
  return json({
    job: toJobDto(done),
    video: updatedVideo ? toVideoDto(updatedVideo, done, await wmContext(env)) : null,
  });
}

/**
 * POST /admin/videos/:id/hls — processor registers a finished HLS ladder (D38).
 * Body {prefix, segSec, renditions:[lowest..highest]}. The prefix must be exactly
 * this video's `hls/<id>`; the preview boundary is derived here from the video's
 * preview_sec, never taken from the caller. Rollout is left untouched ('off' on a
 * fresh video), so registering a ladder never changes what viewers get.
 */
async function handleRegisterHls(
  req: Request,
  env: Env,
  now: number,
  videoIdRaw: string,
): Promise<Response> {
  await requireProcessor(req, env);
  void now;
  const videoId = paramId(videoIdRaw);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(400, "bad_id");
  const body = await readJson(req);

  const video = await getVideo(env, videoId);
  if (!video) throw new HttpError(404, "not_found");

  const prefix = stringValue(body, "prefix");
  if (prefix !== `hls/${video.id}` || !HLS_PREFIX_RE.test(prefix)) {
    throw new HttpError(400, "bad_prefix");
  }
  const segSec = intValue(body, "segSec", "seg_sec");
  if (segSec === null || segSec < 1 || segSec > 10) throw new HttpError(400, "bad_seg_sec");
  const rungs = body.renditions;
  if (
    !Array.isArray(rungs) || rungs.length === 0 || rungs.length > HLS_MAX_RUNGS ||
    !rungs.every((r) => typeof r === "string" && HLS_RUNG_RE.test(r)) ||
    new Set(rungs).size !== rungs.length
  ) {
    throw new HttpError(400, "bad_renditions");
  }

  const previewSegs = previewSegments(video.preview_sec, segSec);
  await env.DB.prepare(
    `UPDATE videos SET hls_prefix = ?1, hls_seg_sec = ?2, hls_preview_segs = ?3, hls_renditions = ?4
     WHERE id = ?5`,
  )
    .bind(prefix, segSec, previewSegs, JSON.stringify(rungs), video.id)
    .run();
  return json({ ok: true, hlsPreviewSegs: previewSegs });
}

/** GET /admin/videos/hls-missing — processor: ready videos that have no HLS ladder yet (backfill, D38). */
async function handleListHlsMissing(req: Request, env: Env): Promise<Response> {
  await requireProcessor(req, env);
  const { results } = await env.DB.prepare(
    `SELECT id FROM videos
      WHERE kind = 'room' AND full_key != '' AND preview_bytes > 0 AND hls_prefix IS NULL
      ORDER BY created_at ASC, id ASC`,
  ).all<{ id: string }>();
  return json({ videos: results.map((r) => ({ id: r.id })) });
}

/** PATCH /admin/videos/:id/hls-rollout {rollout: 'off'|'testers'|'on'} — who is served HLS (D38). */
async function handleSetHlsRollout(
  req: Request,
  env: Env,
  now: number,
  videoIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const videoId = paramId(videoIdRaw);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(400, "bad_id");
  const body = await readJson(req);
  const rollout = body.rollout;
  if (rollout !== "off" && rollout !== "testers" && rollout !== "on") {
    throw new HttpError(400, "bad_request");
  }
  const video = await env.DB.prepare("SELECT hls_prefix FROM videos WHERE id = ?1")
    .bind(videoId)
    .first<{ hls_prefix: string | null }>();
  if (!video) throw new HttpError(404, "not_found");
  if (rollout !== "off" && !video.hls_prefix) throw new HttpError(409, "no_hls_ladder");
  await env.DB.prepare("UPDATE videos SET hls_rollout = ?1 WHERE id = ?2").bind(rollout, videoId).run();
  return json({ ok: true, rollout });
}

/** POST /admin/jobs/:id/fail — processor reports failure (stderr tail). */
async function handleFailJob(
  req: Request,
  env: Env,
  now: number,
  jobIdRaw: string,
): Promise<Response> {
  await requireProcessor(req, env);
  const jobId = paramId(jobIdRaw);
  const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);

  const job = await getJob(env, jobId);
  if (!job) throw new HttpError(404, "not_found");
  if (job.status !== "processing") throw new HttpError(409, "job_not_processing");

  const rawError = stringValue(body, "error_text", "errorText") ?? "";
  const errorText = rawError.slice(-ERROR_TEXT_MAX) || "processing failed";

  const failed = await env.DB.prepare(
    `UPDATE upload_jobs SET status = 'failed', error_text = ?1, updated_at = ?2, finished_at = ?2
     WHERE id = ?3 AND status = 'processing'
     RETURNING ${JOB_COLS}`,
  )
    .bind(errorText, now, job.id)
    .first<JobRow>();
  if (!failed) throw new HttpError(409, "job_not_processing");

  return json({ job: toJobDto(failed) });
}

/** POST /admin/jobs/:id/retry — admin re-queues a failed job. */
async function handleRetryJob(
  req: Request,
  env: Env,
  now: number,
  jobIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const jobId = paramId(jobIdRaw);

  const job = await getJob(env, jobId);
  if (!job) throw new HttpError(404, "not_found");
  if (job.status !== "failed") throw new HttpError(409, "job_not_failed");

  const retried = await env.DB.prepare(
    `UPDATE upload_jobs
     SET status = 'queued', error_text = NULL, started_at = NULL, finished_at = NULL, updated_at = ?1
     WHERE id = ?2 AND status = 'failed'
     RETURNING ${JOB_COLS}`,
  )
    .bind(now, job.id)
    .first<JobRow>();
  if (!retried) throw new HttpError(409, "job_not_failed");

  return json({ job: toJobDto(retried) });
}

/** PATCH /admin/videos/:id/publish {is_published} — publish requires a ready job. */
async function handlePublish(
  req: Request,
  env: Env,
  now: number,
  videoIdRaw: string,
  deps?: Deps,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const videoId = paramId(videoIdRaw);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(400, "bad_id");

  const body = await readJson(req);
  const flag = body.is_published ?? body.isPublished;
  if (typeof flag !== "boolean") throw new HttpError(400, "bad_request");

  const video = await getVideo(env, videoId);
  if (!video) throw new HttpError(404, "not_found");

  if (flag) {
    const ready = await env.DB.prepare(
      "SELECT id FROM upload_jobs WHERE video_id = ?1 AND status = 'ready' LIMIT 1",
    )
      .bind(videoId)
      .first<{ id: string }>();
    const keysSet = video.full_key !== "" && video.blur_key !== "" && video.preview_bytes > 0;
    if (!ready || !keysSet) throw new HttpError(409, "not_ready");
  }

  const wasPublished = video.is_published === 1;
  await env.DB.prepare("UPDATE videos SET is_published = ?1 WHERE id = ?2")
    .bind(flag ? 1 : 0, videoId)
    .run();

  // D100: a fresh publish is real profile activity (last-seen) and the moment
  // First Access pays off — notify its buyers, best effort, never blocking.
  if (flag && !wasPublished && video.profile_id && video.kind !== "extra") {
    await env.DB.prepare("UPDATE profiles SET last_seen_at = ?1 WHERE id = ?2")
      .bind(now, video.profile_id)
      .run();
    if (deps?.api) {
      try {
        const [profile, buyers] = await Promise.all([
          env.DB.prepare("SELECT name FROM profiles WHERE id = ?1")
            .bind(video.profile_id)
            .first<{ name: string }>(),
          env.DB.prepare(
            "SELECT tg_id FROM first_access WHERE profile_id = ?1 LIMIT 500",
          )
            .bind(video.profile_id)
            .all<{ tg_id: number }>(),
        ]);
        const name = profile?.name ?? "She";
        for (const buyer of buyers.results ?? []) {
          await deps.api
            .sendMessage(
              buyer.tg_id,
              `${name} just posted a new video. Your First Access got you here first — open Private School and catch her show.`,
            )
            .catch(() => undefined);
        }
      } catch {
        // Notification is best effort (rule: never block the publish).
      }
    }
  }

  const updated = await getVideo(env, videoId);
  const job = await latestJob(env, videoId);
  return json({ video: updated ? toVideoDto(updated, job, await wmContext(env)) : null });
}

/**
 * PATCH /admin/videos/:id/title {title} — rename at any time (draft, processing, ready or
 * published). Only the display title changes: the id (slug) and every stored object key stay,
 * so nothing already shared or processed breaks. Same 1-200 char rule as create.
 */
async function handleRenameVideo(
  req: Request,
  env: Env,
  now: number,
  videoIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const videoId = paramId(videoIdRaw);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(400, "bad_id");

  const body = await readJson(req);
  const title = stringValue(body, "title")?.trim() ?? "";
  if (title.length < 1 || title.length > 200) throw new HttpError(400, "bad_title");

  const video = await getVideo(env, videoId);
  if (!video) throw new HttpError(404, "not_found");

  await env.DB.prepare("UPDATE videos SET title = ?1 WHERE id = ?2").bind(title, videoId).run();

  const updated = await getVideo(env, videoId);
  const job = await latestJob(env, videoId);
  return json({ video: updated ? toVideoDto(updated, job, await wmContext(env)) : null });
}

/** Fullscreen orientation values (0020); mirrored by the DB CHECK constraint and the dashboard toggle. */
export const FS_ORIENTATIONS = ["auto", "landscape"] as const;
export type FsOrientation = (typeof FS_ORIENTATIONS)[number];

export function isFsOrientation(value: unknown): value is FsOrientation {
  return typeof value === "string" && (FS_ORIENTATIONS as readonly string[]).includes(value);
}

/**
 * PATCH /admin/videos/:id/fs-orientation {fsOrientation: "auto" | "landscape"} (0020).
 * Sets how the mini app player behaves on fullscreen for this one video. The body carries the
 * wanted VALUE, not "flip it", so a double tap or a retry is a harmless no-op write. Works in any
 * status (draft, processing, ready, published) and never touches the video or its stored objects.
 */
async function handlePatchFsOrientation(
  req: Request,
  env: Env,
  now: number,
  videoIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const videoId = paramId(videoIdRaw);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(400, "bad_id");

  const body = await readJson(req);
  const value = stringValue(body, "fsOrientation") ?? stringValue(body, "fs_orientation");
  if (!isFsOrientation(value)) throw new HttpError(400, "bad_fs_orientation");

  const video = await getVideo(env, videoId);
  if (!video) throw new HttpError(404, "not_found");

  await env.DB.prepare("UPDATE videos SET fs_orientation = ?1 WHERE id = ?2").bind(value, videoId).run();

  const updated = await getVideo(env, videoId);
  const job = await latestJob(env, videoId);
  return json({ video: updated ? toVideoDto(updated, job, await wmContext(env)) : null });
}

/**
 * PATCH /admin/videos/:id/access {access, price?, aiDeclared?} (0021). Switches paid/free
 * without re-uploading. Free needs an AI-Generation video and the declaration; paid needs a price.
 */
async function handlePatchAccess(
  req: Request,
  env: Env,
  now: number,
  videoIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const videoId = paramId(videoIdRaw);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(400, "bad_id");

  const body = await readJson(req);
  const access = stringValue(body, "access");
  if (access !== "paid" && access !== "free") throw new HttpError(400, "bad_access");
  const video = await getVideo(env, videoId);
  if (!video) throw new HttpError(404, "not_found");

  if (video.ticket_tokens !== null) throw new HttpError(409, "ticket_show_fixed");

  if (access === "free") {
    if (video.label !== "ai-generation") throw new HttpError(400, "free_requires_ai");
    if (!video.ai_declared_at && body.aiDeclared !== true) throw new HttpError(400, "ai_declaration_required");
    await env.DB.prepare(
      "UPDATE videos SET access = 'free', ai_declared_at = COALESCE(ai_declared_at, ?1) WHERE id = ?2",
    )
      .bind(now, videoId)
      .run();
  } else {
    const price = intValue(body, "price");
    if (price === null || price <= 0) throw new HttpError(400, "bad_price");
    if (video.currency === "MMK" && price % TOKEN_MMK !== 0) {
      throw new HttpError(400, "price_not_token_multiple");
    }
    await env.DB.prepare("UPDATE videos SET access = 'paid', price = ?1 WHERE id = ?2").bind(price, videoId).run();
  }

  const updated = await getVideo(env, videoId);
  const job = await latestJob(env, videoId);
  return json({ video: updated ? toVideoDto(updated, job, await wmContext(env)) : null });
}

/** Glass logo overlay bounds (0010 size, 0011 vertical offset, 0012
 *  horizontal offset); mirrored by the DB CHECK constraints and the
 *  dashboard sliders. Bottom 0 = flush with the frame bottom edge; right
 *  0 = flush with the frame right edge, 45 = moved left nearly halfway. */
export const LOGO_WIDTH_MIN = 10;
export const LOGO_WIDTH_MAX = 50;
export const LOGO_HEIGHT_MIN = 5;
export const LOGO_HEIGHT_MAX = 25;
export const LOGO_OPACITY_MIN = 0.4;
export const LOGO_OPACITY_MAX = 1;
export const LOGO_BOTTOM_MIN = 0;
export const LOGO_BOTTOM_MAX = 45;
export const LOGO_RIGHT_MIN = 0;
export const LOGO_RIGHT_MAX = 100;

/** First present logo field (camelCase or snake_case): finite number, else 400; undefined when absent. */
function logoFieldValue(body: Record<string, unknown>, ...names: string[]): number | undefined {
  for (const name of names) {
    const value = body[name];
    if (value === undefined) continue;
    const n =
      typeof value === "number"
        ? value
        : typeof value === "string" && value.trim() !== ""
          ? Number(value)
          : NaN;
    if (!Number.isFinite(n)) throw new HttpError(400, "bad_logo_overlay");
    return n;
  }
  return undefined;
}

/**
 * PATCH /admin/videos/:id/logo-overlay {widthPct?, heightPct?, opacity?, bottomPct?, rightPct?}
 * Per-video AV-LIVE glass logo size/offset for the player UI overlay
 * (0010 size, 0011 vertical offset, 0012 horizontal offset). PATCH semantics: an absent field keeps
 * its stored value; a present field must be in range. At least one field is
 * required. Idempotent — re-saving the same values is a no-op write.
 */
async function handlePatchLogoOverlay(
  req: Request,
  env: Env,
  now: number,
  videoIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const videoId = paramId(videoIdRaw);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(400, "bad_id");

  const body = await readJson(req);
  const widthPct = logoFieldValue(body, "widthPct", "width_pct");
  const heightPct = logoFieldValue(body, "heightPct", "height_pct");
  const opacity = logoFieldValue(body, "opacity");
  const bottomPct = logoFieldValue(body, "bottomPct", "bottom_pct");
  const rightPct = logoFieldValue(body, "rightPct", "right_pct");
  if (
    widthPct === undefined && heightPct === undefined &&
    opacity === undefined && bottomPct === undefined && rightPct === undefined
  ) {
    throw new HttpError(400, "bad_logo_overlay");
  }
  if (
    (widthPct !== undefined && (widthPct < LOGO_WIDTH_MIN || widthPct > LOGO_WIDTH_MAX)) ||
    (heightPct !== undefined && (heightPct < LOGO_HEIGHT_MIN || heightPct > LOGO_HEIGHT_MAX)) ||
    (opacity !== undefined && (opacity < LOGO_OPACITY_MIN || opacity > LOGO_OPACITY_MAX)) ||
    (bottomPct !== undefined && (bottomPct < LOGO_BOTTOM_MIN || bottomPct > LOGO_BOTTOM_MAX)) ||
    (rightPct !== undefined && (rightPct < LOGO_RIGHT_MIN || rightPct > LOGO_RIGHT_MAX))
  ) {
    throw new HttpError(400, "bad_logo_overlay");
  }

  const video = await getVideo(env, videoId);
  if (!video) throw new HttpError(404, "not_found");

  await env.DB.prepare(
    "UPDATE videos SET logo_width_pct = ?1, logo_height_pct = ?2, logo_opacity = ?3, logo_bottom_pct = ?4, logo_right_pct = ?5 WHERE id = ?6",
  )
    .bind(
      widthPct ?? video.logo_width_pct ?? 28,
      heightPct ?? video.logo_height_pct ?? 13,
      opacity ?? video.logo_opacity ?? 1,
      bottomPct ?? video.logo_bottom_pct ?? 4,
      rightPct ?? video.logo_right_pct ?? 3.5,
      videoId,
    )
    .run();

  const updated = await getVideo(env, videoId);
  const job = await latestJob(env, videoId);
  return json({ video: updated ? toVideoDto(updated, job, await wmContext(env)) : null });
}

/**
 * PATCH /admin/videos/:id/watermark {opacity, logoPct, urlPct, saveAsDefault?}
 * Side-alternating brand watermark knobs (D39, migration 0016). All three
 * numbers are required and in range. Without saveAsDefault the values become
 * THIS video's override. With saveAsDefault they become the default for every
 * video that follows it (including all future uploads) and this video's own
 * override is cleared so it follows the default too. One batch, so the default
 * and the override clear land atomically; re-saving the same values is a no-op.
 */
async function handlePatchWatermark(
  req: Request,
  env: Env,
  now: number,
  videoIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const videoId = paramId(videoIdRaw);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(400, "bad_id");

  const input = parseWatermarkInput(await readJson(req));
  if (!input) throw new HttpError(400, "bad_watermark");

  const video = await getVideo(env, videoId);
  if (!video) throw new HttpError(404, "not_found");

  if (input.saveAsDefault) {
    await env.DB.batch([
      ...watermarkDefaultStatements(env.DB, input.config, now),
      env.DB
        .prepare("UPDATE videos SET wm_opacity = NULL, wm_logo_pct = NULL, wm_url_pct = NULL WHERE id = ?1")
        .bind(videoId),
    ]);
  } else {
    await env.DB.prepare(
      "UPDATE videos SET wm_opacity = ?1, wm_logo_pct = ?2, wm_url_pct = ?3 WHERE id = ?4",
    )
      .bind(input.config.opacity, input.config.logoPct, input.config.urlPct, videoId)
      .run();
  }

  const updated = await getVideo(env, videoId);
  const job = await latestJob(env, videoId);
  return json({ video: updated ? toVideoDto(updated, job, await wmContext(env)) : null });
}

/**
 * GET /admin/videos/:id/poster
 * Admin-only poster preview so the dashboard can size the logo overlay on
 * unpublished videos too. The public /poster/:id stays published-only; an
 * <img> cannot send the Bearer header, so the dashboard fetches this as a
 * blob. private/no-store: drafts must never be shared-cached.
 */
async function handleAdminPosterPreview(
  req: Request,
  env: Env,
  now: number,
  videoIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const videoId = paramId(videoIdRaw);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");
  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");

  const video = await env.DB.prepare("SELECT poster_key FROM videos WHERE id = ?1")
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
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** GET /admin/settings/payment — dashboard-managed crypto/Wave info (D149). */
async function handleGetPaymentSettings(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  return json({ paymentInfo: await getPaymentInfo(env.DB) });
}

/** PUT /admin/settings/payment — upserts payment-info values; validation lives in lib/settings.ts. */
async function handlePutPaymentSettings(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const body = await readJson(req);
  const info = parsePaymentInfoInput(body);
  if (!info) throw new HttpError(400, "bad_settings");
  await updatePaymentInfo(env.DB, info, now);
  return json({ paymentInfo: await getPaymentInfo(env.DB) });
}

/** GET /admin/settings/on-show — master switch, how many rooms are On Show per user, and how many rooms exist (0019). */
async function handleGetOnShowSettings(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  return json({ onShow: await getOnShowSettings(env.DB) });
}

/**
 * PUT /admin/settings/on-show {enabled, count} — enabled=false opens every room and hides all
 * On Show UI; count (1..50) is how many rooms each user sees On Show at once. Takes effect on
 * the next catalog load: users keep their current rooms where still valid and get topped up.
 */
async function handlePutOnShowSettings(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const body = await readJson(req);
  const input = parseOnShowSettingsInput(body);
  if (!input) throw new HttpError(400, "bad_settings");
  await updateOnShowSettings(env.DB, input, now);
  return json({ onShow: await getOnShowSettings(env.DB) });
}

/**
 * GET /admin/lineup — D126 today's global lineup with scores, the rested
 * pool available to swap in, yesterday+today stats, broadcast status.
 */
async function handleGetLineup(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const view = await loadOnShowView(env.DB, 0, now);
  const day = loungeDay(now);
  const yesterday = loungeYesterday(now);
  const [profilesRes, statsRes, logRes] = await env.DB.batch([
    env.DB.prepare("SELECT id, name, pic_key FROM profiles WHERE is_pre = 0 ORDER BY sort_order, created_at, id"),
    env.DB.prepare(
      "SELECT day, profile_id, taps, views, pays FROM room_stats WHERE day IN (?1, ?2)",
    ).bind(day, yesterday),
    env.DB.prepare(
      "SELECT day, sent_count, failed_count, created_at, finished_at FROM broadcast_log WHERE day = ?1",
    ).bind(day),
  ]);
  const profiles = new Map(
    ((profilesRes?.results ?? []) as { id: string; name: string; pic_key: string | null }[]).map(
      (p) => [p.id, p],
    ),
  );
  const stats = new Map<string, { taps: number; views: number; pays: number }>();
  for (const r of (statsRes?.results ?? []) as {
    day: string; profile_id: string; taps: number; views: number; pays: number;
  }[]) {
    stats.set(`${r.day}:${r.profile_id}`, r);
  }
  const statDto = (d: string, id: string) => {
    const st = stats.get(`${d}:${id}`) ?? { taps: 0, views: 0, pays: 0 };
    return { ...st, score: roomScore(st) };
  };
  const row = (id: string) => ({
    profileId: id,
    name: profiles.get(id)?.name ?? id,
    picUrl: profiles.get(id) ? profilePicUrl(id, profiles.get(id)!.pic_key) : null,
    isNew: view.newIds.includes(id),
    today: statDto(day, id),
    yesterday: statDto(yesterday, id),
  });
  return json({
    day,
    enabled: view.enabled,
    count: view.count,
    lineup: view.ids.map(row),
    pool: view.pool.filter((id) => !view.ids.includes(id)).map(row),
    broadcast: ((logRes?.results ?? []) as unknown[])[0] ?? null,
  });
}

/** POST /admin/lineup/swap {outId, inId} — manual override for today. */
async function handleLineupSwap(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const body = await readJson(req);
  const outId = typeof body.outId === "string" ? body.outId : "";
  const inId = typeof body.inId === "string" ? body.inId : "";
  if (!outId || !inId || outId === inId) throw new HttpError(400, "bad_swap");
  const view = await loadOnShowView(env.DB, 0, now);
  if (!view.ids.includes(outId) || !view.pool.includes(inId) || view.ids.includes(inId)) {
    throw new HttpError(400, "bad_swap");
  }
  const yesterday = await env.DB.prepare(
    "SELECT 1 AS x FROM daily_lineup WHERE day = ?1 AND profile_id = ?2",
  ).bind(loungeYesterday(now), inId).first<{ x: number }>();
  const res = await env.DB.prepare(
    `UPDATE daily_lineup SET profile_id = ?3, is_new = ?4, source = 'admin'
      WHERE day = ?1 AND profile_id = ?2`,
  ).bind(view.day, outId, inId, yesterday ? 0 : 1).run();
  if ((res.meta?.changes ?? 0) !== 1) throw new HttpError(409, "swap_conflict");
  return handleGetLineup(req, env, now);
}

/** POST /admin/lineup/broadcast {force?} — send/resume today's broadcast. */
async function handleLineupBroadcast(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const body = await readJson(req).catch(() => ({}) as Record<string, unknown>);
  const result = await dispatchBroadcast(env.DB, createTgApi(env.BOT_TOKEN), now, {
    miniAppUrl: env.MINI_APP_URL,
    mainBotId: mainBotId(env),
    force: body.force === true,
  });
  return json({ broadcast: result });
}

/** POST /admin/lineup/broadcast/test — D127 same message to admins only; daily claim untouched. */
async function handleLineupBroadcastTest(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const result = await sendTestBroadcast(env.DB, createTgApi(env.BOT_TOKEN), now, {
    miniAppUrl: env.MINI_APP_URL,
    adminIds: ADMIN_IDS,
  });
  return json(result);
}

/** GET /admin/settings/all-access — D120 pass price in tokens (default 99). */
async function handleGetPassSettings(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  return json({ pass: { priceTokens: await getPassPrice(env.DB) } });
}

/** PUT /admin/settings/all-access {priceTokens} — positive whole tokens, capped in lib/all-access. */
async function handlePutPassSettings(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const body = await readJson(req);
  const priceTokens = parsePassPriceInput(body);
  if (priceTokens === null) throw new HttpError(400, "bad_settings");
  await updatePassPrice(env.DB, priceTokens, now);
  return json({ pass: { priceTokens: await getPassPrice(env.DB) } });
}

/** GET /admin/settings/checkin — D121 streak rewards, Day 1..7 tokens. */
async function handleGetCheckinSettings(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  return json({ checkin: { rewards: await getCheckinRewards(env.DB) } });
}

/** PUT /admin/settings/checkin {rewards:[7 ints]} — caps live in lib/checkin. */
async function handlePutCheckinSettings(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const body = await readJson(req);
  const rewards = parseCheckinRewardsInput(body);
  if (!rewards) throw new HttpError(400, "bad_settings");
  await updateCheckinRewards(env.DB, rewards, now);
  return json({ checkin: { rewards: await getCheckinRewards(env.DB) } });
}

/** GET /admin/settings/first-bonus — D123 first top-up bonus percent (default 100 = x2). */
async function handleGetFirstBonusSettings(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  return json({ firstBonus: { percent: await getFirstBonusPercent(env.DB) } });
}

/** PUT /admin/settings/first-bonus {percent} — 0..500, 0 disables (caps in lib/first-bonus). */
async function handlePutFirstBonusSettings(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const body = await readJson(req);
  const percent = parseFirstBonusPercentInput(body);
  if (percent === null) throw new HttpError(400, "bad_settings");
  await updateFirstBonusPercent(env.DB, percent, now);
  return json({ firstBonus: { percent: await getFirstBonusPercent(env.DB) } });
}

/** GET /admin/settings/more — More Boost price (D142: fullscreen+sound free). */
async function handleGetMoreSettings(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  return json({ more: await getMorePrices(env.DB) });
}

/** PUT /admin/settings/more {boost} — whole tokens. */
async function handlePutMoreSettings(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const body = await readJson(req);
  const prices = parseMorePricesInput(body);
  if (!prices) throw new HttpError(400, "bad_settings");
  await updateMorePrices(env.DB, prices, now);
  return json({ more: await getMorePrices(env.DB) });
}

/** GET /admin/profiles — every profile, in mini app grid order. */
async function handleListProfiles(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const { results } = await env.DB.prepare(
    `SELECT ${PROFILE_COLS},
       (SELECT COUNT(*) FROM videos v WHERE v.profile_id = profiles.id AND v.kind = 'room') AS room_videos,
       (SELECT COUNT(*) FROM videos v WHERE v.profile_id = profiles.id AND v.kind = 'extra') AS extra_videos,
       (SELECT COUNT(*) FROM extra_photos ph WHERE ph.profile_id = profiles.id) AS extra_photos
     FROM profiles ORDER BY sort_order ASC, created_at ASC, id ASC`,
  ).all<ProfileRow>();
  return json({ profiles: results.map(toProfileDto) });
}

/** POST /admin/profiles {name, sortOrder?, label?} — creates a profile (pic uploaded separately). */
async function handleCreateProfile(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const body = await readJson(req);

  const name = stringValue(body, "name")?.trim() ?? "";
  if (name.length < 1 || name.length > 100) throw new HttpError(400, "bad_name");

  let sortOrder = 0;
  const sortRaw = intValue(body, "sortOrder", "sort_order");
  if (sortRaw !== null) {
    if (sortRaw < 0) throw new HttpError(400, "bad_sort_order");
    sortOrder = sortRaw;
  }

  let id = `${slugBase(name, "profile")}-${randomSuffix()}`;
  for (let attempt = 0; attempt < 5 && (await getProfile(env, id)); attempt++) {
    id = `${slugBase(name, "profile")}-${randomSuffix()}`;
  }
  if (await getProfile(env, id)) throw new HttpError(409, "profile_exists");

  const label = parseLabelInput(body);

  const profile = await env.DB.prepare(
    `INSERT INTO profiles (id, name, pic_key, sort_order, created_at, label, is_pre)
     VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6)
     RETURNING ${PROFILE_COLS}`,
  )
    .bind(id, name, sortOrder, now, label, body.preProfile === true ? 1 : 0)
    .first<ProfileRow>();
  if (!profile) throw new HttpError(500, "profile_create_failed");
  return json({ profile: toProfileDto(profile) }, 201);
}

/**
 * PATCH /admin/profiles/:id/showtime {showtimeMin: number|null} — D119
 * daily showtime (minutes after midnight Asia/Yangon); null clears the
 * schedule and drops its unsent reminders so a later re-set starts clean.
 */
async function handlePatchProfileShowtime(
  req: Request,
  env: Env,
  now: number,
  rawId: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const id = paramId(rawId);
  if (!PROFILE_ID_RE.test(id)) throw new HttpError(404, "not_found");
  const body = await readJson(req);
  if (!("showtimeMin" in body)) throw new HttpError(400, "bad_showtime");
  const raw = body.showtimeMin;
  if (raw !== null && !isValidShowtimeMin(raw)) throw new HttpError(400, "bad_showtime");

  const profile = await getProfile(env, id);
  if (!profile) throw new HttpError(404, "not_found");

  const statements = [
    env.DB.prepare("UPDATE profiles SET showtime_min = ?1 WHERE id = ?2").bind(raw, id),
  ];
  if (raw === null) {
    statements.push(
      env.DB.prepare("DELETE FROM show_reminders WHERE profile_id = ?1 AND sent_at IS NULL").bind(id),
    );
  }
  await env.DB.batch(statements);
  const updated = await getProfile(env, id);
  return json({ profile: updated ? toProfileDto(updated) : null });
}

/**
 * PUT /admin/profiles/:id/pic — multipart `file`, image types only, ≤5MB.
 * Worker-proxied (a pic is far under the request-size ceiling, and this
 * avoids depending on S3 presign config for a thumbnail). The R2 key carries
 * a fresh random suffix per upload, so the public pic URL changes on replace
 * and stale caches miss naturally; the old object is deleted best-effort.
 */
async function handleUploadProfilePic(
  req: Request,
  env: Env,
  now: number,
  rawId: string,
  kind: "pic" | "mark" | "bg" = "pic",
): Promise<Response> {
  await requireAdmin(req, env, now);
  const id = paramId(rawId);
  if (!PROFILE_ID_RE.test(id)) throw new HttpError(404, "not_found");
  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");

  const profile = await getProfile(env, id);
  if (!profile) throw new HttpError(404, "not_found");

  // Bound memory before parsing: file cap plus multipart overhead allowance.
  const declared = Number(req.headers.get("Content-Length") ?? "0");
  if (declared > MAX_PIC_BYTES + 1024 * 1024) throw new HttpError(413, "payload_too_large");

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw new HttpError(400, "bad_file");
  }
  const file = form.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "bad_file");

  const ext = PIC_EXT_BY_TYPE[file.type.toLowerCase()];
  if (!ext) throw new HttpError(400, "bad_file_type");
  if (file.size > MAX_PIC_BYTES) throw new HttpError(413, "payload_too_large");
  if (file.size === 0) throw new HttpError(400, "bad_file");

  const bytes = await file.arrayBuffer();
  if (bytes.byteLength === 0) throw new HttpError(400, "bad_file");
  if (bytes.byteLength > MAX_PIC_BYTES) throw new HttpError(413, "payload_too_large");

  const key = `${{ pic: "profiles", mark: "marks", bg: "backgrounds" }[kind]}/${id}-${randomSuffix()}.${ext}`;
  await env.MEDIA.put(key, bytes);

  const column = ({ pic: "pic_key", mark: "mark_key", bg: "bg_key" } as const)[kind];
  const oldKey = profile[column];
  await env.DB.prepare(`UPDATE profiles SET ${column} = ?1 WHERE id = ?2`).bind(key, id).run();
  if (oldKey && oldKey !== key) {
    try {
      await env.MEDIA.delete(oldKey);
    } catch {
      // Best effort: an orphaned old pic is harmless, the DB points at the new key.
    }
  }

  const updated = await getProfile(env, id);
  return json({ profile: updated ? toProfileDto(updated) : null });
}

/** GET /admin/profiles/:id/mark — the private mark image (D79). Never public, never cached. */
async function handleGetProfileMark(req: Request, env: Env, now: number, rawId: string): Promise<Response> {
  await requireAdmin(req, env, now);
  const id = paramId(rawId);
  if (!PROFILE_ID_RE.test(id)) throw new HttpError(404, "not_found");
  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");
  const key = (await getProfile(env, id))?.mark_key;
  const obj = key ? await env.MEDIA.get(key) : null;
  if (!key || !obj) throw new HttpError(404, "not_found");
  const ext = key.slice(key.lastIndexOf(".") + 1);
  const type = Object.entries(PIC_EXT_BY_TYPE).find(([, e]) => e === ext)?.[0];
  return new Response(obj.body, {
    headers: {
      "Content-Type": type ?? "application/octet-stream",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** One pending payment as the dashboard card needs it (D33). */
function toPendingPaymentDto(r: PendingTopupRow, now: number) {
  const expiresAt = r.created_at + TOPUP_EXPIRY_SEC;
  return {
    id: r.id,
    kind: r.video_id ? "video" : "wallet",
    amountMmk: r.amount_mmk,
    provider: r.provider,
    cryptoAmount: r.crypto_amount,
    cryptoRate: r.crypto_rate,
    explorerUrl:
      r.provider === "usdt" ? `https://bscscan.com/tx/${r.txn_ref}`
      : r.provider === "btc" ? `https://mempool.space/tx/${r.txn_ref}` : null,
    txnRef: r.txn_ref,
    account: { tgId: r.tg_id, username: r.username, firstName: r.first_name },
    video: r.video_id
      ? {
          id: r.video_id,
          title: r.video_title,
          label: r.label,
          profileName: r.profile_name,
          profilePicUrl: r.profile_id ? profilePicUrl(r.profile_id, r.profile_pic_key) : null,
        }
      : null,
    createdAt: r.created_at,
    expiresAt,
    secondsLeft: Math.max(0, expiresAt - now),
  };
}

/** GET /admin/topups — the pending payment queue (sweeps auto-cancelled rows first), oldest first. */
async function handleListPayments(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const rows = await listPendingTopups(env.DB, now);
  return json({ payments: rows.map((r) => toPendingPaymentDto(r, now)), serverNow: now });
}

/**
 * POST /admin/topups/:id/decision { decision: "confirmed" | "rejected" }
 * Same exactly-once decideTopup the bot uses. Dashboard password auth has no
 * per-admin identity, so decided_by is 0 (bot decisions store the admin's tg id).
 */
async function handleDecidePayment(
  req: Request,
  env: Env,
  now: number,
  idRaw: string,
  deps: Deps | undefined,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const id = Number(idRaw);
  if (!/^\d{1,12}$/.test(idRaw) || !Number.isSafeInteger(id) || id < 1) throw new HttpError(404, "not_found");
  const body = await readJson(req);
  const decision = body.decision;
  if (decision !== "confirmed" && decision !== "rejected") throw new HttpError(400, "bad_decision");

  const res = await decideTopup(env.DB, id, decision, 0, now);
  if (!res.ok) throw new HttpError(res.reason === "not_found" ? 404 : 409, res.reason);

  if (deps) await notifyTopupDecided(deps.api, decision, res);
  return json({
    id,
    status: decision,
    videoUnlocked: res.purchase?.ok === true,
    balanceMmk: res.balanceAfterMmk,
    firstBonusMmk: res.firstBonusMmk,
  });
}

/**
 * POST /admin/profiles/:id/extra-videos {caption, tokenPrice, clipStartSec?,
 * consentDeclared, aiDeclared?} — D105 extra video draft. The server forces
 * kind='extra', ticket_tokens = the admin token price (price = tokens x 300 so
 * the wallet ledger is reused), preview_sec = 1 placeholder, hover clip fixed
 * at 3s from clipStartSec (default 0). Upload/processing/publish then reuse
 * the normal video pipeline untouched.
 */
async function handleCreateExtraVideo(
  req: Request,
  env: Env,
  now: number,
  profileIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const profileId = paramId(profileIdRaw);
  if (!PROFILE_ID_RE.test(profileId)) throw new HttpError(400, "bad_profile_id");
  const profile = await getProfile(env, profileId);
  if (!profile) throw new HttpError(404, "not_found");

  const body = await readJson(req);
  const caption = (stringValue(body, "caption") ?? stringValue(body, "title") ?? "").trim();
  if (caption.length < 1 || caption.length > 200) throw new HttpError(400, "bad_title");
  const tokens = intValue(body, "tokenPrice", "tokens", "ticketTokens");
  if (tokens === null || tokens < 1 || tokens > 1000) throw new HttpError(400, "bad_token_price");
  if (body.consentDeclared !== true) throw new HttpError(400, "consent_declaration_required");
  const label = isContentLabel(profile.label) ? profile.label : null;
  if (label === "ai-generation" && body.aiDeclared !== true) {
    throw new HttpError(400, "ai_declaration_required");
  }
  const clipStartRaw = body.clipStartSec ?? body.clip_start_sec;
  let clipStartSec = 0;
  if (clipStartRaw !== undefined && clipStartRaw !== null && clipStartRaw !== "") {
    const parsed = intValue(body, "clipStartSec", "clip_start_sec");
    if (parsed === null || parsed < 0 || parsed > 86400) throw new HttpError(400, "bad_clip_start_sec");
    clipStartSec = parsed;
  }

  let id = `${slugBase(caption)}-${randomSuffix()}`;
  for (let attempt = 0; attempt < 5 && (await getVideo(env, id)); attempt++) {
    id = `${slugBase(caption)}-${randomSuffix()}`;
  }
  if (await getVideo(env, id)) throw new HttpError(409, "video_exists");

  const video = await env.DB.prepare(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec,
                         preview_bytes, full_key, blur_key, poster_key, profile_id, is_published, created_at, label,
                         clip_start_sec, clip_len_sec, access, ai_declared_at, ticket_tokens, kind)
     VALUES (?1, ?2, ?3, 'MMK', 1, 1, 0, '', '', NULL, ?4, 0, ?5, ?6, ?7, 3, 'paid', ?8, ?9, 'extra')
     RETURNING ${VIDEO_COLS}`,
  )
    .bind(
      id,
      caption,
      tokens * 300,
      profileId,
      now,
      label,
      clipStartSec,
      label === "ai-generation" ? now : null,
      tokens,
    )
    .first<VideoRow>();
  if (!video) throw new HttpError(500, "video_create_failed");
  return json({ video: toVideoDto(video, null, await wmContext(env)) }, 201);
}

/**
 * PATCH /admin/videos/:id/token-price {tokenPrice} — D105: reprice an extra
 * video for future buyers. Existing permanent unlocks are unaffected.
 */
async function handlePatchTokenPrice(
  req: Request,
  env: Env,
  now: number,
  videoIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const videoId = paramId(videoIdRaw);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(400, "bad_id");
  const body = await readJson(req);
  const tokens = intValue(body, "tokenPrice", "tokens");
  if (tokens === null || tokens < 1 || tokens > 1000) throw new HttpError(400, "bad_token_price");
  const video = await getVideo(env, videoId);
  if (!video) throw new HttpError(404, "not_found");
  if (video.kind !== "extra") throw new HttpError(409, "not_extra_video");
  await env.DB.prepare("UPDATE videos SET ticket_tokens = ?1, price = ?2 WHERE id = ?3")
    .bind(tokens, tokens * 300, videoId)
    .run();
  const updated = await getVideo(env, videoId);
  const job = await latestJob(env, videoId);
  return json({ video: updated ? toVideoDto(updated, job, await wmContext(env)) : null });
}

/**
 * PATCH /admin/videos/:id/kind {kind:'extra', tokenPrice?} — D130: move a
 * room video to Extra. An extra belongs under the profile while Offline
 * (below the 3 Off Show buttons); it must never sit in the room main place.
 * This is the in-admin fix for a video uploaded through the wrong form.
 * Idempotent when already extra. Token price: explicit tokenPrice, else
 * derived price/300 when MMK and an exact multiple (1 tk = 300 MMK).
 */
async function handlePatchVideoKind(
  req: Request,
  env: Env,
  now: number,
  videoIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const videoId = paramId(videoIdRaw);
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(400, "bad_id");
  const body = await readJson(req);
  if (body.kind !== "extra") throw new HttpError(400, "bad_kind");
  let tokens: number | null = null;
  if (body.tokenPrice !== undefined || body.tokens !== undefined) {
    tokens = intValue(body, "tokenPrice", "tokens");
    if (tokens === null || tokens < 1 || tokens > 1000) throw new HttpError(400, "bad_token_price");
  }
  const video = await getVideo(env, videoId);
  if (!video) throw new HttpError(404, "not_found");
  if (video.kind === "extra") {
    const job = await latestJob(env, videoId);
    return json({ video: toVideoDto(video, job, await wmContext(env)) });
  }
  if (video.kind !== "room") throw new HttpError(409, "bad_kind");
  if (!video.profile_id) throw new HttpError(409, "no_profile");
  if (video.access === "free") throw new HttpError(409, "free_video");
  if (video.ticket_tokens !== null) throw new HttpError(409, "ticket_video");
  if (tokens === null) {
    if (video.currency !== "MMK" || video.price % 300 !== 0 || video.price / 300 < 1 || video.price / 300 > 1000) {
      throw new HttpError(400, "bad_token_price");
    }
    tokens = video.price / 300;
  }
  await env.DB.prepare(
    "UPDATE videos SET kind = 'extra', ticket_tokens = ?1, price = ?2, clip_len_sec = 3 WHERE id = ?3 AND kind = 'room'",
  )
    .bind(tokens, tokens * 300, videoId)
    .run();
  const updated = await getVideo(env, videoId);
  const job = await latestJob(env, videoId);
  return json({ video: updated ? toVideoDto(updated, job, await wmContext(env)) : null });
}

interface ExtraPhotoAdminRow {
  id: string;
  profile_id: string;
  caption: string;
  token_price: number;
  image_key: string;
  thumb_key: string;
  width: number | null;
  height: number | null;
  is_published: number;
  created_at: number;
}

const EXTRA_PHOTO_COLS =
  "id, profile_id, caption, token_price, image_key, thumb_key, width, height, is_published, created_at";

function toExtraPhotoDto(row: ExtraPhotoAdminRow): Record<string, unknown> {
  return {
    id: row.id,
    profileId: row.profile_id,
    caption: row.caption,
    tokens: row.token_price,
    thumbUrl: `/admin/extra-photos/${row.id}/thumb`,
    width: row.width,
    height: row.height,
    isPublished: row.is_published === 1,
    createdAt: row.created_at,
  };
}

async function getExtraPhoto(env: Env, id: string): Promise<ExtraPhotoAdminRow | null> {
  return env.DB.prepare(`SELECT ${EXTRA_PHOTO_COLS} FROM extra_photos WHERE id = ?1`)
    .bind(id)
    .first<ExtraPhotoAdminRow>();
}

/** JPEG magic bytes — the dashboard re-encodes every extra photo to JPEG. */
function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/**
 * POST /admin/profiles/:id/extra-photos — multipart {caption, tokenPrice,
 * width?, height?, file, thumb}. D105: the dashboard canvas produces both the
 * re-encoded full JPEG (paid bytes, EXIF stripped) and a separate blurred
 * thumb JPEG (public teaser); the Worker has no image processing and CSS blur
 * over the full image would leak it. Published immediately (the admin upload
 * is the intent); unpublish is the removal path, like everywhere else here.
 */
async function handleCreateExtraPhoto(
  req: Request,
  env: Env,
  now: number,
  profileIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const profileId = paramId(profileIdRaw);
  if (!PROFILE_ID_RE.test(profileId)) throw new HttpError(400, "bad_profile_id");
  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");
  const profile = await getProfile(env, profileId);
  if (!profile) throw new HttpError(404, "not_found");

  const declared = Number(req.headers.get("Content-Length") ?? "0");
  if (declared > MAX_PIC_BYTES * 2 + 1024 * 1024) throw new HttpError(413, "payload_too_large");

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw new HttpError(400, "bad_file");
  }
  const caption = String(form.get("caption") ?? "").trim();
  if (caption.length > 200) throw new HttpError(400, "bad_title");
  const tokens = Number(form.get("tokenPrice") ?? "0");
  if (!Number.isSafeInteger(tokens) || tokens < 0 || tokens > 1000) {
    throw new HttpError(400, "bad_token_price");
  }
  const widthRaw = Number(form.get("width") ?? "0");
  const heightRaw = Number(form.get("height") ?? "0");
  const width = Number.isSafeInteger(widthRaw) && widthRaw > 0 && widthRaw <= 20000 ? widthRaw : null;
  const height = Number.isSafeInteger(heightRaw) && heightRaw > 0 && heightRaw <= 20000 ? heightRaw : null;

  const file = form.get("file");
  const thumb = form.get("thumb");
  if (!(file instanceof File) || !(thumb instanceof File)) throw new HttpError(400, "bad_file");
  if (file.size === 0 || thumb.size === 0) throw new HttpError(400, "bad_file");
  if (file.size > MAX_PIC_BYTES || thumb.size > MAX_PIC_BYTES) {
    throw new HttpError(413, "payload_too_large");
  }
  const [fileBytes, thumbBytes] = await Promise.all([file.arrayBuffer(), thumb.arrayBuffer()]);
  if (!isJpeg(new Uint8Array(fileBytes)) || !isJpeg(new Uint8Array(thumbBytes))) {
    throw new HttpError(400, "bad_file_type");
  }

  let id = `${slugBase(caption || profile.name, "photo")}-${randomSuffix()}`;
  for (let attempt = 0; attempt < 5 && (await getExtraPhoto(env, id)); attempt++) {
    id = `${slugBase(caption || profile.name, "photo")}-${randomSuffix()}`;
  }
  if (await getExtraPhoto(env, id)) throw new HttpError(409, "photo_exists");

  const imageKey = `extra-photo/${id}.jpg`;
  const thumbKey = `extra-photo-thumb/${id}.jpg`;
  await env.MEDIA.put(imageKey, fileBytes);
  await env.MEDIA.put(thumbKey, thumbBytes);

  const photo = await env.DB.prepare(
    `INSERT INTO extra_photos (id, profile_id, caption, token_price, image_key, thumb_key,
                               width, height, is_published, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9)
     RETURNING ${EXTRA_PHOTO_COLS}`,
  )
    .bind(id, profileId, caption, tokens, imageKey, thumbKey, width, height, now)
    .first<ExtraPhotoAdminRow>();
  if (!photo) throw new HttpError(500, "photo_create_failed");
  return json({ photo: toExtraPhotoDto(photo) }, 201);
}

/** GET /admin/profiles/:id/extra-photos — every extra photo of the profile, newest first. */
async function handleListExtraPhotos(
  req: Request,
  env: Env,
  now: number,
  profileIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const profileId = paramId(profileIdRaw);
  if (!PROFILE_ID_RE.test(profileId)) throw new HttpError(400, "bad_profile_id");
  const { results } = await env.DB.prepare(
    `SELECT ${EXTRA_PHOTO_COLS} FROM extra_photos
      WHERE profile_id = ?1 ORDER BY created_at DESC, id DESC`,
  )
    .bind(profileId)
    .all<ExtraPhotoAdminRow>();
  return json({ photos: results.map(toExtraPhotoDto) });
}

/** PATCH /admin/extra-photos/:id {caption?, tokenPrice?, isPublished?} — edit/hide one photo. */
async function handlePatchExtraPhoto(
  req: Request,
  env: Env,
  now: number,
  photoIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const photoId = paramId(photoIdRaw);
  if (!VIDEO_ID_RE.test(photoId)) throw new HttpError(400, "bad_id");
  const photo = await getExtraPhoto(env, photoId);
  if (!photo) throw new HttpError(404, "not_found");
  const body = await readJson(req);

  let caption = photo.caption;
  if (body.caption !== undefined) {
    caption = (stringValue(body, "caption") ?? "").trim();
    if (caption.length > 200) throw new HttpError(400, "bad_title");
  }
  let tokens = photo.token_price;
  if (body.tokenPrice !== undefined || body.tokens !== undefined) {
    const parsed = intValue(body, "tokenPrice", "tokens");
    if (parsed === null || parsed < 0 || parsed > 1000) throw new HttpError(400, "bad_token_price");
    tokens = parsed;
  }
  let published = photo.is_published;
  const flag = body.is_published ?? body.isPublished;
  if (flag !== undefined) {
    if (typeof flag !== "boolean") throw new HttpError(400, "bad_request");
    published = flag ? 1 : 0;
  }
  await env.DB.prepare(
    "UPDATE extra_photos SET caption = ?1, token_price = ?2, is_published = ?3 WHERE id = ?4",
  )
    .bind(caption, tokens, published, photoId)
    .run();
  const updated = await getExtraPhoto(env, photoId);
  return json({ photo: updated ? toExtraPhotoDto(updated) : null });
}

/** GET /admin/extra-photos/:id/thumb — admin-only blurred thumb preview (drafts included). */
async function handleAdminExtraPhotoThumb(
  req: Request,
  env: Env,
  now: number,
  photoIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const photoId = paramId(photoIdRaw);
  if (!VIDEO_ID_RE.test(photoId)) throw new HttpError(404, "not_found");
  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");
  const photo = await getExtraPhoto(env, photoId);
  if (!photo?.thumb_key) throw new HttpError(404, "not_found");
  const obj = await env.MEDIA.get(photo.thumb_key);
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

/** Routes every /admin/* request. Unknown shapes fall through to 404. */
export async function handleAdmin(
  req: Request,
  env: Env,
  now: number,
  pathname: string,
  deps?: Deps,
): Promise<Response> {
  const seg = pathname.split("/").filter((s) => s.length > 0);
  const method = req.method;

  if (seg[0] === "admin" && seg.length === 2 && seg[1] === "login" && method === "POST") {
    return handleLogin(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 2 && seg[1] === "me" && method === "GET") {
    return handleMe(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 2 && seg[1] === "videos") {
    if (method === "GET") return handleListVideos(req, env, now);
    if (method === "POST") return handleCreateVideo(req, env, now);
  }
  if (
    seg[0] === "admin" && seg.length === 5 && seg[1] === "videos" && seg[3] === "uploads" &&
    method === "POST"
  ) {
    if (seg[4] === "init") return handleInitUpload(req, env, now, seg[2] ?? "");
    if (seg[4] === "complete") return handleCompleteUpload(req, env, now, seg[2] ?? "");
    if (seg[4] === "abort") return handleAbortUpload(req, env, now, seg[2] ?? "");
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "videos" && seg[3] === "publish" &&
    method === "PATCH"
  ) {
    return handlePublish(req, env, now, seg[2] ?? "", deps);
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "videos" && seg[3] === "title" &&
    method === "PATCH"
  ) {
    return handleRenameVideo(req, env, now, seg[2] ?? "");
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "videos" && seg[3] === "fs-orientation" &&
    method === "PATCH"
  ) {
    return handlePatchFsOrientation(req, env, now, seg[2] ?? "");
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "videos" && seg[3] === "access" &&
    method === "PATCH"
  ) {
    return handlePatchAccess(req, env, now, seg[2] ?? "");
  }
  if (
    seg[0] === "admin" && seg.length === 3 && seg[1] === "videos" && seg[2] === "hls-missing" &&
    method === "GET"
  ) {
    return handleListHlsMissing(req, env);
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "videos" && seg[3] === "hls" &&
    method === "POST"
  ) {
    return handleRegisterHls(req, env, now, seg[2] ?? "");
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "videos" && seg[3] === "hls-rollout" &&
    method === "PATCH"
  ) {
    return handleSetHlsRollout(req, env, now, seg[2] ?? "");
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "videos" && seg[3] === "logo-overlay" &&
    method === "PATCH"
  ) {
    return handlePatchLogoOverlay(req, env, now, seg[2] ?? "");
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "videos" && seg[3] === "watermark" &&
    method === "PATCH"
  ) {
    return handlePatchWatermark(req, env, now, seg[2] ?? "");
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "videos" && seg[3] === "poster" &&
    method === "GET"
  ) {
    return handleAdminPosterPreview(req, env, now, seg[2] ?? "");
  }
  if (seg[0] === "admin" && seg.length === 2 && seg[1] === "profiles") {
    if (method === "GET") return handleListProfiles(req, env, now);
    if (method === "POST") return handleCreateProfile(req, env, now);
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "profiles" && seg[3] === "showtime" &&
    method === "PATCH"
  ) {
    return handlePatchProfileShowtime(req, env, now, seg[2] ?? "");
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "profiles" && seg[3] === "pic" &&
    method === "PUT"
  ) {
    return handleUploadProfilePic(req, env, now, seg[2] ?? "");
  }
  if (seg[0] === "admin" && seg.length === 4 && seg[1] === "profiles" && seg[3] === "mark") {
    if (method === "GET") return handleGetProfileMark(req, env, now, seg[2] ?? "");
    if (method === "PUT") return handleUploadProfilePic(req, env, now, seg[2] ?? "", "mark");
  }
  if (seg[0] === "admin" && seg.length === 4 && seg[1] === "profiles" && seg[3] === "bg" && method === "PUT") {
    return handleUploadProfilePic(req, env, now, seg[2] ?? "", "bg");
  }
  // D105 extra media (Off Show Videos/Photos tabs).
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "profiles" && seg[3] === "extra-videos" &&
    method === "POST"
  ) {
    return handleCreateExtraVideo(req, env, now, seg[2] ?? "");
  }
  if (seg[0] === "admin" && seg.length === 4 && seg[1] === "profiles" && seg[3] === "extra-photos") {
    if (method === "POST") return handleCreateExtraPhoto(req, env, now, seg[2] ?? "");
    if (method === "GET") return handleListExtraPhotos(req, env, now, seg[2] ?? "");
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "videos" && seg[3] === "token-price" &&
    method === "PATCH"
  ) {
    return handlePatchTokenPrice(req, env, now, seg[2] ?? "");
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "videos" && seg[3] === "kind" &&
    method === "PATCH"
  ) {
    return handlePatchVideoKind(req, env, now, seg[2] ?? "");
  }
  if (seg[0] === "admin" && seg.length === 3 && seg[1] === "extra-photos" && method === "PATCH") {
    return handlePatchExtraPhoto(req, env, now, seg[2] ?? "");
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "extra-photos" && seg[3] === "thumb" &&
    method === "GET"
  ) {
    return handleAdminExtraPhotoThumb(req, env, now, seg[2] ?? "");
  }
  // D58: read-only insight views for the dashboard Tracking and Users tabs.
  if (seg[0] === "admin" && seg.length === 2 && seg[1] === "tracking" && method === "GET") {
    return handleAdminTracking(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 2 && seg[1] === "users" && method === "GET") {
    return handleAdminUsers(req, env, now);
  }
  // D156: Bot Stats tab (counts + recent joined with join times).
  if (seg[0] === "admin" && seg.length === 2 && seg[1] === "bot-stats" && method === "GET") {
    return handleAdminBotStats(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 2 && seg[1] === "love-notes" && method === "GET") {
    return handleAdminLoveNotes(req, env, now);
  }
  // D145: Support tab history review.
  if (
    seg[0] === "admin" && seg.length === 3 && seg[1] === "support" &&
    seg[2] === "conversations" && method === "GET"
  ) {
    return handleAdminSupportConversations(req, env, now);
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "support" &&
    seg[2] === "conversations" && method === "GET"
  ) {
    return handleAdminSupportThread(req, env, now, seg[3] ?? "");
  }
  if (seg[0] === "admin" && seg.length === 2 && seg[1] === "topups" && method === "GET") {
    return handleListPayments(req, env, now);
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "topups" && seg[3] === "decision" &&
    method === "POST"
  ) {
    return handleDecidePayment(req, env, now, seg[2] ?? "", deps);
  }
  if (seg[0] === "admin" && seg.length === 3 && seg[1] === "settings" && seg[2] === "on-show") {
    if (method === "GET") return handleGetOnShowSettings(req, env, now);
    if (method === "PUT") return handlePutOnShowSettings(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 2 && seg[1] === "lineup" && method === "GET") {
    return handleGetLineup(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 3 && seg[1] === "lineup" && seg[2] === "swap" && method === "POST") {
    return handleLineupSwap(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 3 && seg[1] === "lineup" && seg[2] === "broadcast" && method === "POST") {
    return handleLineupBroadcast(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 4 && seg[1] === "lineup" && seg[2] === "broadcast" && seg[3] === "test" && method === "POST") {
    return handleLineupBroadcastTest(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 3 && seg[1] === "settings" && seg[2] === "all-access") {
    if (method === "GET") return handleGetPassSettings(req, env, now);
    if (method === "PUT") return handlePutPassSettings(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 3 && seg[1] === "settings" && seg[2] === "checkin") {
    if (method === "GET") return handleGetCheckinSettings(req, env, now);
    if (method === "PUT") return handlePutCheckinSettings(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 3 && seg[1] === "settings" && seg[2] === "first-bonus") {
    if (method === "GET") return handleGetFirstBonusSettings(req, env, now);
    if (method === "PUT") return handlePutFirstBonusSettings(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 3 && seg[1] === "settings" && seg[2] === "more") {
    if (method === "GET") return handleGetMoreSettings(req, env, now);
    if (method === "PUT") return handlePutMoreSettings(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 3 && seg[1] === "settings" && seg[2] === "payment") {
    if (method === "GET") return handleGetPaymentSettings(req, env, now);
    if (method === "PUT") return handlePutPaymentSettings(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 3 && seg[1] === "jobs" && seg[2] === "next" && method === "GET") {
    return handleClaimNext(req, env, now);
  }
  if (seg[0] === "admin" && seg.length === 4 && seg[1] === "jobs" && method === "POST") {
    if (seg[3] === "complete") return handleCompleteJob(req, env, now, seg[2] ?? "");
    if (seg[3] === "fail") return handleFailJob(req, env, now, seg[2] ?? "");
    if (seg[3] === "retry") return handleRetryJob(req, env, now, seg[2] ?? "");
  }

  throw new HttpError(404, "not_found");
}
