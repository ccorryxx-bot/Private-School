import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseDurationSec,
  previewBytesFromPackets,
  remotePath,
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

test("remotePath joins remote and key", () => {
  assert.equal(remotePath("cf:private-school-media", "full/x.mp4"), "cf:private-school-media/full/x.mp4");
  assert.equal(remotePath("cf:private-school-media/", "/full/x.mp4"), "cf:private-school-media/full/x.mp4");
});
