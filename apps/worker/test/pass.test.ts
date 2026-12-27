import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { PASS_SEC } from "../src/lib/all-access";
import { buildInitData, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const ORIGIN = "https://app.example.test";
const ADMIN_PASSWORD = "test-dashboard-password";

let db: SqliteD1;

beforeEach(() => {
  db = new SqliteD1();
  db.exec(
    `INSERT INTO profiles (id, name, pic_key, sort_order, created_at)
     VALUES ('p1', 'LovelyMiu', 'pic/p1.jpg', 1, ${NOW - 100000}),
            ('p2', 'Cherry', 'pic/p2.jpg', 2, ${NOW - 100000})`,
  );
  db.exec(
    `INSERT INTO videos (id, title, price, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, is_published, created_at, profile_id, ticket_tokens)
     VALUES ('v1', 'v1', 5100, 100, 10, 100, 'full/v1.mp4', 'blur/v1.mp4', 1, ${NOW - 90000}, 'p1', NULL),
            ('v2', 'v2', 5100, 100, 10, 100, 'full/v2.mp4', 'blur/v2.mp4', 1, ${NOW - 90000}, 'p2', 50)`,
  );
});

function req(method: string, path: string, token?: string, body?: unknown): Request {
  return new Request(`https://api.test${path}`, {
    method,
    headers: {
      Origin: ORIGIN,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function login(id = 42, at = NOW): Promise<string> {
  const initData = buildInitData(userFields(id, at - 5, `user${id}`));
  const res = await handle(req("POST", "/api/auth", undefined, { initData }), makeEnv(db), at);
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

function fund(id: number, mmk: number): void {
  db.exec(`UPDATE users SET balance_mmk = ${mmk} WHERE tg_id = ${id}`);
}

async function buy(token: string, requestId: string, now = NOW): Promise<Response> {
  return handle(req("POST", "/api/pass/buy", token, { requestId }), makeEnv(db), now);
}

interface PlayBody {
  window: { startedAt: number | null; expiresAt: number | null };
}

async function play(token: string, id: string, now = NOW): Promise<PlayBody> {
  const res = await handle(req("POST", `/api/videos/${id}/play`, token, {}), makeEnv(db), now);
  expect(res.status).toBe(200);
  return (await res.json()) as PlayBody;
}

describe("all-access pass (D120)", () => {
  it("buy: default 99 tk, unlocks paid shows everywhere, never ticket shows", async () => {
    const token = await login();
    fund(42, 100_000);

    const res = await buy(token, "req-buy-0001");
    expect(res.status).toBe(201);
    const body = (await res.json()) as { activeUntil: number; priceTokens: number; balanceMmk: number };
    expect(body).toEqual({ activeUntil: NOW + PASS_SEC, priceTokens: 99, balanceMmk: 100_000 - 99 * 300 });
    expect(db.row("SELECT pass_until FROM users WHERE tg_id = 42")).toEqual({ pass_until: NOW + PASS_SEC });
    expect(
      db.row("SELECT kind, amount_mmk, balance_after_mmk, ref_type FROM wallet_entries WHERE tg_id = 42"),
    ).toEqual({ kind: "all_access", amount_mmk: -99 * 300, balance_after_mmk: 100_000 - 99 * 300, ref_type: "all_access" });

    // Lounge + catalog carry the pass; catalog state flips for paid only.
    const lounge = (await (await handle(req("GET", "/api/lounge", token), makeEnv(db), NOW)).json()) as {
      pass: { priceTokens: number; activeUntil: number | null };
    };
    expect(lounge.pass).toEqual({ priceTokens: 99, activeUntil: NOW + PASS_SEC });
    const catalog = (await (await handle(req("GET", "/api/videos", token), makeEnv(db), NOW)).json()) as {
      pass: { priceTokens: number; activeUntil: number | null };
      videos: { id: string; state: string; expiresAt: number | null }[];
    };
    expect(catalog.pass.activeUntil).toBe(NOW + PASS_SEC);
    expect(catalog.videos.find((v) => v.id === "v1")).toMatchObject({ state: "active", expiresAt: NOW + PASS_SEC });
    expect(catalog.videos.find((v) => v.id === "v2")).toMatchObject({ state: "locked" });

    // Play issuance: paid room entitled with pass-capped window, ticket locked.
    expect((await play(token, "v1")).window.expiresAt).toBe(NOW + PASS_SEC);
    expect((await play(token, "v2")).window.expiresAt).toBeNull();

    // State endpoint agrees; buying the room singly is refused as already open.
    const state = (await (await handle(req("GET", "/api/videos/v1/state", token), makeEnv(db), NOW)).json()) as {
      state: string;
      expiresAt: number | null;
    };
    expect(state).toMatchObject({ state: "active", expiresAt: NOW + PASS_SEC });
    const pay = await handle(req("POST", "/api/pay", token, { videoId: "v1" }), makeEnv(db), NOW);
    expect(pay.status).toBe(409);
    expect(((await pay.json()) as { error: string }).error).toBe("already_open");
  });

  it("insufficient: 402, nothing charged, same requestId can retry after top-up", async () => {
    const token = await login();
    fund(42, 1000);
    const res = await buy(token, "req-broke-01");
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({
      error: "insufficient_balance",
      balanceMmk: 1000,
      priceMmk: 99 * 300,
    });
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM all_access_passes")?.n).toBe(0);
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM wallet_entries")?.n).toBe(0);

    fund(42, 100_000);
    expect((await buy(token, "req-broke-01")).status).toBe(201);
  });

  it("double tap replays one debit; a new buy stacks +24h on the expiry", async () => {
    const token = await login();
    fund(42, 200_000);
    const first = (await (await buy(token, "req-double-1")).json()) as { activeUntil: number };
    const replayRes = await buy(token, "req-double-1", NOW + 60);
    expect(replayRes.status).toBe(200);
    const replay = (await replayRes.json()) as { activeUntil: number; replayed: boolean; balanceMmk: number };
    expect(replay).toMatchObject({ activeUntil: first.activeUntil, replayed: true, balanceMmk: 200_000 - 99 * 300 });
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM wallet_entries WHERE kind = 'all_access'")?.n).toBe(1);

    const extend = (await (await buy(token, "req-extend-1", NOW + 1800)).json()) as { activeUntil: number };
    expect(extend.activeUntil).toBe(NOW + 2 * PASS_SEC);
    expect(db.row("SELECT pass_until FROM users WHERE tg_id = 42")).toEqual({ pass_until: NOW + 2 * PASS_SEC });
  });

  it("expiry boundary: pass_until == now is locked, one second later is active", async () => {
    const token = await login();
    fund(42, 100_000);
    await buy(token, "req-expiry-1");
    const later = await login(42, NOW + PASS_SEC - 1);
    expect((await play(later, "v1", NOW + PASS_SEC - 1)).window.expiresAt).toBe(NOW + PASS_SEC);
    expect((await play(later, "v1", NOW + PASS_SEC)).window.expiresAt).toBeNull();
    const catalog = (await (
      await handle(req("GET", "/api/videos", later), makeEnv(db), NOW + PASS_SEC)
    ).json()) as { pass: { activeUntil: number | null }; videos: { id: string; state: string }[] };
    expect(catalog.pass.activeUntil).toBeNull();
    expect(catalog.videos.find((v) => v.id === "v1")?.state).toBe("locked");
  });

  it("activity: anonymized pass event for others, never the buyer", async () => {
    const buyer = await login(42);
    fund(42, 100_000);
    await buy(buyer, "req-activity");
    const other = await login(43);
    const loungeOf = async (token: string) =>
      (await (await handle(req("GET", "/api/lounge", token), makeEnv(db), NOW)).json()) as {
        activity: { kind: string }[];
      };
    expect((await loungeOf(other)).activity.map((a) => a.kind)).toContain("pass");
    expect((await loungeOf(buyer)).activity.map((a) => a.kind)).not.toContain("pass");
  });

  it("admin price: set, validate, auth, and the buy uses the new price", async () => {
    const env = makeEnv(db, { ADMIN_DASHBOARD_PASSWORD: ADMIN_PASSWORD });
    const loginRes = await handle(
      req("POST", "/admin/login", undefined, { password: ADMIN_PASSWORD }),
      env,
      NOW,
    );
    expect(loginRes.status).toBe(200);
    const adminToken = ((await loginRes.json()) as { token: string }).token;

    expect((await handle(req("GET", "/admin/settings/all-access"), env, NOW)).status).toBe(401);
    const before = (await (
      await handle(req("GET", "/admin/settings/all-access", adminToken), env, NOW)
    ).json()) as { pass: { priceTokens: number } };
    expect(before.pass.priceTokens).toBe(99);

    for (const bad of [0, -5, 1.5, 10001, "99"]) {
      const res = await handle(
        req("PUT", "/admin/settings/all-access", adminToken, { priceTokens: bad }),
        env,
        NOW,
      );
      expect(res.status).toBe(400);
    }
    const put = await handle(
      req("PUT", "/admin/settings/all-access", adminToken, { priceTokens: 120 }),
      env,
      NOW,
    );
    expect(put.status).toBe(200);
    expect(((await put.json()) as { pass: { priceTokens: number } }).pass.priceTokens).toBe(120);

    const token = await login();
    fund(42, 100_000);
    const body = (await (await buy(token, "req-price-01")).json()) as {
      priceTokens: number;
      balanceMmk: number;
    };
    expect(body).toMatchObject({ priceTokens: 120, balanceMmk: 100_000 - 120 * 300 });
  });

  it("D124 catalog owned flag separates bought shows from pass coverage", async () => {
    const token = await login();
    fund(42, 100_000);
    // Individually bought ticket show, window running.
    db.exec(
      `INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at, confirmed_at, started_at, expires_at)
       VALUES (42, 'v2', 'active', 'txn-own-1', 15000, ${NOW - 3600}, ${NOW - 3600}, ${NOW - 3600}, ${NOW + 7200})`,
    );
    await buy(token, "req-owned-01");
    const catalog = (await (await handle(req("GET", "/api/videos", token), makeEnv(db), NOW)).json()) as {
      memberUntil: number | null;
      videos: { id: string; state: string; owned: boolean; ownedExpiresAt: number | null }[];
    };
    // v1 is open only via the pass: active but not owned.
    expect(catalog.videos.find((v) => v.id === "v1")).toMatchObject({
      state: "active", owned: false, ownedExpiresAt: null,
    });
    expect(catalog.videos.find((v) => v.id === "v2")).toMatchObject({
      state: "active", owned: true, ownedExpiresAt: NOW + 7200,
    });
    expect(catalog.memberUntil).toBeNull();
    db.exec(`UPDATE users SET member_until = ${NOW + 86400} WHERE tg_id = 42`);
    const again = (await (await handle(req("GET", "/api/videos", token), makeEnv(db), NOW)).json()) as {
      memberUntil: number | null;
    };
    expect(again.memberUntil).toBe(NOW + 86400);
  });

  it("rejects a bad requestId and unauthenticated buys", async () => {
    const token = await login();
    expect((await buy(token, "x")).status).toBe(400);
    expect((await handle(req("POST", "/api/pass/buy", undefined, { requestId: "req-noauth-1" }), makeEnv(db), NOW)).status).toBe(401);
  });
});
