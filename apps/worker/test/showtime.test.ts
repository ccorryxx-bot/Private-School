import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import {
  dispatchShowReminders,
  formatShowtime,
  isValidShowtimeMin,
  nextShowOccurrence,
  occurrenceForDay,
  reminderDue,
  yangonDay,
} from "../src/lib/showtime";
import { buildInitData, FakeTgApi, makeEnv, SqliteD1, userFields } from "./helpers";

/** 2026-12-28 12:00 UTC = 18:30 Asia/Yangon. */
const NOW = Math.floor(Date.UTC(2026, 11, 28, 12, 0) / 1000);
const ORIGIN = "https://app.example.test";

let db: SqliteD1;

function profile(id: string, name: string, sort: number, showtimeMin: number | null = null): void {
  db.exec(
    `INSERT INTO profiles (id, name, pic_key, sort_order, created_at, showtime_min)
     VALUES ('${id}', '${name}', 'pic/${id}.jpg', ${sort}, ${NOW - 100000}, ${showtimeMin ?? "NULL"})`,
  );
}

function video(id: string, profileId: string, ticketTokens: number | null = null): void {
  db.exec(
    `INSERT INTO videos (id, title, price, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, is_published, created_at, profile_id, ticket_tokens)
     VALUES ('${id}', '${id}', ${ticketTokens ? ticketTokens * 300 : 5100}, 100, 10, 100,
             'full/${id}.mp4', 'blur/${id}.mp4', 1, ${NOW - 90000}, '${profileId}',
             ${ticketTokens ?? "NULL"})`,
  );
}

beforeEach(() => {
  db = new SqliteD1();
  profile("p1", "LovelyMiu", 1, 21 * 60); // 9:00 PM today, still ahead
  profile("p2", "Cherry", 2, 9 * 60); // 9:00 AM, already passed -> tomorrow
  profile("p3", "Nadi", 3); // no schedule
  video("v1", "p1");
  video("v2", "p2");
  video("v3", "p3", 50);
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

async function login(id = 42, now = NOW): Promise<string> {
  const initData = buildInitData(userFields(id, now - 5, `user${id}`));
  const res = await handle(req("POST", "/api/auth", undefined, { initData }), makeEnv(db), now);
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

interface LoungeBody {
  tonight: {
    profileId: string;
    kind: string;
    showtimeMin: number | null;
    startsAt: number | null;
    remindSet: boolean;
  }[];
  nextShow: {
    profileId: string;
    name: string;
    kind: string;
    showtimeMin: number;
    startsAt: number;
    remindSet: boolean;
  } | null;
}

async function lounge(token: string, now = NOW): Promise<LoungeBody> {
  const res = await handle(req("GET", "/api/lounge", token), makeEnv(db), now);
  expect(res.status).toBe(200);
  return (await res.json()) as LoungeBody;
}

describe("showtime helpers", () => {
  it("next occurrence: later today stays today, passed rolls to tomorrow", () => {
    expect(yangonDay(NOW)).toBe("2026-12-28");
    const tonight = nextShowOccurrence(21 * 60, NOW);
    expect(tonight.day).toBe("2026-12-28");
    expect(tonight.startsAt).toBe(NOW + 2.5 * 3600); // 18:30 -> 21:00 Yangon
    const morning = nextShowOccurrence(9 * 60, NOW);
    expect(morning.day).toBe("2026-12-29");
    expect(morning.startsAt).toBe(NOW + 14.5 * 3600);
    // Exactly at start counts as started: next is tomorrow.
    expect(nextShowOccurrence(21 * 60, tonight.startsAt).day).toBe("2026-12-29");
    // Midnight showtime just after Yangon midnight.
    const afterMidnight = Math.floor(Date.UTC(2026, 11, 28, 17, 45) / 1000); // 00:15 Yangon 29th
    expect(nextShowOccurrence(0, afterMidnight).day).toBe("2026-12-30");
  });

  it("occurrenceForDay round-trips nextShowOccurrence", () => {
    for (const min of [0, 30, 9 * 60, 21 * 60, 1439]) {
      const occ = nextShowOccurrence(min, NOW);
      expect(occurrenceForDay(occ.day, min)).toBe(occ.startsAt);
    }
  });

  it("formats labels and validates minutes", () => {
    expect(formatShowtime(21 * 60)).toBe("9:00 PM");
    expect(formatShowtime(0)).toBe("12:00 AM");
    expect(formatShowtime(12 * 60 + 30)).toBe("12:30 PM");
    expect(formatShowtime(9 * 60 + 5)).toBe("9:05 AM");
    expect(isValidShowtimeMin(0)).toBe(true);
    expect(isValidShowtimeMin(1439)).toBe(true);
    expect(isValidShowtimeMin(1440)).toBe(false);
    expect(isValidShowtimeMin(-1)).toBe(false);
    expect(isValidShowtimeMin(21.5)).toBe(false);
    expect(isValidShowtimeMin("1260")).toBe(false);
    expect(isValidShowtimeMin(null)).toBe(false);
  });

  it("reminderDue window edges", () => {
    expect(reminderDue(NOW + 600, NOW)).toBe(true); // window end inclusive
    expect(reminderDue(NOW + 601, NOW)).toBe(false);
    expect(reminderDue(NOW, NOW)).toBe(true);
    expect(reminderDue(NOW - 599, NOW)).toBe(true); // late-cron grace
    expect(reminderDue(NOW - 600, NOW)).toBe(false);
  });
});

describe("lounge showtime + remind (real SQL)", () => {
  it("nextShow is the soonest scheduled profile; unscheduled stays null fields", async () => {
    const token = await login();
    const body = await lounge(token);
    expect(body.nextShow).toMatchObject({
      profileId: "p1",
      name: "LovelyMiu",
      kind: "on-show",
      showtimeMin: 1260,
      startsAt: NOW + 2.5 * 3600,
      remindSet: false,
    });
    const p2 = body.tonight.find((t) => t.profileId === "p2");
    expect(p2).toMatchObject({ showtimeMin: 540, startsAt: NOW + 14.5 * 3600, remindSet: false });
    const p3 = body.tonight.find((t) => t.profileId === "p3");
    expect(p3).toMatchObject({ showtimeMin: null, startsAt: null, remindSet: false });
  });

  it("no schedule anywhere: nextShow null, board otherwise unchanged", async () => {
    db.exec("UPDATE profiles SET showtime_min = NULL");
    const token = await login();
    const body = await lounge(token);
    expect(body.nextShow).toBeNull();
    expect(body.tonight.length).toBeGreaterThan(0);
    expect(body.tonight.every((t) => t.showtimeMin === null && t.startsAt === null)).toBe(true);
  });

  it("remind toggles on/off for the next occurrence day only", async () => {
    const token = await login(42);
    const remind = (profileId: string) =>
      handle(req("POST", "/api/lounge/remind", token, { profileId }), makeEnv(db), NOW);

    expect((await remind("nope")).status).toBe(404);
    expect((await remind("p3")).status).toBe(400); // no showtime
    expect((await handle(req("POST", "/api/lounge/remind", undefined, { profileId: "p1" }), makeEnv(db), NOW)).status).toBe(401);

    const on = await remind("p1");
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ remindSet: true, startsAt: NOW + 2.5 * 3600 });
    expect(db.row("SELECT day, tg_id, profile_id, sent_at FROM show_reminders")).toEqual({
      day: "2026-12-28",
      tg_id: 42,
      profile_id: "p1",
      sent_at: null,
    });
    expect((await lounge(token)).nextShow?.remindSet).toBe(true);

    const off = await remind("p1");
    expect(await off.json()).toMatchObject({ remindSet: false });
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM show_reminders")?.n).toBe(0);
    expect((await lounge(token)).nextShow?.remindSet).toBe(false);

    // Passed-today showtime arms tomorrow's occurrence.
    await remind("p2");
    expect(db.row<{ day: string }>("SELECT day FROM show_reminders WHERE profile_id = 'p2'")?.day).toBe(
      "2026-12-29",
    );
  });

  it("an already-sent reminder cannot be unset or re-armed the same day", async () => {
    const token = await login(42);
    db.exec(
      `INSERT INTO show_reminders (day, tg_id, profile_id, created_at, sent_at)
       VALUES ('2026-12-28', 42, 'p1', ${NOW - 3600}, ${NOW - 60})`,
    );
    const res = await handle(req("POST", "/api/lounge/remind", token, { profileId: "p1" }), makeEnv(db), NOW);
    expect(await res.json()).toMatchObject({ remindSet: true });
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM show_reminders")?.n).toBe(1);
  });
});

describe("admin showtime", () => {
  const adminEnv = () =>
    makeEnv(db, { ADMIN_DEV_MODE: "true", ENVIRONMENT: "development" });

  it("PATCH sets, lists and clears showtime; clearing drops unsent reminders", async () => {
    await login(42);
    db.exec(
      `INSERT INTO show_reminders (day, tg_id, profile_id, created_at, sent_at)
       VALUES ('2026-12-28', 42, 'p1', ${NOW - 60}, NULL)`,
    );

    const set = await handle(
      req("PATCH", "/admin/profiles/p3/showtime", undefined, { showtimeMin: 22 * 60 + 30 }),
      adminEnv(),
      NOW,
    );
    expect(set.status).toBe(200);
    expect(((await set.json()) as { profile: { showtimeMin: number } }).profile.showtimeMin).toBe(1350);

    const list = await handle(req("GET", "/admin/profiles"), adminEnv(), NOW);
    const profiles = ((await list.json()) as { profiles: { id: string; showtimeMin: number | null }[] })
      .profiles;
    expect(profiles.find((p) => p.id === "p3")?.showtimeMin).toBe(1350);
    expect(profiles.find((p) => p.id === "p1")?.showtimeMin).toBe(1260);

    const clear = await handle(
      req("PATCH", "/admin/profiles/p1/showtime", undefined, { showtimeMin: null }),
      adminEnv(),
      NOW,
    );
    expect(clear.status).toBe(200);
    expect(db.row<{ showtime_min: number | null }>("SELECT showtime_min FROM profiles WHERE id = 'p1'")?.showtime_min).toBeNull();
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM show_reminders")?.n).toBe(0);
  });

  it("rejects bad values, missing key, unknown profile and no auth", async () => {
    for (const body of [{ showtimeMin: 1440 }, { showtimeMin: -1 }, { showtimeMin: 21.5 }, { showtimeMin: "21:00" }, {}]) {
      const res = await handle(req("PATCH", "/admin/profiles/p1/showtime", undefined, body), adminEnv(), NOW);
      expect(res.status).toBe(400);
    }
    expect(
      (await handle(req("PATCH", "/admin/profiles/nope/showtime", undefined, { showtimeMin: 60 }), adminEnv(), NOW)).status,
    ).toBe(404);
    // No dev bypass, no session -> 401 (dashboard password set so it is not a 500 misconfig).
    const prodEnv = makeEnv(db, { ADMIN_DASHBOARD_PASSWORD: "test-password" });
    expect(
      (await handle(req("PATCH", "/admin/profiles/p1/showtime", undefined, { showtimeMin: 60 }), prodEnv, NOW)).status,
    ).toBe(401);
  });
});

describe("reminder dispatch (cron)", () => {
  async function seedReminder(day: string, tgId: number, profileId: string): Promise<void> {
    await login(tgId);
    db.exec(
      `INSERT INTO show_reminders (day, tg_id, profile_id, created_at, sent_at)
       VALUES ('${day}', ${tgId}, '${profileId}', ${NOW - 3600}, NULL)`,
    );
  }

  it("sends due reminders once with Enter Show button; second run sends nothing", async () => {
    await seedReminder("2026-12-28", 42, "p1"); // starts 21:00 Yangon
    await seedReminder("2026-12-29", 43, "p2"); // tomorrow 09:00, not due tonight
    const api = new FakeTgApi();
    const dueAt = NOW + 2.5 * 3600 - 300; // 5 min before start, inside window

    const first = await dispatchShowReminders(
      db as unknown as D1Database,
      api,
      dueAt,
      "https://app.example.test/",
    );
    expect(first).toEqual({ claimed: 1, sent: 1, failed: 0 });
    expect(api.sent).toHaveLength(1);
    expect(api.sent[0]?.chatId).toBe(42);
    expect(api.sent[0]?.text).toContain("LovelyMiu is ON SHOW soon — starts at 9:00 PM");
    expect(api.sent[0]?.opts?.buttons).toEqual([
      [{ text: "Enter Show", web_app: { url: "https://app.example.test/" } }],
    ]);
    expect(
      db.row<{ sent_at: number }>("SELECT sent_at FROM show_reminders WHERE tg_id = 42")?.sent_at,
    ).toBe(dueAt);
    expect(
      db.row<{ sent_at: number | null }>("SELECT sent_at FROM show_reminders WHERE tg_id = 43")?.sent_at,
    ).toBeNull();

    const second = await dispatchShowReminders(db as unknown as D1Database, api, dueAt + 60, undefined);
    expect(second).toEqual({ claimed: 0, sent: 0, failed: 0 });
    expect(api.sent).toHaveLength(1);
  });

  it("not due before the window; due at window start", async () => {
    await seedReminder("2026-12-28", 42, "p1");
    const api = new FakeTgApi();
    const startsAt = NOW + 2.5 * 3600;
    expect((await dispatchShowReminders(db as unknown as D1Database, api, startsAt - 601)).claimed).toBe(0);
    expect((await dispatchShowReminders(db as unknown as D1Database, api, startsAt - 600)).sent).toBe(1);
    expect(api.sent[0]?.opts).toBeUndefined(); // no MINI_APP_URL -> no button
  });

  it("send failure stays claimed (no retry) and never throws", async () => {
    await seedReminder("2026-12-28", 42, "p1");
    const api = new FakeTgApi();
    api.blockedUsers.add(42);
    const dueAt = NOW + 2.5 * 3600 - 60;
    const res = await dispatchShowReminders(db as unknown as D1Database, api, dueAt);
    expect(res).toEqual({ claimed: 1, sent: 0, failed: 1 });
    expect(
      db.row<{ sent_at: number | null }>("SELECT sent_at FROM show_reminders WHERE tg_id = 42")?.sent_at,
    ).toBe(dueAt);
    const retry = await dispatchShowReminders(db as unknown as D1Database, api, dueAt + 60);
    expect(retry.claimed).toBe(0);
  });

  it("cleared showtime never sends; stale rows are purged", async () => {
    await seedReminder("2026-12-28", 42, "p1");
    await seedReminder("2026-12-20", 43, "p2");
    db.exec("UPDATE profiles SET showtime_min = NULL WHERE id = 'p1'");
    const api = new FakeTgApi();
    const res = await dispatchShowReminders(db as unknown as D1Database, api, NOW + 2.5 * 3600 - 60);
    expect(res.claimed).toBe(0);
    expect(api.sent).toHaveLength(0);
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM show_reminders WHERE day = '2026-12-20'")?.n).toBe(0);
  });
});
