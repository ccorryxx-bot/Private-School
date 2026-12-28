import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  SUPPORT_CHIP_REPLIES,
  SUPPORT_CHIPS,
  TERMS_SECTIONS,
  capSupportHistory,
  supportSheetViewport,
  type SupportTurn,
} from "../src/lib/support";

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
    // D145: history is stored for admin review — Terms must disclose it.
    expect(terms).toContain("may be reviewed by an admin");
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
    expect(fab).toContain("@click.self=\"closeSheet\"");
    expect(read("../src/api.ts")).toContain('"/api/support/chat"');
  });

  it("D153: chips are canned auto-replies, never sent to the AI", () => {
    // Every chip has a deterministic reply with the Terms facts.
    for (const chip of SUPPORT_CHIPS) {
      expect(SUPPORT_CHIP_REPLIES[chip].length).toBeGreaterThan(40);
    }
    expect(SUPPORT_CHIP_REPLIES["My top-up is pending"]).toContain("within 10 minutes");
    expect(SUPPORT_CHIP_REPLIES["My top-up is pending"]).toContain("/paysupport");
    expect(SUPPORT_CHIP_REPLIES["How do I unlock a show?"]).toContain("Watch For");
    expect(SUPPORT_CHIP_REPLIES["How do I unlock a show?"]).toContain("My Shows");
    expect(SUPPORT_CHIP_REPLIES["Refund policy"]).toContain("final once a show plays");
    expect(SUPPORT_CHIP_REPLIES["Refund policy"]).toContain("/paysupport");
    const all = Object.values(SUPPORT_CHIP_REPLIES).join(" ");
    expect(all).not.toContain("KBZ");

    const fab = read("../src/components/SupportFab.vue");
    // Chip tap goes to sendChip (canned), typed input still goes to send/AI.
    expect(fab).toContain('@click="sendChip(chip)"');
    expect(fab).not.toContain('@click="send(chip)"');
    expect(fab).toContain("SUPPORT_CHIP_REPLIES[chip]");
    expect(fab).toContain('@submit.prevent="send(draft)"');
    expect(fab).toContain("sendSupportChat(message, history)");
    // sendChip body itself must not call the AI endpoint.
    const chipFn = fab.slice(fab.indexOf("function sendChip"), fab.indexOf("async function send("));
    expect(chipFn).not.toContain("sendSupportChat");
    expect(chipFn).toContain("recordSupportChip(chip)");
    expect(read("../src/api.ts")).toContain('"/api/support/chip"');
  });

  it("D144: full-height keyboard-safe sheet + background scroll lock", () => {
    // Visual viewport shrinks under the keyboard; sheet follows it.
    expect(supportSheetViewport({ height: 420, offsetTop: 0 }, 800)).toEqual({
      height: 420,
      offsetTop: 0,
    });
    expect(supportSheetViewport({ height: 420, offsetTop: 24 }, 800).offsetTop).toBe(24);
    expect(supportSheetViewport(null, 800)).toEqual({ height: 800, offsetTop: 0 });
    expect(supportSheetViewport({ height: 0, offsetTop: -5 }, 800)).toEqual({
      height: 800,
      offsetTop: 0,
    });

    const fab = read("../src/components/SupportFab.vue");
    // Full-height top-anchored sheet, input pinned by flex column.
    expect(fab).toContain("height: 100dvh");
    expect(fab).toContain("visualViewport");
    expect(fab).toContain(":style=\"sheetStyle\"");
    expect(fab).toContain("env(safe-area-inset-top");
    expect(fab).toContain(".support-list {\n  flex: 1;");
    expect(fab).toContain(".support-form {\n  flex: none;");
    // Background scroll locks while open, restores on close/unmount.
    expect(fab).toContain('classList.toggle("support-scroll-lock", lock)');
    expect(fab).toContain(":global(html.support-scroll-lock)");
    expect(fab).toContain("onBeforeUnmount");
    expect(fab).toContain("@touchmove.prevent");
    expect(fab).toContain("@touchmove.stop");
    // FAB hides while sheet open; X exits.
    expect(fab).toContain('<div v-if="!open" class="support-fab-wrap">');
    expect(fab).toContain('aria-label="Close support" @click="closeSheet"');
    // D145 Blob Buddy (owner picked B): full-body animated character, no ? FAB.
    expect(fab).not.toContain("support-fab-q");
    for (const cls of [
      "blob-head",
      "blob-face",
      "blob-ear",
      "blob-mic",
      "blob-body",
      "blob-belly",
      "blob-arm l",
      "blob-foot",
      "blob-spark",
      "blob-shadow",
      "@keyframes blob-look",
      "@keyframes blob-wave",
      "@keyframes blob-blink",
    ]) {
      expect(fab).toContain(cls);
    }
    // Pointer events only on the button; reduced motion respected.
    expect(fab).toContain("pointer-events: none;");
    expect(fab).toContain("pointer-events: auto;");
    expect(fab).toContain("prefers-reduced-motion");
  });
});
