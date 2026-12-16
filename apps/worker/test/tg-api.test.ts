import { describe, expect, it } from "vitest";
import { createTgApi } from "../src/bot/tg-api";

function fakeFetch(calls: { url: string; body: Record<string, unknown> }[]): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;
}

describe("createTgApi.sendMessage", () => {
  it("leaves messages to both admins unprotected", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const api = createTgApi("123:abc", fakeFetch(calls));
    await api.sendMessage(5887478855, "a");
    await api.sendMessage(7699538187, "b");
    expect(calls.map((c) => c.body.protect_content)).toEqual([false, false]);
  });

  it("turns protect_content on for plain messages", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    await createTgApi("123:abc", fakeFetch(calls)).sendMessage(42, "hello");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toContain("/sendMessage");
    expect(calls[0]?.body.protect_content).toBe(true);
    expect(calls[0]?.body.reply_markup).toBeUndefined();
  });

  it("keeps protect_content on and the inline keyboard when buttons are sent", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    await createTgApi("123:abc", fakeFetch(calls)).sendMessage(42, "Private School.", {
      buttons: [[{ text: "Open", web_app: { url: "https://example.com/" } }]],
    });
    expect(calls[0]?.body.protect_content).toBe(true);
    expect(calls[0]?.body.reply_markup).toEqual({
      inline_keyboard: [[{ text: "Open", web_app: { url: "https://example.com/" } }]],
    });
  });
});
