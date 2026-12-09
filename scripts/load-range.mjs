#!/usr/bin/env node
// Phase 6 load probe for Range streaming. Hammers GET /stream/:id/full with a
// caller-supplied stream token and reports req/s, status mix, errors, latency.
//
// The token is a real stream token (TTL 180s): capture a fresh fullUrl from a
// /play response in the mini app WebView, then run this immediately. The script
// never mints, prints, or logs the token.
//
// Local example (wrangler dev on :8787):
//   LOAD_TOKEN=<full-token> node scripts/load-range.mjs --video-id v1 --duration-sec 30 --concurrency 10
//
// Production example (owner-only; spends Worker requests and R2 egress — start
// at 5 concurrency / 30s and watch the dashboard):
//   node scripts/load-range.mjs --base-url https://private-school-api.ccorryxx.workers.dev \
//     --video-id <id> --duration-sec 30 --concurrency 5 --allow-prod
// Requires: LOAD_TOKEN (env) or --token. Prefer the env var so the token stays
// out of shell history and the process list.

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const USAGE = `Usage: node scripts/load-range.mjs --video-id <id> [options]
  --base-url <url>      Worker base URL (default ${"$LOAD_BASE_URL"} or http://127.0.0.1:8787)
  --video-id <id>       Video to stream (or $LOAD_VIDEO_ID)
  --token <token>       Fresh full stream token (or $LOAD_TOKEN; env preferred)
  --duration-sec <n>    Run length, 1..600 (default 30)
  --concurrency <n>     Parallel workers, 1..100 (default 10)
  --range-size <bytes>  Bytes per Range request, 1024..16777216 (default 65536)
  --timeout-ms <n>      Per-request timeout (default 15000)
  --allow-prod          Required for *.workers.dev targets (spends prod quota)
  -h, --help            This help`;

function intInRange(name, raw, min, max, fallback) {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got: ${raw}`);
  }
  return n;
}

export function parseArgs(argv, env = process.env) {
  const cfg = {
    baseUrl: env.LOAD_BASE_URL || "http://127.0.0.1:8787",
    videoId: env.LOAD_VIDEO_ID || "",
    token: env.LOAD_TOKEN || "",
    durationSec: 30,
    concurrency: 10,
    rangeSize: 65536,
    timeoutMs: 15000,
    allowProd: false,
    help: false,
  };
  let durationRaw;
  let concurrencyRaw;
  let rangeSizeRaw;
  let timeoutRaw;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${arg}`);
      return v;
    };
    if (arg === "-h" || arg === "--help") cfg.help = true;
    else if (arg === "--base-url") cfg.baseUrl = next();
    else if (arg === "--video-id") cfg.videoId = next();
    else if (arg === "--token") cfg.token = next();
    else if (arg === "--duration-sec") durationRaw = next();
    else if (arg === "--concurrency") concurrencyRaw = next();
    else if (arg === "--range-size") rangeSizeRaw = next();
    else if (arg === "--timeout-ms") timeoutRaw = next();
    else if (arg === "--allow-prod") cfg.allowProd = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  cfg.durationSec = intInRange("--duration-sec", durationRaw, 1, 600, cfg.durationSec);
  cfg.concurrency = intInRange("--concurrency", concurrencyRaw, 1, 100, cfg.concurrency);
  cfg.rangeSize = intInRange("--range-size", rangeSizeRaw, 1024, 16777216, cfg.rangeSize);
  cfg.timeoutMs = intInRange("--timeout-ms", timeoutRaw, 100, 120000, cfg.timeoutMs);
  cfg.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
  if (!cfg.help) {
    if (!cfg.videoId || !/^[a-z0-9][a-z0-9-_]{0,63}$/.test(cfg.videoId)) {
      throw new Error("--video-id (or $LOAD_VIDEO_ID) is required and must be a video id");
    }
    if (!cfg.token) {
      throw new Error("a stream token is required: set $LOAD_TOKEN (preferred) or pass --token");
    }
  }
  return cfg;
}

export function isProdUrl(baseUrl) {
  try {
    return new URL(baseUrl).hostname.endsWith(".workers.dev");
  } catch {
    return false;
  }
}

export function assertProdAllowed(cfg) {
  if (isProdUrl(cfg.baseUrl) && !cfg.allowProd) {
    throw new Error(
      `${cfg.baseUrl} is a production (*.workers.dev) target. Re-run with --allow-prod to ` +
        `acknowledge this spends Worker requests and R2 egress.`,
    );
  }
}

/** Total object size from a Content-Range header such as "bytes 0-0/12345". */
export function parseContentRangeTotal(header) {
  if (typeof header !== "string") return null;
  const m = /^bytes \d+-\d+\/(\d+)$/.exec(header.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Random Range start within [0, total - 1] (or the last block when total <= rangeSize). */
export function randomRangeStart(total, rangeSize, rng = Math.random) {
  const maxStart = Math.max(0, total - rangeSize);
  return Math.floor(rng() * (maxStart + 1));
}

export function percentile(sortedAsc, p) {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

export function summarizeSamples(samples, durationSec) {
  const statusMix = {};
  let errors = 0;
  let bytes = 0;
  const latencies = [];
  for (const s of samples) {
    if (s.error) errors++;
    else statusMix[s.status] = (statusMix[s.status] ?? 0) + 1;
    bytes += s.bytes ?? 0;
    if (typeof s.ms === "number") latencies.push(s.ms);
  }
  latencies.sort((a, b) => a - b);
  const sum = latencies.reduce((a, b) => a + b, 0);
  return {
    requests: samples.length,
    errors,
    bytes,
    statusMix,
    seconds: durationSec,
    requestsPerSec: durationSec > 0 ? samples.length / durationSec : null,
    meanMs: latencies.length ? Math.round((sum / latencies.length) * 10) / 10 : null,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
  };
}

async function probeTotal(cfg, fetchImpl) {
  const url = `${cfg.baseUrl}/stream/${encodeURIComponent(cfg.videoId)}/full?t=${encodeURIComponent(cfg.token)}`;
  const res = await fetchImpl(url, { headers: { Range: "bytes=0-0" } });
  const total = parseContentRangeTotal(res.headers?.get?.("Content-Range"));
  if (!total) {
    const status = res.status ?? "unknown";
    throw new Error(
      `probe failed (HTTP ${status}, no Content-Range total) — token expired? ` +
        `capture a fresh /play full token and retry.`,
    );
  }
  return total;
}

/**
 * Runs the load loop. Injectable fetch/clock for tests. Never logs the token.
 * Each worker issues sequential Range GETs until the deadline; bodies are
 * drained and discarded (bytes are counted, not stored).
 */
export async function runLoad(cfg, { fetchImpl = fetch, now = () => Date.now() } = {}) {
  const total = await probeTotal(cfg, fetchImpl);
  const deadline = now() + cfg.durationSec * 1000;
  const samples = [];
  const url = `${cfg.baseUrl}/stream/${encodeURIComponent(cfg.videoId)}/full?t=${encodeURIComponent(cfg.token)}`;

  async function worker() {
    while (now() < deadline) {
      const start = randomRangeStart(total, cfg.rangeSize);
      const end = Math.min(total - 1, start + cfg.rangeSize - 1);
      const t0 = now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
      try {
        const res = await fetchImpl(url, {
          headers: { Range: `bytes=${start}-${end}` },
          signal: controller.signal,
        });
        const buf = await res.arrayBuffer().catch(() => new ArrayBuffer(0));
        samples.push({ status: res.status, ms: now() - t0, bytes: buf.byteLength });
      } catch (err) {
        samples.push({
          status: 0,
          ms: now() - t0,
          bytes: 0,
          error: err instanceof Error ? err.name : "error",
        });
      } finally {
        clearTimeout(timer);
      }
    }
  }

  await Promise.all(Array.from({ length: cfg.concurrency }, () => worker()));
  return { totalBytes: total, ...summarizeSamples(samples, cfg.durationSec) };
}

async function main() {
  let cfg;
  try {
    cfg = parseArgs(process.argv.slice(2));
    if (cfg.help) {
      console.log(USAGE);
      return;
    }
    assertProdAllowed(cfg);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  console.log(
    JSON.stringify({
      target: cfg.baseUrl,
      videoId: cfg.videoId,
      tokenPresent: Boolean(cfg.token),
      durationSec: cfg.durationSec,
      concurrency: cfg.concurrency,
      rangeSize: cfg.rangeSize,
      prod: isProdUrl(cfg.baseUrl),
    }),
  );
  try {
    const report = await runLoad(cfg);
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main();
}
