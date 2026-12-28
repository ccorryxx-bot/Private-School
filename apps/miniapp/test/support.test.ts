import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { SUPPORT_CHIPS, TERMS_SECTIONS, capSupportHistory, type SupportTurn } from "../src/lib/support";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("support FAB + terms (D143)", () => {
  it("history caps at last 6 turns; chips + terms cover the launch facts", () => {
    const turns: SupportTurn[] = Array.from({ length: 9 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: `t${i}`,
    }));
    expect(capSupportHistory(turns)).toHaveLength(6);
    expect(capSupportHistory(turns)[0]?.content).toBe("t3");
    expect(SUPPORT_CHIPS).toContain("My top-up is pending");
    const terms = TERMS_SECTIONS.map((s) => `${s.title} ${s.body}`).join(" ");
    expect(terms).toContain("18+");
    expect(terms).toContain("10 minutes");
    expect(terms).toContain("/paysupport");
    expect(terms).toContain("does not pay the model");
  });

  it("FAB mounts only in Lounge; sheet has terms toggle + send flow", () => {
    const lounge = read("../src/components/LoungeView.vue");
    expect(lounge).toContain("<SupportFab />");
    for (const other of ["../src/components/MoreView.vue", "../src/components/PlayerView.vue", "../src/App.vue"]) {
      expect(read(other)).not.toContain("SupportFab");
    }
    const fab = read("../src/components/SupportFab.vue");
    expect(fab).toContain('aria-label="Support"');
    expect(fab).toContain("support-fab-label");
    expect(fab).toContain("showTerms");
    expect(fab).toContain("Terms &amp; Refunds");
    expect(fab).toContain("sendSupportChat(message, history)");
    expect(fab).toContain("SUPPORT_CHIPS");
    // Sheet closes via backdrop self-click and close button.
    expect(fab).toContain("@click.self=\"open = false\"");
    expect(read("../src/api.ts")).toContain('"/api/support/chat"');
  });
});
