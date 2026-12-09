import type { Env } from "../env";
import {
  isDevMode,
  issueAdminToken,
  requireAdmin,
  requireProcessor,
  verifyDashboardPassword,
} from "../lib/admin-auth";
import { bytesToHex } from "../lib/encoding";
import { HttpError, json, readJson } from "../lib/http";
import { adminSessionSecret } from "../lib/secrets";

/**
 * Phase 2 admin dashboard API (/admin/*).
 * Two trust boundaries share this router:
 *  - Browser dashboard (login/me/videos/raw/publish/retry): password login
 *    session token (see lib/admin-auth.ts).
 *  - Local processor calls (jobs/next, complete, fail): PROCESSOR_TOKEN bearer.
 * The Worker is the control plane; ffmpeg runs only on the owner's PC.
 */

const VIDEO_ID_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;
const CURRENCY_RE = /^[A-Z]{3,5}$/;
const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const ERROR_TEXT_MAX = 2000;

interface VideoRow {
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
  is_published: number;
  created_at: number;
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
  "id, title, price, currency, duration_sec, preview_sec, preview_bytes, full_key, blur_key, poster_key, is_published, created_at";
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

function toVideoDto(video: VideoRow, job: JobRow | null): Record<string, unknown> {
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
    isPublished: video.is_published === 1,
    createdAt: video.created_at,
    displayStatus,
    job: job ? toJobDto(job) : null,
  };
}

async function getVideo(env: Env, id: string): Promise<VideoRow | null> {
  return env.DB.prepare(`SELECT ${VIDEO_COLS} FROM videos WHERE id = ?1`).bind(id).first<VideoRow>();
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

function slugBase(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug || "video";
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
    `SELECT v.id, v.title, v.price, v.currency, v.duration_sec, v.preview_sec,
            v.preview_bytes, v.full_key, v.blur_key, v.poster_key, v.is_published, v.created_at,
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
    return toVideoDto(row, job);
  });
  return json({ videos });
}

/** POST /admin/videos {title, price, currency?, preview_sec, id?} — creates the draft row. */
async function handleCreateVideo(req: Request, env: Env, now: number): Promise<Response> {
  const admin = await requireAdmin(req, env, now);
  const body = await readJson(req);

  const title = stringValue(body, "title")?.trim() ?? "";
  if (title.length < 1 || title.length > 200) throw new HttpError(400, "bad_title");

  const price = intValue(body, "price");
  if (price === null || price <= 0) throw new HttpError(400, "bad_price");

  const previewSec = intValue(body, "preview_sec", "previewSec");
  if (previewSec === null || previewSec < 0 || previewSec > 86400) {
    throw new HttpError(400, "bad_preview_sec");
  }

  const currencyRaw = stringValue(body, "currency");
  const currency = (currencyRaw?.trim().toUpperCase() || "MMK") as string;
  if (!CURRENCY_RE.test(currency)) throw new HttpError(400, "bad_currency");

  const requestedId = stringValue(body, "id")?.trim();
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
                         preview_bytes, full_key, blur_key, poster_key, is_published, created_at)
     VALUES (?1, ?2, ?3, ?4, 1, ?5, 0, '', '', NULL, 0, ?6)
     RETURNING ${VIDEO_COLS}`,
  )
    .bind(id, title, price, currency, previewSec, now)
    .first<VideoRow>();
  if (!video) throw new HttpError(500, "video_create_failed");

  void admin;
  return json({ video: toVideoDto(video, null) }, 201);
}

function maxUploadBytes(env: Env): number {
  const n = Number(env.MAX_UPLOAD_BYTES ?? "");
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_MAX_UPLOAD_BYTES;
}

/** PUT /admin/videos/:id/raw — streams the raw MP4 to R2 and queues a job. */
async function handleUploadRaw(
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
  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");
  if (!req.body) throw new HttpError(400, "empty_upload");

  const active = await env.DB.prepare(
    "SELECT id FROM upload_jobs WHERE video_id = ?1 AND status IN ('queued', 'processing') LIMIT 1",
  )
    .bind(videoId)
    .first<{ id: string }>();
  if (active) throw new HttpError(409, "upload_in_progress");

  const max = maxUploadBytes(env);
  const declared = Number(req.headers.get("Content-Length") ?? "0");
  if (Number.isSafeInteger(declared) && declared > max) {
    throw new HttpError(413, "payload_too_large");
  }

  let total = 0;
  let tooLarge = false;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > max) {
        tooLarge = true;
        controller.error(new Error("payload_too_large"));
        return;
      }
      controller.enqueue(chunk);
    },
  });

  const rawKey = `raw/${videoId}/source.mp4`;
  try {
    await env.MEDIA.put(rawKey, req.body.pipeThrough(counter), {
      httpMetadata: { contentType: req.headers.get("Content-Type") || "video/mp4" },
    });
  } catch (err) {
    if (tooLarge) throw new HttpError(413, "payload_too_large");
    console.error("raw_put_failed", err instanceof Error ? err.name : "unknown");
    throw new HttpError(502, "storage_put_failed");
  }
  if (total === 0) {
    try {
      await env.MEDIA.delete(rawKey);
    } catch {
      // best effort: an empty object under the unpublished prefix is inert
    }
    throw new HttpError(400, "empty_upload");
  }

  const jobId = crypto.randomUUID();
  const job = await env.DB.prepare(
    `INSERT INTO upload_jobs (id, video_id, raw_key, status, error_text, created_by,
                              created_at, updated_at, started_at, finished_at)
     VALUES (?1, ?2, ?3, 'queued', NULL, ?4, ?5, ?5, NULL, NULL)
     RETURNING ${JOB_COLS}`,
  )
    .bind(jobId, videoId, rawKey, admin.createdBy, now)
    .first<JobRow>();
  if (!job) throw new HttpError(500, "job_create_failed");

  // A fresh upload must never inherit a previous publish decision.
  await env.DB.prepare("UPDATE videos SET is_published = 0 WHERE id = ?1").bind(videoId).run();

  return json({ job: toJobDto(job), videoId, rawKey }, 201);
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

  if (!(video.preview_sec < durationSec)) {
    throw new HttpError(400, "preview_not_shorter_than_duration");
  }

  await env.DB.prepare(
    `UPDATE videos SET duration_sec = ?1, preview_bytes = ?2, full_key = ?3,
                       blur_key = ?4, poster_key = ?5
     WHERE id = ?6`,
  )
    .bind(durationSec, previewBytes, fullKey, blurKey, posterKey, video.id)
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
    video: updatedVideo ? toVideoDto(updatedVideo, done) : null,
  });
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

  await env.DB.prepare("UPDATE videos SET is_published = ?1 WHERE id = ?2")
    .bind(flag ? 1 : 0, videoId)
    .run();

  const updated = await getVideo(env, videoId);
  const job = await latestJob(env, videoId);
  return json({ video: updated ? toVideoDto(updated, job) : null });
}

/** Routes every /admin/* request. Unknown shapes fall through to 404. */
export async function handleAdmin(
  req: Request,
  env: Env,
  now: number,
  pathname: string,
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
    seg[0] === "admin" && seg.length === 4 && seg[1] === "videos" && seg[3] === "raw" &&
    method === "PUT"
  ) {
    return handleUploadRaw(req, env, now, seg[2] ?? "");
  }
  if (
    seg[0] === "admin" && seg.length === 4 && seg[1] === "videos" && seg[3] === "publish" &&
    method === "PATCH"
  ) {
    return handlePublish(req, env, now, seg[2] ?? "");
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
