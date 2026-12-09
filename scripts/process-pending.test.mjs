import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  parseDurationSec,
  previewBytesFromPackets,
  remotePath,
  runCommand,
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
