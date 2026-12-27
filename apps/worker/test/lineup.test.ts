import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { computeLineup, recordRoomStat, type LineupRow } from "../src/lib/lineup";
import { broadcastCaption, dispatchBroadcast, inBroadcastWindow, sendTestBroadcast } from "../src/lib/broadcast";
import { ADMIN_IDS } from "../src/config";
import { buildInitData, FakeTgApi, makeDeps, makeEnv, SqliteD1, userFields } from "./helpers";

// 2027-01-15 12:00 Yangon = 05:30 UTC.
const NOW = Math.floor(Date.parse("2027-01-15T05:30:00Z") / 1000);
const DAY = "2027-01-15";
const YDAY = "2027-01-14";

const rows = (...ids: string[]): LineupRow[] =>
  ids.map((profile_id, position) => ({ profile_id, position, is_new: 0, source: "auto" }));
const hist = (day: string, ...ids: string[]) => ids.map((profile_id) => ({ day, profile_id }));

describe("computeLineup (D126)", () => {
  const pool = ["a", "b", "c", "d", "e", "f", "g", "h"];

  it("first ever day: seeded pick of X, deterministic, nobody new, pin first", () => {
    const input = {
      day: DAY, pool, count: 6, today: [], yesterday: [], yesterdayStats: [], history: [],
      pinnedId: "c",
    };
    const one = computeLineup(input);
    const two = computeLineup(input);
    expect(one.ids).toHaveLength(6);
    expect(one.ids[0]).toBe("c");
    expect(one.newIds).toEqual([]);
    expect(one).toEqual(two);
    expect(one.persist).toHaveLength(6);
  });

  it("carries yesterday, drops 2 weakest by score (X=6), longest-rested enter as NEW", () => {
    const out = computeLineup({
      day: DAY, pool, count: 6, today: [],
      yesterday: rows("a", "b", "c", "d", "e", "f"),
      yesterdayStats: [
        { profile_id: "a", taps: 0, views: 0, pays: 5 }, // 50
        { profile_id: "b", taps: 10, views: 0, pays: 0 }, // 10
        { profile_id: "c", taps: 0, views: 1, pays: 0 }, // 3
        { profile_id: "d", taps: 1, views: 0, pays: 0 }, // 1 weakest
        { profile_id: "e", taps: 2, views: 0, pays: 0 }, // 2 second weakest
        { profile_id: "f", taps: 0, views: 0, pays: 1 }, // 10
      ],
      history: [
        ...hist(YDAY, "a", "b", "c", "d", "e", "f"),
        ...hist("2027-01-10", "g"),
        // h never shown -> enters first; g rested longest after that
      ],
      pinnedId: null,
    });
    expect(out.ids).toEqual(["a", "b", "c", "f", "h", "g"]);
    expect(out.newIds).toEqual(["h", "g"]);
  });

  it("X<=4 swaps only 1", () => {
    const out = computeLineup({
      day: DAY, pool, count: 4, today: [],
      yesterday: rows("a", "b", "c", "d"),
      yesterdayStats: [
        { profile_id: "a", taps: 9, views: 0, pays: 0 },
        { profile_id: "b", taps: 8, views: 0, pays: 0 },
        { profile_id: "c", taps: 7, views: 0, pays: 0 },
        { profile_id: "d", taps: 0, views: 0, pays: 0 },
      ],
      history: hist(YDAY, "a", "b", "c", "d"),
      pinnedId: null,
    });
    expect(out.ids).toHaveLength(4);
    expect(out.ids).not.toContain("d");
    expect(out.newIds).toHaveLength(1);
  });

  it("forced rest after 3 consecutive days even with top score; poll pin exempt", () => {
    const history = [
      ...hist("2027-01-12", "a", "b"),
      ...hist("2027-01-13", "a", "b"),
      ...hist(YDAY, "a", "b", "c", "d", "e", "f"),
    ];
    const base = {
      day: DAY, pool, count: 6, today: [] as LineupRow[],
      yesterday: rows("a", "b", "c", "d", "e", "f"),
      yesterdayStats: [
        { profile_id: "a", taps: 0, views: 0, pays: 99 },
        { profile_id: "b", taps: 0, views: 0, pays: 98 },
      ],
      history,
    };
    const out = computeLineup({ ...base, pinnedId: null });
    expect(out.ids).not.toContain("a");
    expect(out.ids).not.toContain("b");
    const pinned = computeLineup({ ...base, pinnedId: "a" });
    expect(pinned.ids[0]).toBe("a");
    expect(pinned.ids).not.toContain("b");
  });

  it("poll winner outside yesterday enters pinned first", () => {
    const out = computeLineup({
      day: DAY, pool, count: 6, today: [],
      yesterday: rows("a", "b", "c", "d", "e", "f"),
      yesterdayStats: [],
      history: hist(YDAY, "a", "b", "c", "d", "e", "f"),
      pinnedId: "g",
    });
    expect(out.ids[0]).toBe("g");
    expect(out.ids).toHaveLength(6);
  });

  it("pool smaller than X shows the whole pool, no swaps", () => {
    const out = computeLineup({
      day: DAY, pool: ["a", "b", "c"], count: 6, today: [],
      yesterday: rows("a", "b", "c"), yesterdayStats: [],
      history: [...hist("2027-01-12", "a"), ...hist("2027-01-13", "a"), ...hist(YDAY, "a", "b", "c")],
      pinnedId: null,
    });
    expect(out.ids.sort()).toEqual(["a", "b", "c"]);
  });

  it("stored today lineup is used as-is (admin override), idempotent", () => {
    const today = rows("h", "a", "b", "c", "d", "e");
    today[0]!.is_new = 1;
    today[0]!.source = "admin";
    const out = computeLineup({
      day: DAY, pool, count: 6, today,
      yesterday: rows("a", "b", "c", "d", "e", "f"), yesterdayStats: [],
      history: hist(YDAY, "a", "b", "c", "d", "e", "f"),
      pinnedId: null,
    });
    expect(out.ids).toEqual(["h", "a", "b", "c", "d", "e"]);
    expect(out.newIds).toEqual(["h"]);
    expect(out.persist).toEqual([]);
  });
});

// ------------------------------------------------------------- integration

let db: SqliteD1;
let env: Env;
let api: FakeTgApi;

beforeEach(() => {
  db = new SqliteD1();
  env = makeEnv(db, { MINI_APP_URL: "https://app.example.test", ADMIN_DASHBOARD_PASSWORD: "lineup-test-password" });
  api = new FakeTgApi();
});

function seedRoom(profileId: string, videoId: string): void {
  db.exec(`INSERT INTO profiles (id, name, sort_order, created_at) VALUES ('${profileId}', 'Room ${profileId}', 0, ${NOW})`);
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, is_published, created_at, profile_id)
     VALUES ('${videoId}', 'Video ${videoId}', 5100, 'MMK', 100, 10, 100,
             'full/${videoId}.mp4', 'blur/${videoId}.mp4', NULL, 1, ${NOW}, '${profileId}')`,
  );
}

async function login(id = 42): Promise<string> {
  const res = await handle(
    new Request("https://api.test/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: buildInitData(userFields(id, NOW - 5)) }),
    }),
    env, NOW, makeDeps(api),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

function call(method: string, path: string, token: string | null, body?: unknown): Promise<Response> {
  return handle(
    new Request(`https://api.test${path}`, {
      method,
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }),
    env, NOW, makeDeps(api),
  );
}

describe("room stats tracking", () => {
  it("tap/view dedupe per user/day/room; pay attributed on unlock; admin excluded", async () => {
    for (const n of [1, 2, 3, 4]) seedRoom(`r${n}`, `v${n}`);
    db.exec("UPDATE settings SET value = '4' WHERE key = 'on_show_count'");
    const token = await login();
    expect((await call("POST", "/api/rooms/stat", token, { profileId: "r1", kind: "tap" })).status).toBe(204);
    await call("POST", "/api/rooms/stat", token, { profileId: "r1", kind: "tap" });
    await call("POST", "/api/rooms/stat", token, { profileId: "r1", kind: "view" });
    await call("POST", "/api/rooms/stat", token, { profileId: "nope", kind: "tap" });
    expect((await call("POST", "/api/rooms/stat", null, { profileId: "r1", kind: "tap" })).status).toBe(401);
    expect((await call("POST", "/api/rooms/stat", token, { profileId: "r1", kind: "bogus" })).status).toBe(400);

    db.exec("UPDATE users SET balance_mmk = 50000 WHERE tg_id = 42");
    expect((await call("POST", "/api/pay", token, { videoId: "v1" })).status).toBe(201);

    const st = db.row<{ taps: number; views: number; pays: number }>(
      `SELECT taps, views, pays FROM room_stats WHERE day = '${DAY}' AND profile_id = 'r1'`,
    );
    expect(st).toEqual({ taps: 1, views: 1, pays: 1 });

    // Admin taps never count.
    expect(await recordRoomStat(db as unknown as D1Database, 5887478855, "r2", "tap", NOW)).toBe(false);
    expect(db.row("SELECT * FROM room_stats WHERE profile_id = 'r2'")).toBeNull();
  });
});

describe("broadcast", () => {
  it("caption templates rotate and bonus line only when percent > 0", () => {
    const base = { names: ["A", "B"], headliner: "A", newNames: ["B"], count: 6 };
    const withBonus = broadcastCaption({ ...base, day: DAY, bonusPercent: 100 });
    expect(withBonus).toContain("First top-up bonus: +100%");
    expect(broadcastCaption({ ...base, day: DAY, bonusPercent: 0 })).not.toContain("bonus");
    const days = ["2027-01-15", "2027-01-16", "2027-01-17"].map((day) =>
      broadcastCaption({ ...base, day, bonusPercent: 0 }),
    );
    expect(new Set(days).size).toBe(3);
  });

  it("window is 19:00-21:00 Yangon", () => {
    const at = (utc: string) => Math.floor(Date.parse(utc) / 1000);
    expect(inBroadcastWindow(at("2027-01-15T12:29:00Z"))).toBe(false); // 18:59 YGN
    expect(inBroadcastWindow(at("2027-01-15T12:30:00Z"))).toBe(true); // 19:00
    expect(inBroadcastWindow(at("2027-01-15T14:29:00Z"))).toBe(true); // 20:59
    expect(inBroadcastWindow(at("2027-01-15T14:30:00Z"))).toBe(false); // 21:00
  });

  it("sends once per user, segments bonus copy, resumes without duplicates", async () => {
    for (const n of [1, 2, 3, 4]) seedRoom(`r${n}`, `v${n}`);
    db.exec("UPDATE settings SET value = '4' WHERE key = 'on_show_count'");
    await login(42); // never-payer, bonus eligible
    await login(43); // payer
    db.exec(
      `INSERT INTO topups (tg_id, amount_mmk, txn_ref, status, created_at, decided_at)
       VALUES (43, 15000, 'TXN43', 'confirmed', ${NOW - 100}, ${NOW - 90})`,
    );
    await login(44); // blocked bot
    api.blockedUsers.add(44);
    db.exec("INSERT INTO users (tg_id, first_seen_at, is_banned, first_bot_id) VALUES (45, 1, 1, 0)");

    const mainBotId = db.row<{ first_bot_id: number }>(
      "SELECT first_bot_id FROM users WHERE tg_id = 42",
    )!.first_bot_id;
    const opts = { miniAppUrl: "https://app.example.test", mainBotId, cap: 2 };
    const first = await dispatchBroadcast(db as unknown as D1Database, api, NOW, opts);
    expect(first.claimed).toBe(2);
    expect(first.remaining).toBe(1);
    const second = await dispatchBroadcast(db as unknown as D1Database, api, NOW, opts);
    expect(second.status).toBe("resumed");
    expect(second.remaining).toBe(0);
    const third = await dispatchBroadcast(db as unknown as D1Database, api, NOW, opts);
    expect(third.status).toBe("already_done");

    const sentTo = api.sent.map((m) => m.chatId).sort();
    expect(sentTo).toEqual([42, 43]);
    expect(api.sent.find((m) => m.chatId === 42)!.text).toContain("First top-up bonus");
    expect(api.sent.find((m) => m.chatId === 43)!.text).not.toContain("First top-up bonus");
    expect(api.sent[0]!.opts?.buttons?.[0]?.[0]?.web_app?.url).toBe("https://app.example.test");
    const log = db.row<{ sent_count: number; failed_count: number; finished_at: number | null }>(
      `SELECT sent_count, failed_count, finished_at FROM broadcast_log WHERE day = '${DAY}'`,
    );
    expect(log?.sent_count).toBe(2);
    expect(log?.failed_count).toBe(1);
    expect(log?.finished_at).not.toBeNull();
  });
});

describe("test broadcast (D127)", () => {
  it("sends payer variant only to admins, claim tables untouched", async () => {
    for (const n of [1, 2, 3, 4]) seedRoom(`r${n}`, `v${n}`);
    db.exec("UPDATE settings SET value = '4' WHERE key = 'on_show_count'");
    await login(42);
    const r = await sendTestBroadcast(db as unknown as D1Database, api, NOW, {
      miniAppUrl: "https://app.example.test",
      adminIds: ADMIN_IDS,
    });
    expect(r).toEqual({ sent: ADMIN_IDS.length, failed: 0 });
    expect(api.sent.map((m) => m.chatId).sort((a, b) => a - b)).toEqual(
      [...ADMIN_IDS].sort((a, b) => a - b),
    );
    expect(api.sent[0]!.text).not.toContain("First top-up bonus");
    expect(db.row("SELECT * FROM broadcast_log")).toBeNull();
    expect(db.row("SELECT * FROM broadcast_sends")).toBeNull();
  });

  it("endpoint requires admin auth", async () => {
    expect((await call("POST", "/admin/lineup/broadcast/test", null, {})).status).toBe(401);
  });
});

describe("admin lineup endpoints", () => {
  async function adminToken(): Promise<string> {
    const res = await call("POST", "/admin/login", null, { password: "lineup-test-password" });
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  }

  it("GET lineup + swap override + auth required", async () => {
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) seedRoom(`r${n}`, `v${n}`);
    db.exec("UPDATE settings SET value = '6' WHERE key = 'on_show_count'");
    await login();
    expect((await call("GET", "/admin/lineup", null)).status).toBe(401);

    const admin = await adminToken();
    expect(admin).not.toBe("");
    const res = await call("GET", "/admin/lineup", admin);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      lineup: { profileId: string }[];
      pool: { profileId: string }[];
      count: number;
    };
    expect(body.lineup).toHaveLength(6);
    expect(body.pool).toHaveLength(2);
    expect(body.count).toBe(6);

    const outId = body.lineup[0]!.profileId;
    const inId = body.pool[0]!.profileId;
    const swapped = await call("POST", "/admin/lineup/swap", admin, { outId, inId });
    expect(swapped.status).toBe(200);
    const after = (await swapped.json()) as { lineup: { profileId: string; isNew: boolean }[] };
    expect(after.lineup.map((r) => r.profileId)).toContain(inId);
    expect(after.lineup.map((r) => r.profileId)).not.toContain(outId);
    expect(after.lineup.find((r) => r.profileId === inId)?.isNew).toBe(true);
    // Bad swap rejected.
    expect((await call("POST", "/admin/lineup/swap", admin, { outId: inId, inId })).status).toBe(400);
  });
});
