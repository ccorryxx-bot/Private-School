// Backfill the adaptive HLS ladder (D38) for videos processed before it existed.
//
//   node scripts/backfill-hls.mjs --videos id1,id2     # named videos
//   node scripts/backfill-hls.mjs --missing            # every ready video without a ladder
//
// Needs the same env as process-pending.mjs: API_BASE, PROCESSOR_TOKEN, RCLONE_REMOTE.
// Reads `full/<id>.mp4` from R2 (no re-upload, no raw needed) and publishes
// `hls/<id>/...`. A video that fails is reported and skipped; the exit code is 1
// if any failed. The progressive MP4 and the rollout flag are never touched.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildAndPublishLadder } from "./hls-ladder.mjs";
import { readHlsConfig, readEncodeConfig, remotePath, runCommand, summarizeSource, truncateTail } from "./process-pending.mjs";

export function parseBackfillArgs(argv) {
  let missing = false;
  let videos = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--missing") missing = true;
    else if (arg === "--videos" && argv[i + 1]) videos = argv[++i].split(",");
    else if (arg.startsWith("--videos=")) videos = arg.slice("--videos=".length).split(",");
    else throw new Error(`unknown argument: ${arg}`);
  }
  videos = videos.map((v) => v.trim()).filter(Boolean);
  for (const v of videos) {
    if (!/^[a-z0-9][a-z0-9-_]{0,63}$/.test(v)) throw new Error(`bad video id: ${v}`);
  }
  if (missing === (videos.length > 0)) throw new Error("pass exactly one of --missing or --videos id1,id2");
  return { missing, videos };
}

async function main() {
  const { missing, videos } = parseBackfillArgs(process.argv.slice(2));
  const apiBase = process.env.API_BASE?.trim().replace(/\/+$/, "");
  const token = process.env.PROCESSOR_TOKEN?.trim();
  const remote = process.env.RCLONE_REMOTE?.trim();
  if (!apiBase || !token || !remote) throw new Error("API_BASE, PROCESSOR_TOKEN and RCLONE_REMOTE are required");

  const api = async (path, { method = "GET", body } = {}) => {
    const res = await fetch(`${apiBase}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status} ${truncateTail(text, 200)}`);
    return text ? JSON.parse(text) : null;
  };

  const ids = missing ? ((await api("/admin/videos/hls-missing"))?.videos ?? []).map((v) => v.id) : videos;
  console.log(`backfill: ${ids.length} video(s): ${ids.join(", ") || "(none)"}`);
  const hls = readHlsConfig(process.env);
  const preset = readEncodeConfig(process.env).preset;
  let failed = 0;
  for (const id of ids) {
    const dir = await mkdtemp(join(tmpdir(), `pschool-hls-${id}-`));
    const full = join(dir, "full.mp4");
    try {
      console.log(`[${id}] download full`);
      await runCommand("rclone", ["copyto", remotePath(remote, `full/${id}.mp4`), full]);
      await buildAndPublishLadder({
        run: runCommand, remotePath, remote, api, summarize: summarizeSource,
        videoId: id, fullPath: full, workDir: dir, preset,
        timeoutMs: hls.maxMinutes * 60 * 1000,
        log: (msg) => console.log(`[${id}] ${msg}`),
      });
    } catch (err) {
      failed++;
      console.error(`[${id}] FAILED: ${truncateTail(err.stderrTail || err.message || String(err), 600)}`);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  console.log(`backfill done: ${ids.length - failed} ok, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error(`\nFATAL: ${err.message}`);
    process.exitCode = 1;
  });
}
