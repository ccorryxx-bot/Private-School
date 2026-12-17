import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { buildInitData, FakeR2, makeEnv, SqliteD1, userFields } from "./helpers";

// A REAL HLS demuxer (ffprobe) reads the ladder through the Worker: the token on every
// URI, the truncated locked playlist and the full entitled one must all be valid HLS.

const NOW = 1_800_000_000;
const SRC_SEC = 8;
const PREVIEW_SEC = 4; // 2 segments of 2s
const hasFfmpeg =
  spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

interface LadderModule {
  chooseRungs: (w: number, h: number) => { name: string }[];
  buildLadderArgs: (o: Record<string, unknown>) => string[];
}

let dir = "";
let server: Server;
let base = "";
let lockedUrl = "";
let entitledUrl = "";

function walk(root: string, rel = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, rel))) {
    const next = rel ? `${rel}/${name}` : name;
    if (statSync(join(root, next)).isDirectory()) out.push(...walk(root, next));
    else out.push(next);
  }
  return out;
}

/** Async on purpose: the Worker handler runs in THIS process, so a blocking spawnSync would deadlock it. */
function probeDuration(url: string): Promise<{ duration: number; video: boolean; audio: boolean }> {
  return new Promise((resolve, reject) => {
    execFile(
      "ffprobe",
      ["-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", url],
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`ffprobe failed: ${stderr}`));
          return;
        }
        const json = JSON.parse(stdout) as {
          format: { duration: string };
          streams: { codec_type: string }[];
        };
        resolve({
          duration: Number(json.format.duration),
          video: json.streams.some((s) => s.codec_type === "video"),
          audio: json.streams.some((s) => s.codec_type === "audio"),
        });
      },
    );
  });
}

beforeAll(async () => {
  if (!hasFfmpeg) return;
  dir = mkdtempSync(join(tmpdir(), "hls-e2e-"));
  const modPath = new URL("../../../scripts/hls-ladder.mjs", import.meta.url).href;
  const ladder = (await import(/* @vite-ignore */ modPath)) as LadderModule;

  const src = join(dir, "src.mp4");
  const gen = spawnSync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
    "-t", String(SRC_SEC), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", src,
  ]);
  expect(gen.status).toBe(0);

  const rungs = ladder.chooseRungs(640, 360);
  const outDir = join(dir, "hls");
  for (const r of rungs) mkdirSync(join(outDir, r.name), { recursive: true });
  const enc = spawnSync(
    "ffmpeg",
    ladder.buildLadderArgs({
      input: src, outDir, rungs, width: 640, height: 360, hasAudio: true, preset: "ultrafast",
    }),
  );
  expect(enc.status, enc.stderr.toString()).toBe(0);

  const db = new SqliteD1();
  const env: Env = makeEnv(db);
  const media = env.MEDIA as unknown as FakeR2;
  for (const file of walk(outDir)) {
    await media.put(`hls/v1/${file}`, new Uint8Array(readFileSync(join(outDir, file))));
  }
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, is_published, created_at,
                         hls_prefix, hls_seg_sec, hls_preview_segs, hls_renditions, hls_rollout)
     VALUES ('v1', 'V1', 5000, 'MMK', ${SRC_SEC}, ${PREVIEW_SEC}, 100, 'full/v1.mp4', 'blur/v1.mp4', NULL,
             1, ${NOW}, 'hls/v1', 2, ${PREVIEW_SEC / 2}, '${JSON.stringify(rungs.map((r) => r.name))}', 'on')`,
  );

  async function playUrl(userId: number, entitle: boolean): Promise<string> {
    const auth = await handle(
      new Request("https://api.test/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ initData: buildInitData(userFields(userId, NOW - 5)) }),
      }),
      env,
      NOW,
    );
    const session = ((await auth.json()) as { token: string }).token;
    if (entitle) {
      db.exec(
        `INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at, confirmed_at, started_at, expires_at)
         VALUES (${userId}, 'v1', 'active', 'TXN-${userId}', 5000, ${NOW - 1000}, ${NOW - 900}, ${NOW - 10}, ${NOW + 86400})`,
      );
    }
    const play = await handle(
      new Request("https://api.test/api/videos/v1/play", {
        method: "POST",
        headers: { Authorization: `Bearer ${session}` },
      }),
      env,
      NOW,
    );
    return ((await play.json()) as { hls: { url: string } }).hls.url;
  }
  const lockedPath = await playUrl(42, false);
  const entitledPath = await playUrl(43, true);

  server = createServer((req, res) => {
    void (async () => {
      const r = await handle(new Request(`http://127.0.0.1${req.url ?? "/"}`), env, NOW);
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  lockedUrl = `${base}${lockedPath}`;
  entitledUrl = `${base}${entitledPath}`;
}, 180_000);

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!hasFfmpeg)("HLS through the Worker, read by a real demuxer", () => {
  it("a locked viewer's stream is exactly the free preview, with picture and sound", async () => {
    const probe = await probeDuration(lockedUrl);
    expect(probe.video).toBe(true);
    expect(probe.audio).toBe(true);
    expect(probe.duration).toBeGreaterThan(PREVIEW_SEC - 0.6);
    expect(probe.duration).toBeLessThan(PREVIEW_SEC + 0.6);
  }, 60_000);

  it("an entitled viewer gets the whole video", async () => {
    const probe = await probeDuration(entitledUrl);
    expect(probe.video).toBe(true);
    expect(probe.audio).toBe(true);
    expect(probe.duration).toBeGreaterThan(SRC_SEC - 0.6);
    expect(probe.duration).toBeLessThan(SRC_SEC + 0.6);
  }, 60_000);
});
