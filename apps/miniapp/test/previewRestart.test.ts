import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("D160 preview always restarts from the beginning", () => {
  const player = read("../src/components/PlayerView.vue");

  it("locked viewer resume is 0; entitled keeps saved position", () => {
    expect(player).toContain(
      "let resume = entitled.value ? info.resumePositionSec : 0;",
    );
  });

  it("plays-once gate landing is gone (no previewUsed flag, no blur-at-gate entry)", () => {
    expect(player).not.toContain("previewUsed");
    expect(player).not.toContain("ps:previewUsed");
    expect(player).not.toContain("Math.max(info.resumePositionSec, gate)");
  });

  it("gate still ends the preview into the wall within the same visit", () => {
    expect(player).toContain("function endPreview()");
    expect(player).toContain('emit("need-payment")');
  });
});
