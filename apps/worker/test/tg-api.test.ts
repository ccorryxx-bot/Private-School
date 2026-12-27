import { describe, expect, it } from "vitest";
import { createTgApi } from "../src/bot/tg-api";

function fakeFetch(calls: { url: string; body: Record<string, unknown> }[]): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  }) as typeof fetch;
}

describe("createTgApi.sendRichMessage (D131)", () => {
  it("posts rich_message html with protect_content, admins exempt", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const api = createTgApi("123:abc", fakeFetch(calls));
    await api.sendRichMessage(42, "<h2>Hi</h2>");
    await api.sendRichMessage(5887478855, "<h2>Hi</h2>");
    expect(calls[0]?.url).toContain("/sendRichMessage");
    expect(calls[0]?.body).toEqual({
      chat_id: 42,
      rich_message: { html: "<h2>Hi</h2>" },
      protect_content: true,
    });
    expect(calls[1]?.body.protect_content).toBe(false);
  });
});

describe("createTgApi message_id + deleteMessage (D132)", () => {
  it("send* return result.message_id; deleteMessage posts chat_id + message_id", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetchWithId = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }), { status: 200 });
    }) as typeof fetch;
    const api = createTgApi("123:abc", fetchWithId);
    expect(await api.sendRichMessage(42, "<h2>Hi</h2>")).toBe(777);
    expect(await api.sendPhoto(42, "https://api.example.test/poster/v1", "cap")).toBe(777);
    expect(await api.sendMessage(42, "hi")).toBe(777);
    await api.deleteMessage(42, 777);
    expect(calls[3]?.url).toContain("/deleteMessage");
    expect(calls[3]?.body).toEqual({ chat_id: 42, message_id: 777 });
  });

  it("returns null when the result carries no message_id", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const api = createTgApi("123:abc", fakeFetch(calls));
    expect(await api.sendMessage(42, "hi")).toBeNull();
  });
});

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
