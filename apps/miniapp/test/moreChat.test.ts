import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// D146 own-UI Live Chat (owner mockup A): our users comment under the More
// room; no Stripchat chat, no tip box. Template/wiring invariants pinned
// against the component + api source, like moreRoomShield.test.ts.
const src = readFileSync(new URL("../src/components/MoreView.vue", import.meta.url), "utf8");
const api = readFileSync(new URL("../src/api.ts", import.meta.url), "utf8");

describe("More room Live Chat (D146)", () => {
  it("renders Live Chat under Sound/Boost with empty state and composer", () => {
    expect(src).toContain('class="chat"');
    expect(src).toContain("Live Chat");
    expect(src).toContain("No comments yet — say hi");
    expect(src).toContain('placeholder="Write a comment…"');
    expect(src).toContain('class="chat-composer"');
    // Chat sits below the room actions, above the foot line.
    expect(src.indexOf('class="room-actions"')).toBeLessThan(src.indexOf('class="chat"'));
    expect(src.indexOf('class="chat"')).toBeLessThan(src.indexOf("Back returns to the live grid."));
  });

  it("shows avatar initial, name (You for own), time and real count only", () => {
    expect(src).toContain('class="chat-avatar"');
    expect(src).toContain('comment.mine ? "You" : comment.username');
    expect(src).toContain("chatTime(comment.createdAt)");
    expect(src).toContain("{{ chatTotal }} comments");
    expect(src).not.toContain("online</span>");
  });

  it("polls every 10s, paused in fullscreen/hidden, stops on close/unmount", () => {
    expect(src).toContain("const CHAT_POLL_MS = 10_000");
    expect(src).toContain("if (isFullscreen.value || document.visibilityState");
    expect(src).toContain("startChat();");
    expect(src.match(/stopChat\(\);/g)?.length).toBeGreaterThanOrEqual(2);
    // Fullscreen hides the chat section entirely.
    expect(src).toContain('<section v-if="!isFullscreen" class="chat"');
  });

  it("optimistic append, server confirm replaces, failure restores draft", () => {
    expect(src).toContain("id: --chatTempId");
    expect(src).toContain("c.id === temp.id ? comment : c");
    expect(src).toContain("chatDraft.value = text;");
    expect(src).toContain("links_not_allowed");
    expect(src).toContain("rate_limited");
  });

  it("composer lifts above the keyboard via visualViewport inset", () => {
    expect(src).toContain("syncChatKeyboard");
    expect(src).toContain("chatKbInset");
    expect(src).toMatch(/\.chat-composer\{position:sticky/);
  });

  it("api hits the authenticated comments endpoints", () => {
    expect(api).toContain("/api/more/comments?model=");
    expect(api).toContain('apiJson("/api/more/comments"');
  });
});
