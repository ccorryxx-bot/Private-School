import { beforeEach, describe, expect, it, vi } from "vitest";
import { handle } from "../src";
import { resetSupportRateLimit, SUPPORT_RATE_LIMIT } from "../src/lib/support";
import { buildInitData, makeEnv, SqliteD1, userFields } from "./helpers";

/** D143 Support chat: auth, validation, AI success/failure, escalation, rate limit. */

const NOW = 1_800_000_000;
const ORIGIN = "https://app.example.test";
let db: SqliteD1;

beforeEach(() => {
  db = new SqliteD1();
  resetSupportRateLimit();
});

function req(token?: string, body?: unknown): Request {
  return new Request("https://api.test/api/support/chat", {
    method: "POST",
    headers: {
      Origin: ORIGIN,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function login(id = 42): Promise<string> {
  const fields = userFields(id, NOW - 5, `user${id}`);
  const res = await handle(
    new Request("https://api.test/api/auth", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ initData: buildInitData(fields) }),
    }),
    makeEnv(db),
    NOW,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

const fakeAi = (impl: () => Promise<unknown>) =>
  ({ run: vi.fn(impl) }) as unknown as Ai;

describe("support chat (D143)", () => {
  it("unauth 401; bad payloads 400", async () => {
    expect((await handle(req(undefined, { message: "hi" }), makeEnv(db), NOW)).status).toBe(401);
    const token = await login();
    for (const body of [{}, { message: "  " }, { message: "x".repeat(501) }, { message: "hi", history: "no" }, { message: "hi", history: [{ role: "system", content: "x" }] }]) {
      expect((await handle(req(token, body), makeEnv(db), NOW)).status).toBe(400);
    }
  });

  it("AI success: grounded prompt, history capped, reply returned", async () => {
    const token = await login();
    let seen: { messages: { role: string; content: string }[] } | null = null;
    const ai = fakeAi(async () => ({ choices: [{ message: { content: "Admin confirms within 10 minutes." } }] }));
    (ai.run as ReturnType<typeof vi.fn>).mockImplementation(async (_m: string, opts: typeof seen) => {
      seen = opts;
      return { choices: [{ message: { content: "Admin confirms within 10 minutes." } }] };
    });
    const history = Array.from({ length: 9 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `turn ${i}` }));
    const res = await handle(req(token, { message: "top-up pending?", history }), makeEnv(db, { AI: ai }), NOW);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reply: "Admin confirms within 10 minutes." });
    const sent = seen as unknown as { messages: { role: string; content: string }[] };
    expect(sent.messages[0]?.role).toBe("system");
    expect(sent.messages[0]?.content).toContain("/paysupport");
    expect(sent.messages).toHaveLength(1 + 6 + 1);
  });

  it("AI failure / missing binding: canned fallback, never 500", async () => {
    const token = await login();
    const boom = fakeAi(async () => { throw new Error("neurons exhausted"); });
    for (const env of [makeEnv(db, { AI: boom }), makeEnv(db)]) {
      const res = await handle(req(token, { message: "how to unlock?" }), env, NOW);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { reply: string; fallback: boolean };
      expect(body.fallback).toBe(true);
      expect(body.reply).toContain("/paysupport");
    }
  });

  it("refund dispute escalates deterministically without calling AI", async () => {
    const token = await login();
    const ai = fakeAi(async () => ({ response: "should not be used" }));
    const res = await handle(req(token, { message: "I want a refund, payment not received" }), makeEnv(db, { AI: ai }), NOW);
    const body = (await res.json()) as { reply: string; escalate: boolean };
    expect(body.escalate).toBe(true);
    expect(body.reply).toContain("/paysupport");
    expect(ai.run).not.toHaveBeenCalled();
  });

  it("rate limit after burst", async () => {
    const token = await login();
    for (let i = 0; i < SUPPORT_RATE_LIMIT; i++) {
      expect((await handle(req(token, { message: "hi" }), makeEnv(db), NOW)).status).toBe(200);
    }
    expect((await handle(req(token, { message: "hi" }), makeEnv(db), NOW)).status).toBe(429);
  });
});
