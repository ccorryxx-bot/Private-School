#!/usr/bin/env node
/**
 * Local processor for Phase 2 admin uploads (owner's PC — ffmpeg cannot run on Workers).
 *
 * Flow: claim oldest queued job -> rclone download raw/{id}/source.mp4 ->
 * ffprobe the source -> plan (D24): re-encode to the delivery profile
 * (H.264 yuv420p, short side <= 720, capped bitrate, 2s GOP, keyframe forced at
 * preview_sec, AAC 96k, faststart) UNLESS the source already fits, then
 * faststart remux only -> smooth blur proxy (80px crush -> <=480px gblur,
 * darkened/desaturated, no audio) + poster at preview_sec ->
 * ffprobe duration/preview_bytes (+ duration sanity check vs source) ->
 * rclone upload full/blur/poster -> POST complete (or fail with the stderr tail).
 * Raw original stays in R2, so any video can be re-processed with new settings.
 *
 * Env: API_BASE, PROCESSOR_TOKEN, RCLONE_REMOTE (e.g. cf:private-school-media-apac)
 * Optional: POLL_SEC (default 10).
 * Encode knobs (all optional, invalid values fail fast at startup):
 *   ENCODE_MODE=auto|always|never (default auto), ENCODE_PRESET (default medium),
 *   ENCODE_CRF (default 23), ENCODE_MAXRATE_KBPS (default 1800),
 *   ENCODE_MAX_SHORT_SIDE (default 720).
 * Flags: --once (one job then exit), --drain (claim/process oldest-first until
 * the queue is empty, capped at MAX_JOBS jobs per run — default 25 — and stops
 * after 3 consecutive claim failures), --keep-outputs (keep temp dir so the blur
 * file can be watched locally for the blur-strength review).
 */
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildAndPublishLadder } from "./hls-ladder.mjs";

export const ERROR_TEXT_MAX = 2000;

// ---------------------------------------------------------------- pure helpers

/** Keeps the tail (most recent output carries the actual ffmpeg/rclone error). */
export function truncateTail(text, max = ERROR_TEXT_MAX) {
  const s = String(text ?? "");
  return s.length <= max ? s : s.slice(-max);
}

/** Duration in whole seconds (ceil) from parsed ffprobe JSON. Throws when unusable. */
export function parseDurationSec(ffprobeJson) {
  const parsed = typeof ffprobeJson === "string" ? JSON.parse(ffprobeJson) : ffprobeJson;
  const raw = parsed?.format?.duration;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`ffprobe returned no usable duration (format.duration=${JSON.stringify(raw)})`);
  }
  return Math.ceil(seconds);
}

function packetTimeSec(packet) {
  const ptsTime = Number(packet?.pts_time);
  if (Number.isFinite(ptsTime)) return ptsTime;
  const pts = Number(packet?.pts);
  const timeBase = String(packet?.time_base ?? "");
  const [num, den] = timeBase.split("/").map(Number);
  if (Number.isFinite(pts) && Number.isFinite(num) && Number.isFinite(den) && den > 0) {
    return pts * (num / den);
  }
  return NaN;
}

/**
 * Exact preview_bytes: byte offset (`pos`) of the first keyframe packet at or
 * after preview_sec, so the full file can be cut exactly on a seekable boundary.
 * Falls back to the first packet of any kind at/after preview_sec; null when
 * the file has no packet that late (preview beyond the end).
 */
export function previewBytesFromPackets(packets, previewSec) {
  if (!Array.isArray(packets)) return null;
  let firstAny = null;
  for (const packet of packets) {
    const t = packetTimeSec(packet);
    const pos = Number(packet?.pos);
    if (!Number.isFinite(t) || !Number.isFinite(pos) || t < previewSec) continue;
    if (firstAny === null) firstAny = pos;
    const flags = String(packet?.flags ?? "");
    if (flags.includes("K")) return pos;
  }
  return firstAny;
}

/** Joins an rclone remote (`cf:bucket`) with an object key. */
export function remotePath(remote, key) {
  return `${String(remote).replace(/\/+$/, "")}/${String(key).replace(/^\/+/, "")}`;
}

// -------------------------------------------------------------- encode planning

export const ENCODE_PRESETS = [
  "ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower",
];

export const ENCODE_DEFAULTS = Object.freeze({
  mode: "auto",
  preset: "medium",
  crf: 23,
  maxrateKbps: 1800,
  maxShortSide: 720,
  maxFps: 30,
  audioKbps: 96,
  keyintSec: 2,
});

function envNumber(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`${name} must be a number between ${min} and ${max} (got ${JSON.stringify(raw)})`);
  }
  return n;
}

/** Reads the ENCODE_* env knobs. Throws on invalid values (fail fast at startup). */
/**
 * Adaptive HLS ladder settings (D38). HLS_ENABLED=0 turns the step off; a failed or
 * timed-out ladder never fails the job, the progressive MP4 is the product.
 */
export function readHlsConfig(env = process.env) {
  const enabled = String(env.HLS_ENABLED ?? "1").trim() !== "0";
  return { enabled, maxMinutes: envNumber(env, "HLS_MAX_MINUTES", 120, 5, 600) };
}

export function readEncodeConfig(env = process.env) {
  const mode = String(env.ENCODE_MODE ?? "").trim() || ENCODE_DEFAULTS.mode;
  if (!["auto", "always", "never"].includes(mode)) {
    throw new Error(`ENCODE_MODE must be auto, always or never (got ${JSON.stringify(mode)})`);
  }
  const preset = String(env.ENCODE_PRESET ?? "").trim() || ENCODE_DEFAULTS.preset;
  if (!ENCODE_PRESETS.includes(preset)) {
    throw new Error(`ENCODE_PRESET must be one of ${ENCODE_PRESETS.join(", ")} (got ${JSON.stringify(preset)})`);
  }
  return {
    ...ENCODE_DEFAULTS,
    mode,
    preset,
    crf: envNumber(env, "ENCODE_CRF", ENCODE_DEFAULTS.crf, 16, 32),
    maxrateKbps: envNumber(env, "ENCODE_MAXRATE_KBPS", ENCODE_DEFAULTS.maxrateKbps, 500, 8000),
    maxShortSide: envNumber(env, "ENCODE_MAX_SHORT_SIDE", ENCODE_DEFAULTS.maxShortSide, 360, 1080),
  };
}

function parseRate(text) {
  const [num, den] = String(text ?? "").split("/").map(Number);
  return Number.isFinite(num) && Number.isFinite(den) && den > 0 ? num / den : NaN;
}

/** Facts the planner needs, from `ffprobe -show_streams -show_format -of json`. */
export function summarizeSource(ffprobeJson) {
  const parsed = typeof ffprobeJson === "string" ? JSON.parse(ffprobeJson) : ffprobeJson;
  const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
  const video = streams.find(
    (s) => s?.codec_type === "video" && Number(s?.disposition?.attached_pic ?? 0) !== 1,
  );
  if (!video) throw new Error("source has no video stream");
  const audio = streams.find((s) => s?.codec_type === "audio");
  const width = Number(video.width);
  const height = Number(video.height);
  if (!(width > 0 && height > 0)) {
    throw new Error(`source video has no usable size (${video.width}x${video.height})`);
  }
  const fps = parseRate(video.avg_frame_rate);
  const durationSec = Number(parsed?.format?.duration);
  const totalBps = Number(parsed?.format?.bit_rate);
  return {
    videoIndex: Number.isInteger(video.index) ? video.index : 0,
    videoCodec: String(video.codec_name ?? ""),
    pixFmt: String(video.pix_fmt ?? ""),
    width,
    height,
    fps: Number.isFinite(fps) && fps > 0 ? fps : null,
    durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null,
    totalKbps: Number.isFinite(totalBps) && totalBps > 0 ? totalBps / 1000 : null,
    audioCodec: audio ? String(audio.codec_name ?? "") : null,
  };
}

/**
 * Re-encode unless the source already fits the delivery profile, so a small
 * clean file is never degraded by a pointless second generation.
 * Returns { mode: "encode" | "copy", reason }.
 */
export function chooseEncodePlan(summary, cfg) {
  if (cfg.mode === "always") return { mode: "encode", reason: "ENCODE_MODE=always" };
  if (cfg.mode === "never") return { mode: "copy", reason: "ENCODE_MODE=never" };
  const reasons = [];
  if (summary.videoCodec !== "h264") reasons.push(`codec ${summary.videoCodec || "unknown"} is not h264`);
  if (summary.pixFmt !== "yuv420p") reasons.push(`pix_fmt ${summary.pixFmt || "unknown"} is not yuv420p`);
  const shortSide = Math.min(summary.width, summary.height);
  if (shortSide > cfg.maxShortSide) reasons.push(`short side ${shortSide}px > ${cfg.maxShortSide}px`);
  if (summary.fps !== null && summary.fps > cfg.maxFps + 0.5) {
    reasons.push(`${summary.fps.toFixed(1)} fps > ${cfg.maxFps} fps`);
  }
  const limitKbps = cfg.maxrateKbps * 1.25;
  if (summary.totalKbps === null) {
    reasons.push("bitrate unknown");
  } else if (summary.totalKbps > limitKbps) {
    reasons.push(`bitrate ${Math.round(summary.totalKbps)} kbps > ${Math.round(limitKbps)} kbps`);
  }
  if (summary.audioCodec !== null && summary.audioCodec !== "aac") {
    reasons.push(`audio ${summary.audioCodec || "unknown"} is not aac`);
  }
  if (reasons.length > 0) return { mode: "encode", reason: reasons.join("; ") };
  return { mode: "copy", reason: "already fits (h264 yuv420p, size/bitrate/fps/audio ok)" };
}

/**
 * ffmpeg args for the delivery encode. Key points:
 *  - short side capped at maxShortSide (portrait stays portrait), never upscaled
 *  - capped CRF: quality-driven but bounded (maxrate/bufsize) so low networks cope
 *  - fixed 2s GOP, no scene-cut keyframes, plus a keyframe forced exactly at
 *    preview_sec so the preview/blur boundary (and preview_bytes) is exact
 *  - faststart, yuv420p + high profile for every Telegram WebView
 */
export function buildEncodeArgs(input, output, summary, cfg, previewSec) {
  const side = cfg.maxShortSide;
  const filters = [];
  if (summary.fps !== null && summary.fps > cfg.maxFps + 0.5) filters.push(`fps=${cfg.maxFps}`);
  filters.push(
    `scale='if(gt(iw,ih),-2,min(${side},iw))':'if(gt(iw,ih),min(${side},ih),-2)':flags=lanczos`,
  );
  const effectiveFps = Math.min(summary.fps ?? cfg.maxFps, cfg.maxFps);
  const gop = Math.max(12, Math.round(cfg.keyintSec * effectiveFps));
  const args = [
    "-y", "-hide_banner", "-nostdin", "-loglevel", "error", "-stats", "-stats_period", "30",
    "-i", input,
    "-map", `0:${summary.videoIndex ?? 0}`, "-map", "0:a:0?", "-sn", "-dn",
    "-vf", filters.join(","),
    "-c:v", "libx264", "-preset", cfg.preset, "-crf", String(cfg.crf),
    "-maxrate", `${cfg.maxrateKbps}k`, "-bufsize", `${cfg.maxrateKbps * 2}k`,
    "-profile:v", "high", "-level", "4.1", "-pix_fmt", "yuv420p",
    "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0",
  ];
  if (Number(previewSec) > 0) args.push("-force_key_frames", String(previewSec));
  args.push(
    "-c:a", "aac", "-b:a", `${cfg.audioKbps}k`, "-ac", "2",
    "-movflags", "+faststart", output,
  );
  return args;
}

// Smooth blur proxy (Option A): crush to a tiny core (short side 80px) so all
// detail melts away, upscale back out (short side capped at 480px, never past
// the source short side), then a strong Gaussian blur + slight darken/desat.
// Result: moving color fields with no readable shapes; the gold wall + sharp
// foreground UI stay fully legible on top. Dimensions are computed from the
// probed source (the delivery encode preserves aspect, so proportions match).
export const BLUR_CRUSH_SHORT_SIDE = 80;
export const BLUR_MAX_SHORT_SIDE = 480;
/** Ticket Show has no free preview, so its locked copy is crushed harder (On Show keeps 80). */
export const TICKET_BLUR_CRUSH_SHORT_SIDE = 40;

/** Largest even dimension <= value (min 2) — encoders need even sizes. */
function evenFloor(value) {
  return Math.max(2, Math.floor(value / 2) * 2);
}

/** Crush/output sizes for the smooth blur, aspect preserved, never upscaled. */
export function blurDimensions(width, height, crushShortSide = BLUR_CRUSH_SHORT_SIDE) {
  const shortSide = Math.min(width, height);
  const crushScale = crushShortSide / shortSide;
  const outScale = Math.min(BLUR_MAX_SHORT_SIDE, shortSide) / shortSide;
  return {
    crush: { width: evenFloor(width * crushScale), height: evenFloor(height * crushScale) },
    output: { width: evenFloor(width * outScale), height: evenFloor(height * outScale) },
  };
}

/** ffmpeg args for the smooth blur proxy (no audio, same duration/fps/aspect). */
export function buildBlurArgs(input, output, summary, crushShortSide = BLUR_CRUSH_SHORT_SIDE) {
  const { crush, output: out } = blurDimensions(summary.width, summary.height, crushShortSide);
  const vf = [
    `scale=${crush.width}:${crush.height}:flags=lanczos`,
    `scale=${out.width}:${out.height}:flags=lanczos`,
    "gblur=sigma=18",
    "eq=brightness=-0.10:saturation=0.75",
    "format=yuv420p",
  ].join(",");
  return [
    "-y", "-i", input, "-an",
    "-vf", vf,
    "-c:v", "libx264", "-crf", "30", "-preset", "veryfast", "-pix_fmt", "yuv420p",
    "-movflags", "+faststart", output,
  ];
}

// Thumbnail preview clip (0018): a tiny silent loop the mini app plays on top of the poster
// in "On Show" rooms. Cut from `full` (like blur/poster), never from the raw source.
export const CLIP_SHORT_SIDE = 360;
export const CLIP_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Where to cut. The owner picks the start second and a 3-6 s length in the dashboard before
 * the real duration is known, so clamp here: the whole window must sit inside the video.
 * Returns null when no clip was asked for (older videos) or the video is too short for one.
 */
export function clipWindow(clipStartSec, clipLenSec, durationSec) {
  if (clipStartSec === null || clipStartSec === undefined || clipStartSec === "") return null;
  const start0 = Math.floor(Number(clipStartSec));
  if (!Number.isFinite(start0) || start0 < 0) return null;
  const duration = Number(durationSec);
  if (!Number.isFinite(duration) || duration < 1) return null;
  const noLen = clipLenSec === null || clipLenSec === undefined || clipLenSec === "";
  const lenRaw = Math.round(Number(clipLenSec));
  const asked = !noLen && Number.isFinite(lenRaw) ? Math.min(6, Math.max(3, lenRaw)) : 4;
  const len = Math.min(asked, Math.floor(duration));
  const start = Math.max(0, Math.min(start0, Math.floor(duration - len)));
  return { start, len };
}

/** Short side CLIP_SHORT_SIDE (never upscaled), aspect kept, even dimensions for yuv420p. */
export function clipDimensions(width, height) {
  const scale = Math.min(1, CLIP_SHORT_SIDE / Math.min(width, height));
  return { width: evenFloor(width * scale), height: evenFloor(height * scale) };
}

/** ffmpeg args for the thumbnail clip: H.264 MP4 (plays in every WebView), no audio, faststart. */
export function buildClipArgs(input, output, summary, win) {
  const out = clipDimensions(summary.width, summary.height);
  return [
    "-y", "-ss", String(win.start), "-i", input, "-t", String(win.len), "-an",
    "-vf", `scale=${out.width}:${out.height}:flags=lanczos,format=yuv420p`,
    "-c:v", "libx264", "-profile:v", "main", "-crf", "30", "-preset", "veryfast",
    "-maxrate", "900k", "-bufsize", "1800k", "-pix_fmt", "yuv420p",
    "-map_metadata", "-1", "-movflags", "+faststart", output,
  ];
}

/** Guards against a silently truncated encode (corrupt source, killed ffmpeg). */
export function assertDurationClose(sourceSec, outputSec) {
  if (sourceSec === null || sourceSec === undefined) return;
  const tolerance = Math.max(2, sourceSec * 0.01);
  if (Math.abs(sourceSec - outputSec) > tolerance) {
    throw new Error(
      `encoded duration ${outputSec}s differs from source ${Math.round(sourceSec)}s by more than ${Math.round(tolerance)}s`,
    );
  }
}

function formatMiB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function describeSource(summary) {
  const kbps = summary.totalKbps === null ? "?" : Math.round(summary.totalKbps);
  const fps = summary.fps === null ? "?" : summary.fps.toFixed(1);
  return `${summary.videoCodec} ${summary.width}x${summary.height} ${fps}fps ${kbps}kbps audio=${summary.audioCodec ?? "none"}`;
}

// ------------------------------------------------------------------ tool runner

const OUTPUT_TAIL_CAP = 16 * 1024;

/**
 * Runs a command, keeping only a tail of stdout/stderr in memory (ffmpeg and
 * rclone never need their stdout parsed — only exit code + error tail).
 * Pass `opts.stdoutPath` to stream full stdout to a file instead (ffprobe JSON
 * is megabytes on a real video; a 16 KB tail is unparseable). The returned
 * `stdout` is then "" and `stdoutPath` points at the complete file.
 * `opts.echoStderr` also mirrors stderr live (long encodes: ffmpeg progress).
 * `opts.timeoutMs` (> 0) kills the child and rejects when it runs past the budget.
 */
export function runCommand(cmd, args = [], opts = {}) {
  const { stdoutPath, echoStderr = false, timeoutMs = 0 } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let timedOut = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, timeoutMs)
        : null;
    let stdout = "";
    let stderr = "";
    let stdoutStream = null;
    let streamError = null;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      err.stderrTail = truncateTail(stderr || stdout || err.message);
      reject(err);
    };

    if (stdoutPath) {
      stdoutStream = createWriteStream(stdoutPath);
      stdoutStream.on("error", (err) => {
        streamError = err;
        fail(err);
      });
      child.stdout?.pipe(stdoutStream);
    } else {
      child.stdout?.on("data", (d) => {
        stdout = (stdout + d.toString()).slice(-OUTPUT_TAIL_CAP);
      });
    }
    child.stderr?.on("data", (d) => {
      stderr = (stderr + d.toString()).slice(-OUTPUT_TAIL_CAP);
      if (echoStderr) process.stderr.write(d);
    });
    child.on("error", fail);
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      const finish = () => {
        if (settled) return;
        if (timedOut) {
          const err = new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`);
          err.stderrTail = truncateTail(stderr || stdout);
          settled = true;
          reject(err);
          return;
        }
        if (streamError) {
          fail(streamError);
          return;
        }
        if (code === 0) {
          settled = true;
          resolve(stdoutPath ? { stdout: "", stderr, stdoutPath } : { stdout, stderr });
        } else {
          const err = new Error(`${cmd} exited with code ${code}: ${args.join(" ")}`);
          err.stderrTail = truncateTail(stderr || stdout);
          settled = true;
          reject(err);
        }
      };
      // Wait for the file to flush before resolving so callers can read it whole.
      if (stdoutStream) {
        stdoutStream.end(finish);
      } else {
        finish();
      }
    });
  });
}

async function checkTools() {
  const needed = [
    ["ffmpeg", ["-version"], "ffmpeg — install: winget install Gyan.FFmpeg (or ffmpeg.org)"],
    ["ffprobe", ["-version"], "ffprobe — ships with ffmpeg: winget install Gyan.FFmpeg"],
    ["rclone", ["version"], "rclone — install: https://rclone.org/install/ (then `rclone config`)"],
  ];
  const missing = [];
  for (const [cmd, args, hint] of needed) {
    try {
      await runCommand(cmd, args);
    } catch {
      missing.push(`  MISSING ${cmd}: ${hint}`);
    }
  }
  if (missing.length > 0) {
    throw new Error(`required tools not found on PATH:\n${missing.join("\n")}`);
  }
}

// ----------------------------------------------------------------------- API

function makeApi({ apiBase, processorToken }) {
  const base = apiBase.replace(/\/+$/, "");
  async function api(path, { method = "GET", body } = {}) {
    const headers = { Authorization: `Bearer ${processorToken}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      throw new Error(`${method} ${path} -> HTTP ${res.status} ${truncateTail(text, 300)}`);
    }
    return data;
  }
  return api;
}

// ------------------------------------------------------------------ job handling

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * D105 extra video job (kind='extra' from the claim payload). Extras reuse the
 * ticket pipeline (harder blur crush, blurred poster, blurred_preview) with two
 * differences: the 3s hover clip is cut CLEAR from full — it is the one free
 * teaser, everything else is fully paid — and no HLS ladder is built (short
 * clips stream progressive only).
 */
export function isExtraJob(job) {
  return job?.kind === "extra";
}

async function processJob(job, ctx) {
  const { api, remote, keepOutputs, encodeConfig, hlsConfig } = ctx;
  const videoId = job.videoId;
  const previewSec = Number(job.previewSec);
  const fullKey = `full/${videoId}.mp4`;
  const blurKey = `blur/${videoId}.mp4`;
  const posterKey = `poster/${videoId}.jpg`;

  const dir = await mkdtemp(join(tmpdir(), `pschool-${videoId}-`));
  const source = join(dir, "source.mp4");
  const full = join(dir, "full.mp4");
  const blur = join(dir, "blur.mp4");
  const poster = join(dir, "poster.jpg");

  console.log(`[job ${job.id}] video=${videoId} preview_sec=${previewSec} raw=${job.rawKey}`);
  console.log(`[job ${job.id}] workdir=${dir}`);

  try {
    if (!Number.isFinite(previewSec) || previewSec < 0) {
      throw new Error(`job has no usable previewSec (${JSON.stringify(job.previewSec)})`);
    }

    console.log(`[job ${job.id}] rclone download raw`);
    await runCommand("rclone", ["copyto", remotePath(remote, job.rawKey), source]);

    // 1) probe the source, then re-encode to the delivery profile (roadmap D24)
    // or, only when it already fits, faststart-remux it untouched.
    const sourceProbePath = join(dir, "source-probe.json");
    await runCommand("ffprobe", [
      "-v", "error", "-show_streams", "-show_format", "-of", "json", source,
    ], { stdoutPath: sourceProbePath });
    const summary = summarizeSource(JSON.parse(await readFile(sourceProbePath, "utf8")));
    await rm(sourceProbePath, { force: true });
    const sourceBytes = (await stat(source)).size;
    const plan = chooseEncodePlan(summary, encodeConfig);
    console.log(`[job ${job.id}] source ${describeSource(summary)} size=${formatMiB(sourceBytes)}`);
    console.log(`[job ${job.id}] plan=${plan.mode} (${plan.reason})`);
    if (plan.mode === "encode") {
      console.log(
        `[job ${job.id}] ffmpeg encode (preset=${encodeConfig.preset} crf=${encodeConfig.crf} ` +
          `maxrate=${encodeConfig.maxrateKbps}k short<=${encodeConfig.maxShortSide})`,
      );
      await runCommand("ffmpeg", buildEncodeArgs(source, full, summary, encodeConfig, previewSec), {
        echoStderr: true,
      });
    } else {
      console.log(`[job ${job.id}] ffmpeg faststart remux`);
      await runCommand("ffmpeg", ["-y", "-i", source, "-c", "copy", "-movflags", "+faststart", full]);
    }
    // Blur/poster encode from `full`, never `source` — deleting the raw copy
    // now halves peak disk use (source + full no longer coexist for the job).
    await rm(source, { force: true });
    const fullBytes = (await stat(full)).size;
    console.log(`[job ${job.id}] full ${formatMiB(fullBytes)} (source was ${formatMiB(sourceBytes)})`);

    // exact metadata from the file that will actually be uploaded.
    // ffprobe packets JSON is megabytes on a real video — stream it to a file,
    // never through the 16 KB stdout tail (that made JSON.parse throw).
    const probePath = join(dir, "probe.json");
    await runCommand("ffprobe", [
      "-v", "error", "-select_streams", "v:0",
      "-show_packets", "-show_format", "-of", "json", full,
    ], { stdoutPath: probePath });
    const probeJson = JSON.parse(await readFile(probePath, "utf8"));
    const durationSec = parseDurationSec(probeJson);
    assertDurationClose(summary.durationSec, durationSec);
    if (!(previewSec < durationSec)) {
      throw new Error(`preview_sec (${previewSec}) must be shorter than duration_sec (${durationSec})`);
    }
    const previewBytes = previewBytesFromPackets(probeJson.packets, previewSec);
    if (previewBytes === null || !(previewBytes > 0)) {
      throw new Error(`no packet/keyframe at or after preview_sec=${previewSec} (duration=${durationSec}s)`);
    }
    console.log(`[job ${job.id}] duration_sec=${durationSec} preview_bytes=${previewBytes}`);
    await rm(probePath, { force: true });

    // 2) smooth blur proxy: 80px crush -> <=480px gblur, darkened, no audio
    console.log(`[job ${job.id}] ffmpeg blur proxy`);
    await runCommand("ffmpeg", buildBlurArgs(full, blur, summary, job.ticket ? TICKET_BLUR_CRUSH_SHORT_SIDE : BLUR_CRUSH_SHORT_SIDE));

    // poster frame at the preview boundary
    console.log(`[job ${job.id}] ffmpeg poster`);
    await runCommand("ffmpeg", [
      "-y", "-ss", String(previewSec), "-i", job.ticket ? blur : full,
      "-frames:v", "1", "-q:v", "3", poster,
    ]);

    // Thumbnail clip (0018): optional, and never allowed to fail the job. Any problem just
    // means this video has no clip (the mini app falls back to the poster).
    let clipKey = null;
    const win = clipWindow(job.clipStartSec, job.clipLenSec, durationSec);
    if (win) {
      try {
        console.log(`[job ${job.id}] ffmpeg thumbnail clip start=${win.start}s len=${win.len}s`);
        const clip = join(dir, "clip.mp4");
        await runCommand("ffmpeg", buildClipArgs(isExtraJob(job) ? full : job.ticket ? blur : full, clip, summary, win));
        const { size } = await stat(clip);
        if (size <= 0 || size > CLIP_MAX_BYTES) throw new Error(`clip is ${size} bytes (limit ${CLIP_MAX_BYTES})`);
        await runCommand("rclone", ["copyto", clip, remotePath(remote, `clip/${videoId}.mp4`)]);
        clipKey = `clip/${videoId}.mp4`;
      } catch (err) {
        console.warn(`[job ${job.id}] thumbnail clip skipped: ${truncateTail(String(err?.message ?? err), 300)}`);
      }
    }

    console.log(`[job ${job.id}] rclone upload full/blur/poster`);
    await runCommand("rclone", ["copyto", full, remotePath(remote, fullKey)]);
    await runCommand("rclone", ["copyto", blur, remotePath(remote, blurKey)]);
    await runCommand("rclone", ["copyto", poster, remotePath(remote, posterKey)]);

    await api(`/admin/jobs/${job.id}/complete`, {
      method: "POST",
      body: {
        duration_sec: durationSec,
        preview_bytes: previewBytes,
        full_key: fullKey,
        blur_key: blurKey,
        poster_key: posterKey,
        ...(job.ticket ? { blurred_preview: true } : {}),
        ...(clipKey ? { clip_key: clipKey } : {}),
      },
    });
    console.log(`[job ${job.id}] ready: ${fullKey}, ${blurKey}, ${posterKey}${clipKey ? `, ${clipKey}` : ""}`);

    // Adaptive HLS ladder (D38), built from the delivery MP4 we already have. The job
    // is already ready: any failure here only means this video has no ladder yet
    // (the backfill workflow can retry it), never a failed job.
    if (hlsConfig?.enabled && !isExtraJob(job)) {
      try {
        await buildAndPublishLadder({
          run: runCommand,
          remotePath,
          remote,
          api,
          summarize: summarizeSource,
          videoId,
          fullPath: full,
          workDir: dir,
          preset: encodeConfig.preset,
          timeoutMs: hlsConfig.maxMinutes * 60 * 1000,
          log: (msg) => console.log(`[job ${job.id}] ${msg}`),
        });
      } catch (err) {
        console.error(
          `[job ${job.id}] HLS ladder skipped (progressive MP4 is unaffected): ` +
            truncateTail(err.stderrTail || err.message || String(err), 600),
        );
      }
    }
    if (keepOutputs) {
      console.log(`[job ${job.id}] --keep-outputs: watch the blur locally at ${blur}`);
    }
    return true;
  } catch (err) {
    const detail = truncateTail(err.stderrTail || err.message || String(err));
    console.error(`[job ${job.id}] FAILED: ${detail}`);
    try {
      await api(`/admin/jobs/${job.id}/fail`, {
        method: "POST",
        body: { error_text: detail },
      });
    } catch (failErr) {
      console.error(`[job ${job.id}] could not report failure to the Worker: ${failErr.message}`);
    }
    return false;
  } finally {
    if (keepOutputs) {
      console.log(`[job ${job.id}] keeping workdir ${dir}`);
    } else {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

// ------------------------------------------------------------------- drain mode

export const DRAIN_DEFAULT_MAX_JOBS = 25;
export const DRAIN_MAX_CONSECUTIVE_CLAIM_FAILURES = 3;

/** MAX_JOBS cap for --drain (default 25). Throws on a non-positive-integer. */
export function readMaxJobs(env = process.env) {
  const raw = env.MAX_JOBS;
  if (raw === undefined || String(raw).trim() === "") return DRAIN_DEFAULT_MAX_JOBS;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`MAX_JOBS must be a positive integer (got ${JSON.stringify(raw)})`);
  }
  return n;
}

/**
 * Claims and processes jobs oldest-first until the queue is empty.
 * Stops early at `maxJobs` attempted jobs, or after
 * `maxConsecutiveClaimFailures` claim errors in a row (a successful claim —
 * job or empty — resets the counter), so a broken API cannot loop forever.
 * Returns { processed, reason }: "empty" | "max_jobs" | "claim_failures" | "stopped".
 */
export async function drainQueue(
  { claim, process: processOne },
  {
    maxJobs = DRAIN_DEFAULT_MAX_JOBS,
    maxConsecutiveClaimFailures = DRAIN_MAX_CONSECUTIVE_CLAIM_FAILURES,
    shouldStop = () => false,
    onClaimError = () => {},
  } = {},
) {
  let processed = 0;
  let consecutiveClaimFailures = 0;
  while (processed < maxJobs) {
    if (shouldStop()) return { processed, reason: "stopped" };
    let job;
    try {
      job = await claim();
    } catch (err) {
      consecutiveClaimFailures += 1;
      onClaimError(err, consecutiveClaimFailures);
      if (consecutiveClaimFailures >= maxConsecutiveClaimFailures) {
        return { processed, reason: "claim_failures", consecutiveClaimFailures };
      }
      continue;
    }
    consecutiveClaimFailures = 0;
    if (!job) return { processed, reason: "empty" };
    await processOne(job);
    processed += 1;
  }
  return { processed, reason: "max_jobs", maxJobs };
}

export function parseArgs(argv) {
  const flags = new Set();
  let pollSec = Number(process.env.POLL_SEC ?? "10");
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--once" || arg === "--drain" || arg === "--keep-outputs") {
      flags.add(arg);
    } else if (arg === "--poll-sec" && argv[i + 1]) {
      pollSec = Number(argv[++i]);
    } else if (arg.startsWith("--poll-sec=")) {
      pollSec = Number(arg.slice("--poll-sec=".length));
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/process-pending.mjs [--once|--drain] [--keep-outputs] [--poll-sec N]");
      console.log("Env: API_BASE, PROCESSOR_TOKEN, RCLONE_REMOTE (e.g. cf:private-school-media-apac)");
      console.log("Optional: MAX_JOBS (drain cap per run, default 25)");
      console.log("Optional: ENCODE_MODE, ENCODE_PRESET, ENCODE_CRF, ENCODE_MAXRATE_KBPS, ENCODE_MAX_SHORT_SIDE");
      console.log("Optional: HLS_ENABLED=0 (skip the adaptive ladder), HLS_MAX_MINUTES (ladder time budget, default 120)");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (flags.has("--once") && flags.has("--drain")) {
    throw new Error("--once and --drain are mutually exclusive");
  }
  if (!Number.isFinite(pollSec) || pollSec < 1) pollSec = 10;
  return {
    once: flags.has("--once"),
    drain: flags.has("--drain"),
    keepOutputs: flags.has("--keep-outputs"),
    pollSec,
  };
}

async function main() {
  const { once, drain, keepOutputs, pollSec } = parseArgs(process.argv.slice(2));
  const maxJobs = drain ? readMaxJobs(process.env) : DRAIN_DEFAULT_MAX_JOBS;

  const apiBase = process.env.API_BASE?.trim();
  const processorToken = process.env.PROCESSOR_TOKEN?.trim();
  const remote = process.env.RCLONE_REMOTE?.trim();
  const missingEnv = [];
  if (!apiBase) missingEnv.push("API_BASE (e.g. https://api.example.com)");
  if (!processorToken) missingEnv.push("PROCESSOR_TOKEN");
  if (!remote) missingEnv.push("RCLONE_REMOTE (e.g. cf:private-school-media-apac)");
  if (missingEnv.length > 0) {
    throw new Error(`missing required env vars:\n${missingEnv.map((m) => `  ${m}`).join("\n")}`);
  }

  const encodeConfig = readEncodeConfig(process.env);
  await checkTools();

  const api = makeApi({ apiBase, processorToken });
  const ctx = { api, remote, keepOutputs, encodeConfig, hlsConfig: readHlsConfig(process.env) };

  let stopping = false;
  const onSignal = () => {
    stopping = true;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const modeLabel = once ? "once" : drain ? `drain (max ${maxJobs} jobs)` : `poll ${pollSec}s`;
  console.log(`processor ready (remote=${remote}, mode=${modeLabel})`);
  console.log(
    `encode: mode=${encodeConfig.mode} preset=${encodeConfig.preset} crf=${encodeConfig.crf} ` +
      `maxrate=${encodeConfig.maxrateKbps}k short<=${encodeConfig.maxShortSide}`,
  );
  if (drain) {
    const result = await drainQueue(
      {
        claim: async () => (await api("/admin/jobs/next"))?.job ?? null,
        process: (job) => processJob(job, ctx),
      },
      {
        maxJobs,
        shouldStop: () => stopping,
        onClaimError: (err, n) =>
          console.error(
            `claim failed (${n}/${DRAIN_MAX_CONSECUTIVE_CLAIM_FAILURES}): ${err.message}`,
          ),
      },
    );
    console.log(`drain finished: processed=${result.processed} reason=${result.reason}`);
    // Queue empty / cap reached are normal exits; repeated claim failures mean
    // the API is unreachable — surface it instead of a green no-op run.
    if (result.reason === "claim_failures") process.exitCode = 1;
  } else {
  do {
    let job = null;
    try {
      const claimed = await api("/admin/jobs/next");
      job = claimed?.job ?? null;
    } catch (err) {
      console.error(`claim failed: ${err.message}`);
      if (once) throw err;
    }

    if (!job) {
      if (once) {
        console.log("no queued jobs");
        break;
      }
      await sleep(pollSec * 1000);
      continue;
    }

    await processJob(job, ctx);
    if (once) break;
  } while (!stopping);
  }

  console.log("processor stopped");
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error(`\nFATAL: ${err.message}`);
    process.exitCode = 1;
  });
}
