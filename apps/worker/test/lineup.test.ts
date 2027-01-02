import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { computeLineup, recordRoomStat, type LineupRow } from "../src/lib/lineup";
import {
  broadcastCaption,
  broadcastRichHtml,
  buildBroadcastMessage,
  deletePreviousBroadcasts,
  dispatchBroadcast,
  inBroadcastDeleteWindow,
  inBroadcastWindow,
  sendTestBroadcast,
  type BroadcastMessage,
} from "../src/lib/broadcast";
import { TgApiError } from "../src/bot/tg-api";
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
  it("caption: D160 names only the recipient's room, templates rotate, bonus segmented", () => {
    const withBonus = broadcastCaption({ day: DAY, roomName: "Bunny", bonusPercent: 100 });
    expect(withBonus).toContain("First top-up bonus: +100%");
    expect(broadcastCaption({ day: DAY, roomName: "Bunny", bonusPercent: 0 })).not.toContain("bonus");
    const days = ["2027-01-15", "2027-01-16", "2027-01-17"].map((day) =>
      broadcastCaption({ day, roomName: "Bunny", bonusPercent: 0 }),
    );
    expect(new Set(days).size).toBe(3);
    for (const c of days) expect(c).toContain("Bunny");
    // Generic fallback: no room, no names, still doors-close copy.
    const generic = broadcastCaption({ day: DAY, roomName: null, bonusPercent: 0 });
    expect(generic).toContain("Doors close at midnight");
    expect(generic).not.toContain("Bunny");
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
    const opts = {
      miniAppUrl: "https://app.example.test",
      mainBotId,
      cap: 2,
    };
    const first = await dispatchBroadcast(db as unknown as D1Database, api, NOW, opts);
    expect(first.claimed).toBe(2);
    expect(first.remaining).toBe(1);
    const second = await dispatchBroadcast(db as unknown as D1Database, api, NOW, opts);
    expect(second.status).toBe("resumed");
    expect(second.remaining).toBe(0);
    const third = await dispatchBroadcast(db as unknown as D1Database, api, NOW, opts);
    expect(third.status).toBe("already_done");

    const sentTo = api.rich.map((m) => m.chatId).sort();
    expect(sentTo).toEqual([42, 43]);
    expect(api.sent).toHaveLength(0); // rich landed, no text fallback
    expect(api.rich.find((m) => m.chatId === 42)!.html).toContain("First top-up: +100% bonus");
    expect(api.rich.find((m) => m.chatId === 43)!.html).not.toContain("First top-up");
    // D160: each recipient sees only their own assigned room, no lineup list.
    for (const m of api.rich) {
      expect(m.html).toContain("<h2>🔥 YOUR ROOM TONIGHT</h2>");
      expect(m.html).not.toContain("TONIGHT'S LINEUP");
      const named = ["Room r1", "Room r2", "Room r3", "Room r4"].filter((n) => m.html.includes(n));
      expect(named).toHaveLength(1);
    }
    // The named room is the persisted assignment (hero/Lounge will match).
    for (const m of api.rich) {
      const row = db.row<{ profile_id: string }>(
        `SELECT profile_id FROM room_assignments WHERE tg_id = ${m.chatId} AND day = '${DAY}'`,
      );
      expect(row).not.toBeNull();
      expect(m.html).toContain(`Room ${row!.profile_id}`);
    }
    expect(api.rich[0]!.html).toContain(
      '<tg-button type="web_app" style="primary" url="https://app.example.test">🔥 Enter Show</tg-button>',
    );
    const log = db.row<{ sent_count: number; failed_count: number; finished_at: number | null }>(
      `SELECT sent_count, failed_count, finished_at FROM broadcast_log WHERE day = '${DAY}'`,
    );
    expect(log?.sent_count).toBe(2);
    expect(log?.failed_count).toBe(1);
    expect(log?.finished_at).not.toBeNull();
    // D132: sent rows record the Telegram message_id for tomorrow's delete;
    // the failed row keeps NULL.
    const sendRows = db.all<{ tg_id: number; status: string; message_id: number | null }>(
      `SELECT tg_id, status, message_id FROM broadcast_sends WHERE day = '${DAY}' ORDER BY tg_id`,
    );
    expect(sendRows.map((r) => [r.tg_id, r.status])).toEqual([
      [42, "sent"],
      [43, "sent"],
      [44, "failed"],
    ]);
    expect(sendRows[0]!.message_id).toBe(api.rich.find((m) => m.chatId === 42)!.messageId);
    expect(sendRows[1]!.message_id).toBe(api.rich.find((m) => m.chatId === 43)!.messageId);
    expect(sendRows[2]!.message_id).toBeNull();
  });
});

describe("broadcast per-user room (D160)", () => {
  it("stored assignment (after skip) is the room named; test broadcast matches", async () => {
    for (const n of [1, 2, 3, 4]) seedRoom(`r${n}`, `v${n}`);
    db.exec("UPDATE settings SET value = '4' WHERE key = 'on_show_count'");
    await login(42);
    // User already skipped today: stored row points at r3.
    db.exec(
      `INSERT INTO room_assignments (tg_id, day, profile_id, skips_used, updated_at)
       VALUES (42, '${DAY}', 'r3', 1, ${NOW})`,
    );
    const mainBotId = db.row<{ first_bot_id: number }>(
      "SELECT first_bot_id FROM users WHERE tg_id = 42",
    )!.first_bot_id;
    const r = await dispatchBroadcast(db as unknown as D1Database, api, NOW, {
      miniAppUrl: "https://app.example.test",
      mainBotId,
    });
    expect(r.sent).toBe(1);
    expect(api.rich[0]!.html).toContain("<p><b>Room r3</b> opened her room for you tonight.</p>");
    expect(api.rich[0]!.html).not.toContain("Room r1");
    // Skip state untouched by the broadcast persist.
    const row = db.row<{ profile_id: string; skips_used: number }>(
      `SELECT profile_id, skips_used FROM room_assignments WHERE tg_id = 42 AND day = '${DAY}'`,
    );
    expect(row).toEqual({ profile_id: "r3", skips_used: 1 });
  });

  it("empty lineup sends generic secret copy with no names", async () => {
    await login(42); // no rooms seeded at all
    const mainBotId = db.row<{ first_bot_id: number }>(
      "SELECT first_bot_id FROM users WHERE tg_id = 42",
    )!.first_bot_id;
    const r = await dispatchBroadcast(db as unknown as D1Database, api, NOW, {
      miniAppUrl: "https://app.example.test",
      mainBotId,
    });
    expect(r.status).toBe("sent");
    expect(r.sent).toBe(1);
    expect(api.rich[0]!.html).toContain("A private room opens tonight.");
    expect(api.rich[0]!.html).not.toContain("YOUR ROOM TONIGHT");
    expect(api.rich[0]!.html).toContain("broadcast-eye.jpg");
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
    expect(api.rich.map((m) => m.chatId).sort((a, b) => a - b)).toEqual(
      [...ADMIN_IDS].sort((a, b) => a - b),
    );
    expect(api.rich[0]!.html).not.toContain("First top-up");
    expect(db.row("SELECT * FROM broadcast_log")).toBeNull();
    expect(db.row("SELECT * FROM broadcast_sends")).toBeNull();
  });

  it("endpoint requires admin auth", async () => {
    expect((await call("POST", "/admin/lineup/broadcast/test", null, {})).status).toBe(401);
  });
});

describe("broadcast auto-delete (D132)", () => {
  const seedSend = (
    day: string, tgId: number, status: string, messageId: number | null, deletedAt: number | null = null,
  ) => {
    db.exec(`INSERT OR IGNORE INTO users (tg_id, first_seen_at, is_banned, first_bot_id) VALUES (${tgId}, 1, 0, 0)`);
    db.exec(
      `INSERT INTO broadcast_sends (day, tg_id, status, created_at, message_id, deleted_at)
       VALUES ('${day}', ${tgId}, '${status}', ${NOW - 86400}, ${messageId ?? "NULL"}, ${deletedAt ?? "NULL"})`,
    );
  };
  const row = (tgId: number) =>
    db.row<{ deleted_at: number | null; delete_error: string | null }>(
      `SELECT deleted_at, delete_error FROM broadcast_sends WHERE tg_id = ${tgId}`,
    )!;

  it("delete window starts 18:50 Yangon", () => {
    const at = (utc: string) => Math.floor(Date.parse(utc) / 1000);
    expect(inBroadcastDeleteWindow(at("2027-01-15T12:19:00Z"))).toBe(false); // 18:49 YGN
    expect(inBroadcastDeleteWindow(at("2027-01-15T12:20:00Z"))).toBe(true); // 18:50 YGN
    expect(inBroadcastDeleteWindow(at("2027-01-15T12:30:00Z"))).toBe(true); // 19:00, sweep leftovers
  });

  it("deletes only prior-day sent rows with a message_id; permanent vs transient errors", async () => {
    seedSend(YDAY, 51, "sent", 501); // deleted
    seedSend(YDAY, 52, "sent", 502); // permanent: message already gone
    seedSend(YDAY, 53, "sent", 503); // transient: network
    seedSend(DAY, 54, "sent", 504); // today: never touched
    seedSend(YDAY, 55, "failed", 505); // failed send: nothing to delete
    seedSend(YDAY, 56, "sent", null); // pre-D132 send: no id recorded
    seedSend(YDAY, 57, "sent", 507, NOW - 60); // already deleted
    seedSend("2027-01-13", 58, "sent", 508); // older leftover: swept too
    api.deleteErrorFor.set(
      52,
      new TgApiError("deleteMessage", "Bad Request: message to delete not found", 400),
    );
    api.deleteErrorFor.set(53, new Error("network down"));

    const r = await deletePreviousBroadcasts(db as unknown as D1Database, api, DAY, NOW);
    expect(r).toEqual({ deleted: 2, failed: 2, remaining: 1 });
    expect(api.deleted).toEqual(
      expect.arrayContaining([
        { chatId: 51, messageId: 501 },
        { chatId: 58, messageId: 508 },
      ]),
    );
    expect(api.deleted).toHaveLength(2);
    expect(row(51)).toEqual({ deleted_at: NOW, delete_error: null });
    expect(row(52).deleted_at).toBe(NOW); // permanent: done, never retried
    expect(row(52).delete_error).toContain("message to delete not found");
    expect(row(53).deleted_at).toBeNull(); // transient: retry next tick
    expect(row(53).delete_error).toContain("network down");
    expect(row(54)).toEqual({ deleted_at: null, delete_error: null });
  });

  it("429 stops the batch immediately, rest waits for the next tick", async () => {
    for (let id = 61; id <= 85; id++) seedSend(YDAY, id, "sent", 600 + id);
    let attempts = 0;
    const limited = {
      deleteMessage: async () => {
        attempts++;
        throw new TgApiError("deleteMessage", "Too Many Requests: retry after 30", 429);
      },
    };
    const r = await deletePreviousBroadcasts(db as unknown as D1Database, limited, DAY, NOW);
    expect(attempts).toBe(10); // one concurrency chunk, then stop
    expect(r.deleted).toBe(0);
    expect(r.remaining).toBe(25);
  });
});

describe("rich broadcast (D134 Secret Eye)", () => {
  const richMsg = (over: Partial<BroadcastMessage> = {}): BroadcastMessage => ({
    day: "2027-01-16",
    lineupIds: ["r1", "r2", "r3"],
    nameById: { r1: "Bunny", r2: "Grey", r3: "Angel" },
    names: ["Bunny", "Grey", "Angel"],
    headlinerName: "Bunny",
    otherNames: ["Grey", "Angel"],
    newNames: ["Angel"],
    count: 3,
    bonusPercent: 100,
    eyeImageUrl: "https://app.example.test/broadcast-eye.jpg",
    buttons: [[{ text: "🔥 Enter Show", web_app: { url: "https://app.example.test" } }]],
    miniAppUrl: "https://app.example.test",
    ...over,
  });

  it("eye layout: D160 own room only, secret pullquote, bonus, button", () => {
    const html = broadcastRichHtml(richMsg(), 100, "Bunny");
    expect(html).toContain('<img src="https://app.example.test/broadcast-eye.jpg"/>');
    expect(html).toContain("<h2>🔥 YOUR ROOM TONIGHT</h2>");
    expect(html).toContain("<p><b>Bunny</b> opened her room for you tonight.</p>");
    expect(html).not.toContain("Grey");
    expect(html).not.toContain("Angel");
    expect(html).toContain("🤫 <b>What happens inside, stays inside.</b>");
    expect(html).toContain("One room · One night only · Doors close at midnight");
    expect(html).toContain("🎁 First top-up: +100% bonus tokens (one time)");
    expect(html).toContain(
      '<tg-button-row align="center"><tg-button type="web_app" style="primary" url="https://app.example.test">🔥 Enter Show</tg-button></tg-button-row>',
    );
    // D134: no real image ever — no profile pic, poster, or collage.
    expect(html).not.toContain("/profile-pic/");
    expect(html).not.toContain("/poster/");
    expect(html).not.toContain("tg-collage");
    expect(broadcastRichHtml(richMsg(), 0, "Bunny")).not.toContain("First top-up");
    // Generic fallback names nobody.
    const generic = broadcastRichHtml(richMsg(), 0, null);
    expect(generic).toContain("A private room opens tonight.");
    expect(generic).not.toContain("Bunny");
  });

  it("escapes admin-entered names and attribute quotes", () => {
    const html = broadcastRichHtml(
      richMsg({
        miniAppUrl: 'https://app.example.test/?a=1&b="x"',
        eyeImageUrl: 'https://app.example.test/broadcast-eye.jpg?a=1&b="x"',
      }),
      0,
      'A<B>&"C"<script>',
    );
    expect(html).toContain('<p><b>A&lt;B&gt;&amp;"C"&lt;script&gt;</b> opened her room');
    expect(html).not.toContain("<script>");
    expect(html).toContain('url="https://app.example.test/?a=1&amp;b=&quot;x&quot;"');
    expect(html).toContain('src="https://app.example.test/broadcast-eye.jpg?a=1&amp;b=&quot;x&quot;"');
  });

  it("degrades: no mini app URL -> no img, no button, text still complete", () => {
    const html = broadcastRichHtml(richMsg({ eyeImageUrl: null, miniAppUrl: null }), 0, "Bunny");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<tg-button");
    expect(html).toContain("YOUR ROOM TONIGHT");
    expect(html).toContain("What happens inside, stays inside.");
  });

  it("buildBroadcastMessage: fixed eye image, real pics/posters never used", async () => {
    for (const n of [1, 2, 3, 4]) seedRoom(`r${n}`, `v${n}`);
    db.exec("UPDATE settings SET value = '4' WHERE key = 'on_show_count'");
    // Real images exist in the data — none may enter the broadcast.
    db.exec("UPDATE videos SET poster_key = 'poster/v1.jpg', title = 'Hook title' WHERE id = 'v1'");
    db.exec("UPDATE profiles SET pic_key = 'pic/' || id || '.webp'");
    await login(42);
    const msg = await buildBroadcastMessage(db as unknown as D1Database, NOW, "https://app.example.test");
    expect(msg).not.toBeNull();
    expect(msg!.eyeImageUrl).toBe("https://app.example.test/broadcast-eye.jpg");
    expect(msg!.count).toBe(4);
    expect(msg!.names).toHaveLength(4);
    expect(msg!.otherNames).toHaveLength(3);
    expect(msg!.otherNames).not.toContain(msg!.headlinerName);
    const html = broadcastRichHtml(msg!, 0, msg!.nameById[msg!.lineupIds[0]!]!);
    expect(html).toContain("broadcast-eye.jpg");
    expect(html).not.toContain("/profile-pic/");
    expect(html).not.toContain("/poster/");
    expect(html).not.toContain("tg-collage");
    // No mini-app URL -> no eye image, no button.
    const noApp = await buildBroadcastMessage(db as unknown as D1Database, NOW);
    expect(noApp!.eyeImageUrl).toBeNull();
    expect(noApp!.buttons).toBeUndefined();
  });

  it("fallback only on TgApiError: rich -> eye photo -> text; network error rethrows", async () => {
    for (const n of [1, 2, 3, 4]) seedRoom(`r${n}`, `v${n}`);
    db.exec("UPDATE settings SET value = '4' WHERE key = 'on_show_count'");
    db.exec("UPDATE profiles SET pic_key = 'pic/' || id || '.webp'");
    await login(42);
    const opts = {
      miniAppUrl: "https://app.example.test",
      adminIds: [42],
    };
    // Definitive rejection -> eye photo fallback lands.
    api.richFailsWith = new TgApiError("sendRichMessage", "Bad Request: rich unsupported", 400);
    expect(await sendTestBroadcast(db as unknown as D1Database, api, NOW, opts))
      .toEqual({ sent: 1, failed: 0 });
    expect(api.rich).toHaveLength(0);
    expect(api.photos).toHaveLength(1);
    expect(api.photos[0]!.photoUrl).toBe("https://app.example.test/broadcast-eye.jpg");
    expect(api.sent).toHaveLength(0);
    // Photo also rejected -> text fallback lands.
    const photoFails = {
      sendRichMessage: async () => { throw new TgApiError("sendRichMessage", "bad", 400); },
      sendPhoto: async () => { throw new TgApiError("sendPhoto", "bad", 400); },
      sendMessage: api.sendMessage.bind(api),
    };
    expect(await sendTestBroadcast(db as unknown as D1Database, photoFails, NOW, opts))
      .toEqual({ sent: 1, failed: 0 });
    expect(api.sent).toHaveLength(1);
    // Unknown/network error -> no fallback (message may have landed).
    api.richFailsWith = new Error("network timeout");
    const photosBefore = api.photos.length;
    const sentBefore = api.sent.length;
    expect(await sendTestBroadcast(db as unknown as D1Database, api, NOW, opts))
      .toEqual({ sent: 0, failed: 1 });
    expect(api.photos).toHaveLength(photosBefore);
    expect(api.sent).toHaveLength(sentBefore);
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
