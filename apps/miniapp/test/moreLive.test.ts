import { describe, expect, it } from "vitest";
import { fallbackGradient, formatViewers, initialOf } from "../src/lib/moreLive";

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
