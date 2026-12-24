import { describe, expect, it } from "vitest";
import { nextWatching } from "../src/lib/watching";

/** Deterministic rng so the walk's character is testable. */
function mulberry(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("nextWatching", () => {
  it("never jumps by more than two", () => {
    const rnd = mulberry(7);
    let current = 25;
    for (let i = 0; i < 5000; i++) {
      const next = nextWatching(current, 25, rnd);
      expect(Math.abs(next - current)).toBeLessThanOrEqual(2);
      current = next;
    }
  });

  it("mostly stays put or moves by one, and sometimes goes down", () => {
    const rnd = mulberry(11);
    let current = 25;
    let stayed = 0;
    let down = 0;
    let big = 0;
    const ticks = 4000;
    for (let i = 0; i < ticks; i++) {
      const next = nextWatching(current, 25, rnd);
      if (next === current) stayed++;
      if (next < current) down++;
      if (Math.abs(next - current) === 2) big++;
      current = next;
    }
    expect(stayed / ticks).toBeGreaterThan(0.35);
    expect(down / ticks).toBeGreaterThan(0.1);
    expect(big / ticks).toBeLessThan(0.12);
  });

  it("settles around the anchor instead of climbing to a cap", () => {
    const rnd = mulberry(23);
    let current = 25;
    let sum = 0;
    const ticks = 6000;
    for (let i = 0; i < ticks; i++) {
      current = nextWatching(current, 25, rnd);
      sum += current;
      expect(current).toBeGreaterThanOrEqual(11);
      expect(current).toBeLessThanOrEqual(41);
    }
    // Mean stays near the anchor (a marching count would end pinned at the cap).
    expect(Math.abs(sum / ticks - 25)).toBeLessThan(4);
    expect(current).toBeLessThan(41);
  });
});
