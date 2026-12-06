import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { buildInitData, FakeD1, makeEnv, userFields } from "./helpers";

const NOW = 1_800_000_000;
const ORIGIN = "https://app.example.test";

let db: FakeD1;

beforeEach(() => {
  db = new FakeD1();
});

function post(path: string, body: unknown, token?: string): Request {
  return new Request(`https://api.test${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: ORIGIN,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

function get(path: string, token?: string): Request {
  return new Request(`https://api.test${path}`, {
    headers: token ? { Authorization: `Bearer ${token}`, Origin: ORIGIN } : { Origin: ORIGIN },
  });
}

async function login(id = 42): Promise<string> {
  const initData = buildInitData(userFields(id, NOW - 5));
  const res = await handle(post("/api/auth", { initData }), makeEnv(db), NOW);
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

describe("auth flow", () => {
  it("logs in with valid initData, creates the user, sets CORS and no-store", async () => {
    const initData = buildInitData(userFields(42, NOW - 5));
    const res = await handle(post("/api/auth", { initData }), makeEnv(db), NOW);
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as { token: string; user: { id: number; ageConfirmed: boolean } };
    expect(body.user).toMatchObject({ id: 42, ageConfirmed: false });
    expect(db.users.get(42)?.first_seen_at).toBe(NOW);
  });

  it("rejects forged initData with a generic error", async () => {
    const forged = buildInitData(userFields(42, NOW - 5)).replace(/hash=[0-9a-f]{4}/, "hash=0000");
    const res = await handle(post("/api/auth", { initData: forged }), makeEnv(db), NOW);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid_init_data" });
    expect(db.users.size).toBe(0);
  });

  it("blocks banned users at login and on later requests", async () => {
    const token = await login(42);
    db.users.get(42)!.is_banned = 1;
    const me = await handle(get("/api/me", token), makeEnv(db), NOW + 1);
    expect(me.status).toBe(403);
    const initData = buildInitData(userFields(42, NOW - 5));
    const again = await handle(post("/api/auth", { initData }), makeEnv(db), NOW);
    expect(again.status).toBe(403);
  });

  it("requires a valid bearer token on protected routes", async () => {
    expect((await handle(get("/api/me"), makeEnv(db), NOW)).status).toBe(401);
    expect((await handle(get("/api/me", "nope"), makeEnv(db), NOW)).status).toBe(401);
  });

  it("confirms age once and keeps the first timestamp", async () => {
    const token = await login(42);
    const first = await handle(post("/api/age-confirm", { confirmed: true }, token), makeEnv(db), NOW + 10);
    expect(first.status).toBe(200);
    await handle(post("/api/age-confirm", { confirmed: true }, token), makeEnv(db), NOW + 99);
    expect(db.users.get(42)?.age_confirmed_at).toBe(NOW + 10);
    const me = await handle(get("/api/me", token), makeEnv(db), NOW + 100);
    expect(((await me.json()) as { user: { ageConfirmed: boolean } }).user.ageConfirmed).toBe(true);
  });

  it("rejects age confirmation without an explicit true", async () => {
    const token = await login(42);
    const res = await handle(post("/api/age-confirm", { confirmed: "yes" }, token), makeEnv(db), NOW + 1);
    expect(res.status).toBe(400);
    expect(db.users.get(42)?.age_confirmed_at).toBeNull();
  });

  it("refreshes the session", async () => {
    const token = await login(42);
    const res = await handle(post("/api/session/refresh", {}, token), makeEnv(db), NOW + 1800);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; expiresAt: number };
    expect(body.expiresAt).toBe(NOW + 1800 + 3600);
    const me = await handle(get("/api/me", body.token), makeEnv(db), NOW + 1801);
    expect(me.status).toBe(200);
  });
});

describe("http layer", () => {
  it("answers preflight only for the configured origin", async () => {
    const ok = await handle(
      new Request("https://api.test/api/auth", { method: "OPTIONS", headers: { Origin: ORIGIN } }),
      makeEnv(db),
      NOW,
    );
    expect(ok.status).toBe(204);
    expect(ok.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);

    const other = await handle(
      new Request("https://api.test/api/auth", { method: "OPTIONS", headers: { Origin: "https://evil.test" } }),
      makeEnv(db),
      NOW,
    );
    expect(other.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("returns 404 for unknown routes and 500 when secrets are missing", async () => {
    expect((await handle(get("/nope"), makeEnv(db), NOW)).status).toBe(404);
    const res = await handle(get("/api/me"), makeEnv(db, { SESSION_SECRET: "short" }), NOW);
    expect(res.status).toBe(500);
  });

  it("rejects non-JSON and oversized bodies", async () => {
    const bad = new Request("https://api.test/api/auth", { method: "POST", body: "not json" });
    expect((await handle(bad, makeEnv(db), NOW)).status).toBe(400);
    const big = new Request("https://api.test/api/auth", {
      method: "POST",
      body: JSON.stringify({ initData: "x".repeat(20_000) }),
    });
    expect((await handle(big, makeEnv(db), NOW)).status).toBe(413);
  });
});
