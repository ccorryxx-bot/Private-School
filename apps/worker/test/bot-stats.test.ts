import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { recordBotStart } from "../src/lib/bot-users";
import { yangonDayStart } from "../src/lib/showtime";
import { sendWelcome } from "../src/lib/welcome";
import { FakeTgApi, makeEnv, SqliteD1 } from "./helpers";

const NOW = 1_800_000_000;
const DAY = 86_400;
const PASSWORD = "test-dashboard-password-at-least-long";

let db: SqliteD1;
let env: Env;
let token: string;

async function call(path: string, auth = true): Promise<Response> {
  return handle(
    new Request(`https://api.test${path}`, { headers: auth ? { Authorization: `Bearer ${token}` } : {} }),
    env,
    NOW,
  );
}

beforeEach(async () => {
  db = new SqliteD1();
  env = makeEnv(db, { ADMIN_DASHBOARD_PASSWORD: PASSWORD });
  const res = await handle(
    new Request("https://api.test/admin/login", {
      method: "POST",
      body: JSON.stringify({ password: PASSWORD }),
    }),
    env,
    NOW,
  );
  token = ((await res.json()) as { token: string }).token;
});

describe("GET /admin/bot-stats (D156)", () => {
  it("requires admin auth", async () => {
    expect((await call("/admin/bot-stats", false)).status).toBe(401);
  });

  it("counts total/today(Yangon)/7d/30d/payers/age and lists recent joined", async () => {
    const today = yangonDayStart(NOW);
    db.exec(`
      INSERT INTO users (tg_id, username, first_name, first_seen_at, age_confirmed_at, balance_mmk) VALUES
        (1, 'today_user', 'Today', ${today}, ${NOW}, 9000),
        (2, 'yesterday', 'Yest', ${today - 1}, NULL, 0),
        (3, 'week_old', 'Week', ${NOW - 8 * DAY}, NULL, 300),
        (4, 'old_timer', 'Old', ${NOW - 40 * DAY}, ${NOW}, 0);
      INSERT INTO topups (tg_id, bot_id, amount_mmk, txn_ref, status, created_at)
        VALUES (1, 123456, 9000, 'TX1', 'confirmed', ${NOW});
    `);
    const res = await call("/admin/bot-stats");
    expect(res.status).toBe(200);
    const b = (await res.json()) as any;
    expect(b.summary).toEqual({
      total: 4,
      joinedToday: 1, // exactly Yangon midnight counts, 1s before does not
      joined7d: 2,
      joined30d: 3,
      payers: 1,
      ageConfirmed: 2,
    });
    expect(b.users.map((u: any) => u.tgId)).toEqual([1, 2, 3, 4]);
    expect(b.users[0]).toMatchObject({
      username: "today_user",
      firstSeenAt: today,
      balanceTokens: 30,
      ageConfirmed: true,
      payer: true,
    });
    expect(b.users[1].payer).toBe(false);
  });

  it("search filters the recent list by username and id, counts stay global", async () => {
    db.exec(`
      INSERT INTO users (tg_id, username, first_name, first_seen_at) VALUES
        (11, 'alice', 'Alice', ${NOW}),
        (22, 'bob', 'Bob', ${NOW - 10});
    `);
    const byName = (await (await call("/admin/bot-stats?q=ali")).json()) as any;
    expect(byName.summary.total).toBe(2);
    expect(byName.users.map((u: any) => u.tgId)).toEqual([11]);
    const byId = (await (await call("/admin/bot-stats?q=22")).json()) as any;
    expect(byId.users.map((u: any) => u.tgId)).toEqual([22]);
  });
});

describe("GET /admin/bot-stats per-bot split (D157)", () => {
  it("attributes users to first bot: main, registered, unknown; filter + viaBot", async () => {
    const today = yangonDayStart(NOW);
    db.exec(`
      INSERT INTO bots (bot_id, username, status, added_by, created_at, updated_at) VALUES
        (555001, 'partner_bot', 'active', 1, ${NOW - 1000}, ${NOW - 1000}),
        (555002, '', 'disabled', 1, ${NOW - 900}, ${NOW - 900});
      INSERT INTO users (tg_id, username, first_seen_at, first_bot_id) VALUES
        (1, 'main_today', ${today}, 123456),
        (2, 'main_old', ${NOW - 5 * DAY}, 123456),
        (3, 'partner_today', ${today + 60}, 555001),
        (4, 'partner_old', ${NOW - 2 * DAY}, 555001),
        (5, 'no_source', ${NOW - DAY}, NULL),
        (6, 'ghost_bot', ${NOW - DAY}, 999999);
      INSERT INTO topups (tg_id, bot_id, amount_mmk, txn_ref, status, created_at)
        VALUES (3, 555001, 9000, 'TXB', 'confirmed', ${NOW});
    `);
    const b = (await (await call("/admin/bot-stats")).json()) as any;
    expect(b.bots).toEqual([
      { botId: 123456, username: "", status: "active", isMain: true, totalUsers: 2, joinedToday: 1, payers: 0, lastJoinAt: today },
      { botId: 555001, username: "partner_bot", status: "active", isMain: false, totalUsers: 2, joinedToday: 1, payers: 1, lastJoinAt: today + 60 },
      { botId: 555002, username: "", status: "disabled", isMain: false, totalUsers: 0, joinedToday: 0, payers: 0, lastJoinAt: null },
      { botId: 0, username: "", status: "unknown", isMain: false, totalUsers: 2, joinedToday: 0, payers: 0, lastJoinAt: NOW - DAY },
    ]);
    const partner = b.users.find((u: any) => u.tgId === 3);
    expect(partner.viaBot).toEqual({ id: 555001, username: "partner_bot", isMain: false });
    expect(b.users.find((u: any) => u.tgId === 1).viaBot.isMain).toBe(true);
    expect(b.users.find((u: any) => u.tgId === 5).viaBot).toBeNull();

    const filtered = (await (await call("/admin/bot-stats?bot=555001")).json()) as any;
    expect(filtered.users.map((u: any) => u.tgId)).toEqual([3, 4]);
    expect(filtered.summary.total).toBe(6); // counts stay global
    const unknown = (await (await call("/admin/bot-stats?bot=0")).json()) as any;
    expect(unknown.users.map((u: any) => u.tgId).sort()).toEqual([5, 6]);
    expect((await call("/admin/bot-stats?bot=abc")).status).toBe(400);
  });
});

describe("recordBotStart (D156)", () => {
  it("creates the user on /start and is idempotent (first_seen never moves)", async () => {
    await recordBotStart(db as unknown as D1Database, { tgId: 7, username: "newbie", firstName: "New" }, 123456, NOW);
    await recordBotStart(db as unknown as D1Database, { tgId: 7, username: "renamed", firstName: "New" }, 123456, NOW + 5000);
    const row = db.row<{ username: string; first_seen_at: number; balance_mmk: number }>(
      "SELECT username, first_seen_at, balance_mmk FROM users WHERE tg_id = 7",
    );
    expect(row).toMatchObject({ username: "renamed", first_seen_at: NOW, balance_mmk: 0 });
  });

  it("never resets balance/age/bonus of an existing user", async () => {
    db.exec(
      `INSERT INTO users (tg_id, username, first_seen_at, age_confirmed_at, balance_mmk, first_bonus_at)
       VALUES (8, 'pro', ${NOW - 999}, ${NOW - 900}, 15000, ${NOW - 800})`,
    );
    await recordBotStart(db as unknown as D1Database, { tgId: 8, username: "pro" }, 123456, NOW);
    const row = db.row<{ first_seen_at: number; balance_mmk: number; first_bonus_at: number }>(
      "SELECT first_seen_at, balance_mmk, first_bonus_at FROM users WHERE tg_id = 8",
    );
    expect(row).toMatchObject({ first_seen_at: NOW - 999, balance_mmk: 15000, first_bonus_at: NOW - 800 });
  });

  it("welcome bonus line still shows for a brand-new /start user after upsert", async () => {
    const api = new FakeTgApi();
    await recordBotStart(db as unknown as D1Database, { tgId: 9, username: "fresh" }, 123456, NOW);
    await sendWelcome(api, db as unknown as D1Database, 9, 9, NOW, "https://app.example.test");
    expect(api.rich).toHaveLength(1);
    expect(api.rich[0]!.html).toContain("First top-up x2");
  });
});
