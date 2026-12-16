import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildLadderArgs,
  chooseRungs,
  HLS_SEG_SEC,
  parseMediaPlaylist,
  verifyLadder,
} from "./hls-ladder.mjs";

const names = (rungs) => rungs.map((r) => r.name);
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;

test("chooseRungs never upscales and always returns a rung", () => {
  assert.deepEqual(names(chooseRungs(1280, 720)), ["240p", "360p", "480p", "720p"]);
  assert.deepEqual(names(chooseRungs(720, 1280)), ["240p", "360p", "480p", "720p"], "portrait uses the short side");
  assert.deepEqual(names(chooseRungs(854, 480)), ["240p", "360p", "480p"], "480p source: nothing above it");
  assert.deepEqual(names(chooseRungs(960, 540)), ["240p", "360p", "480p", "720p"], "540p source also gets a 540-high top rung");
  assert.deepEqual(names(chooseRungs(640, 360)), ["240p", "360p", "480p"]);
  assert.deepEqual(names(chooseRungs(320, 200)), ["240p"], "tiny source: one rung");
  assert.deepEqual(names(chooseRungs(426, 240)), ["240p"]);
});

test("buildLadderArgs: one decode, N scaled outputs, shared 2s keyframe grid", () => {
  const rungs = chooseRungs(1280, 720);
  const args = buildLadderArgs({ input: "in.mp4", outDir: "out", rungs, width: 1280, height: 720, hasAudio: true });
  const joined = args.join(" ");
  assert.match(joined, /split=4/);
  assert.match(joined, /scale=-2:240/);
  assert.match(joined, /scale=-2:720/);
  assert.match(joined, /expr:gte\(t,n_forced\*2\)/);
  assert.match(joined, /-var_stream_map v:0,a:0,name:240p v:1,a:1,name:360p v:2,a:2,name:480p v:3,a:3,name:720p/);
  assert.equal(args.filter((a) => a === "-map").length, 8, "video + audio map per rung");
  assert.ok(args.includes("out/%v/index.m3u8"));
});

test("buildLadderArgs: portrait scales the width, no-audio drops the audio maps, one rung skips split", () => {
  const portrait = buildLadderArgs({ input: "in.mp4", outDir: "o", rungs: chooseRungs(720, 1280), width: 720, height: 1280, hasAudio: true });
  assert.match(portrait.join(" "), /scale=240:-2/);
  assert.match(portrait.join(" "), /scale=720:-2/);
  const silent = buildLadderArgs({ input: "in.mp4", outDir: "o", rungs: chooseRungs(1280, 720), width: 1280, height: 720, hasAudio: false });
  assert.equal(silent.filter((a) => a === "-map").length, 4);
  assert.match(silent.join(" "), /-var_stream_map v:0,name:240p v:1,name:360p/);
  assert.ok(!silent.includes("-c:a"));
  const one = buildLadderArgs({ input: "in.mp4", outDir: "o", rungs: chooseRungs(320, 200), width: 320, height: 200, hasAudio: true });
  assert.ok(!one.join(" ").includes("split="));
  assert.match(one.join(" "), /scale=-2:200/, "tiny source is never scaled up");
});

test("parseMediaPlaylist reads segments, init and the end marker", () => {
  const pl = parseMediaPlaylist(
    '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2.000000,\nseg_00000.m4s\n#EXTINF:1.500000,\nseg_00001.m4s\n#EXT-X-ENDLIST\n',
  );
  assert.equal(pl.init, "init.mp4");
  assert.equal(pl.segments.length, 2);
  assert.equal(pl.totalSec, 3.5);
  assert.equal(pl.ended, true);
});

async function synth(dir, { w, h, audio, sec }) {
  const file = join(dir, `src-${w}x${h}-${audio ? "a" : "n"}.mp4`);
  const args = ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `testsrc2=size=${w}x${h}:rate=30`];
  if (audio) args.push("-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100");
  args.push("-t", String(sec), "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p");
  if (audio) args.push("-c:a", "aac");
  args.push(file);
  assert.equal(spawnSync("ffmpeg", args).status, 0);
  return file;
}

for (const c of [
  { label: "landscape with audio", w: 640, h: 360, audio: true },
  { label: "portrait with audio", w: 360, h: 640, audio: true },
  { label: "landscape without audio", w: 640, h: 360, audio: false },
]) {
  test(`real ffmpeg ladder verifies: ${c.label}`, { skip: !hasFfmpeg, timeout: 120000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "hls-test-"));
    try {
      const sec = 7;
      const input = await synth(dir, { ...c, sec });
      const rungs = chooseRungs(c.w, c.h);
      const outDir = join(dir, "hls");
      for (const r of rungs) await mkdir(join(outDir, r.name), { recursive: true });
      const run = spawnSync("ffmpeg", buildLadderArgs({ input, outDir, rungs, width: c.w, height: c.h, hasAudio: c.audio, preset: "ultrafast" }));
      assert.equal(run.status, 0, run.stderr?.toString());
      const checked = await verifyLadder(outDir, rungs, sec);
      assert.equal(checked.segments, Math.ceil(sec / HLS_SEG_SEC));
      // the preview boundary relies on every rung cutting at the same 2s marks
      const lens = [];
      for (const r of rungs) {
        const pl = parseMediaPlaylist(await readFile(join(outDir, r.name, "index.m3u8"), "utf8"));
        lens.push(pl.segments.map((s) => s.durationSec.toFixed(2)).join(","));
      }
      assert.equal(new Set(lens).size, 1, `rungs disagree on segment lengths: ${lens.join(" | ")}`);
      assert.match(lens[0], /^2\.00,2\.00,2\.00,1\.00$/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("verifyLadder rejects a missing segment and a length far from the source", { skip: !hasFfmpeg, timeout: 120000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "hls-test-"));
  try {
    const input = await synth(dir, { w: 426, h: 240, audio: true, sec: 5 });
    const rungs = chooseRungs(426, 240);
    const outDir = join(dir, "hls");
    for (const r of rungs) await mkdir(join(outDir, r.name), { recursive: true });
    assert.equal(spawnSync("ffmpeg", buildLadderArgs({ input, outDir, rungs, width: 426, height: 240, hasAudio: true, preset: "ultrafast" })).status, 0);
    await assert.rejects(() => verifyLadder(outDir, rungs, 60), /vs source/);
    await rm(join(outDir, "240p", "seg_00001.m4s"));
    await assert.rejects(() => verifyLadder(outDir, rungs, 5), /ENOENT/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
