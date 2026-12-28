import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("D151 tip popup token icon", () => {
  it("every preset chip shows the token SVG before the amount", () => {
    const sheet = read("../src/components/TipSheet.vue");
    expect(sheet).toContain('import TokenCoin from "./TokenCoin.vue"');
    // chip: [token SVG] amount, inline-flex so icon + number stay on one line
    expect(sheet).toContain('><TokenCoin :size="19" />{{ n }}</button>');
    expect(sheet).toMatch(/\.tip-chip \{[^}]*display: inline-flex; align-items: center; gap: 7px;/s);
    // selected state keeps the pink readable treatment
    expect(sheet).toContain(".tip-chip.on");
    // custom amount field carries the token icon too, tk suffix kept
    expect(sheet).toMatch(/Custom:\s*<TokenCoin :size="19" \/>\s*<input/);
    expect(sheet).toContain("tk\n        </label>");
  });

  it("TokenCoin is the shared SVG (same asset as the balance pill)", () => {
    const coin = read("../src/components/TokenCoin.vue");
    expect(coin).toContain("<svg");
    expect(coin).toContain('viewBox="0 0 96 96"');
  });
});
