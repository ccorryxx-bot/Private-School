#!/usr/bin/env node
/**
 * Local processor for Phase 2 admin uploads (owner's PC — ffmpeg cannot run on Workers).
 *
 * Flow: claim oldest queued job -> rclone download raw/{id}/source.mp4 ->
 * ffmpeg faststart full + 160p boxblur (no audio) + poster at preview_sec ->
 * ffprobe duration/preview_bytes -> rclone upload full/blur/poster ->
 * POST complete (or fail with the stderr tail). Raw original stays in R2.
 *
 * Env: API_BASE, PROCESSOR_TOKEN, RCLONE_REMOTE (e.g. cf:private-school-media)
 * Optional: POLL_SEC (default 10).
 * Flags: --once (one job then exit), --keep-outputs (keep temp dir so the blur
 * file can be watched locally for the blur-strength review).
 */
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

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

// ------------------------------------------------------------------ tool runner

const OUTPUT_TAIL_CAP = 16 * 1024;

/**
 * Runs a command, keeping only a tail of stdout/stderr in memory (ffmpeg and
 * rclone never need their stdout parsed — only exit code + error tail).
 * Pass `opts.stdoutPath` to stream full stdout to a file instead (ffprobe JSON
 * is megabytes on a real video; a 16 KB tail is unparseable). The returned
 * `stdout` is then "" and `stdoutPath` points at the complete file.
 */
export function runCommand(cmd, args = [], opts = {}) {
  const { stdoutPath } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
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
    });
    child.on("error", fail);
    child.on("close", (code) => {
      const finish = () => {
        if (settled) return;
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

async function processJob(job, ctx) {
  const { api, remote, keepOutputs } = ctx;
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

    // 1) faststart remux (roadmap section 8, no re-encode)
    console.log(`[job ${job.id}] ffmpeg faststart remux`);
    await runCommand("ffmpeg", ["-y", "-i", source, "-c", "copy", "-movflags", "+faststart", full]);
    // Blur/poster encode from `full`, never `source` — deleting the raw copy
    // now halves peak disk use (source + full no longer coexist for the job).
    await rm(source, { force: true });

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
    if (!(previewSec < durationSec)) {
      throw new Error(`preview_sec (${previewSec}) must be shorter than duration_sec (${durationSec})`);
    }
    const previewBytes = previewBytesFromPackets(probeJson.packets, previewSec);
    if (previewBytes === null || !(previewBytes > 0)) {
      throw new Error(`no packet/keyframe at or after preview_sec=${previewSec} (duration=${durationSec}s)`);
    }
    console.log(`[job ${job.id}] duration_sec=${durationSec} preview_bytes=${previewBytes}`);
    await rm(probePath, { force: true });

    // 2) blurred proxy: 160p, boxblur, no audio (roadmap section 8)
    console.log(`[job ${job.id}] ffmpeg blur proxy`);
    await runCommand("ffmpeg", [
      "-y", "-i", full, "-an",
      "-vf", "scale=-2:160,boxblur=8:2",
      "-c:v", "libx264", "-crf", "32", "-preset", "veryfast",
      "-movflags", "+faststart", blur,
    ]);

    // poster frame at the preview boundary
    console.log(`[job ${job.id}] ffmpeg poster`);
    await runCommand("ffmpeg", [
      "-y", "-ss", String(previewSec), "-i", full,
      "-frames:v", "1", "-q:v", "3", poster,
    ]);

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
      },
    });
    console.log(`[job ${job.id}] ready: ${fullKey}, ${blurKey}, ${posterKey}`);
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

function parseArgs(argv) {
  const flags = new Set();
  let pollSec = Number(process.env.POLL_SEC ?? "10");
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--once" || arg === "--keep-outputs") {
      flags.add(arg);
    } else if (arg === "--poll-sec" && argv[i + 1]) {
      pollSec = Number(argv[++i]);
    } else if (arg.startsWith("--poll-sec=")) {
      pollSec = Number(arg.slice("--poll-sec=".length));
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/process-pending.mjs [--once] [--keep-outputs] [--poll-sec N]");
      console.log("Env: API_BASE, PROCESSOR_TOKEN, RCLONE_REMOTE (e.g. cf:private-school-media)");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!Number.isFinite(pollSec) || pollSec < 1) pollSec = 10;
  return { once: flags.has("--once"), keepOutputs: flags.has("--keep-outputs"), pollSec };
}

async function main() {
  const { once, keepOutputs, pollSec } = parseArgs(process.argv.slice(2));

  const apiBase = process.env.API_BASE?.trim();
  const processorToken = process.env.PROCESSOR_TOKEN?.trim();
  const remote = process.env.RCLONE_REMOTE?.trim();
  const missingEnv = [];
  if (!apiBase) missingEnv.push("API_BASE (e.g. https://api.example.com)");
  if (!processorToken) missingEnv.push("PROCESSOR_TOKEN");
  if (!remote) missingEnv.push("RCLONE_REMOTE (e.g. cf:private-school-media)");
  if (missingEnv.length > 0) {
    throw new Error(`missing required env vars:\n${missingEnv.map((m) => `  ${m}`).join("\n")}`);
  }

  await checkTools();

  const api = makeApi({ apiBase, processorToken });
  const ctx = { api, remote, keepOutputs };

  let stopping = false;
  const onSignal = () => {
    stopping = true;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  console.log(`processor ready (remote=${remote}, mode=${once ? "once" : `poll ${pollSec}s`})`);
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
