import { describe, expect, it } from "vitest";
import {
  BROADCAST_PLAN,
  ENTRY_STAGE_SEC,
  PREVIEW_STAGE_LEAD_SEC,
  broadcastLines,
  goalPct,
  pickBroadcastLine,
  selectBroadcastStage,
  type BroadcastStage,
} from "../src/socialSeed";

describe("goalPct", () => {
  it("is 0 at preview start and 100 exactly when the preview ends", () => {
    expect(goalPct(120, 120)).toBe(0);
    expect(goalPct(0, 120)).toBe(100);
    expect(goalPct(60, 120)).toBe(50);
  });

  it("clamps out-of-range values and treats a missing preview as complete", () => {
    expect(goalPct(-5, 120)).toBe(100);
    expect(goalPct(999, 120)).toBe(0);
    expect(goalPct(0, 0)).toBe(100);
  });
});

describe("selectBroadcastStage", () => {
  const base = {
    remainingPreview: 100,
    previewSec: 120,
    entitled: false,
    previewStarted: true,
    enterSeconds: ENTRY_STAGE_SEC,
    locked: false,
  };

  it("welcomes a new room entry first", () => {
    expect(selectBroadcastStage({ ...base, enterSeconds: 0 })).toBe(1);
    expect(selectBroadcastStage({ ...base, enterSeconds: ENTRY_STAGE_SEC - 1 })).toBe(1);
  });

  it("moves to pre-show anticipation after entry", () => {
    expect(selectBroadcastStage({ ...base, remainingPreview: 100 })).toBe(2);
  });

  it("uses the curiosity-gap stage in the last seconds of the preview", () => {
    expect(selectBroadcastStage({ ...base, remainingPreview: PREVIEW_STAGE_LEAD_SEC })).toBe(3);
    expect(selectBroadcastStage({ ...base, remainingPreview: 1 })).toBe(3);
    expect(selectBroadcastStage({ ...base, remainingPreview: PREVIEW_STAGE_LEAD_SEC + 1 })).toBe(2);
  });

  it("nudges to unlock when the wall is open, pending, blurred or the preview ended", () => {
    expect(selectBroadcastStage({ ...base, locked: true })).toBe(4);
    expect(selectBroadcastStage({ ...base, remainingPreview: 0 })).toBe(4);
    expect(selectBroadcastStage({ ...base, remainingPreview: 0, locked: true })).toBe(4);
  });

  it("never shows the locked nudge to an entitled viewer", () => {
    expect(
      selectBroadcastStage({ ...base, entitled: true, locked: true, remainingPreview: 0 }),
    ).toBe(2);
  });
});

describe("broadcast plan", () => {
  const stages: BroadcastStage[] = [1, 2, 3, 4];

  it("has all four stages populated with no Fan club lines", () => {
    for (const stage of stages) {
      const lines = broadcastLines(stage);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        expect(line.toLowerCase()).not.toContain("fan club");
      }
    }
    expect(BROADCAST_PLAN[1].lines[0]).toBe("Welcome in 😘 Stay a minute — it gets better.");
    expect(BROADCAST_PLAN[4].lines[2]).toBe("You won't get this moment twice.");
  });

  it("keeps every line unique across the plan", () => {
    const all = stages.flatMap((s) => [...broadcastLines(s)]);
    expect(new Set(all).size).toBe(all.length);
  });

  it("picks a line from the requested stage with a supplied rng", () => {
    expect(pickBroadcastLine(1, () => 0)).toBe(BROADCAST_PLAN[1].lines[0]);
    expect(pickBroadcastLine(3, () => 0.999)).toBe(
      BROADCAST_PLAN[3].lines[BROADCAST_PLAN[3].lines.length - 1],
    );
  });
});
