import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("D154 first-top-up compact rows (mockup A)", () => {
  it("TokenPacks bonus row is '30 → 60' + '+30 FREE', one line each", () => {
    const packs = read("../src/components/TokenPacks.vue");
    expect(packs).toContain('class="pack-title"');
    expect(packs).toContain("→");
    expect(packs).toContain("+{{ bonusTokens(p.tokens).toLocaleString(\"en-US\") }} FREE");
    expect(packs).not.toContain("First top-up: +");
    // non-eligible rows keep the plain '30 Token' title
    expect(packs).toContain('{{ p.tokens.toLocaleString("en-US") }} Token');
    // compact height + no wrap/overlap on the widest row
    expect(packs).toMatch(/\.pack \{[^}]*min-height: 56px; padding: 6px 14px;/s);
    expect(packs).toMatch(/\.pack-title \{ white-space: nowrap; \}/);
    expect(packs).toMatch(/\.save \{ flex: none;[^}]*white-space: nowrap; \}/);
    expect(packs).toMatch(/\.price \{ margin-left: auto; font-weight: 700; white-space: nowrap; \}/);
    expect(packs).not.toContain("min-height: 48px");
  });

  it("TopupSheet rows match the same compact treatment", () => {
    const sheet = read("../src/components/TopupSheet.vue");
    expect(sheet).toContain("+{{ bonusTokens(p.tokens) }} FREE");
    expect(sheet).not.toContain("First top-up: +");
    expect(sheet).toContain("{{ p.tokens }} Token");
    expect(sheet).toMatch(/\.row \{[^}]*min-height: 56px; padding: 6px 14px;/s);
    expect(sheet).toMatch(/\.pack-title \{ white-space: nowrap; \}/);
    expect(sheet).toMatch(/\.price \{ margin-left: auto; white-space: nowrap; \}/);
  });
});
