import { describe, expect, it } from "vitest";
import { createRouterRelayApi, TgApiError } from "../src/bot/tg-api";
import { defaultDeps } from "../src/routes/telegram";
import { makeEnv, SqliteD1 } from "./helpers";

const SECRET = "shared-relay-secret-for-tests";

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: { method: string; params: Record<string, unknown> };
}

/** A fake `ROUTER` service binding that records the request and answers with `reply`. */
function fakeRouter(reply: () => Response) {
  const seen: Seen[] = [];
  const fetcher = {
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      seen.push({
        url: String(input),
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return reply();
    },
  };
  return { fetcher: fetcher as unknown as Fetcher, seen };
}

const okReply = () => new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });

describe("createRouterRelayApi", () => {
  it("sends sendMessage as POST /relay/ps with the secret, the keyboard, and no protect_content", async () => {
    const { fetcher, seen } = fakeRouter(okReply);
    const api = createRouterRelayApi(fetcher, SECRET);
    await api.sendMessage(111, "Payment Request Received!", { buttons: [[{ text: "✅ Confirm", callback_data: "ps_ok:7" }]] });

    expect(seen).toHaveLength(1);
    expect(new URL(seen[0]?.url ?? "").pathname).toBe("/relay/ps");
    expect(seen[0]?.headers["x-relay-secret"]).toBe(SECRET);
    expect(seen[0]?.headers["content-type"]).toBe("application/json");
    expect(seen[0]?.body).toEqual({
      method: "sendMessage",
      params: { chat_id: 111, text: "Payment Request Received!", reply_markup: { inline_keyboard: [[{ text: "✅ Confirm", callback_data: "ps_ok:7" }]] } },
    });
  });

  it("omits reply_markup when there are no buttons, and maps edit and answer calls", async () => {
    const { fetcher, seen } = fakeRouter(okReply);
    const api = createRouterRelayApi(fetcher, SECRET);
    await api.sendMessage(1, "plain");
    await api.editMessageText(2, 33, "edited");
    await api.answerCallbackQuery("cb1", "done");
    await api.answerCallbackQuery("cb2");
    expect(seen.map((s) => s.body)).toEqual([
      { method: "sendMessage", params: { chat_id: 1, text: "plain" } },
      { method: "editMessageText", params: { chat_id: 2, message_id: 33, text: "edited" } },
      { method: "answerCallbackQuery", params: { callback_query_id: "cb1", text: "done" } },
      { method: "answerCallbackQuery", params: { callback_query_id: "cb2" } },
    ]);
  });

  it("raises Telegram's own error through the router answer", async () => {
    const { fetcher } = fakeRouter(
      () => new Response(JSON.stringify({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }), { status: 403 }),
    );
    const err = await createRouterRelayApi(fetcher, SECRET)
      .sendMessage(1, "x")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TgApiError);
    expect(err).toMatchObject({ method: "sendMessage", description: "Forbidden: bot was blocked by the user", code: 403 });
  });

  it("raises relay_http_404 for the router's plain-text 404 (wrong secret, or relay not deployed)", async () => {
    const { fetcher } = fakeRouter(() => new Response("not found", { status: 404 }));
    const err = await createRouterRelayApi(fetcher, SECRET)
      .answerCallbackQuery("cb")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TgApiError);
    expect(err).toMatchObject({ description: "relay_http_404", code: 404 });
  });

  it("does not treat an HTTP 200 without ok:true as success", async () => {
    const { fetcher } = fakeRouter(() => new Response("<html>oops</html>", { status: 200 }));
    await expect(createRouterRelayApi(fetcher, SECRET).sendMessage(1, "x")).rejects.toBeInstanceOf(TgApiError);
  });

  it("never puts the secret in an error message", async () => {
    const { fetcher } = fakeRouter(() => new Response("not found", { status: 404 }));
    const err = (await createRouterRelayApi(fetcher, SECRET)
      .sendMessage(1, "x")
      .catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain(SECRET);
  });
});

describe("defaultDeps (router wiring)", () => {
  const env = (extra: Record<string, unknown>) => makeEnv(new SqliteD1(), extra);

  it("has no router client without the binding, or without the secret", () => {
    const { fetcher } = fakeRouter(okReply);
    expect(defaultDeps(env({})).routerApi).toBeNull();
    expect(defaultDeps(env({ ROUTER: fetcher })).routerApi).toBeNull();
    expect(defaultDeps(env({ ROUTER_HANDLER_SECRET: SECRET })).routerApi).toBeNull();
  });

  it("builds the relay client when both are present, and it uses the binding", async () => {
    const { fetcher, seen } = fakeRouter(okReply);
    const deps = defaultDeps(env({ ROUTER: fetcher, ROUTER_HANDLER_SECRET: SECRET }));
    expect(deps.routerApi).not.toBeNull();
    await deps.routerApi?.sendMessage(5, "hello");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers["x-relay-secret"]).toBe(SECRET);
  });
});
