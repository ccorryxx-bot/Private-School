import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DRAIN_DEFAULT_MAX_JOBS,
  DRAIN_MAX_CONSECUTIVE_CLAIM_FAILURES,
  ENCODE_DEFAULTS,
  assertDurationClose,
  blurDimensions,
  buildBlurArgs,
  buildClipArgs,
  buildEncodeArgs,
  chooseEncodePlan,
  clipDimensions,
  clipWindow,
  drainQueue,
  isExtraJob,
  parseArgs,
  parseDurationSec,
  previewBytesFromPackets,
  readEncodeConfig,
  readMaxJobs,
  remotePath,
  runCommand,
  summarizeSource,
  truncateTail,
} from "./process-pending.mjs";

// Fixture shaped like `ffprobe -show_packets` output for a 35s clip.
// Keyframes: t=0 (pos 1000), t=28 (pos 45000), t=32 (pos 56000).
const packets = [
  { pts_time: "0.000000", pos: "1000", flags: "K_" },
  { pts_time: "2.000000", pos: "5000", flags: "__" },
  { pts_time: "28.000000", pos: "45000", flags: "K_" },
  { pts_time: "30.500000", pos: "50000", flags: "__" },
  { pts_time: "32.000000", pos: "56000", flags: "K_" },
  { pts_time: "34.000000", pos: "60000", flags: "__" },
];

test("previewBytesFromPackets picks the first keyframe at/after preview_sec", () => {
  assert.equal(previewBytesFromPackets(packets, 0), 1000);
  assert.equal(previewBytesFromPackets(packets, 28), 45000);
  assert.equal(previewBytesFromPackets(packets, 29), 56000); // keyframe at 28s is before 29s
  assert.equal(previewBytesFromPackets(packets, 30), 56000); // 30.5 packet is not a keyframe
  assert.equal(previewBytesFromPackets(packets, 32), 56000);
});

test("previewBytesFromPackets falls back to first packet, else null", () => {
  const noKeyframes = packets.map((p) => ({ ...p, flags: "__" }));
  assert.equal(previewBytesFromPackets(noKeyframes, 30), 50000);
  assert.equal(previewBytesFromPackets(packets, 999), null);
  assert.equal(previewBytesFromPackets([], 0), null);
  assert.equal(previewBytesFromPackets(undefined, 0), null);
});

test("previewBytesFromPackets handles pts + time_base (no pts_time)", () => {
  const raw = [{ pts: 90000, time_base: "1/90000", pos: "1234", flags: "K_" }];
  assert.equal(previewBytesFromPackets(raw, 1), 1234);
  assert.equal(previewBytesFromPackets(raw, 2), null);
});

test("parseDurationSec ceils and rejects unusable values", () => {
  assert.equal(parseDurationSec({ format: { duration: "300.42" } }), 301);
  assert.equal(parseDurationSec('{"format":{"duration":"12.0"}}'), 12);
  assert.throws(() => parseDurationSec({ format: {} }), /no usable duration/);
  assert.throws(() => parseDurationSec({ format: { duration: "N/A" } }), /no usable duration/);
  assert.throws(() => parseDurationSec({ format: { duration: "0" } }), /no usable duration/);
});

test("truncateTail keeps the last characters", () => {
  const long = "a".repeat(2000) + "TAIL";
  assert.equal(truncateTail(long), "a".repeat(1996) + "TAIL");
  assert.equal(truncateTail("short"), "short");
  assert.equal(truncateTail(null), "");
});

// Regression: ffprobe packets JSON on a real video is megabytes. The old
// runCommand kept only the last 16 KB of stdout, so JSON.parse(probe.stdout)
// threw "Unexpected non-whitespace character after JSON". stdoutPath streams
// the full output to a file instead.
test("runCommand streams >16KB JSON stdout to file intact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pschool-probe-test-"));
  try {
    const probePath = join(dir, "probe.json");
    const script = [
      "const packets=[];",
      "for(let i=0;i<2000;i++){packets.push({pts_time:String(i*0.5),pos:String(i*1000),flags:i%60===0?'K_':'__'});}",
      "process.stdout.write(JSON.stringify({packets,format:{duration:'1000.5'}}));",
    ].join("");
    const result = await runCommand(process.execPath, ["-e", script], { stdoutPath: probePath });
    assert.equal(result.stdout, "");
    assert.equal(result.stdoutPath, probePath);
    const text = await readFile(probePath, "utf8");
    assert.ok(text.length > 16 * 1024, `probe JSON should exceed the old 16KB tail cap, got ${text.length} bytes`);
    const probeJson = JSON.parse(text); // would have thrown with the old tail capture
    assert.equal(probeJson.packets.length, 2000);
    assert.equal(parseDurationSec(probeJson), 1001);
    // keyframes every 60 packets (30s apart); first at/after t=100 is i=240 -> pos 240000
    assert.equal(previewBytesFromPackets(probeJson.packets, 100), 240000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runCommand without stdoutPath still tails stdout to 16KB", async () => {
  const result = await runCommand(process.execPath, ["-e", "process.stdout.write('x'.repeat(40000))"]);
  assert.ok(result.stdout.length <= 16 * 1024);
  assert.ok(result.stdout.endsWith("xxxx"));
});

test("runCommand failing command keeps the stderr tail semantics", async () => {
  await assert.rejects(
    runCommand(process.execPath, ["-e", "process.stderr.write('y'.repeat(40000)+'TAIL');process.exit(3)"]),
    (err) => {
      assert.equal(err.stderrTail.length, 2000);
      assert.ok(err.stderrTail.endsWith("TAIL"));
      return true;
    },
  );
});

test("remotePath joins remote and key", () => {
  assert.equal(remotePath("cf:private-school-media", "full/x.mp4"), "cf:private-school-media/full/x.mp4");
  assert.equal(remotePath("cf:private-school-media/", "/full/x.mp4"), "cf:private-school-media/full/x.mp4");
});

// ------------------------------------------------------------ D24 encode planning

const cfg = readEncodeConfig({});

/** ffprobe-shaped fixture for a source file. */
function probeFixture({
  codec = "h264", pixFmt = "yuv420p", width = 1920, height = 1080,
  fps = "30/1", kbps = 4500, audio = "aac", duration = "5400.5",
} = {}) {
  const streams = [
    { index: 0, codec_type: "video", codec_name: codec, pix_fmt: pixFmt, width, height, avg_frame_rate: fps },
  ];
  if (audio) streams.push({ index: 1, codec_type: "audio", codec_name: audio });
  return { streams, format: { duration, bit_rate: String(kbps * 1000) } };
}

test("readEncodeConfig: defaults, overrides, and fail-fast on bad values", () => {
  assert.deepEqual(readEncodeConfig({}), { ...ENCODE_DEFAULTS });
  const c = readEncodeConfig({ ENCODE_PRESET: "veryfast", ENCODE_CRF: "25", ENCODE_MAXRATE_KBPS: "1500", ENCODE_MODE: "always" });
  assert.equal(c.preset, "veryfast");
  assert.equal(c.crf, 25);
  assert.equal(c.maxrateKbps, 1500);
  assert.equal(c.mode, "always");
  assert.equal(readEncodeConfig({ ENCODE_PRESET: "  " }).preset, "medium"); // blank = default
  assert.throws(() => readEncodeConfig({ ENCODE_PRESET: "turbo" }), /ENCODE_PRESET/);
  assert.throws(() => readEncodeConfig({ ENCODE_CRF: "5" }), /ENCODE_CRF/);
  assert.throws(() => readEncodeConfig({ ENCODE_MAXRATE_KBPS: "abc" }), /ENCODE_MAXRATE_KBPS/);
  assert.throws(() => readEncodeConfig({ ENCODE_MODE: "sometimes" }), /ENCODE_MODE/);
});

test("summarizeSource reads codec, size, fps, bitrate, audio", () => {
  const s = summarizeSource(probeFixture({ fps: "30000/1001", kbps: 3000 }));
  assert.equal(s.videoCodec, "h264");
  assert.equal(s.width, 1920);
  assert.equal(s.height, 1080);
  assert.ok(Math.abs(s.fps - 29.97) < 0.01);
  assert.equal(s.totalKbps, 3000);
  assert.equal(s.audioCodec, "aac");
  assert.equal(s.durationSec, 5400.5);
  assert.equal(summarizeSource(probeFixture({ audio: null })).audioCodec, null);
  assert.equal(summarizeSource({ streams: probeFixture().streams, format: {} }).totalKbps, null);
});

test("summarizeSource skips cover art and rejects sources without video", () => {
  const withCover = {
    streams: [
      { index: 0, codec_type: "video", codec_name: "mjpeg", width: 500, height: 500, disposition: { attached_pic: 1 } },
      { index: 1, codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 1280, height: 720, avg_frame_rate: "25/1" },
    ],
    format: { duration: "60", bit_rate: "1000000" },
  };
  assert.equal(summarizeSource(withCover).videoIndex, 1);
  assert.throws(() => summarizeSource({ streams: [{ codec_type: "audio" }], format: {} }), /no video stream/);
});

test("chooseEncodePlan: re-encodes what does not fit, copies what already does", () => {
  const plan = (o) => chooseEncodePlan(summarizeSource(probeFixture(o)), cfg);
  assert.equal(plan({}).mode, "encode"); // 1080p @ 4.5 Mbps (the 2 GB case)
  assert.match(plan({}).reason, /short side 1080px/);
  assert.equal(plan({ codec: "hevc", width: 1280, height: 720, kbps: 1500 }).mode, "encode");
  assert.equal(plan({ width: 1280, height: 720, kbps: 4000 }).mode, "encode"); // right size, too fat
  assert.equal(plan({ width: 1280, height: 720, kbps: 1500, fps: "60/1" }).mode, "encode");
  assert.equal(plan({ width: 1280, height: 720, kbps: 1500, audio: "mp3" }).mode, "encode");
  assert.equal(plan({ width: 1280, height: 720, kbps: 1500, pixFmt: "yuv420p10le" }).mode, "encode");
  assert.equal(plan({ width: 1080, height: 1920 }).mode, "encode"); // portrait 1080p
  assert.equal(plan({ width: 1280, height: 720, kbps: 1500 }).mode, "copy"); // already fits
  assert.equal(plan({ width: 720, height: 1280, kbps: 1200, audio: null }).mode, "copy"); // portrait 720p
  const noBitrate = summarizeSource({ streams: probeFixture().streams, format: { duration: "10" } });
  assert.equal(chooseEncodePlan(noBitrate, cfg).mode, "encode"); // unknown bitrate: be safe
});

test("chooseEncodePlan honours ENCODE_MODE always/never", () => {
  const fits = summarizeSource(probeFixture({ width: 1280, height: 720, kbps: 1000 }));
  const fat = summarizeSource(probeFixture());
  assert.equal(chooseEncodePlan(fits, readEncodeConfig({ ENCODE_MODE: "always" })).mode, "encode");
  assert.equal(chooseEncodePlan(fat, readEncodeConfig({ ENCODE_MODE: "never" })).mode, "copy");
});

test("buildEncodeArgs: capped CRF, fixed GOP, forced keyframe at preview_sec", () => {
  const src = summarizeSource(probeFixture({ fps: "30000/1001" }));
  const args = buildEncodeArgs("in.mp4", "out.mp4", src, cfg, 45);
  const at = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(at("-i"), "in.mp4");
  assert.equal(args.at(-1), "out.mp4");
  assert.equal(at("-crf"), "23");
  assert.equal(at("-maxrate"), "1800k");
  assert.equal(at("-bufsize"), "3600k");
  assert.equal(at("-pix_fmt"), "yuv420p");
  assert.equal(at("-g"), "60"); // 2s at 29.97 fps
  assert.equal(at("-keyint_min"), "60");
  assert.equal(at("-sc_threshold"), "0");
  assert.equal(at("-force_key_frames"), "45");
  assert.equal(at("-movflags"), "+faststart");
  assert.equal(at("-map"), "0:0");
  assert.ok(args.includes("0:a:0?"));
  assert.ok(!at("-vf").includes("fps=")); // 29.97 fps is under the cap
  assert.match(at("-vf"), /min\(720,iw\)/);
});

test("buildEncodeArgs: no forced keyframe at 0, fps cap only when needed", () => {
  const sixty = summarizeSource(probeFixture({ fps: "60/1" }));
  const args = buildEncodeArgs("in.mp4", "out.mp4", sixty, cfg, 0);
  assert.ok(!args.includes("-force_key_frames"));
  assert.ok(args[args.indexOf("-vf") + 1].startsWith("fps=30,"));
  assert.equal(args[args.indexOf("-g") + 1], "60"); // GOP follows the capped 30 fps
});

test("blurDimensions: 80px crush, <=480px output, aspect kept, even sizes", () => {
  // portrait 720x1280: short side 720 -> crush 80x142, output 480x852
  assert.deepEqual(blurDimensions(720, 1280), {
    crush: { width: 80, height: 142 },
    output: { width: 480, height: 852 },
  });
  // landscape 1280x720 mirrors it
  assert.deepEqual(blurDimensions(1280, 720), {
    crush: { width: 142, height: 80 },
    output: { width: 852, height: 480 },
  });
  // small source: output never upscales past the source short side
  assert.deepEqual(blurDimensions(640, 360).output, { width: 640, height: 360 });
  assert.deepEqual(blurDimensions(640, 360).crush, { width: 142, height: 80 });
  // odd sizes floor to even, never above the proportional target
  const odd = blurDimensions(719, 1279);
  assert.equal(odd.output.width % 2, 0);
  assert.equal(odd.output.height % 2, 0);
  assert.ok(odd.output.width <= 719 && odd.output.height <= 1279);
  assert.ok(Math.min(odd.output.width, odd.output.height) <= 480);
});

test("buildBlurArgs: smooth crush+gblur chain, CRF 30, no audio", () => {
  const args = buildBlurArgs("full.mp4", "blur.mp4", { width: 1280, height: 720 });
  const at = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(at("-i"), "full.mp4");
  assert.equal(args.at(-1), "blur.mp4");
  assert.ok(args.includes("-an"));
  assert.equal(
    at("-vf"),
    "scale=142:80:flags=lanczos,scale=852:480:flags=lanczos,gblur=sigma=18,eq=brightness=-0.10:saturation=0.75,format=yuv420p",
  );
  assert.equal(at("-crf"), "30");
  assert.equal(at("-preset"), "veryfast");
  assert.equal(at("-pix_fmt"), "yuv420p");
  assert.equal(at("-movflags"), "+faststart");
});

test("assertDurationClose tolerates tiny drift, rejects truncation", () => {
  assertDurationClose(5400.5, 5401);
  assertDurationClose(null, 123);
  assertDurationClose(600, 601);
  assert.throws(() => assertDurationClose(5400, 3000), /differs from source/);
  assert.throws(() => assertDurationClose(30, 20), /differs from source/);
});

// --------------------------------------------- D24 real ffmpeg (skipped if absent)

const hasFfmpeg = await runCommand("ffmpeg", ["-version"]).then(() => true, () => false);
const ffSkip = hasFfmpeg ? false : "ffmpeg not installed";

async function makeClip(dir, name, { size, kbps, seconds = 8, fps = 30 }) {
  const out = join(dir, name);
  await runCommand("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", `testsrc2=size=${size}:rate=${fps}:duration=${seconds}`,
    "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-b:v", `${kbps}k`, "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest", out,
  ]);
  return out;
}

async function probeFile(file, { packets = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pschool-ffp-"));
  try {
    const outPath = join(dir, "p.json");
    await runCommand("ffprobe", [
      "-v", "error", "-show_streams", "-show_format",
      ...(packets ? ["-show_packets"] : []), "-of", "json", file,
    ], { stdoutPath: outPath });
    return JSON.parse(await readFile(outPath, "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function encodeAndProbe(src, previewSec) {
  const dir = await mkdtemp(join(tmpdir(), "pschool-enc-"));
  try {
    const summary = summarizeSource(await probeFile(src));
    const fast = { ...cfg, preset: "ultrafast" };
    const out = join(dir, "full.mp4");
    await runCommand("ffmpeg", buildEncodeArgs(src, out, summary, fast, previewSec));
    const probed = await probeFile(out, { packets: true });
    return { summary, probed };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("real ffmpeg: 1080p landscape -> 720p h264, keyframe exactly at preview_sec", { skip: ffSkip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pschool-it-"));
  try {
    const src = await makeClip(dir, "land.mp4", { size: "1920x1080", kbps: 6000 });
    const { summary, probed } = await encodeAndProbe(src, 3);
    assert.equal(chooseEncodePlan(summary, cfg).mode, "encode");
    const v = probed.streams.find((s) => s.codec_type === "video");
    const a = probed.streams.find((s) => s.codec_type === "audio");
    assert.equal(v.codec_name, "h264");
    assert.equal(v.pix_fmt, "yuv420p");
    assert.equal(v.height, 720);
    assert.equal(v.width, 1280);
    assert.equal(a.codec_name, "aac");
    assert.ok(Math.abs(Number(probed.format.duration) - 8) < 0.5);
    // preview boundary: a keyframe sits on 3.0s, so preview_bytes cuts exactly there
    const keyAt3 = probed.packets.find(
      (p) => p.codec_type === "video" && String(p.flags).includes("K") && Math.abs(Number(p.pts_time) - 3) < 0.01,
    );
    assert.ok(keyAt3, "expected a keyframe at preview_sec");
    assert.ok(Number(keyAt3.pos) > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("real ffmpeg: portrait 1080x1920 -> 720x1280 (short side capped, orientation kept)", { skip: ffSkip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pschool-it-"));
  try {
    const src = await makeClip(dir, "port.mp4", { size: "1080x1920", kbps: 6000, seconds: 6 });
    const { probed } = await encodeAndProbe(src, 2);
    const v = probed.streams.find((s) => s.codec_type === "video");
    assert.equal(v.width, 720);
    assert.equal(v.height, 1280);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("real ffmpeg: small clean 640x360 source is planned as copy, never upscaled", { skip: ffSkip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pschool-it-"));
  try {
    const src = await makeClip(dir, "small.mp4", { size: "640x360", kbps: 500, seconds: 5 });
    const summary = summarizeSource(await probeFile(src));
    assert.equal(chooseEncodePlan(summary, cfg).mode, "copy");
    // even if forced through the encoder it must not grow past its own size
    const { probed } = await encodeAndProbe(src, 2);
    const v = probed.streams.find((s) => s.codec_type === "video");
    assert.equal(v.height, 360);
    assert.equal(v.width, 640);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("real ffmpeg: smooth blur keeps aspect, no audio, even dims", { skip: ffSkip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pschool-blur-"));
  try {
    const src = await makeClip(dir, "land.mp4", { size: "1280x720", kbps: 4000, seconds: 3 });
    const summary = summarizeSource(await probeFile(src));
    const blur = join(dir, "blur.mp4");
    await runCommand("ffmpeg", buildBlurArgs(src, blur, summary));
    const probed = await probeFile(blur);
    const v = probed.streams.find((s) => s.codec_type === "video");
    const a = probed.streams.find((s) => s.codec_type === "audio");
    assert.equal(a, undefined); // blur proxy carries no audio
    assert.equal(v.codec_name, "h264");
    assert.equal(v.pix_fmt, "yuv420p");
    assert.equal(v.width, 852);
    assert.equal(v.height, 480);
    assert.ok(Math.abs(Number(probed.format.duration) - 3) < 0.5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ thumbnail clip (0018)

test("clipWindow: no pick = no clip, otherwise the window is clamped inside the video", () => {
  assert.equal(clipWindow(null, 4, 120), null);
  assert.equal(clipWindow(undefined, 4, 120), null);
  assert.equal(clipWindow("", 4, 120), null);
  assert.equal(clipWindow(-3, 4, 120), null);
  assert.deepEqual(clipWindow(30, 5, 120), { start: 30, len: 5 });
  assert.deepEqual(clipWindow(30, null, 120), { start: 30, len: 4 }); // default length
  assert.deepEqual(clipWindow(30, 99, 120), { start: 30, len: 6 }); // length bounded 3..6
  assert.deepEqual(clipWindow(30, 1, 120), { start: 30, len: 3 });
  // start past the end: pull the whole window back so it still fits
  assert.deepEqual(clipWindow(500, 4, 120), { start: 116, len: 4 });
  assert.deepEqual(clipWindow(118, 6, 120), { start: 114, len: 6 });
  // very short video: shrink the length, start at 0
  assert.deepEqual(clipWindow(10, 6, 4.5), { start: 0, len: 4 });
  assert.equal(clipWindow(0, 4, 0.5), null);
});

test("clipDimensions: short side 360, never upscaled, even numbers", () => {
  assert.deepEqual(clipDimensions(1920, 1080), { width: 640, height: 360 });
  assert.deepEqual(clipDimensions(1080, 1920), { width: 360, height: 640 });
  assert.deepEqual(clipDimensions(3840, 2160), { width: 640, height: 360 });
  assert.deepEqual(clipDimensions(320, 240), { width: 320, height: 240 });
  const odd = clipDimensions(1001, 563);
  assert.equal(odd.width % 2, 0);
  assert.equal(odd.height % 2, 0);
});

test("buildClipArgs: fast seek before -i, exact length, no audio, H.264 MP4 faststart", () => {
  const args = buildClipArgs("full.mp4", "clip.mp4", { width: 1280, height: 720 }, { start: 42, len: 4 });
  const at = (flag) => args[args.indexOf(flag) + 1];
  assert.ok(args.indexOf("-ss") < args.indexOf("-i"));
  assert.equal(at("-ss"), "42");
  assert.equal(at("-i"), "full.mp4");
  assert.equal(at("-t"), "4");
  assert.ok(args.includes("-an"));
  assert.equal(at("-vf"), "scale=640:360:flags=lanczos,format=yuv420p");
  assert.equal(at("-c:v"), "libx264");
  assert.equal(at("-movflags"), "+faststart");
  assert.equal(args.at(-1), "clip.mp4");
});

test("real ffmpeg: thumbnail clip is a short silent 640x360 H.264 file well under 2 MB", { skip: ffSkip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "pschool-clip-"));
  try {
    const src = await makeClip(dir, "long.mp4", { size: "1920x1080", kbps: 6000, seconds: 12 });
    const summary = summarizeSource(await probeFile(src));
    const win = clipWindow(5, 4, 12);
    const clip = join(dir, "clip.mp4");
    await runCommand("ffmpeg", buildClipArgs(src, clip, summary, win));
    const probed = await probeFile(clip);
    const v = probed.streams.find((s) => s.codec_type === "video");
    assert.equal(probed.streams.find((s) => s.codec_type === "audio"), undefined);
    assert.equal(v.codec_name, "h264");
    assert.equal(v.pix_fmt, "yuv420p");
    assert.equal(v.width, 640);
    assert.equal(v.height, 360);
    assert.ok(Math.abs(Number(probed.format.duration) - 4) < 0.6, `duration ${probed.format.duration}`);
    const { size } = await stat(clip);
    assert.ok(size > 0 && size < 2 * 1024 * 1024, `size ${size}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ drain mode (--drain)

/** Fake claim: pops scripted outcomes (job object, null = empty, Error = throw). */
function fakeClaim(outcomes) {
  const queue = [...outcomes];
  const claim = async () => {
    claim.calls += 1;
    const next = queue.length > 0 ? queue.shift() : null;
    if (next instanceof Error) throw next;
    return next;
  };
  claim.calls = 0;
  return claim;
}

const fakeProcess = () => {
  const processOne = async (job) => {
    processOne.seen.push(job.id);
    return true;
  };
  processOne.seen = [];
  return processOne;
};

test("drainQueue processes oldest-first until the queue is empty", async () => {
  const claim = fakeClaim([{ id: "a" }, { id: "b" }, { id: "c" }, null]);
  const processOne = fakeProcess();
  const result = await drainQueue({ claim, process: processOne });
  assert.deepEqual(processOne.seen, ["a", "b", "c"]);
  assert.equal(result.processed, 3);
  assert.equal(result.reason, "empty");
  assert.equal(claim.calls, 4); // 3 jobs + the empty claim that ends the drain
});

test("drainQueue on an empty queue processes nothing and exits empty", async () => {
  const claim = fakeClaim([null]);
  const processOne = fakeProcess();
  const result = await drainQueue({ claim, process: processOne });
  assert.equal(result.processed, 0);
  assert.equal(result.reason, "empty");
  assert.deepEqual(processOne.seen, []);
  assert.equal(claim.calls, 1);
});

test("drainQueue stops at the MAX_JOBS cap", async () => {
  const claim = fakeClaim([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }]);
  const processOne = fakeProcess();
  const result = await drainQueue(
    { claim, process: processOne },
    { maxJobs: readMaxJobs({ MAX_JOBS: "2" }) },
  );
  assert.equal(result.processed, 2);
  assert.equal(result.reason, "max_jobs");
  assert.deepEqual(processOne.seen, ["a", "b"]);
  assert.equal(claim.calls, 2); // capped before claiming a third job
});

test("drainQueue breaks after 3 consecutive claim failures", async () => {
  const err = new Error("claim boom");
  const claim = fakeClaim([err, err, err, { id: "never" }]);
  const processOne = fakeProcess();
  const failures = [];
  const result = await drainQueue(
    { claim, process: processOne },
    { onClaimError: (e, n) => failures.push(n) },
  );
  assert.equal(result.processed, 0);
  assert.equal(result.reason, "claim_failures");
  assert.equal(claim.calls, DRAIN_MAX_CONSECUTIVE_CLAIM_FAILURES);
  assert.deepEqual(failures, [1, 2, 3]);
  assert.deepEqual(processOne.seen, []);
});

test("drainQueue resets the claim-failure counter on a successful claim", async () => {
  const err = new Error("claim boom");
  const claim = fakeClaim([err, err, { id: "a" }, err, err, { id: "b" }, null]);
  const processOne = fakeProcess();
  const result = await drainQueue({ claim, process: processOne });
  assert.equal(result.processed, 2);
  assert.equal(result.reason, "empty");
  assert.deepEqual(processOne.seen, ["a", "b"]);
});

test("readMaxJobs defaults to 25 and rejects bad values", () => {
  assert.equal(readMaxJobs({}), DRAIN_DEFAULT_MAX_JOBS);
  assert.equal(readMaxJobs({ MAX_JOBS: "  " }), DRAIN_DEFAULT_MAX_JOBS);
  assert.equal(readMaxJobs({ MAX_JOBS: "7" }), 7);
  assert.throws(() => readMaxJobs({ MAX_JOBS: "0" }), /MAX_JOBS/);
  assert.throws(() => readMaxJobs({ MAX_JOBS: "-1" }), /MAX_JOBS/);
  assert.throws(() => readMaxJobs({ MAX_JOBS: "2.5" }), /MAX_JOBS/);
  assert.throws(() => readMaxJobs({ MAX_JOBS: "abc" }), /MAX_JOBS/);
});

test("parseArgs: --drain flag, --once untouched, both together rejected", () => {
  assert.equal(parseArgs([]).drain, false);
  assert.equal(parseArgs([]).once, false);
  assert.deepEqual(
    { once: parseArgs(["--once"]).once, drain: parseArgs(["--once"]).drain },
    { once: true, drain: false },
  );
  assert.deepEqual(
    { once: parseArgs(["--drain"]).once, drain: parseArgs(["--drain"]).drain },
    { once: false, drain: true },
  );
  assert.throws(() => parseArgs(["--once", "--drain"]), /mutually exclusive/);
});

import { readHlsConfig as _readHlsConfig, runCommand as _runCommand } from "./process-pending.mjs";
import { parseBackfillArgs } from "./backfill-hls.mjs";

test("readHlsConfig: on by default, HLS_ENABLED=0 turns it off, budget is validated", () => {
  assert.deepEqual(_readHlsConfig({}), { enabled: true, maxMinutes: 120 });
  assert.equal(_readHlsConfig({ HLS_ENABLED: "0" }).enabled, false);
  assert.equal(_readHlsConfig({ HLS_MAX_MINUTES: "30" }).maxMinutes, 30);
  assert.throws(() => _readHlsConfig({ HLS_MAX_MINUTES: "99999" }), /HLS_MAX_MINUTES must be/);
});

test("runCommand timeoutMs kills a command that runs past its budget", async () => {
  await assert.rejects(
    () => _runCommand(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { timeoutMs: 300 }),
    /timed out after/,
  );
  const ok = await _runCommand(process.execPath, ["-e", "console.log('fine')"], { timeoutMs: 5000 });
  assert.match(ok.stdout, /fine/);
});

test("backfill args: exactly one of --missing / --videos, ids validated", () => {
  assert.deepEqual(parseBackfillArgs(["--missing"]), { missing: true, videos: [] });
  assert.deepEqual(parseBackfillArgs(["--videos", "a-1, b_2"]), { missing: false, videos: ["a-1", "b_2"] });
  assert.throws(() => parseBackfillArgs([]), /exactly one/);
  assert.throws(() => parseBackfillArgs(["--missing", "--videos", "a"]), /exactly one/);
  assert.throws(() => parseBackfillArgs(["--videos", "../x"]), /bad video id/);
  assert.throws(() => parseBackfillArgs(["--bogus"]), /unknown argument/);
});


test("isExtraJob: only kind='extra' jobs get the clear hover + no HLS (D105)", () => {
  assert.equal(isExtraJob({ kind: "extra" }), true);
  assert.equal(isExtraJob({ kind: "room" }), false);
  assert.equal(isExtraJob({}), false);
  assert.equal(isExtraJob(null), false);
});
