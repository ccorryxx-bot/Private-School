import { describe, expect, it } from "vitest";
import { ATTRACTION_LINES, attractionLine } from "../src/socialSeed";

describe("attractionLine (D100)", () => {
  it("gives every profile a different long line, stable across input order", () => {
    const ids = Array.from({ length: 20 }, (_, i) => `profile-${i}`);
    const lines = ids.map((id) => attractionLine({ id, name: id }, ids));
    expect(new Set(lines).size).toBe(ids.length);
    for (const line of lines) expect(line.length).toBeGreaterThan(140);
    const shuffled = [...ids].reverse();
    for (const id of ids) {
      expect(attractionLine({ id, name: id }, shuffled)).toBe(
        attractionLine({ id, name: id }, ids),
      );
    }
  });

  it("admin bio wins over the pool and {name} is filled in", () => {
    expect(attractionLine({ id: "x", name: "Andy", bio: "  Custom bio.  " }, ["x"])).toBe(
      "Custom bio.",
    );
    for (const line of ATTRACTION_LINES) {
      expect(line.replaceAll("{name}", "Andy")).not.toContain("{name}");
    }
    const named = attractionLine({ id: "andy", name: "Andy" }, ["andy"]);
    expect(named).not.toContain("{name}");
  });
});
