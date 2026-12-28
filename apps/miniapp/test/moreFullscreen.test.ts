import { describe, expect, it, vi } from "vitest";
import { attemptMoreFullscreen, type MoreFullscreenDeps } from "../src/lib/moreFullscreen";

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
