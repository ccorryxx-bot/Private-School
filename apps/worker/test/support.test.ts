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

describe("support chip auto-replies (D153)", () => {
  function chipReq(token?: string, body?: unknown): Request {
    return new Request("https://api.test/api/support/chip", {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  it("unauth 401; unknown chip 400; known chip records kind=auto without AI", async () => {
    expect((await handle(chipReq(undefined, { chip: "Refund policy" }), makeEnv(db), NOW)).status).toBe(401);
    const token = await login();
    expect((await handle(chipReq(token, { chip: "free tokens pls" }), makeEnv(db), NOW)).status).toBe(400);
    expect((await handle(chipReq(token, {}), makeEnv(db), NOW)).status).toBe(400);

    const ai = fakeAi(async () => ({ response: "should not be used" }));
    const res = await handle(chipReq(token, { chip: "My top-up is pending" }), makeEnv(db, { AI: ai }), NOW);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, kind: "auto" });
    expect(ai.run).not.toHaveBeenCalled();

    const rows = db.raw
      .prepare("SELECT role, kind, content FROM support_messages ORDER BY id")
      .all() as Array<{ role: string; kind: string; content: string }>;
    expect(rows.map((r) => `${r.role}:${r.kind}`)).toEqual(["user:user", "assistant:auto"]);
    expect(rows[0]?.content).toBe("My top-up is pending");
    expect(rows[1]?.content).toContain("within 10 minutes");
    expect(rows[1]?.content).toContain("/paysupport");
  });
});

describe("support history + admin review (D145)", () => {
  const ADMIN_PASSWORD = "test-dashboard-password-at-least-long";

  async function adminToken(): Promise<string> {
    const res = await handle(
      new Request("https://api.test/admin/login", {
        method: "POST",
        body: JSON.stringify({ password: ADMIN_PASSWORD }),
      }),
      makeEnv(db, { ADMIN_DASHBOARD_PASSWORD: ADMIN_PASSWORD }),
      NOW,
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  }

  function adminGet(path: string, token?: string): Promise<Response> {
    return handle(
      new Request(`https://api.test${path}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      }),
      makeEnv(db, { ADMIN_DASHBOARD_PASSWORD: ADMIN_PASSWORD }),
      NOW,
    );
  }

  function rows(): Array<{ tg_id: number; role: string; kind: string; content: string }> {
    return db.raw
      .prepare("SELECT tg_id, role, kind, content FROM support_messages ORDER BY id")
      .all() as Array<{ tg_id: number; role: string; kind: string; content: string }>;
  }

  it("records ai, fallback and escalation exchanges", async () => {
    const token = await login();
    const ai = fakeAi(async () => ({ response: "Unlock is instant." }));
    expect((await handle(req(token, { message: "how to unlock?" }), makeEnv(db, { AI: ai }), NOW)).status).toBe(200);
    expect((await handle(req(token, { message: "top-up pending" }), makeEnv(db), NOW)).status).toBe(200);
    expect(
      (await handle(req(token, { message: "refund please, payment not received" }), makeEnv(db, { AI: ai }), NOW)).status,
    ).toBe(200);
    const all = rows();
    expect(all.map((r) => `${r.role}:${r.kind}`)).toEqual([
      "user:user",
      "assistant:ai",
      "user:user",
      "assistant:fallback",
      "user:user",
      "assistant:escalation",
    ]);
    expect(all[0]?.content).toBe("how to unlock?");
    expect(all[1]?.content).toBe("Unlock is instant.");
    expect(all.every((r) => r.tg_id === 42)).toBe(true);
  });

  it("admin conversations: auth, grouping, latest-first, escalation count, search; thread chronological", async () => {
    const t42 = await login(42);
    const t43 = await login(43);
    const ai = fakeAi(async () => ({ response: "ok" }));
    await handle(req(t42, { message: "first question" }), makeEnv(db, { AI: ai }), NOW);
    await handle(req(t43, { message: "refund, payment not received" }), makeEnv(db, { AI: ai }), NOW + 60);
    await handle(req(t42, { message: "second question" }), makeEnv(db, { AI: ai }), NOW + 120);

    expect((await adminGet("/admin/support/conversations")).status).toBe(401);
    expect((await adminGet("/admin/support/conversations/42")).status).toBe(401);
    const admin = await adminToken();

    const list = (await (await adminGet("/admin/support/conversations", admin)).json()) as {
      conversations: Array<Record<string, unknown>>;
    };
    expect(list.conversations).toHaveLength(2);
    // Latest activity first: user 42 spoke last.
    expect(list.conversations[0]).toMatchObject({
      tgId: 42,
      username: "user42",
      messageCount: 4,
      escalationCount: 0,
      lastContent: "ok",
    });
    expect(list.conversations[1]).toMatchObject({ tgId: 43, messageCount: 2, escalationCount: 1 });

    const searched = (await (
      await adminGet("/admin/support/conversations?q=second%20question", admin)
    ).json()) as { conversations: Array<{ tgId: number }> };
    expect(searched.conversations.map((c) => c.tgId)).toEqual([42]);
    const byName = (await (
      await adminGet("/admin/support/conversations?q=user43", admin)
    ).json()) as { conversations: Array<{ tgId: number }> };
    expect(byName.conversations.map((c) => c.tgId)).toEqual([43]);

    const thread = (await (await adminGet("/admin/support/conversations/42", admin)).json()) as {
      user: { tgId: number; username: string };
      messages: Array<{ role: string; content: string }>;
    };
    expect(thread.user).toMatchObject({ tgId: 42, username: "user42" });
    expect(thread.messages.map((m) => m.content)).toEqual([
      "first question",
      "ok",
      "second question",
      "ok",
    ]);
    expect((await adminGet("/admin/support/conversations/nope", admin)).status).toBe(400);
  });
});
