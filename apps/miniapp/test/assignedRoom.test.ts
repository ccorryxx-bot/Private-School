import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { PACKS } from "../src/lib/tokens";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("D158 one-room hero + conversion fixes", () => {
  it("hero: LIVE, countdown, chips, Watch For tk, skip, silhouettes; no MMK, no seek", () => {
    const hero = read("../src/components/AssignedRoom.vue");
    expect(hero).toContain("LIVE");
    expect(hero).toContain("Doors close {{ countdown }}");
    expect(hero).toContain("Full show {{ durationText }}");
    expect(hero).toContain("24h rewatch");
    expect(hero).toContain("Watch For {{ priceTokens(video.price) }} tk");
    expect(hero).toContain("Skip tonight");
    expect(hero).toContain("TOMORROW");
    expect(hero).toContain('track("watch_for_click"');
    // Owner invariants: no MMK amount on the wall, no skip/seek bar (template only).
    const template = hero.slice(hero.indexOf("<template>"));
    expect(template).not.toContain("MMK");
    expect(template).not.toMatch(/type="range"|seek/i);
    // Silhouettes are decorative, never tappable into a room.
    expect(hero).toContain('aria-hidden="true"');
    expect(hero).not.toMatch(/silhouette[^>]*@click/);
  });

  it("App: hero replaces Rooms tab only with an assignment; list is fallback", () => {
    const app = read("../src/App.vue");
    expect(app).toContain("screen === 'profiles' && assignedProfile");
    expect(app).toContain("<ProfilesHome");
    expect(app).toContain("skipAssignedRoom()");
    expect(app).toContain('track("watch_for_click"');
  });

  it("entry pack 20 tk / 6,000 MMK first; x2 = one 40 tk show", () => {
    expect(PACKS[0]).toEqual({ tokens: 20, mmk: 6_000, save: 0 });
    expect(PACKS[0].tokens * 2).toBe(40);
    expect(PACKS[1]).toEqual({ tokens: 30, mmk: 9_000, save: 0 });
  });

  it("top-up: token line, Wave before USDT, instrumentation", () => {
    const topup = read("../src/components/TopupView.vue");
    expect(topup).toContain("1 token = 300 MMK");
    expect(topup.indexOf("hero-wave")).toBeLessThan(topup.indexOf("hero-usdt"));
    expect(topup).toContain('props.manualPay ? "wave"');
    expect(topup).toContain('track("topup_view")');
    expect(topup).toContain('track("pack_select"');
    const packs = read("../src/components/TokenPacks.vue");
    expect(packs).toContain('track("pack_select"');
  });
});
