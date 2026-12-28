import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handle } from "../src";
import { resetMoreLiveCache } from "../src/routes/more";
import { buildInitData, makeEnv, SqliteD1, userFields } from "./helpers";

/** D141 More Boost; D142 fullscreen+sound free (pass/sound sales removed). */

const NOW = 1_800_000_000;
const ORIGIN = "https://app.example.test";

let db: SqliteD1;

beforeEach(() => {
  db = new SqliteD1();
  resetMoreLiveCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetMoreLiveCache();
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

async function login(id = 42, name = "Aung"): Promise<string> {
  const fields = userFields(id, NOW - 5, `user${id}`);
  fields.user = JSON.stringify({ id, username: `user${id}`, first_name: name, language_code: "my" });
  const res = await handle(req("POST", "/api/auth", undefined, { initData: buildInitData(fields) }), makeEnv(db), NOW);
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

function fund(id: number, mmk: number): void {
  db.exec(`UPDATE users SET balance_mmk = ${mmk} WHERE tg_id = ${id}`);
}

function stubFeed(models: { username: string; viewersCount: number }[]): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        models: models.map((m) => ({
          ...m,
          status: "public",
          isLive: true,
          isOnline: true,
          broadcastGender: "female",
          previewUrlThumbSmall: "https://static-proxy.strpst.com/previews/a-thumb-small",
        })),
      }),
    ),
  );
}

describe("more boost purchases (D141/D142)", () => {
  it("boost: debit, ledger kind, replay never double-debits", async () => {
    const token = await login();
    fund(42, 100_000);
    const buy = (requestId: string) =>
      handle(req("POST", "/api/more/boost", token, { requestId, username: "quiet" }), makeEnv(db), NOW);

    const first = await buy("req-boost-001");
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ activeUntil: NOW + 3600, priceTokens: 5, balanceMmk: 100_000 - 5 * 300 });
    expect(db.row("SELECT kind, amount_mmk FROM wallet_entries WHERE tg_id = 42")).toEqual({
      kind: "more_boost",
      amount_mmk: -5 * 300,
    });

    const replay = await buy("req-boost-001");
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ activeUntil: NOW + 3600, replayed: true, balanceMmk: 100_000 - 5 * 300 });
  });

  it("insufficient: 402, no debit, claim released for retry; bad username/requestId 400", async () => {
    const token = await login();
    fund(42, 1000);
    const res = await handle(
      req("POST", "/api/more/boost", token, { requestId: "req-broke-01", username: "quiet" }),
      makeEnv(db),
      NOW,
    );
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ error: "insufficient_balance", priceMmk: 5 * 300 });
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries WHERE tg_id = 42")).toEqual({ n: 0 });
    fund(42, 100_000);
    const retry = await handle(
      req("POST", "/api/more/boost", token, { requestId: "req-broke-01", username: "quiet" }),
      makeEnv(db),
      NOW,
    );
    expect(retry.status).toBe(201);

    for (const body of [
      { requestId: "req-bad-0003", username: "../escape" },
      { requestId: "x", username: "Mika_Chan" },
    ]) {
      expect((await handle(req("POST", "/api/more/boost", token, body), makeEnv(db), NOW)).status).toBe(400);
    }
    expect(
      (await handle(req("POST", "/api/more/boost", undefined, { requestId: "req-noauth1", username: "quiet" }), makeEnv(db), NOW)).status,
    ).toBe(401);
  });

  it("D142: pass/sound purchase endpoints are gone (fullscreen+sound free)", async () => {
    const token = await login();
    fund(42, 100_000);
    for (const [path, body] of [
      ["/api/more/pass", { requestId: "req-gone-001", tier: "1h" }],
      ["/api/more/sound", { requestId: "req-gone-002", username: "Mika_Chan" }],
    ] as const) {
      expect((await handle(req("POST", path, token, body), makeEnv(db), NOW)).status).toBe(404);
    }
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries WHERE tg_id = 42")).toEqual({ n: 0 });
  });

  it("boost: pins to grid top, badge data, top supporter, stacking extends", async () => {
    const token = await login(42, "Aung");
    const other = await login(43, "Su");
    fund(42, 100_000);
    fund(43, 100_000);
    stubFeed([
      { username: "busy", viewersCount: 9000 },
      { username: "quiet", viewersCount: 10 },
    ]);
    const boost = (t: string, requestId: string, username: string) =>
      handle(req("POST", "/api/more/boost", t, { requestId, username }), makeEnv(db), NOW);

    expect(await (await boost(token, "req-boost-01", "quiet")).json()).toMatchObject({
      activeUntil: NOW + 3600,
      priceTokens: 5,
    });
    // Second boost stacks the pin expiry and the total.
    expect(await (await boost(other, "req-boost-02", "quiet")).json()).toMatchObject({
      activeUntil: NOW + 7200,
    });
    await boost(other, "req-boost-03", "quiet");

    const live = (await (await handle(req("GET", "/api/more/live", token), makeEnv(db), NOW)).json()) as {
      models: { username: string; boosted: boolean; boostTokens: number; topSupporter: string | null; topIsMe: boolean }[];
      prices: Record<string, number>;
    };
    expect(live.models.map((m) => m.username)).toEqual(["quiet", "busy"]);
    expect(live.models[0]).toMatchObject({ boosted: true, boostTokens: 15, topSupporter: "Su", topIsMe: false });
    // D142: only the Boost price remains; no viewer entitlement state.
    expect(live.prices).toEqual({ boost: 5 });
    expect(live).not.toHaveProperty("viewer");

    const liveOther = (await (await handle(req("GET", "/api/more/live", other), makeEnv(db), NOW)).json()) as {
      models: { topSupporter: string | null; topIsMe: boolean }[];
    };
    expect(liveOther.models[0]).toMatchObject({ topSupporter: "You", topIsMe: true });
    // No telegram ids anywhere in the payload.
    expect(JSON.stringify(live)).not.toContain('"tg_id"');
  });

  it("admin boost price: defaults, validation, update applies to buys", async () => {
    const env = makeEnv(db, { ADMIN_DASHBOARD_PASSWORD: "test-admin-pass" });
    const loginRes = await handle(req("POST", "/admin/login", undefined, { password: "test-admin-pass" }), env, NOW);
    expect(loginRes.status).toBe(200);
    const adminToken = ((await loginRes.json()) as { token: string }).token;

    expect((await handle(req("GET", "/admin/settings/more"), env, NOW)).status).toBe(401);
    const before = (await (await handle(req("GET", "/admin/settings/more", adminToken), env, NOW)).json()) as {
      more: Record<string, number>;
    };
    expect(before.more).toEqual({ boost: 5 });

    for (const bad of [{ boost: 0 }, { boost: 1.5 }, {}, { boost: 10001 }]) {
      expect((await handle(req("PUT", "/admin/settings/more", adminToken, bad), env, NOW)).status).toBe(400);
    }
    const put = await handle(req("PUT", "/admin/settings/more", adminToken, { boost: 7 }), env, NOW);
    expect(put.status).toBe(200);

    const token = await login();
    fund(42, 100_000);
    const body = (await (
      await handle(req("POST", "/api/more/boost", token, { requestId: "req-price-01", username: "quiet" }), makeEnv(db), NOW)
    ).json()) as { priceTokens: number };
    expect(body.priceTokens).toBe(7);
  });
});
