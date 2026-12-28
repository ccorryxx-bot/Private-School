import { describe, expect, it, vi } from "vitest";
import {
  MORE_FS_STAGE_SCALE,
  attemptMoreFullscreen,
  shouldRotateMoreStage,
  type MoreFullscreenDeps,
} from "../src/lib/moreFullscreen";

function deps(over: Partial<MoreFullscreenDeps> = {}): MoreFullscreenDeps {
  return {
    enterTelegram: vi.fn(() => false),
    enterElement: vi.fn(async () => false),
    enterWidget: vi.fn(() => false),
    lockLandscape: vi.fn(),
    ...over,
  };
}

describe("attemptMoreFullscreen (D137 layer order)", () => {
  it("element fullscreen wins and skips the widget message", async () => {
    const d = deps({
      enterTelegram: vi.fn(() => true),
      enterElement: vi.fn(async () => true),
    });
    const res = await attemptMoreFullscreen(d);
    expect(res).toEqual({ layer: "element", telegramEntered: true });
    expect(d.enterWidget).not.toHaveBeenCalled();
    expect(d.lockLandscape).toHaveBeenCalledOnce();
  });

  it("falls back to the widget action when the element API rejects", async () => {
    const d = deps({
      enterElement: vi.fn(async () => {
        throw new Error("denied");
      }),
      enterWidget: vi.fn(() => true),
    });
    const res = await attemptMoreFullscreen(d);
    expect(res.layer).toBe("widget");
    expect(d.lockLandscape).toHaveBeenCalledOnce();
  });

  it("telegram-only still counts as a layer, with exit ownership", async () => {
    const d = deps({ enterTelegram: vi.fn(() => true) });
    const res = await attemptMoreFullscreen(d);
    expect(res).toEqual({ layer: "telegram", telegramEntered: true });
  });

  it("all layers failing reports none and never locks orientation", async () => {
    const d = deps({
      enterTelegram: vi.fn(() => {
        throw new Error("unsupported");
      }),
      enterWidget: vi.fn(() => {
        throw new Error("no frame");
      }),
    });
    const res = await attemptMoreFullscreen(d);
    expect(res).toEqual({ layer: "none", telegramEntered: false });
    expect(d.lockLandscape).not.toHaveBeenCalled();
  });

  it("a throwing orientation lock does not undo fullscreen", async () => {
    const d = deps({
      enterElement: vi.fn(async () => true),
      lockLandscape: vi.fn(() => {
        throw new Error("no lock");
      }),
    });
    await expect(attemptMoreFullscreen(d)).resolves.toMatchObject({ layer: "element" });
  });
});

describe("shouldRotateMoreStage (D138 portrait fullscreen rotation)", () => {
  it("rotates in portrait fullscreen so the 16:9 video fills the screen", () => {
    expect(shouldRotateMoreStage(true, 390, 844)).toBe(true);
  });

  it("does not rotate in landscape fullscreen (lock worked / phone turned)", () => {
    expect(shouldRotateMoreStage(true, 844, 390)).toBe(false);
  });

  it("never rotates outside fullscreen, whatever the viewport", () => {
    expect(shouldRotateMoreStage(false, 390, 844)).toBe(false);
    expect(shouldRotateMoreStage(false, 844, 390)).toBe(false);
  });

  it("square viewport does not rotate", () => {
    expect(shouldRotateMoreStage(true, 600, 600)).toBe(false);
  });
});

describe("MORE_FS_STAGE_SCALE (D140 fullscreen stage shrink)", () => {
  it("is 94% — small black margin, no edge cropping, video stays large", () => {
    expect(MORE_FS_STAGE_SCALE).toBe(0.94);
    expect(MORE_FS_STAGE_SCALE).toBeLessThan(1);
    expect(MORE_FS_STAGE_SCALE).toBeGreaterThan(0.9);
  });
});
