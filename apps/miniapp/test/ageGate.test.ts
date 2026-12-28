import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");

describe("D152 age-gate disclaimer (C Compact)", () => {
  const gate = read("../src/components/AgeGate.vue");

  it("compact disclaimer sits under the adults-only line", () => {
    expect(gate).toContain("DISCLAIMER");
    expect(flat(gate)).toContain(
      "Videos are curated from third-party webcam platforms. Recording or redistribution is strictly prohibited.",
    );
    expect(gate.indexOf("အရွယ်ရောက်သူများအတွက်သာ")).toBeLessThan(gate.indexOf("DISCLAIMER"));
    expect(gate.indexOf("DISCLAIMER")).toBeLessThan(gate.indexOf('class="hold"'));
  });

  it("expand toggle reveals the exact full text and collapses back", () => {
    expect(flat(gate)).toContain(
      "All videos featured in this application are curated from third-party webcam platforms. " +
        "Unauthorized recording, downloading, copying, or redistribution of content is strictly " +
        "prohibited. Users assume full responsibility for any unauthorized use or distribution.",
    );
    expect(gate).toContain("Read full disclaimer");
    expect(gate).toContain("Show less");
    expect(gate).toContain("disclaimerOpen = !disclaimerOpen");
    expect(gate).toContain(':aria-expanded="disclaimerOpen"');
  });

  it("accept note under the buttons; hold flow and card scroll intact", () => {
    expect(gate).toContain("By entering you accept the disclaimer");
    expect(gate.indexOf("မပြည့်သေးဘူး")).toBeLessThan(
      gate.indexOf("By entering you accept the disclaimer"),
    );
    expect(gate).toContain("HOLD_MS = 800");
    expect(gate).toMatch(/\.card \{[^}]*max-height: calc\(100dvh - 32px\);[^}]*overflow-y: auto;/s);
  });
});
