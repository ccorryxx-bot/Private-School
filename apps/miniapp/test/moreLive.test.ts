import { describe, expect, it } from "vitest";
import { fallbackGradient, formatViewers, initialOf, morePlayerUrl } from "../src/lib/moreLive";

describe("formatViewers (D135 mockup counts)", () => {
  it("formats like the mockup: raw under 1k, one-decimal k above", () => {
    expect(formatViewers(0)).toBe("0");
    expect(formatViewers(940)).toBe("940");
    expect(formatViewers(1000)).toBe("1k");
    expect(formatViewers(6200)).toBe("6.2k");
    expect(formatViewers(12400)).toBe("12.4k");
    expect(formatViewers(Number.NaN)).toBe("0");
    expect(formatViewers(-5)).toBe("0");
  });
});

describe("morePlayerUrl (D136 in-app room)", () => {
  it("builds the official Player widget URL, strict to the tapped model", () => {
    expect(morePlayerUrl("Mika_Chan")).toBe(
      "https://creative.whitetrafsa.com/widgets/Player?modelName=Mika_Chan&strict=1&playerId=more-room",
    );
    expect(morePlayerUrl("a-b_c9")).toContain("modelName=a-b_c9");
  });

  it("rejects usernames outside the Worker-validated charset", () => {
    for (const bad of ["", "a b", "a/b", "a?x=1", "a&strict=0", "../etc", "a.b", "é", "x".repeat(65)]) {
      expect(morePlayerUrl(bad)).toBeNull();
    }
  });
});

describe("fallback card", () => {
  it("gradient is deterministic per username", () => {
    expect(fallbackGradient("Mika_Chan")).toBe(fallbackGradient("Mika_Chan"));
    expect(fallbackGradient("Mika_Chan")).not.toBe(fallbackGradient("SofiaLive"));
    expect(fallbackGradient("Mika_Chan")).toContain("linear-gradient");
  });

  it("initial is the first letter, uppercased", () => {
    expect(initialOf("mika")).toBe("M");
    expect(initialOf("")).toBe("?");
  });
});
