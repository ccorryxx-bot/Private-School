import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { loungeDay } from "../src/lib/lounge";
import { buildInitData, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const DAY = 24 * 3600;
const ORIGIN = "https://app.example.test";
const ADMIN_PASSWORD = "checkin-admin-pw";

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

interface CheckinBody {
  checkin: {
    streakDay: number;
    claimedToday: boolean;
    gatedToday: boolean;
    canClaim: boolean;
    rewards: number[];
    todayReward: number;
    hasToppedUp: boolean;
  };
  creditedTokens: number;
  balanceMmk: number;
}

async function claim(token: string, now = NOW): Promise<CheckinBody> {
  const res = await handle(req("POST", "/api/lounge/checkin", token, {}), makeEnv(db), now);
  expect(res.status).toBe(200);
  return (await res.json()) as CheckinBody;
}

/** Seed a past checkin row `daysAgo` Yangon days before NOW. */
function seedCheckin(tgId: number, daysAgo: number, streakDay: number, gated = 0): void {
  const at = NOW - daysAgo * DAY;
  db.exec(
    `INSERT INTO checkins (day, tg_id, streak_day, tokens, gated, created_at)
     VALUES ('${loungeDay(at)}', ${tgId}, ${streakDay}, ${gated ? 0 : 1}, ${gated}, ${at})`,
  );
}

/** Simulate a confirmed top-up credit (the gate's ledger source). */
function markToppedUp(tgId: number): void {
  db.exec(
    `INSERT INTO wallet_entries (tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at)
     VALUES (${tgId}, 'topup', 30000, 30000, 'topup', 1, ${NOW - 1000})`,
  );
}

describe("daily check-in streak (D121)", () => {
  it("day 1 claim credits 1 tk with a checkin ledger row; repeat is a no-op", async () => {
    const token = await login();
    const first = await claim(token);
    expect(first.creditedTokens).toBe(1);
    expect(first.balanceMmk).toBe(300);
    expect(first.checkin).toMatchObject({
      streakDay: 1,
      claimedToday: true,
      gatedToday: false,
      canClaim: false,
      rewards: [1, 1, 2, 2, 3, 3, 7],
      todayReward: 1,
      hasToppedUp: false,
    });
    expect(
      db.row("SELECT kind, amount_mmk, balance_after_mmk, ref_type FROM wallet_entries WHERE tg_id = 42"),
    ).toEqual({ kind: "checkin", amount_mmk: 300, balance_after_mmk: 300, ref_type: "checkin" });

    const repeat = await claim(token);
    expect(repeat.creditedTokens).toBe(0);
    expect(repeat.balanceMmk).toBe(300);
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM wallet_entries")?.n).toBe(1);
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM checkins")?.n).toBe(1);
  });

  it("consecutive days advance; a missed day resets to day 1; day 7 wraps", async () => {
    const token = await login();
    seedCheckin(42, 1, 2);
    const day3 = await claim(token);
    expect(day3.checkin.streakDay).toBe(3);
    expect(day3.creditedTokens).toBe(2);

    const other = await login(43);
    seedCheckin(43, 2, 5); // claimed 2 days ago, missed yesterday
    const reset = await claim(other);
    expect(reset.checkin.streakDay).toBe(1);
    expect(reset.creditedTokens).toBe(1);

    const wrapper = await login(44);
    markToppedUp(44);
    seedCheckin(44, 1, 7);
    const wrapped = await claim(wrapper);
    expect(wrapped.checkin.streakDay).toBe(1);
    expect(wrapped.creditedTokens).toBe(1);
  });

  it("day 7 pays 7 tk for a topped-up user", async () => {
    const token = await login();
    markToppedUp(42);
    seedCheckin(42, 1, 6);
    const res = await claim(token);
    expect(res.checkin.streakDay).toBe(7);
    expect(res.creditedTokens).toBe(7);
    expect(res.balanceMmk).toBe(7 * 300);
  });

  it("gate: never-payer day 4 credits 0, streak preserved, top-up same day upgrades", async () => {
    const token = await login();
    seedCheckin(42, 1, 3);
    const gated = await claim(token);
    expect(gated.creditedTokens).toBe(0);
    expect(gated.balanceMmk).toBe(0);
    expect(gated.checkin).toMatchObject({
      streakDay: 4,
      claimedToday: false,
      gatedToday: true,
      canClaim: false,
      todayReward: 2,
      hasToppedUp: false,
    });
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM wallet_entries")?.n).toBe(0);

    // Repeat while still gated: still nothing.
    expect((await claim(token)).creditedTokens).toBe(0);

    // Top up, claim again the same day: the gated row upgrades and pays.
    markToppedUp(42);
    const upgraded = await claim(token);
    expect(upgraded.creditedTokens).toBe(2);
    expect(upgraded.balanceMmk).toBe(600);
    expect(upgraded.checkin).toMatchObject({ claimedToday: true, gatedToday: false, hasToppedUp: true });
    expect(db.row("SELECT tokens, gated FROM checkins WHERE tg_id = 42 AND streak_day = 4")).toEqual({
      tokens: 2,
      gated: 0,
    });
    // And no double credit after the upgrade.
    expect((await claim(token)).creditedTokens).toBe(0);
    expect(
      db.row<{ n: number }>("SELECT COUNT(*) AS n FROM wallet_entries WHERE kind = 'checkin'")?.n,
    ).toBe(1);
  });

  it("gate: gated day preserves the streak into tomorrow", async () => {
    const token = await login();
    seedCheckin(42, 2, 3);
    seedCheckin(42, 1, 4, 1); // yesterday was a gated day-4 claim
    const res = await claim(token);
    expect(res.checkin.streakDay).toBe(5);
    expect(res.checkin.gatedToday).toBe(true);
    expect(res.creditedTokens).toBe(0);
  });

  it("gate sources: paid Stars order counts as topped up", async () => {
    const token = await login();
    db.exec(
      `INSERT INTO star_orders (tg_id, stars, amount_mmk, status, created_at, paid_at)
       VALUES (42, 50, 4000, 'paid', ${NOW - 2000}, ${NOW - 1900})`,
    );
    seedCheckin(42, 1, 3);
    const res = await claim(token);
    expect(res.checkin.hasToppedUp).toBe(true);
    expect(res.creditedTokens).toBe(2);
  });

  it("lounge GET carries checkin state", async () => {
    const token = await login();
    seedCheckin(42, 1, 2);
    const lounge = (await (
      await handle(req("GET", "/api/lounge", token), makeEnv(db), NOW)
    ).json()) as { checkin: CheckinBody["checkin"] };
    expect(lounge.checkin).toMatchObject({
      streakDay: 3,
      claimedToday: false,
      gatedToday: false,
      canClaim: true,
      todayReward: 2,
    });
  });

  it("admin rewards: set, validate, auth, and claims use the new list", async () => {
    const env = makeEnv(db, { ADMIN_DASHBOARD_PASSWORD: ADMIN_PASSWORD });
    const loginRes = await handle(
      req("POST", "/admin/login", undefined, { password: ADMIN_PASSWORD }),
      env,
      NOW,
    );
    expect(loginRes.status).toBe(200);
    const adminToken = ((await loginRes.json()) as { token: string }).token;

    expect((await handle(req("GET", "/admin/settings/checkin"), env, NOW)).status).toBe(401);
    const before = (await (
      await handle(req("GET", "/admin/settings/checkin", adminToken), env, NOW)
    ).json()) as { checkin: { rewards: number[] } };
    expect(before.checkin.rewards).toEqual([1, 1, 2, 2, 3, 3, 7]);

    for (const bad of [[1, 2, 3], [1, 1, 2, 2, 3, 3, 101], [1, 1, 2, 2, 3, 3, -1], [1, 1, 2, 2, 3, 3, 1.5], "1,1,2,2,3,3,7"]) {
      const res = await handle(
        req("PUT", "/admin/settings/checkin", adminToken, { rewards: bad }),
        env,
        NOW,
      );
      expect(res.status).toBe(400);
    }
    const put = await handle(
      req("PUT", "/admin/settings/checkin", adminToken, { rewards: [5, 5, 5, 5, 5, 5, 20] }),
      env,
      NOW,
    );
    expect(put.status).toBe(200);
    expect(((await put.json()) as { checkin: { rewards: number[] } }).checkin.rewards).toEqual([
      5, 5, 5, 5, 5, 5, 20,
    ]);

    const token = await login();
    const res = await claim(token);
    expect(res.creditedTokens).toBe(5);
    expect(res.checkin.rewards).toEqual([5, 5, 5, 5, 5, 5, 20]);
  });
});
