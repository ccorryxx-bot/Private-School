import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { maskTipperName, yangonWeekStart } from "../src/lib/leaderboard";
import { buildInitData, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const WEEK = 7 * 24 * 3600;
const ORIGIN = "https://app.example.test";
const START = yangonWeekStart(NOW);

let db: SqliteD1;

function profile(id: string, name: string): void {
  db.exec(
    `INSERT INTO profiles (id, name, pic_key, sort_order, created_at)
     VALUES ('${id}', '${name}', NULL, 1, ${NOW - 100000})`,
  );
}

function video(id: string, profileId: string): void {
  db.exec(
    `INSERT INTO videos (id, title, price, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, is_published, created_at, profile_id)
     VALUES ('${id}', '${id}', 5000, 100, 10, 100, 'full/${id}.mp4', 'blur/${id}.mp4',
             1, ${NOW - 90000}, '${profileId}')`,
  );
}

function user(tgId: number, firstName: string | null, username: string | null): void {
  db.exec(
    `INSERT INTO users (tg_id, username, first_name, first_seen_at)
     VALUES (${tgId}, ${username ? `'${username}'` : "NULL"},
             ${firstName ? `'${firstName}'` : "NULL"}, ${NOW - 100000})`,
  );
}

function tip(tgId: number, profileId: string | null, tokens: number, at: number): void {
  db.exec(
    `INSERT INTO tips (tg_id, profile_id, tokens, created_at)
     VALUES (${tgId}, ${profileId ? `'${profileId}'` : "NULL"}, ${tokens}, ${at})`,
  );
}

beforeEach(() => {
  db = new SqliteD1();
  profile("p1", "LovelyMiu");
  profile("p2", "Cherry");
  video("v1", "p1");
  video("v2", "p2");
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

async function login(id = 42): Promise<string> {
  const initData = buildInitData(userFields(id, NOW - 5, `user${id}`));
  const res = await handle(req("POST", "/api/auth", undefined, { initData }), makeEnv(db), NOW);
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

interface Entry {
  rank: number;
  name: string;
  tokens: number;
  isMe: boolean;
}

async function loungeBoard(token: string): Promise<{
  top: Entry[];
  me: { rank: number; tokens: number; toNext: number | null } | null;
}> {
  const res = await handle(req("GET", "/api/lounge", token), makeEnv(db), NOW);
  expect(res.status).toBe(200);
  return ((await res.json()) as { leaderboard: never }).leaderboard;
}

async function topFans(token: string, videoId = "v1"): Promise<Entry[]> {
  const res = await handle(req("GET", `/api/videos/${videoId}/comments`, token), makeEnv(db), NOW);
  expect(res.status).toBe(200);
  return ((await res.json()) as { topFans: Entry[] }).topFans;
}

describe("leaderboard (D122)", () => {
  it("yangonWeekStart is Monday 00:00 Yangon", () => {
    // 2026-12-28 is a Monday; 00:00 Yangon = 2026-12-27 17:30 UTC.
    const monday = Math.floor(Date.UTC(2026, 11, 27, 17, 30) / 1000);
    expect(yangonWeekStart(monday)).toBe(monday);
    expect(yangonWeekStart(monday + 6 * 24 * 3600 + 3600)).toBe(monday); // Sunday
    expect(yangonWeekStart(monday - 1)).toBe(monday - WEEK); // Sunday 23:59:59 before
    expect(yangonWeekStart(monday + WEEK)).toBe(monday + WEEK);
  });

  it("maskTipperName keeps 3 code points, handles short/empty/unicode", () => {
    expect(maskTipperName("Aung Khant")).toBe("Aun***");
    expect(maskTipperName("Ko")).toBe("Ko***");
    expect(maskTipperName("")).toBe("Guest***");
    expect(maskTipperName(null)).toBe("Guest***");
    expect(maskTipperName("  Min  ")).toBe("Min***");
    expect([...maskTipperName("😀😀😀😀")]).toEqual(["😀", "😀", "😀", "*", "*", "*"]);
    expect(maskTipperName("မောင်မောင်")).toBe(`${[..."မောင်မောင်"].slice(0, 3).join("")}***`);
  });

  it("empty week: empty board, me null, no top fans", async () => {
    const token = await login();
    expect(await loungeBoard(token)).toEqual({ top: [], me: null });
    expect(await topFans(token)).toEqual([]);
  });

  it("global board aggregates all profiles; top fans are per-profile top 3", async () => {
    user(1, "Aung", "aung1");
    user(2, "Min", "min2");
    user(3, "Ko", "ko3");
    user(4, "Zaw", "zaw4");
    tip(1, "p1", 100, START + 10);
    tip(1, "p2", 50, START + 20); // global 150, p1 only 100
    tip(2, "p1", 120, START + 30);
    tip(3, "p1", 80, START + 40);
    tip(4, "p1", 60, START + 50);
    tip(4, "p2", 500, START - 10); // last week: excluded everywhere
    const token = await login();

    const board = await loungeBoard(token);
    expect(board.top.map((e) => [e.rank, e.name, e.tokens])).toEqual([
      [1, "Aun***", 150],
      [2, "Min***", 120],
      [3, "Ko***", 80],
      [4, "Zaw***", 60],
    ]);
    expect(board.me).toBeNull();

    const fans = await topFans(token, "v1");
    expect(fans.map((e) => [e.rank, e.name, e.tokens])).toEqual([
      [1, "Min***", 120],
      [2, "Aun***", 100],
      [3, "Ko***", 80],
    ]);
    // Cherry's room sees only Cherry tips.
    expect((await topFans(token, "v2")).map((e) => e.tokens)).toEqual([50]);
  });

  it("viewer rank outside top 5, toNext math, own row labelled You", async () => {
    for (let i = 1; i <= 6; i++) {
      user(i, `Fan${i}`, `fan${i}`);
      tip(i, "p1", 700 - i * 100, START + i); // 600..100
    }
    const token = await login(42);
    tip(42, "p1", 120, START + 100); // between #5 (200) and #6 (100)
    const board = await loungeBoard(token);
    expect(board.top).toHaveLength(5);
    expect(board.top.every((e) => !e.isMe)).toBe(true);
    expect(board.me).toEqual({ rank: 6, tokens: 120, toNext: 80 });
  });

  it("viewer in top 5 is flagged isMe with name You; #1 toNext is null", async () => {
    user(1, "Aung", "aung1");
    tip(1, "p1", 100, START + 10);
    const token = await login(42);
    tip(42, "p1", 300, START + 20);
    const board = await loungeBoard(token);
    expect(board.top[0]).toEqual({ rank: 1, name: "You", tokens: 300, isMe: true });
    expect(board.me).toEqual({ rank: 1, tokens: 300, toNext: null });
    const fans = await topFans(token);
    expect(fans[0]?.name).toBe("You");
  });

  it("ties go to the earliest first tip; tied loser needs 1 tk to pass", async () => {
    user(1, "Late", "late1");
    user(2, "Early", "early2");
    tip(1, "p1", 100, START + 500);
    tip(2, "p1", 60, START + 100);
    tip(2, "p1", 40, START + 900);
    const token = await login(1);
    const board = await loungeBoard(token);
    expect(board.top.map((e) => e.name)).toEqual(["Ear***", "You"]);
    expect(board.me).toEqual({ rank: 2, tokens: 100, toNext: 1 });
  });

  it("week boundary: Sunday-end tip counts, next-Monday tip does not", async () => {
    user(1, "Aung", "aung1");
    tip(1, "p1", 10, START + WEEK - 1);
    tip(1, "p1", 999, START + WEEK);
    tip(1, "p1", 999, START - 1);
    const token = await login();
    const board = await loungeBoard(token);
    expect(board.top[0]?.tokens).toBe(10);
  });

  it("name falls back to username, then Guest; never leaks full name", async () => {
    user(1, null, "secretname");
    user(2, null, null);
    tip(1, "p1", 50, START + 10);
    tip(2, "p1", 40, START + 20);
    const token = await login();
    const board = await loungeBoard(token);
    expect(board.top.map((e) => e.name)).toEqual(["sec***", "Guest***"]);
    expect(JSON.stringify(board)).not.toContain("secretname");
  });
});
