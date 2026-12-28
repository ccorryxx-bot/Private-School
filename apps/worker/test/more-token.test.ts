import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handle } from "../src";
import { morePassExpiry, nextYangon6am } from "../src/lib/more-token";
import { resetMoreLiveCache } from "../src/routes/more";
import { buildInitData, makeEnv, SqliteD1, userFields } from "./helpers";

/** D141 More token features: Watch Pass / Sound Unlock / Boost. */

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

describe("more token math", () => {
  it("Tonight expiry is next 06:00 Asia/Yangon", () => {
    // 2026-12-28 19:00 Yangon = 12:30 UTC; next 06:00 Yangon = 23:30 UTC same day.
    const evening = Date.UTC(2026, 11, 28, 12, 30) / 1000;
    expect(nextYangon6am(evening)).toBe(Date.UTC(2026, 11, 28, 23, 30) / 1000);
    // 2026-12-28 05:00 Yangon = 2026-12-27 22:30 UTC; 06:00 is one hour later.
    const early = Date.UTC(2026, 11, 27, 22, 30) / 1000;
    expect(nextYangon6am(early)).toBe(early + 3600);
    // Exactly 06:00 Yangon rolls to tomorrow.
    expect(nextYangon6am(early + 3600)).toBe(early + 3600 + 86400);
  });

  it("pass tiers extend from max(now, current); Tonight never shortens", () => {
    expect(morePassExpiry("10m", 0, NOW)).toBe(NOW + 600);
    expect(morePassExpiry("1h", NOW + 7200, NOW)).toBe(NOW + 7200 + 3600);
    expect(morePassExpiry("tonight", NOW + 999_999, NOW)).toBe(NOW + 999_999);
  });
});

describe("more token purchases (D141)", () => {
  it("watch pass: debit, ledger kind, extend on re-buy, replay never double-debits", async () => {
    const token = await login();
    fund(42, 100_000);
    const buy = (requestId: string, tier: string) =>
      handle(req("POST", "/api/more/pass", token, { requestId, tier }), makeEnv(db), NOW);

    const first = await buy("req-pass-0001", "1h");
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ activeUntil: NOW + 3600, priceTokens: 15, balanceMmk: 100_000 - 15 * 300 });
    expect(db.row("SELECT kind, amount_mmk FROM wallet_entries WHERE tg_id = 42")).toEqual({
      kind: "more_pass",
      amount_mmk: -15 * 300,
    });

    const replay = await buy("req-pass-0001", "1h");
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ activeUntil: NOW + 3600, replayed: true, balanceMmk: 100_000 - 15 * 300 });

    const extend = await buy("req-pass-0002", "10m");
    expect(await extend.json()).toMatchObject({ activeUntil: NOW + 3600 + 600, priceTokens: 5 });
    expect(db.row("SELECT more_pass_until FROM users WHERE tg_id = 42")).toEqual({
      more_pass_until: NOW + 4200,
    });
  });

  it("insufficient: 402, no debit, claim released for retry; bad tier/username 400", async () => {
    const token = await login();
    fund(42, 1000);
    const res = await handle(
      req("POST", "/api/more/pass", token, { requestId: "req-broke-01", tier: "tonight" }),
      makeEnv(db),
      NOW,
    );
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ error: "insufficient_balance", priceMmk: 30 * 300 });
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries WHERE tg_id = 42")).toEqual({ n: 0 });
    fund(42, 100_000);
    const retry = await handle(
      req("POST", "/api/more/pass", token, { requestId: "req-broke-01", tier: "tonight" }),
      makeEnv(db),
      NOW,
    );
    expect(retry.status).toBe(201);

    for (const [path, body] of [
      ["/api/more/pass", { requestId: "req-bad-0001", tier: "forever" }],
      ["/api/more/sound", { requestId: "req-bad-0002", username: "bad name!" }],
      ["/api/more/boost", { requestId: "req-bad-0003", username: "../escape" }],
      ["/api/more/boost", { requestId: "x", username: "Mika_Chan" }],
    ] as const) {
      expect((await handle(req("POST", path, token, body), makeEnv(db), NOW)).status).toBe(400);
    }
    expect((await handle(req("POST", "/api/more/pass", undefined, { requestId: "req-noauth1", tier: "1h" }), makeEnv(db), NOW)).status).toBe(401);
  });

  it("all-access holders: pass + sound free, no debit; sound otherwise 3tk/1h and extends", async () => {
    const token = await login();
    fund(42, 100_000);
    db.exec(`UPDATE users SET pass_until = ${NOW + 5000} WHERE tg_id = 42`);
    const pass = await handle(req("POST", "/api/more/pass", token, { requestId: "req-free-001", tier: "1h" }), makeEnv(db), NOW);
    expect(await pass.json()).toMatchObject({ free: true, priceTokens: 0, activeUntil: NOW + 5000 });
    const sound = await handle(
      req("POST", "/api/more/sound", token, { requestId: "req-free-002", username: "Mika_Chan" }),
      makeEnv(db),
      NOW,
    );
    expect(await sound.json()).toMatchObject({ free: true, priceTokens: 0 });
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries WHERE tg_id = 42")).toEqual({ n: 0 });

    db.exec(`UPDATE users SET pass_until = 0 WHERE tg_id = 42`);
    const buySound = (requestId: string) =>
      handle(req("POST", "/api/more/sound", token, { requestId, username: "Mika_Chan" }), makeEnv(db), NOW);
    expect(await (await buySound("req-sound-01")).json()).toMatchObject({ activeUntil: NOW + 3600, priceTokens: 3 });
    expect(await (await buySound("req-sound-02")).json()).toMatchObject({ activeUntil: NOW + 7200 });
    expect(db.row("SELECT kind FROM wallet_entries WHERE tg_id = 42 ORDER BY id DESC LIMIT 1")).toEqual({
      kind: "more_sound",
    });
    // Watch Pass includes sound: buying pass then sound is free.
    await handle(req("POST", "/api/more/pass", token, { requestId: "req-pass-0009", tier: "10m" }), makeEnv(db), NOW);
    const freeSound = await handle(
      req("POST", "/api/more/sound", token, { requestId: "req-sound-03", username: "Other_Model" }),
      makeEnv(db),
      NOW,
    );
    expect(await freeSound.json()).toMatchObject({ free: true, priceTokens: 0 });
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
      viewer: { morePassUntil: number; sound: Record<string, number> };
      prices: Record<string, number>;
    };
    expect(live.models.map((m) => m.username)).toEqual(["quiet", "busy"]);
    expect(live.models[0]).toMatchObject({ boosted: true, boostTokens: 15, topSupporter: "Su", topIsMe: false });
    expect(live.prices).toEqual({ pass10m: 5, pass1h: 15, passTonight: 30, sound: 3, boost: 5 });

    const liveOther = (await (await handle(req("GET", "/api/more/live", other), makeEnv(db), NOW)).json()) as {
      models: { topSupporter: string | null; topIsMe: boolean }[];
    };
    expect(liveOther.models[0]).toMatchObject({ topSupporter: "You", topIsMe: true });
    // No telegram ids anywhere in the payload.
    expect(JSON.stringify(live)).not.toContain('"tg_id"');
  });

  it("live viewer state carries pass + sound entitlements", async () => {
    const token = await login();
    fund(42, 100_000);
    stubFeed([{ username: "Mika_Chan", viewersCount: 100 }]);
    await handle(req("POST", "/api/more/sound", token, { requestId: "req-state-01", username: "Mika_Chan" }), makeEnv(db), NOW);
    const live = (await (await handle(req("GET", "/api/more/live", token), makeEnv(db), NOW)).json()) as {
      viewer: { morePassUntil: number; allAccessUntil: number; sound: Record<string, number> };
    };
    expect(live.viewer.sound).toEqual({ mika_chan: NOW + 3600 });
    expect(live.viewer.morePassUntil).toBe(0);
  });

  it("admin prices: defaults, validation, update applies to buys", async () => {
    const env = makeEnv(db, { ADMIN_DASHBOARD_PASSWORD: "test-admin-pass" });
    const loginRes = await handle(req("POST", "/admin/login", undefined, { password: "test-admin-pass" }), env, NOW);
    expect(loginRes.status).toBe(200);
    const adminToken = ((await loginRes.json()) as { token: string }).token;

    expect((await handle(req("GET", "/admin/settings/more"), env, NOW)).status).toBe(401);
    const before = (await (await handle(req("GET", "/admin/settings/more", adminToken), env, NOW)).json()) as {
      more: Record<string, number>;
    };
    expect(before.more).toEqual({ pass10m: 5, pass1h: 15, passTonight: 30, sound: 3, boost: 5 });

    for (const bad of [
      { pass10m: 0, pass1h: 15, passTonight: 30, sound: 3, boost: 5 },
      { pass10m: 5, pass1h: 1.5, passTonight: 30, sound: 3, boost: 5 },
      { pass10m: 5, pass1h: 15, passTonight: 30, sound: 3 },
      { pass10m: 5, pass1h: 15, passTonight: 30, sound: 3, boost: 10001 },
    ]) {
      expect((await handle(req("PUT", "/admin/settings/more", adminToken, bad), env, NOW)).status).toBe(400);
    }
    const put = await handle(
      req("PUT", "/admin/settings/more", adminToken, { pass10m: 6, pass1h: 16, passTonight: 31, sound: 4, boost: 7 }),
      env,
      NOW,
    );
    expect(put.status).toBe(200);

    const token = await login();
    fund(42, 100_000);
    const body = (await (
      await handle(req("POST", "/api/more/boost", token, { requestId: "req-price-01", username: "quiet" }), makeEnv(db), NOW)
    ).json()) as { priceTokens: number };
    expect(body.priceTokens).toBe(7);
  });
});
