import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { CRYPTO_PACKS, usdtForTokens } from "../src/lib/tokens";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("D149 crypto top-up (B Crypto Hero)", () => {
  it("packages price at 15 tk per USDT", () => {
    expect(CRYPTO_PACKS.map((p) => [p.tokens, p.usdt])).toEqual([
      [30, 2], [75, 5], [150, 10], [300, 20], [750, 50],
    ]);
    for (const p of CRYPTO_PACKS) expect(usdtForTokens(p.tokens, 4500)).toBe(String(p.usdt));
  });

  it("TopupView: USDT/Wave hero, BTC/Stars small (D150 swap), BEP20 warning, quote flow, no KBZ", () => {
    const view = read("../src/components/TopupView.vue");
    expect(view).toContain("hero-usdt");
    expect(view).toContain("hero-wave");
    expect(view).not.toContain("hero-btc");
    expect(view.indexOf("hero-wave")).toBeLessThan(view.indexOf("small-row"));
    expect(view).toContain("Bitcoin");
    expect(view).toContain("5-digit Wave txn id");
    expect(view).toContain("slice(0, 5)");
    expect(view).toContain("USDT · BEP20");
    expect(view).toContain("BEP20 network only — wrong network = lost funds");
    expect(view).toContain("Wave Money");
    expect(view).toContain("fetchBtcQuote");
    expect(view).toContain("quoteClock");
    expect(view).not.toMatch(/kbz|kpay/i);
  });

  it("sheets + trust badges dropped KBZ for USDT", () => {
    for (const f of ["TopupSheet.vue", "TipSheet.vue", "TrustBadges.vue"]) {
      const src = read(`../src/components/${f}`);
      expect(src, f).not.toMatch(/kbz|kpay/i);
      expect(src, f).toContain("usdt");
      if (f !== "TrustBadges.vue") expect(src, f).toContain("/^\\d{5}$/"); // D150 Wave txn id
    }
  });
});
