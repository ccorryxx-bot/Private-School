import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { decideTopup, debitForPurchase } from "../src/lib/wallet";
import { ADMIN_A, ADMIN_B, buildInitData, FakeTgApi, makeDeps, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const DASHBOARD_PASSWORD = "test-dashboard-password-at-least-long";

let db: SqliteD1;
let env: Env;
let api: FakeTgApi;
/** The shared admin bot (admin-router). The payment notice goes ONLY through this client. */
let routerApi: FakeTgApi;

beforeEach(() => {
  db = new SqliteD1();
  env = makeEnv(db);
  api = new FakeTgApi();
  routerApi = new FakeTgApi();
});

function seedVideo(id: string, price = 5000): void {
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, is_published, created_at)
     VALUES ('${id}', 'Video ${id}', ${price}, 'MMK', 100, 10, 100,
             'full/${id}.mp4', 'blur/${id}.mp4', NULL, 1, ${NOW})`,
  );
}

function setBalance(tgId: number, amountMmk: number): void {
  db.exec(`UPDATE users SET balance_mmk = ${amountMmk} WHERE tg_id = ${tgId}`);
}

const balanceOf = (tgId = 42) =>
  db.row<{ balance_mmk: number }>("SELECT balance_mmk FROM users WHERE tg_id = ?1", tgId)?.balance_mmk;

async function login(id = 42, at = NOW): Promise<string> {
  const initData = buildInitData(userFields(id, at - 5));
  const res = await handle(
    new Request("https://api.test/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData }),
    }),
    env,
    at,
    makeDeps(api),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function createTopup(token: string | null, body: unknown, at = NOW): Promise<Response> {
  return handle(
    new Request("https://api.test/api/topups", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(
        body && typeof body === "object" && !("provider" in body) ? { provider: "wave", ...body } : body,
      ),
    }),
    env,
    at,
    makeDeps(api, routerApi),
  );
}

async function topupState(token: string | null, id: number, at = NOW): Promise<Response> {
  return handle(
    new Request(`https://api.test/api/topups/${id}/state`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }),
    env,
    at,
    makeDeps(api),
  );
}

async function wallet(token: string | null, at = NOW): Promise<Response> {
  return handle(
    new Request("https://api.test/api/wallet", {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }),
    env,
    at,
    makeDeps(api),
  );
}

async function buy(token: string, videoId: string, at = NOW): Promise<Response> {
  return handle(
    new Request("https://api.test/api/pay", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ videoId }),
    }),
    env,
    at,
    makeDeps(api),
  );
}

describe("POST /api/topups", () => {
  it("requires auth and rejects banned users", async () => {
    expect((await createTopup(null, { amountMmk: 5000, txnId: "11001" })).status).toBe(401);

    const token = await login();
    db.exec("UPDATE users SET is_banned = 1 WHERE tg_id = 42");
    const res = await createTopup(token, { amountMmk: 5000, txnId: "11001" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "banned" });
    expect(db.row("SELECT COUNT(*) AS n FROM topups")?.n).toBe(0);
  });

  it("creates a pending top-up with trimmed txn, caller bot_id, and notifies both admins through the router bot with ps_ok/ps_no buttons", async () => {
    const token = await login();

    const res = await createTopup(token, { amountMmk: 20000, txnId: "  77701 " });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { topupId: number; status: string; amountMmk: number; balanceMmk: number };
    expect(body).toMatchObject({ status: "pending", amountMmk: 20000, balanceMmk: 0 });

    const row = db.row<{ txn_ref: string; amount_mmk: number; bot_id: number; status: string }>(
      "SELECT txn_ref, amount_mmk, bot_id, status FROM topups WHERE id = ?1",
      body.topupId,
    );
    expect(row).toEqual({ txn_ref: "77701", amount_mmk: 20000, bot_id: 123456, status: "pending" });

    // Pending money has not moved yet.
    expect(balanceOf()).toBe(0);
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries")?.n).toBe(0);

    // Notice goes through the shared admin bot only; the main bot sends nothing.
    expect(api.sent).toHaveLength(0);
    expect(routerApi.sent.map((s) => s.chatId)).toEqual([ADMIN_A, ADMIN_B]);
    for (const msg of routerApi.sent) {
      expect(msg.text.startsWith("Payment Request Received!\n\n")).toBe(true);
      expect(msg.text).toContain(`Top-up #${body.topupId}`);
      expect(msg.text).toContain("20000");
      expect(msg.text).toContain("77701");
      expect(msg.opts?.buttons?.[0]?.map((b) => b.callback_data)).toEqual([
        `ps_ok:${body.topupId}`,
        `ps_no:${body.topupId}`,
      ]);
    }
  });

  it("still succeeds when admin notification fails", async () => {
    routerApi.blockedUsers.add(ADMIN_A);
    routerApi.blockedUsers.add(ADMIN_B);
    const token = await login();
    const res = await createTopup(token, { amountMmk: 5000, txnId: "11007" });
    expect(res.status).toBe(201);
    expect(db.row<{ status: string }>("SELECT status FROM topups")?.status).toBe("pending");
  });

  it("still succeeds, and never falls back to the main bot, when no router bot is configured", async () => {
    const token = await login();
    const res = await handle(
      new Request("https://api.test/api/topups", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ provider: "wave", amountMmk: 5000, txnId: "11007" }),
      }),
      env,
      NOW,
      makeDeps(api, null),
    );
    expect(res.status).toBe(201);
    expect(api.sent).toHaveLength(0);
  });

  it("rejects amounts outside the documented bounds and non-integers", async () => {
    const token = await login();
    for (const amountMmk of [0, 999, 1_000_001, -5000, 5000.5, "5000", null, undefined]) {
      const res = await createTopup(token, { amountMmk, txnId: "11002" });
      expect(res.status, String(amountMmk)).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_amount" });
    }
    expect(db.row("SELECT COUNT(*) AS n FROM topups")?.n).toBe(0);

    // The boundaries themselves are accepted (spaced past the rate limit).
    expect((await createTopup(token, { amountMmk: 1000, txnId: "11006" })).status).toBe(201);
    expect((await createTopup(token, { amountMmk: 1_000_000, txnId: "11005" }, NOW + 61)).status).toBe(201);
  });

  it("rejects txn ids that are not plain numbers (Wave) with txn_digits_only", async () => {
    const token = await login();
    for (const provider of ["wave"]) {
      for (const txnId of ["ab12", "has space", "12 34 56", "12-34-56", "TOP1234", "bad!chars#", "12a45", "١٢٣٤٥", "၁၂၃၄၅", "1234.5"]) {
        const res = await createTopup(token, { provider, amountMmk: 5000, txnId });
        expect(res.status, `${provider} ${txnId}`).toBe(400);
        expect(await res.json()).toEqual({ error: "txn_digits_only" });
      }
    }
    expect(db.row("SELECT COUNT(*) AS n FROM topups")?.n).toBe(0);
    expect(routerApi.sent).toHaveLength(0);
  });

  it("rejects empty, too short, too long and non-string txn ids with bad_txn_id", async () => {
    const token = await login();
    for (const txnId of ["", "   ", "123", "1".repeat(65), 12345, null]) {
      const res = await createTopup(token, { amountMmk: 5000, txnId });
      expect(res.status, String(txnId)).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_txn_id" });
    }
    expect(db.row("SELECT COUNT(*) AS n FROM topups")?.n).toBe(0);
  });

  it("accepts a digits-only Wave txn id, trims whitespace, and rejects kbz (D149)", async () => {
    const token = await login();
    expect((await createTopup(token, { provider: "wave", amountMmk: 5000, txnId: " \n 44556 \t" })).status).toBe(201);
    expect(db.row<{ txn_ref: string; provider: string }>("SELECT txn_ref, provider FROM topups")).toEqual({
      txn_ref: "44556",
      provider: "wave",
    });
    expect((await createTopup(token, { provider: "kbz", amountMmk: 5000, txnId: "1".repeat(64) }, NOW + 61)).status).toBe(400);
  });

  it("rejects replays globally: same top-up txn, another user, and legacy entitlement txns", async () => {
    const tokenA = await login(42);
    expect((await createTopup(tokenA, { amountMmk: 5000, txnId: "90001" })).status).toBe(201);

    const again = await createTopup(tokenA, { amountMmk: 7000, txnId: " 90001 " }, NOW + 120);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "duplicate_txn" });

    const tokenB = await login(43, NOW + 180);
    const other = await createTopup(tokenB, { amountMmk: 5000, txnId: "90001" }, NOW + 180);
    expect(other.status).toBe(409);
    expect(await other.json()).toEqual({ error: "duplicate_txn" });

    // A legacy per-video purchase txn stays burned too.
    seedVideo("v1");
    db.exec(
      `INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at)
       VALUES (43, 'v1', 'pending', '90002', 5000, ${NOW})`,
    );
    const legacy = await createTopup(tokenB, { amountMmk: 5000, txnId: "90002" }, NOW + 300);
    expect(legacy.status).toBe(409);
    expect(await legacy.json()).toEqual({ error: "duplicate_txn" });
    expect(db.row("SELECT COUNT(*) AS n FROM topups")?.n).toBe(1);
  });

  it("rate-limits a second top-up within 60 seconds", async () => {
    const token = await login();
    expect((await createTopup(token, { amountMmk: 5000, txnId: "11009" })).status).toBe(201);

    const limited = await createTopup(token, { amountMmk: 5000, txnId: "11010" }, NOW + 30);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });

    expect((await createTopup(token, { amountMmk: 5000, txnId: "11010" }, NOW + 61)).status).toBe(201);
  });
});

describe("top-up decisions and state polling", () => {
  it("confirm credits exactly once with a ledger row; a second decision is a no-op", async () => {
    const token = await login();
    const created = (await (await createTopup(token, { amountMmk: 20000, txnId: "11003" })).json()) as {
      topupId: number;
    };

    const before = (await (await topupState(token, created.topupId)).json()) as {
      status: string;
      amountMmk: number;
      balanceMmk: number;
    };
    expect(before).toMatchObject({ status: "pending", amountMmk: 20000, balanceMmk: 0 });

    const decided = await decideTopup(env.DB, created.topupId, "confirmed", ADMIN_A, NOW + 10);
    // D123: first top-up doubles (20000 credit + 20000 bonus).
    expect(decided).toMatchObject({ ok: true, balanceAfterMmk: 40000, firstBonusMmk: 20000 });
    expect(balanceOf()).toBe(40000);
    expect(
      db.row<{ kind: string; amount_mmk: number; balance_after_mmk: number; ref_type: string; ref_id: number }>(
        "SELECT kind, amount_mmk, balance_after_mmk, ref_type, ref_id FROM wallet_entries",
      ),
    ).toEqual({
      kind: "topup",
      amount_mmk: 20000,
      balance_after_mmk: 20000,
      ref_type: "topup",
      ref_id: created.topupId,
    });

    const second = await decideTopup(env.DB, created.topupId, "confirmed", ADMIN_B, NOW + 20);
    expect(second).toEqual({ ok: false, reason: "not_pending", status: "confirmed" });
    expect(balanceOf()).toBe(40000);
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries")?.n).toBe(2); // topup + first_bonus

    const after = (await (await topupState(token, created.topupId, NOW + 30)).json()) as {
      status: string;
      balanceMmk: number;
    };
    expect(after).toMatchObject({ status: "confirmed", balanceMmk: 40000, firstBonusMmk: 20000 });
  });

  it("racing confirms settle exactly once at the module layer", async () => {
    const token = await login();
    const created = (await (await createTopup(token, { amountMmk: 30000, txnId: "11011" })).json()) as {
      topupId: number;
    };

    const [a, b] = await Promise.all([
      decideTopup(env.DB, created.topupId, "confirmed", ADMIN_A, NOW + 10),
      decideTopup(env.DB, created.topupId, "confirmed", ADMIN_B, NOW + 10),
    ]);
    expect([a, b].filter((r) => r.ok)).toHaveLength(1);
    expect(balanceOf()).toBe(60000); // D123 x2, granted once despite the race
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries WHERE kind = 'first_bonus'")?.n).toBe(1);
  });

  it("reject credits nothing and writes no ledger row", async () => {
    const token = await login();
    const created = (await (await createTopup(token, { amountMmk: 8000, txnId: "11012" })).json()) as {
      topupId: number;
    };

    const decided = await decideTopup(env.DB, created.topupId, "rejected", ADMIN_A, NOW + 10);
    expect(decided).toMatchObject({ ok: true, balanceAfterMmk: null });
    expect(balanceOf()).toBe(0);
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries")?.n).toBe(0);

    const state = (await (await topupState(token, created.topupId, NOW + 20)).json()) as { status: string };
    expect(state.status).toBe("rejected");
  });

  it("state is ownership-scoped: another user's id and missing ids 404, anon 401", async () => {
    const tokenA = await login(42);
    const created = (await (await createTopup(tokenA, { amountMmk: 5000, txnId: "11008" })).json()) as {
      topupId: number;
    };

    expect((await topupState(null, created.topupId)).status).toBe(401);
    const tokenB = await login(43);
    expect((await topupState(tokenB, created.topupId)).status).toBe(404);
    expect((await topupState(tokenA, 999999)).status).toBe(404);
    expect((await topupState(tokenA, created.topupId)).status).toBe(200);
  });

  it("a confirmed top-up funds a balance buy end to end", async () => {
    seedVideo("v1");
    const token = await login();
    const created = (await (await createTopup(token, { amountMmk: 20000, txnId: "11004" })).json()) as {
      topupId: number;
    };
    await decideTopup(env.DB, created.topupId, "confirmed", ADMIN_A, NOW + 10);

    const res = await buy(token, "v1", NOW + 20);
    expect(res.status).toBe(201);
    expect(((await res.json()) as { balanceMmk: number }).balanceMmk).toBe(35000); // 40000 (D123 x2) - 5000
    expect(balanceOf()).toBe(35000);
  });
});

describe("GET /api/wallet", () => {
  it("requires auth, rejects banned users, and returns balance + payment info + latest top-up", async () => {
    expect((await wallet(null)).status).toBe(401);

    const token = await login();
    const empty = (await (await wallet(token)).json()) as {
      balanceMmk: number;
      paymentInfo: Record<string, string>;
      latestTopup: unknown;
    };
    expect(empty.balanceMmk).toBe(0);
    expect(empty.latestTopup).toBeNull();
    expect(empty.paymentInfo).toEqual({
      btcAddress: "bc1pkt0yasd7y5pyu895uhdhh7sw80r8mjpsc7e89yu4jxh5q5j83lrqhpfxj2",
      usdtAddress: "0x57c3ec7df0439739463bbabc2f1f817f1cb93f50",
      usdtRateMmk: 4500,
      waveLabel: "",
      waveNumber: "",
      instructions: "",
    });

    const created = (await (await createTopup(token, { amountMmk: 12345, txnId: "11013" })).json()) as {
      topupId: number;
    };
    const after = (await (await wallet(token, NOW + 10)).json()) as {
      latestTopup: { id: number; status: string; amountMmk: number; createdAt: number } | null;
    };
    expect(after.latestTopup).toEqual({
      id: created.topupId,
      status: "pending",
      amountMmk: 12345,
      createdAt: NOW,
    });

    db.exec("UPDATE users SET is_banned = 1 WHERE tg_id = 42");
    expect((await wallet(token, NOW + 20)).status).toBe(403);
  });
});

describe("concurrent buys cannot overdraw", () => {
  it("two buys for the same video with balance for one: exactly one wins", async () => {
    seedVideo("v1");
    const token = await login();
    setBalance(42, 6000);

    const [a, b] = await Promise.all([
      debitForPurchase(env.DB, { tgId: 42, videoId: "v1", price: 5000, botId: 123456, now: NOW }),
      debitForPurchase(env.DB, { tgId: 42, videoId: "v1", price: 5000, botId: 123456, now: NOW }),
    ]);
    expect([a, b].filter((r) => r.ok)).toHaveLength(1);
    const loser = [a, b].find((r) => !r.ok);
    expect(loser && !loser.ok && (loser.reason === "insufficient_balance" || loser.reason === "already_open")).toBe(true);
    expect(balanceOf()).toBe(1000);
    expect(db.row("SELECT COUNT(*) AS n FROM entitlements")?.n).toBe(1);
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries WHERE kind = 'purchase'")?.n).toBe(1);
    void token;
  });

  it("two buys for different videos with balance for one: exactly one wins, ledger stays consistent", async () => {
    seedVideo("v1");
    seedVideo("v2");
    await login();
    setBalance(42, 6000);

    const [a, b] = await Promise.all([
      debitForPurchase(env.DB, { tgId: 42, videoId: "v1", price: 5000, botId: 123456, now: NOW }),
      debitForPurchase(env.DB, { tgId: 42, videoId: "v2", price: 5000, botId: 123456, now: NOW }),
    ]);
    expect([a, b].filter((r) => r.ok)).toHaveLength(1);
    expect(balanceOf()).toBe(1000);
    const ledgerSum = db.row<{ s: number }>(
      "SELECT COALESCE(SUM(amount_mmk), 0) AS s FROM wallet_entries WHERE tg_id = 42",
    )?.s;
    expect(ledgerSum).toBe(-5000);
    expect(db.row("SELECT COUNT(*) AS n FROM entitlements")?.n).toBe(1);
  });
});

describe("/admin/settings/payment", () => {
  const devEnv = () => makeEnv(db, { ADMIN_DEV_MODE: "true", ENVIRONMENT: "development" });
  const passwordEnv = () => makeEnv(db, { ADMIN_DASHBOARD_PASSWORD: DASHBOARD_PASSWORD });

  async function settings(method: string, e: Env, opts: { token?: string; body?: unknown } = {}): Promise<Response> {
    return handle(
      new Request("https://api.test/admin/settings/payment", {
        method,
        headers: {
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      }),
      e,
      NOW,
      makeDeps(api),
    );
  }

  it("401s without a valid admin session", async () => {
    expect((await settings("GET", passwordEnv())).status).toBe(401);
    expect((await settings("GET", passwordEnv(), { token: "v1.forged.sig" })).status).toBe(401);
    expect((await settings("PUT", passwordEnv(), { body: { waveLabel: "Wave" } })).status).toBe(401);
  });

  it("reads the seeded empty values and round-trips a dashboard save", async () => {
    const e = devEnv();
    const initial = (await (await settings("GET", e)).json()) as { paymentInfo: Record<string, string> };
    expect(initial.paymentInfo).toEqual({
      btcAddress: "bc1pkt0yasd7y5pyu895uhdhh7sw80r8mjpsc7e89yu4jxh5q5j83lrqhpfxj2",
      usdtAddress: "0x57c3ec7df0439739463bbabc2f1f817f1cb93f50",
      usdtRateMmk: 4500,
      waveLabel: "",
      waveNumber: "",
      instructions: "",
    });

    const info = {
      btcAddress: "bc1pkt0yasd7y5pyu895uhdhh7sw80r8mjpsc7e89yu4jxh5q5j83lrqhpfxj2",
      usdtAddress: "0x57c3ec7df0439739463bbabc2f1f817f1cb93f50",
      usdtRateMmk: 4600,
      waveLabel: "WavePay · Kyaw",
      waveNumber: "09-777654321",
      instructions: "ငွေလွှဲပြီးရင် txn id ထည့်ပါ",
    };
    const saved = await settings("PUT", e, { body: info });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { paymentInfo: unknown }).paymentInfo).toEqual(info);

    const reread = (await (await settings("GET", e)).json()) as { paymentInfo: unknown };
    expect(reread.paymentInfo).toEqual(info);

    // And the mini app wallet endpoint serves the same values.
    const token = await login();
    const w = (await (await wallet(token)).json()) as { paymentInfo: unknown };
    expect(w.paymentInfo).toEqual(info);
  });

  it("validates caps and types, leaving stored values untouched on failure", async () => {
    const e = devEnv();
    await settings("PUT", e, { body: { waveLabel: "WavePay" } });

    const tooLong = await settings("PUT", e, { body: { waveLabel: "x".repeat(65) } });
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toEqual({ error: "bad_settings" });

    const nonString = await settings("PUT", e, { body: { waveNumber: 12345 } });
    expect(nonString.status).toBe(400);
    expect(await nonString.json()).toEqual({ error: "bad_settings" });

    const tooLongInstructions = await settings("PUT", e, { body: { instructions: "y".repeat(1001) } });
    expect(tooLongInstructions.status).toBe(400);

    const reread = (await (await settings("GET", e)).json()) as { paymentInfo: { waveLabel: string } };
    expect(reread.paymentInfo.waveLabel).toBe("WavePay");
  });

  it("trims values and stores missing fields as empty on a full-form save", async () => {
    const e = devEnv();
    const res = await settings("PUT", e, { body: { waveLabel: "  WavePay  ", instructions: "  hi  " } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { paymentInfo: Record<string, unknown> }).paymentInfo).toEqual({
      btcAddress: "bc1pkt0yasd7y5pyu895uhdhh7sw80r8mjpsc7e89yu4jxh5q5j83lrqhpfxj2",
      usdtAddress: "0x57c3ec7df0439739463bbabc2f1f817f1cb93f50",
      usdtRateMmk: 4500,
      waveLabel: "WavePay",
      waveNumber: "",
      instructions: "hi",
    });
  });

  it("a real dashboard login token authorizes the same endpoints", async () => {
    const e = passwordEnv();
    const loginRes = await handle(
      new Request("https://api.test/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: DASHBOARD_PASSWORD }),
      }),
      e,
      NOW,
      makeDeps(api),
    );
    expect(loginRes.status).toBe(200);
    const { token } = (await loginRes.json()) as { token: string };

    expect((await settings("GET", e, { token })).status).toBe(200);
    expect((await settings("PUT", e, { token, body: { waveNumber: "09-111" } })).status).toBe(200);
  });
});

describe("D86 tokens only (legacy D33 rows still confirm), auto-cancel and the admin queue", () => {
  /** A direct-pay row created before D86: seeded, since the API now rejects videoId. */
  function seedLegacyDirectPay(videoId: string, amountMmk: number, txnRef: string, provider = "kbz"): number {
    db.exec(
      `INSERT INTO topups (tg_id, bot_id, amount_mmk, txn_ref, status, created_at, provider, video_id)
       VALUES (42, NULL, ${amountMmk}, '${txnRef}', 'pending', ${NOW}, '${provider}', '${videoId}')`,
    );
    return Number(db.row<{ id: number }>("SELECT id FROM topups WHERE txn_ref = ?1", txnRef)?.id);
  }
  const passwordEnv = () => makeEnv(db, { ADMIN_DASHBOARD_PASSWORD: DASHBOARD_PASSWORD });

  async function adminToken(e: Env): Promise<string> {
    const res = await handle(
      new Request("https://api.test/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: DASHBOARD_PASSWORD }),
      }),
      e,
      NOW,
      makeDeps(api),
    );
    return ((await res.json()) as { token: string }).token;
  }

  async function adminCall(e: Env, token: string | null, method: string, path: string, body?: unknown, at = NOW) {
    return handle(
      new Request(`https://api.test${path}`, {
        method,
        headers: {
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
      e,
      at,
      makeDeps(api),
    );
  }

  it("requires a provider on every request", async () => {
    const token = await login();
    const res = await createTopup(token, { amountMmk: 5000, txnId: "12001", provider: "visa" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad_provider" });
  });

  it("direct MMK video payment is rejected tokens_only; a legacy pending row still confirms and buys", async () => {
    seedVideo("v1", 5000);
    const token = await login();
    const res = await createTopup(token, { videoId: "v1", amountMmk: 5000, txnId: "12002", provider: "wave" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "tokens_only" });
    expect(db.row("SELECT COUNT(*) AS n FROM topups")?.n).toBe(0);

    const topupId = seedLegacyDirectPay("v1", 5000, "2002", "wave");
    const decided = await decideTopup(env.DB, topupId, "confirmed", ADMIN_A, NOW + 30);
    expect(decided).toMatchObject({ ok: true, purchase: { ok: true }, balanceAfterMmk: 0 });
    expect(balanceOf()).toBe(0);
    expect(db.row("SELECT status FROM entitlements WHERE tg_id = 42 AND video_id = 'v1'")?.status).toBe("active");
    const kinds = db.raw.prepare("SELECT kind, amount_mmk FROM wallet_entries ORDER BY id").all();
    expect(kinds).toEqual([
      { kind: "topup", amount_mmk: 5000 },
      { kind: "purchase", amount_mmk: -5000 },
    ]);

    const state = (await (await topupState(token, topupId, NOW + 40)).json()) as {
      status: string;
      videoState: string;
    };
    expect(state).toMatchObject({ status: "confirmed", videoState: "active" });
  });

  it("legacy direct pay leaves an existing balance untouched", async () => {
    seedVideo("v1", 5000);
    const token = await login();
    setBalance(42, 2000);
    const topupId = seedLegacyDirectPay("v1", 5000, "2005");
    await decideTopup(env.DB, topupId, "confirmed", ADMIN_A, NOW + 30);
    expect(balanceOf()).toBe(2000);
  });

  it("if the buy cannot complete the credit stays as balance (money is never lost)", async () => {
    seedVideo("v1", 5000);
    const token = await login();
    const created = { topupId: seedLegacyDirectPay("v1", 5000, "2006") };
    setBalance(42, 9000);
    expect((await buy(token, "v1", NOW + 5)).status).toBe(201); // opens an entitlement via wallet first
    const decided = await decideTopup(env.DB, created.topupId, "confirmed", ADMIN_A, NOW + 30);
    expect(decided).toMatchObject({ ok: true, purchase: { ok: false, reason: "already_open" } });
    expect(balanceOf()).toBe(9000 - 5000 + 5000);
  });

  it("rejects every direct video payment, pending or not (D86)", async () => {
    seedVideo("v1", 5000);
    const token = await login();
    seedLegacyDirectPay("v1", 5000, "2003");
    const dup = await createTopup(token, { videoId: "v1", txnId: "12004" }, NOW + 61);
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ error: "tokens_only" });
  });

  it("auto-cancels after 10 minutes: poll reports cancelled, an admin can no longer confirm, no money moves", async () => {
    const token = await login();
    const created = (await (await createTopup(token, { amountMmk: 5000, txnId: "12009" })).json()) as { topupId: number };

    const early = (await (await topupState(token, created.topupId, NOW + 599)).json()) as { status: string };
    expect(early.status).toBe("pending");
    const late = (await (await topupState(token, created.topupId, NOW + 600)).json()) as { status: string };
    expect(late.status).toBe("cancelled");

    const decided = await decideTopup(env.DB, created.topupId, "confirmed", ADMIN_A, NOW + 601);
    expect(decided).toEqual({ ok: false, reason: "not_pending", status: "cancelled" });
    expect(balanceOf()).toBe(0);
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries")?.n).toBe(0);
    expect(db.row("SELECT decided_by FROM topups WHERE id = ?1", created.topupId)?.decided_by).toBeNull();
  });

  it("a rejected or cancelled request frees its txn id (and is not rate-limited)", async () => {
    const token = await login();
    const first = (await (await createTopup(token, { amountMmk: 5000, txnId: "10001" })).json()) as { topupId: number };
    await decideTopup(env.DB, first.topupId, "rejected", ADMIN_A, NOW + 5);
    expect((await createTopup(token, { amountMmk: 5000, txnId: " 10001 " }, NOW + 10)).status).toBe(201);

    // a still-live txn stays blocked
    const tokenB = await login(43);
    expect((await createTopup(tokenB, { amountMmk: 5000, txnId: "10001" }, NOW + 20)).status).toBe(409);

    // cancelled by timeout frees it too
    expect((await createTopup(tokenB, { amountMmk: 5000, txnId: "10001" }, NOW + 700)).status).toBe(201);
  });

  it("admin queue: needs auth, lists account/provider/txn/video/tier/photo/amount, confirm unlocks and is exactly-once", async () => {
    const e = passwordEnv();
    db.exec(
      `INSERT INTO profiles (id, name, pic_key, label, sort_order, created_at)
       VALUES ('p1', 'Mya', 'profiles/p1-x.jpg', 'classic', 0, ${NOW})`,
    );
    seedVideo("v1", 5000);
    db.exec("UPDATE videos SET profile_id = 'p1' WHERE id = 'v1'");
    const token = await login();
    const created = { topupId: seedLegacyDirectPay("v1", 5000, "2008", "kbz") };

    expect((await adminCall(e, null, "GET", "/admin/topups")).status).toBe(401);
    const adminTok = await adminToken(e);
    const listed = (await (await adminCall(e, adminTok, "GET", "/admin/topups", undefined, NOW + 100)).json()) as {
      payments: Array<Record<string, unknown>>;
    };
    expect(listed.payments).toHaveLength(1);
    expect(listed.payments[0]).toMatchObject({
      id: created.topupId,
      kind: "video",
      amountMmk: 5000,
      provider: "kbz",
      txnRef: "2008",
      account: { tgId: 42 },
      video: { id: "v1", title: "Video v1", label: "classic", profilePicUrl: expect.stringMatching(/^\/profile-pic\/p1\?v=[a-z0-9]+$/) },
      secondsLeft: 500,
    });

    const bad = await adminCall(e, adminTok, "POST", `/admin/topups/${created.topupId}/decision`, { decision: "maybe" });
    expect(bad.status).toBe(400);

    const ok = await adminCall(e, adminTok, "POST", `/admin/topups/${created.topupId}/decision`, { decision: "confirmed" }, NOW + 110);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: "confirmed", videoUnlocked: true });
    expect(db.row("SELECT decided_by FROM topups WHERE id = ?1", created.topupId)?.decided_by).toBe(0);
    const again = await adminCall(e, adminTok, "POST", `/admin/topups/${created.topupId}/decision`, { decision: "confirmed" }, NOW + 120);
    expect(again.status).toBe(409);
    expect(api.sent.some((m) => m.chatId === 42 && m.text === "Payment confirmed. Video unlocked.")).toBe(true);
  });

  it("admin queue drops auto-cancelled rows and a late confirm is refused", async () => {
    const e = passwordEnv();
    const token = await login();
    const created = (await (await createTopup(token, { amountMmk: 5000, txnId: "12007" })).json()) as { topupId: number };
    const adminTok = await adminToken(e);
    const listed = (await (await adminCall(e, adminTok, "GET", "/admin/topups", undefined, NOW + 700)).json()) as {
      payments: unknown[];
    };
    expect(listed.payments).toHaveLength(0);
    const late = await adminCall(e, adminTok, "POST", `/admin/topups/${created.topupId}/decision`, { decision: "confirmed" }, NOW + 701);
    expect(late.status).toBe(409);
    expect(balanceOf()).toBe(0);
  });
});

describe("POST /api/tip (D93)", () => {
  async function tip(token: string, body: unknown): Promise<Response> {
    return handle(
      new Request("https://api.test/api/tip", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      env,
      NOW,
      makeDeps(api),
    );
  }

  it("debits tokens through the ledger and refuses overdraw", async () => {
    const token = await login();
    setBalance(42, 30_000);
    const ok = await tip(token, { tokens: 20 });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { balanceMmk: number }).balanceMmk).toBe(24_000);
    expect(balanceOf()).toBe(24_000);
    const entry = db.row<{ kind: string; amount_mmk: number; balance_after_mmk: number }>(
      "SELECT kind, amount_mmk, balance_after_mmk FROM wallet_entries WHERE tg_id = 42 ORDER BY id DESC LIMIT 1",
    );
    expect(entry).toMatchObject({ kind: "tip", amount_mmk: -6_000, balance_after_mmk: 24_000 });

    const broke = await tip(token, { tokens: 100 });
    expect(broke.status).toBe(409);
    expect(balanceOf()).toBe(24_000);
  });

  it("rejects bad token amounts", async () => {
    const token = await login();
    setBalance(42, 30_000);
    for (const tokens of [0, -5, 1.5, 5001, "20"]) {
      expect((await tip(token, { tokens })).status).toBe(400);
    }
    expect(balanceOf()).toBe(30_000);
  });
});
