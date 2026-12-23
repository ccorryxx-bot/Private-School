import { describe, expect, it } from "vitest";
import { endAt, shownLength, startAt, trimFor } from "../src/lib/trim";

const old = trimFor("let-s-dance-b1c80476");
const fresh = trimFor("some-new-upload");

describe("intro/outro trim", () => {
  it("never touches new uploads", () => {
    expect(fresh).toEqual({ head: 0, tail: 0 });
    expect(startAt(fresh, 0, 600)).toBe(0);
    expect(startAt(fresh, 599, 600)).toBe(599);
    expect(endAt(fresh, 600)).toBe(Infinity);
  });
  it("trims 7s and 5s from listed videos", () => {
    expect(shownLength(old, 600)).toBe(588);
    expect(startAt(old, 0, 600)).toBe(7);
    expect(startAt(old, 120, 600)).toBe(120);
    expect(startAt(old, 595, 600)).toBe(7);
    expect(endAt(old, 600)).toBe(594.75);
  });
});
