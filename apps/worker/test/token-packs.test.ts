import { describe, expect, it } from "vitest";
import { creditFor } from "../src/lib/wallet";

describe("token pack credit", () => {
  it("adds the bonus for manual and Stars amounts", () => {
    expect(creditFor(54_000)).toBe(60_000);
    expect(creditFor(25_520)).toBe(27_020);
    expect(creditFor(240_000)).toBe(300_000);
  });
  it("credits other amounts as paid", () => {
    for (const n of [9_000, 25_499, 25_580, 53_999, 100_000]) expect(creditFor(n)).toBe(n);
  });
});
