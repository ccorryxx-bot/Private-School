import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { formatCountdown, morePassActive, moreSoundActive } from "../src/lib/moreToken";

const NOW = 1_800_000_000;
const none = { morePassUntil: 0, allAccessUntil: 0, sound: {} };

describe("more token entitlements (D141)", () => {
  it("pass active via watch pass or all-access, expiry is strict", () => {
    expect(morePassActive(none, NOW)).toBe(false);
    expect(morePassActive({ ...none, morePassUntil: NOW + 1 }, NOW)).toBe(true);
    expect(morePassActive({ ...none, allAccessUntil: NOW + 1 }, NOW)).toBe(true);
    expect(morePassActive({ ...none, morePassUntil: NOW }, NOW)).toBe(false);
  });

  it("sound: per-model unlock (case-insensitive) or pass; expiry mutes", () => {
    const e = { ...none, sound: { mika_chan: NOW + 60 } };
    expect(moreSoundActive(e, "Mika_Chan", NOW)).toBe(true);
    expect(moreSoundActive(e, "Other", NOW)).toBe(false);
    expect(moreSoundActive(e, "Mika_Chan", NOW + 61)).toBe(false);
    expect(moreSoundActive({ ...none, morePassUntil: NOW + 5 }, "Other", NOW)).toBe(true);
  });

  it("countdown formats mm:ss and h:mm:ss, clamps at zero", () => {
    expect(formatCountdown(NOW + 42 * 60 + 17, NOW)).toBe("42:17");
    expect(formatCountdown(NOW + 5 * 3600 + 42 * 60 + 17, NOW)).toBe("5:42:17");
    expect(formatCountdown(NOW - 10, NOW)).toBe("0:00");
  });

  it("MoreView wires pass sheet, sound chip, boost, shield; no external open", () => {
    const src = readFileSync(new URL("../src/components/MoreView.vue", import.meta.url), "utf8");
    expect(src).toContain("Watch Pass");
    expect(src).toContain("Fullscreen + Sound, all models");
    expect(src).toContain("Tonight (till 6 AM)");
    expect(src).toContain("Sound · {{ prices.sound }} tk");
    expect(src).toContain("Sound on");
    expect(src).toContain("BOOSTED");
    expect(src).toContain("Top supporter:");
    expect(src).toContain("Boost a model · {{ prices.boost }} tk");
    expect(src).toContain("player-shield");
    expect(src).not.toContain("Open on Stripchat");
    // Copy never implies the model is paid/tipped.
    expect(src.toLowerCase()).not.toContain("tip the model");
    expect(src.toLowerCase()).not.toContain("send to model");
  });
});
