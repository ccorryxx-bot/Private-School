// Adaptive HLS ladder for the weak-4G player (roadmap D38).
//
// Built from the delivery MP4 (`full`), never from the raw upload, so a backfill
// needs no re-upload. Every rung is cut on the same 2s keyframe grid, which is
// what lets the player switch rungs mid-stream and lets the Worker cut the free
// preview on a segment boundary. Pure planning lives here (unit-tested); the
// process spawning and the R2 upload are injected, so this file imports nothing
// from process-pending.mjs (no import cycle).

import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export const HLS_SEG_SEC = 2;

/** Rungs by SHORT side (a portrait phone video is 720 wide, not 720 high). Lowest first. */
export const HLS_RUNGS = [
  { name: "240p", short: 240, videoKbps: 250, audioKbps: 48 },
  { name: "360p", short: 360, videoKbps: 600, audioKbps: 64 },
  { name: "480p", short: 480, videoKbps: 1000, audioKbps: 96 },
  { name: "720p", short: 720, videoKbps: 1800, audioKbps: 128 },
];

function evenFloor(n) {
  return Math.max(2, Math.floor(n / 2) * 2);
}

/**
 * Rungs for a source of this size: every rung that fits (no upscaling), plus the
 * next one up scaled to the source's own size when the source is close to it
 * (a 540p source gets a 540-high "720p" rung instead of topping out at 480).
 * Always at least one rung.
 */
export function chooseRungs(width, height) {
  const short = Math.min(width, height);
  const fit = HLS_RUNGS.filter((r) => r.short <= short);
  if (fit.length === 0) return [HLS_RUNGS[0]];
  const next = HLS_RUNGS[fit.length];
  if (next && short >= next.short * 0.75) fit.push(next);
  return fit;
}

/** ffmpeg arguments for the whole ladder: one decode, N scaled encodes, one HLS muxer. */
export function buildLadderArgs({ input, outDir, rungs, width, height, hasAudio, preset = "veryfast" }) {
  if (rungs.length === 0) throw new Error("no rungs");
  const short = Math.min(width, height);
  const portrait = height > width;
  const out = outDir.replaceAll("\\", "/");

  const scales = rungs.map((r, i) => {
    const target = evenFloor(Math.min(r.short, short));
    const filter = portrait ? `scale=${target}:-2` : `scale=-2:${target}`;
    return { i, filter, label: `v${i}` };
  });
  const filter =
    rungs.length === 1
      ? `[0:v:0]${scales[0].filter}[${scales[0].label}]`
      : `[0:v:0]split=${rungs.length}${scales.map((s) => `[s${s.i}]`).join("")};` +
        scales.map((s) => `[s${s.i}]${s.filter}[${s.label}]`).join(";");

  const args = ["-y", "-hide_banner", "-loglevel", "error", "-i", input, "-filter_complex", filter];
  for (const s of scales) {
    args.push("-map", `[${s.label}]`);
    if (hasAudio) args.push("-map", "0:a:0");
  }
  args.push(
    "-c:v", "libx264", "-preset", preset, "-profile:v", "main", "-pix_fmt", "yuv420p",
    "-sc_threshold", "0", "-force_key_frames", `expr:gte(t,n_forced*${HLS_SEG_SEC})`,
    "-max_muxing_queue_size", "1024",
  );
  rungs.forEach((r, i) => {
    args.push(
      `-b:v:${i}`, `${r.videoKbps}k`,
      `-maxrate:v:${i}`, `${Math.round(r.videoKbps * 1.2)}k`,
      `-bufsize:v:${i}`, `${r.videoKbps * 2}k`,
    );
  });
  if (hasAudio) {
    args.push("-c:a", "aac");
    rungs.forEach((r, i) => args.push(`-b:a:${i}`, `${r.audioKbps}k`));
  }
  const streamMap = rungs
    .map((r, i) => `v:${i}${hasAudio ? `,a:${i}` : ""},name:${r.name}`)
    .join(" ");
  args.push(
    "-f", "hls", "-hls_time", String(HLS_SEG_SEC), "-hls_playlist_type", "vod",
    "-hls_segment_type", "fmp4", "-hls_flags", "independent_segments",
    "-master_pl_name", "master.m3u8", "-var_stream_map", streamMap,
    "-hls_segment_filename", `${out}/%v/seg_%05d.m4s`,
    "-hls_fmp4_init_filename", "init.mp4",
    `${out}/%v/index.m3u8`,
  );
  return args;
}

/** Counts segments and sums their durations from one media playlist. */
export function parseMediaPlaylist(text) {
  const segments = [];
  const lines = text.split(/\r?\n/);
  let init = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const map = /^#EXT-X-MAP:URI="([^"]+)"/.exec(line);
    if (map) init = map[1];
    const inf = /^#EXTINF:([0-9.]+)/.exec(line);
    if (inf) segments.push({ durationSec: Number(inf[1]), uri: lines[i + 1] ?? "" });
  }
  return {
    init,
    segments,
    totalSec: segments.reduce((sum, s) => sum + s.durationSec, 0),
    ended: lines.includes("#EXT-X-ENDLIST"),
  };
}

/**
 * Refuses a ladder the player could not use: missing files, rungs that disagree on
 * length, or a length far from the source. Returns { segments, totalSec }.
 */
export async function verifyLadder(dir, rungs, expectedDurationSec) {
  await stat(join(dir, "master.m3u8"));
  let reference = null;
  for (const r of rungs) {
    const rungDir = join(dir, r.name);
    const text = await readFile(join(rungDir, "index.m3u8"), "utf8");
    const pl = parseMediaPlaylist(text);
    if (!pl.ended) throw new Error(`${r.name}: playlist has no ENDLIST`);
    if (!pl.init) throw new Error(`${r.name}: playlist has no init segment`);
    await stat(join(rungDir, pl.init));
    for (const s of pl.segments) await stat(join(rungDir, s.uri));
    if (pl.segments.length === 0) throw new Error(`${r.name}: no segments`);
    if (reference && pl.segments.length !== reference.segments.length) {
      throw new Error(
        `${r.name}: ${pl.segments.length} segments, expected ${reference.segments.length}`,
      );
    }
    reference ??= pl;
    if (Number.isFinite(expectedDurationSec) && Math.abs(pl.totalSec - expectedDurationSec) > 3) {
      throw new Error(`${r.name}: ${pl.totalSec.toFixed(1)}s vs source ${expectedDurationSec.toFixed(1)}s`);
    }
  }
  return { segments: reference.segments.length, totalSec: reference.totalSec };
}

/**
 * Encode, verify and publish the ladder for one video, then register it with the
 * Worker. Collaborators are injected: run(cmd, args, opts), remotePath(remote, key),
 * api(path, {method, body}), summarize(ffprobeJson). Throws on any failure; the
 * caller treats that as "no HLS", never as a failed job.
 */
export async function buildAndPublishLadder(ctx) {
  const { run, remotePath, remote, api, summarize, videoId, fullPath, workDir, preset, timeoutMs, log } = ctx;
  const probePath = join(workDir, "hls-probe.json");
  await run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", fullPath], {
    stdoutPath: probePath,
  });
  const summary = summarize(JSON.parse(await readFile(probePath, "utf8")));
  const rungs = chooseRungs(summary.width, summary.height);
  const outDir = join(workDir, "hls");
  for (const r of rungs) await mkdir(join(outDir, r.name), { recursive: true });
  log(`hls ladder ${rungs.map((r) => r.name).join("/")} from ${summary.width}x${summary.height}`);

  await run(
    "ffmpeg",
    buildLadderArgs({
      input: fullPath,
      outDir,
      rungs,
      width: summary.width,
      height: summary.height,
      hasAudio: summary.audioCodec !== null,
      preset,
    }),
    { echoStderr: true, timeoutMs },
  );
  const checked = await verifyLadder(outDir, rungs, summary.durationSec);
  log(`hls verified: ${checked.segments} segments x ${rungs.length} rungs, ${checked.totalSec.toFixed(1)}s`);

  const prefix = `hls/${videoId}`;
  // A re-process must not leave the old ladder's segments behind.
  await run("rclone", ["purge", remotePath(remote, prefix)]).catch(() => {});
  // Media first, playlists last: the Worker never serves a playlist that points at a missing segment.
  await run("rclone", [
    "copy", outDir, remotePath(remote, prefix),
    "--exclude", "*.m3u8", "--transfers", "16", "--checkers", "16", "--s3-no-check-bucket",
  ]);
  await run("rclone", [
    "copy", outDir, remotePath(remote, prefix),
    "--include", "*.m3u8", "--transfers", "8", "--s3-no-check-bucket",
  ]);
  await api(`/admin/videos/${videoId}/hls`, {
    method: "POST",
    body: { prefix, segSec: HLS_SEG_SEC, renditions: rungs.map((r) => r.name) },
  });
  log(`hls registered: ${prefix}`);
  return { rungs: rungs.map((r) => r.name), ...checked };
}
