import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { buildInitData, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const ORIGIN = "https://app.example.test";

let db: SqliteD1;

beforeEach(() => {
  db = new SqliteD1();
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

describe("auth flow (real SQL)", () => {
  it("logs in with valid initData, creates the user, sets CORS and no-store", async () => {
    const initData = buildInitData(userFields(42, NOW - 5));
    const res = await handle(post("/api/auth", { initData }), makeEnv(db), NOW);
    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as { token: string; user: { id: number; ageConfirmed: boolean } };
    expect(body.user).toMatchObject({ id: 42, ageConfirmed: false });
    expect(db.row<{ first_seen_at: number }>("SELECT first_seen_at FROM users WHERE tg_id = ?", 42)?.first_seen_at).toBe(NOW);
  });

  it("updates the username on a later login without duplicating the user", async () => {
    await login(42);
    const initData = buildInitData(userFields(42, NOW - 5, "renamed"));
    await handle(post("/api/auth", { initData }), makeEnv(db), NOW + 5);
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM users")?.n).toBe(1);
    expect(db.row<{ username: string }>("SELECT username FROM users WHERE tg_id = ?", 42)?.username).toBe("renamed");
  });

  it("works with an explicit SESSION_SECRET override, and rejects a weak one", async () => {
    const strong = makeEnv(db, { SESSION_SECRET: "s".repeat(40) });
    const initData = buildInitData(userFields(42, NOW - 5));
    const res = await handle(post("/api/auth", { initData }), strong, NOW);
    expect(res.status).toBe(200);
    const weak = makeEnv(db, { SESSION_SECRET: "short" });
    expect((await handle(get("/api/me"), weak, NOW)).status).toBe(500);
  });

  it("rejects forged initData with a generic error", async () => {
    const forged = buildInitData(userFields(42, NOW - 5)).replace(/hash=[0-9a-f]{4}/, "hash=0000");
    const res = await handle(post("/api/auth", { initData: forged }), makeEnv(db), NOW);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid_init_data" });
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM users")?.n).toBe(0);
  });

  it("blocks banned users at login and on later requests", async () => {
    const token = await login(42);
    db.exec("UPDATE users SET is_banned = 1 WHERE tg_id = 42");
    expect((await handle(get("/api/me", token), makeEnv(db), NOW + 1)).status).toBe(403);
    // Refresh goes through the same per-request ban check — a never-expiring
    // session must not let a banned user extend their way back in.
    expect((await handle(post("/api/session/refresh", {}, token), makeEnv(db), NOW + 1)).status).toBe(403);
    const initData = buildInitData(userFields(42, NOW - 5));
    expect((await handle(post("/api/auth", { initData }), makeEnv(db), NOW)).status).toBe(403);
  });

  it("requires a valid bearer token on protected routes", async () => {
    expect((await handle(get("/api/me"), makeEnv(db), NOW)).status).toBe(401);
    expect((await handle(get("/api/me", "nope"), makeEnv(db), NOW)).status).toBe(401);
  });

  it("reports canSeek=true on /api/me only for SEEK_TESTER_USER_IDS ids (D19)", async () => {
    const env = makeEnv(db, { SEEK_TESTER_USER_IDS: "7699538187,5887478855" });
    for (const id of [7699538187, 5887478855]) {
      const token = await login(id);
      const me = await handle(get("/api/me", token), env, NOW + 1);
      expect(me.status).toBe(200);
      const body = (await me.json()) as { user: { id: number }; canSeek: boolean };
      expect(body.user.id).toBe(id);
      expect(body.canSeek).toBe(true);
    }
    // /api/auth carries the same additive flag so boot needs no extra roundtrip.
    const initData = buildInitData(userFields(7699538187, NOW - 5));
    const auth = await handle(post("/api/auth", { initData }), env, NOW);
    expect(auth.status).toBe(200);
    expect(((await auth.json()) as { canSeek: boolean }).canSeek).toBe(true);
  });

  it("reports canSeek=false on /api/me for a user not in SEEK_TESTER_USER_IDS", async () => {
    const token = await login(42);
    const env = makeEnv(db, { SEEK_TESTER_USER_IDS: "7699538187, 5887478855" });
    const me = await handle(get("/api/me", token), env, NOW + 1);
    expect(me.status).toBe(200);
    const body = (await me.json()) as { user: { id: number }; canSeek: boolean };
    expect(body.user.id).toBe(42);
    expect(body.canSeek).toBe(false);
  });

  it("reports canSeek=false on /api/me when SEEK_TESTER_USER_IDS is unset", async () => {
    const token = await login(7699538187);
    const me = await handle(get("/api/me", token), makeEnv(db), NOW + 1);
    expect(me.status).toBe(200);
    expect(((await me.json()) as { canSeek: boolean }).canSeek).toBe(false);
  });

  it("confirms age once and keeps the first timestamp", async () => {
    const token = await login(42);
    expect((await handle(post("/api/age-confirm", { confirmed: true }, token), makeEnv(db), NOW + 10)).status).toBe(200);
    await handle(post("/api/age-confirm", { confirmed: true }, token), makeEnv(db), NOW + 99);
    expect(db.row<{ age_confirmed_at: number }>("SELECT age_confirmed_at FROM users WHERE tg_id = ?", 42)?.age_confirmed_at).toBe(NOW + 10);
    const me = await handle(get("/api/me", token), makeEnv(db), NOW + 100);
    expect(((await me.json()) as { user: { ageConfirmed: boolean } }).user.ageConfirmed).toBe(true);
  });

  it("rejects age confirmation without an explicit true", async () => {
    const token = await login(42);
    const res = await handle(post("/api/age-confirm", { confirmed: "yes" }, token), makeEnv(db), NOW + 1);
    expect(res.status).toBe(400);
    expect(db.row<{ age_confirmed_at: number | null }>("SELECT age_confirmed_at FROM users WHERE tg_id = ?", 42)?.age_confirmed_at).toBeNull();
  });

  it("refreshes the session", async () => {
    const token = await login(42);
    const res = await handle(post("/api/session/refresh", {}, token), makeEnv(db), NOW + 1800);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; expiresAt: number };
    expect(body.expiresAt).toBe(NOW + 1800 + 3600);
    expect((await handle(get("/api/me", body.token), makeEnv(db), NOW + 1801)).status).toBe(200);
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

  it("returns 404 for unknown routes and 500 when BOT_TOKEN is missing", async () => {
    expect((await handle(get("/nope"), makeEnv(db), NOW)).status).toBe(404);
    expect((await handle(get("/api/me"), makeEnv(db, { BOT_TOKEN: "" }), NOW)).status).toBe(500);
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
