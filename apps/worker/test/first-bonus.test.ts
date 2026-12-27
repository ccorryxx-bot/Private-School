import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { handleStarPaid } from "../src/bot/stars";
import { decideTopup, getBalance, settleStarOrder, type StarOrder } from "../src/lib/wallet";
import { ADMIN_A, buildInitData, FakeTgApi, makeDeps, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const ORIGIN = "https://app.example.test";
const ADMIN_PASSWORD = "test-dashboard-password";

let db: SqliteD1;

beforeEach(() => {
  db = new SqliteD1();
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

function seedUser(tgId = 42): void {
  db.exec(`INSERT OR IGNORE INTO users (tg_id, first_seen_at) VALUES (${tgId}, ${NOW})`);
}

function seedTopup(id: number, amountMmk: number, tgId = 42, videoId: string | null = null): void {
  seedUser(tgId);
  db.exec(
    `INSERT INTO topups (id, tg_id, amount_mmk, txn_ref, status, created_at, provider, video_id)
     VALUES (${id}, ${tgId}, ${amountMmk}, 'TXN${id}', 'pending', ${NOW}, 'kbz', ${
       videoId ? `'${videoId}'` : "NULL"
     })`,
  );
}

function seedStarOrder(id: number, amountMmk: number, tgId = 42): StarOrder {
  seedUser(tgId);
  db.exec(
    `INSERT INTO star_orders (id, tg_id, stars, amount_mmk, created_at)
     VALUES (${id}, ${tgId}, ${Math.ceil(amountMmk / 80)}, ${amountMmk}, ${NOW})`,
  );
  return db.row<StarOrder>("SELECT * FROM star_orders WHERE id = ?1", id)!;
}

const balanceOf = (tgId = 42) =>
  db.row<{ balance_mmk: number }>("SELECT balance_mmk FROM users WHERE tg_id = ?1", tgId)
    ?.balance_mmk;
const bonusRows = () =>
  db.row<{ n: number }>("SELECT COUNT(*) AS n FROM wallet_entries WHERE kind = 'first_bonus'")?.n;
const setPercent = (percent: number) =>
  db.exec(
    `INSERT INTO settings (key, value, updated_at) VALUES ('first_bonus_percent', '${percent}', ${NOW})
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  );

describe("first top-up bonus (D123)", () => {
  it("manual first top-up doubles with a first_bonus ledger row; second gets none", async () => {
    seedTopup(1, 25_500); // 90 tk pack: creditFor = 27000
    const first = await decideTopup(makeEnv(db).DB, 1, "confirmed", ADMIN_A, NOW + 10);
    expect(first).toMatchObject({ ok: true, balanceAfterMmk: 54_000, firstBonusMmk: 27_000 });
    expect(balanceOf()).toBe(54_000);
    expect(
      db.row(
        "SELECT kind, amount_mmk, balance_after_mmk, ref_type, ref_id FROM wallet_entries WHERE kind = 'first_bonus'",
      ),
    ).toEqual({
      kind: "first_bonus",
      amount_mmk: 27_000,
      balance_after_mmk: 54_000,
      ref_type: "topup",
      ref_id: 1,
    });
    expect(
      db.row<{ balance_after_mmk: number }>(
        "SELECT balance_after_mmk FROM wallet_entries WHERE kind = 'topup'",
      )?.balance_after_mmk,
    ).toBe(27_000);

    seedTopup(2, 25_500);
    const second = await decideTopup(makeEnv(db).DB, 2, "confirmed", ADMIN_A, NOW + 20);
    expect(second).toMatchObject({ ok: true, balanceAfterMmk: 81_000, firstBonusMmk: 0 });
    expect(bonusRows()).toBe(1);
  });

  it("Stars first top-up doubles; redelivery and a second order grant nothing more", async () => {
    const env = makeEnv(db);
    const api = new FakeTgApi();
    const order = seedStarOrder(1, 25_500);
    const paid = (charge: string) =>
      handleStarPaid(
        {
          currency: "XTR",
          total_amount: order.stars,
          invoice_payload: "star:1",
          telegram_payment_charge_id: charge,
        },
        42,
        env,
        makeDeps(api),
        NOW,
      );
    await paid("a");
    expect(await getBalance(makeEnv(db).DB, 42)).toBe(54_000);
    expect(api.sent.map((s) => s.text)).toContain("🎁 First top-up bonus: +90 Token added.");
    await paid("a"); // redelivered update: no-op
    expect(await getBalance(makeEnv(db).DB, 42)).toBe(54_000);

    const second = seedStarOrder(2, 25_500);
    const settled = await settleStarOrder(makeEnv(db).DB, second, "b", NOW + 10);
    expect(settled.firstBonusMmk).toBe(0);
    expect(await getBalance(makeEnv(db).DB, 42)).toBe(81_000);
    expect(bonusRows()).toBe(1);
  });

  it("a user who topped up before D123 is ineligible (DTO and grant)", async () => {
    const token = await login();
    db.exec(
      `INSERT INTO wallet_entries (tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at)
       VALUES (42, 'topup', 30000, 30000, 'topup', 99, ${NOW - 1000})`,
    );
    const wallet = (await (
      await handle(req("GET", "/api/wallet", token), makeEnv(db), NOW)
    ).json()) as { firstBonus: { eligible: boolean; percent: number } };
    expect(wallet.firstBonus).toEqual({ eligible: false, percent: 100 });

    seedTopup(1, 25_500);
    const decided = await decideTopup(makeEnv(db).DB, 1, "confirmed", ADMIN_A, NOW + 10);
    expect(decided).toMatchObject({ ok: true, firstBonusMmk: 0, balanceAfterMmk: 27_000 });
    expect(bonusRows()).toBe(0);
  });

  it("wallet DTO reports eligibility for a never-payer, gone after the bonus", async () => {
    const token = await login();
    const before = (await (
      await handle(req("GET", "/api/wallet", token), makeEnv(db), NOW)
    ).json()) as { firstBonus: { eligible: boolean; percent: number } };
    expect(before.firstBonus).toEqual({ eligible: true, percent: 100 });

    seedTopup(1, 9000);
    await decideTopup(makeEnv(db).DB, 1, "confirmed", ADMIN_A, NOW + 10);
    const after = (await (
      await handle(req("GET", "/api/wallet", token), makeEnv(db), NOW + 20)
    ).json()) as { firstBonus: { eligible: boolean; percent: number } };
    expect(after.firstBonus.eligible).toBe(false);
  });

  it("percent config: 50 grants half, 0 disables and still consumes the claim", async () => {
    setPercent(50);
    seedTopup(1, 54_000); // 200 tk pack: credit 60000, bonus 30000
    const half = await decideTopup(makeEnv(db).DB, 1, "confirmed", ADMIN_A, NOW + 10);
    expect(half).toMatchObject({ ok: true, firstBonusMmk: 30_000, balanceAfterMmk: 90_000 });

    setPercent(0);
    seedTopup(2, 54_000, 43);
    const off = await decideTopup(makeEnv(db).DB, 2, "confirmed", ADMIN_A, NOW + 10);
    expect(off).toMatchObject({ ok: true, firstBonusMmk: 0, balanceAfterMmk: 60_000 });
    // Raising the percent later never retro-grants: the claim is consumed.
    setPercent(100);
    seedTopup(3, 54_000, 43);
    const later = await decideTopup(makeEnv(db).DB, 3, "confirmed", ADMIN_A, NOW + 20);
    expect(later).toMatchObject({ ok: true, firstBonusMmk: 0 });
    expect(bonusRows()).toBe(1);
  });

  it("concurrent confirms of two first top-ups grant the bonus once", async () => {
    seedTopup(1, 25_500);
    seedTopup(2, 25_500);
    const [a, b] = await Promise.all([
      decideTopup(makeEnv(db).DB, 1, "confirmed", ADMIN_A, NOW + 10),
      decideTopup(makeEnv(db).DB, 2, "confirmed", ADMIN_A, NOW + 10),
    ]);
    const bonuses = [a, b].map((r) => (r.ok ? r.firstBonusMmk : -1)).sort();
    expect(bonuses).toEqual([0, 27_000]);
    expect(balanceOf()).toBe(27_000 * 3);
    expect(bonusRows()).toBe(1);
  });

  it("membership first consumes the claim with no bonus (check-in gate parity)", async () => {
    seedTopup(1, 115_000); // membership price
    const member = await decideTopup(makeEnv(db).DB, 1, "confirmed", ADMIN_A, NOW + 10);
    expect(member).toMatchObject({ ok: true, firstBonusMmk: 0, balanceAfterMmk: 0 });
    seedTopup(2, 25_500);
    const later = await decideTopup(makeEnv(db).DB, 2, "confirmed", ADMIN_A, NOW + 20);
    expect(later).toMatchObject({ ok: true, firstBonusMmk: 0, balanceAfterMmk: 27_000 });
    expect(bonusRows()).toBe(0);
  });

  it("admin percent: set, validate, auth, and grants use the new percent", async () => {
    const env = makeEnv(db, { ADMIN_DASHBOARD_PASSWORD: ADMIN_PASSWORD });
    const loginRes = await handle(
      req("POST", "/admin/login", undefined, { password: ADMIN_PASSWORD }),
      env,
      NOW,
    );
    expect(loginRes.status).toBe(200);
    const adminToken = ((await loginRes.json()) as { token: string }).token;

    expect((await handle(req("GET", "/admin/settings/first-bonus"), env, NOW)).status).toBe(401);
    const before = (await (
      await handle(req("GET", "/admin/settings/first-bonus", adminToken), env, NOW)
    ).json()) as { firstBonus: { percent: number } };
    expect(before.firstBonus.percent).toBe(100);

    for (const bad of [-1, 501, 1.5, "100", null]) {
      const res = await handle(
        req("PUT", "/admin/settings/first-bonus", adminToken, { percent: bad }),
        env,
        NOW,
      );
      expect(res.status).toBe(400);
    }
    const put = await handle(
      req("PUT", "/admin/settings/first-bonus", adminToken, { percent: 50 }),
      env,
      NOW,
    );
    expect(put.status).toBe(200);
    expect(((await put.json()) as { firstBonus: { percent: number } }).firstBonus.percent).toBe(50);

    seedTopup(1, 54_000);
    const decided = await decideTopup(makeEnv(db).DB, 1, "confirmed", ADMIN_A, NOW + 10);
    expect(decided).toMatchObject({ ok: true, firstBonusMmk: 30_000 });
  });
});
