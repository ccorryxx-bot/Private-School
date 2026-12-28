import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { moreRequestId } from "../src/lib/moreToken";

describe("more boost + free fullscreen/sound (D142)", () => {
  it("request ids are claim-safe charset and unique-ish", () => {
    const a = moreRequestId();
    const b = moreRequestId();
    expect(a).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(a).not.toBe(b);
  });

  it("MoreView: free sound toggle + direct fullscreen, boost kept, no token gates", () => {
    const src = readFileSync(new URL("../src/components/MoreView.vue", import.meta.url), "utf8");
    // Free sound toggle (no price, no sheet).
    expect(src).toContain("toggleSound");
    expect(src).toContain('soundOn ? "Sound on" : "Sound off"');
    expect(src).not.toContain("prices.sound");
    // No pass/sound purchase UI or copy anywhere.
    expect(src).not.toContain("Watch Pass");
    expect(src).not.toContain("Sound Unlock");
    expect(src).not.toContain("buyMorePass");
    expect(src).not.toContain("buyMoreSound");
    expect(src).not.toContain("passActive");
    // Boost feature fully kept.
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
