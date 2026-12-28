import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// D147 private/ticket room handling: 30s grid freshness, 15s in-room
// status poll with gone overlay + Next live model, tap revalidate.
// Template/wiring invariants pinned against the component + api source,
// like moreChat.test.ts.
const src = readFileSync(new URL("../src/components/MoreView.vue", import.meta.url), "utf8");
const api = readFileSync(new URL("../src/api.ts", import.meta.url), "utf8");

describe("More private/ticket handling (D147)", () => {
  it("grid refreshes every 30s, paused while a room is open or hidden", () => {
    expect(src).toContain("const REFRESH_MS = 30_000");
    expect(src).toContain("if (!selected.value && document.visibilityState");
    expect(src).toContain("updates every 30 seconds");
  });

  it("room polls status every 15s; explicit non-public overlays at once", () => {
    expect(src).toContain("const STATUS_POLL_MS = 15_000");
    expect(src).toContain("fetchMoreStatus(model)");
    expect(src).toContain("startStatusPoll();");
    expect(src.match(/stopStatusPoll\(\);/g)?.length).toBeGreaterThanOrEqual(2);
    // unknown needs 2 consecutive readings (feed flicker guard)
    expect(src).toContain("unknownStreak >= 2");
    // failed poll keeps watching: only auth expiry is acted on
    expect(src).toContain("keep watching, retry on the next poll");
  });

  it("gone overlay copy variants + Next live model + Back to grid", () => {
    expect(src).toContain('class="gone-overlay"');
    expect(src).toContain('"She went private"');
    expect(src).toContain('"She started a ticket show"');
    expect(src).toContain('"She started a group show"');
    expect(src).toContain('"She went offline"');
    expect(src).toContain("Next live model");
    expect(src).toContain("Back to grid");
    expect(src).toContain("openNextLive");
    // overlay stops sound and leaves fullscreen
    expect(src).toContain('postPlayer("mute")');
    expect(src).toContain("exitMoreFullscreen();");
  });

  it("grid tap revalidates; non-public refreshes grid, failure opens anyway", () => {
    expect(src).toContain('@click="tapModel(model)"');
    expect(src).toContain("is no longer in a public room — grid refreshed.");
    expect(src).toContain("open anyway, the strict widget shows its own message");
    expect(src).toContain('class="grid-note"');
  });

  it("api hits the authenticated status endpoint", () => {
    expect(api).toContain("/api/more/status?model=");
    expect(api).toContain("export function fetchMoreStatus");
  });
});
