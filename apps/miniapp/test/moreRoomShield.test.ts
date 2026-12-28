import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// D139 (owner): the More room video must not be clickable at all (no tap
// may reach the widget and leave to the platform), and there is no
// external-open button. These are template/CSS invariants, so they are
// pinned against the component source.
const src = readFileSync(new URL("../src/components/MoreView.vue", import.meta.url), "utf8");

describe("More room click shield (D139)", () => {
  it("covers the player with a shield inside the stage", () => {
    expect(src).toContain('class="player-shield"');
    const stage = src.indexOf('class="player-stage"');
    const shield = src.indexOf('class="player-shield"');
    const stageEnd = src.indexOf('class="fs-exit"');
    expect(stage).toBeGreaterThan(-1);
    expect(shield).toBeGreaterThan(stage);
    // Shield sits inside the stage (rotates/fullscreens with it), while
    // our exit control stays outside, above it.
    expect(shield).toBeLessThan(stageEnd);
    expect(src).toMatch(/\.player-shield \{[^}]*position: absolute;[^}]*inset: 0;/s);
  });

  it("widget iframe itself receives no pointer events", () => {
    expect(src).toMatch(/\.player-frame \{[^}]*pointer-events: none;/s);
  });

  it("has no external-open button or handler left", () => {
    expect(src).not.toContain("Open on Stripchat");
    expect(src).not.toContain("openExternalRoom");
    expect(src).not.toContain("external-btn");
  });

  it("stuck/hint copy points back to the grid, not out of the app", () => {
    expect(src).toContain("Go back and try another model.");
    expect(src).not.toContain("open the room on");
    expect(src).toContain("Tap a model to watch live");
  });
});
