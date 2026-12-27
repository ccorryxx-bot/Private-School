import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { loungeDay } from "../src/routes/lounge";
import { buildInitData, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const ORIGIN = "https://app.example.test";

let db: SqliteD1;

function profile(id: string, name: string, sort: number): void {
  db.exec(
    `INSERT INTO profiles (id, name, pic_key, sort_order, created_at)
     VALUES ('${id}', '${name}', 'pic/${id}.jpg', ${sort}, ${NOW - 100000})`,
  );
}

function video(id: string, profileId: string, ticketTokens: number | null = null): void {
  db.exec(
    `INSERT INTO videos (id, title, price, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, is_published, created_at, profile_id, ticket_tokens)
     VALUES ('${id}', '${id}', ${ticketTokens ? ticketTokens * 300 : 5000}, 100, 10, 100,
             'full/${id}.mp4', 'blur/${id}.mp4', 1, ${NOW - 90000}, '${profileId}',
             ${ticketTokens ?? "NULL"})`,
  );
}

beforeEach(() => {
  db = new SqliteD1();
  profile("p1", "LovelyMiu", 1);
  profile("p2", "Cherry", 2);
  profile("p3", "Nadi", 3);
  video("v1", "p1");
  video("v2", "p2");
  video("v3", "p3", 50); // Ticket Show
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

interface LoungeBody {
  tonight: { profileId: string; kind: string; ticketTokens: number | null }[];
  activity: { kind: string; profileId: string; profileName: string; createdAt: number }[];
  poll: {
    day: string;
    options: { profileId: string; votes: number; percent: number }[];
    myVote: string | null;
    totalVotes: number;
    goal: number;
  };
}

async function lounge(token: string, now = NOW): Promise<LoungeBody> {
  const res = await handle(req("GET", "/api/lounge", token), makeEnv(db), now);
  expect(res.status).toBe(200);
  return (await res.json()) as LoungeBody;
}

describe("lounge API (real SQL)", () => {
  it("requires a verified session", async () => {
    expect((await handle(req("GET", "/api/lounge"), makeEnv(db), NOW)).status).toBe(401);
    expect(
      (await handle(req("POST", "/api/lounge/poll/vote", undefined, { profileId: "p1" }), makeEnv(db), NOW)).status,
    ).toBe(401);
  });

  it("loungeDay follows the Asia/Yangon calendar", () => {
    // 2026-12-27 17:29 UTC = 23:59 Yangon (same day); 17:30 UTC = next Yangon day.
    const base = Math.floor(Date.UTC(2026, 11, 27, 17, 29) / 1000);
    expect(loungeDay(base)).toBe("2026-12-27");
    expect(loungeDay(base + 60)).toBe("2026-12-28");
  });

  it("tonight = viewer's On Show rooms plus Ticket Shows, poll starts honest at 0%", async () => {
    const token = await login();
    const body = await lounge(token);
    const kinds = body.tonight.map((t) => [t.profileId, t.kind]);
    expect(kinds).toContainEqual(["p3", "ticket"]);
    expect(body.tonight.find((t) => t.profileId === "p3")?.ticketTokens).toBe(50);
    // On Show pool is the paid non-ticket rooms; both fit the default count.
    expect(kinds).toContainEqual(["p1", "on-show"]);
    expect(kinds).toContainEqual(["p2", "on-show"]);

    expect(body.poll.options.map((o) => o.profileId)).toEqual(["p1", "p2", "p3"]);
    expect(body.poll.options.every((o) => o.votes === 0 && o.percent === 0)).toBe(true);
    expect(body.poll.myVote).toBeNull();
    expect(body.poll.totalVotes).toBe(0);
    expect(body.poll.goal).toBe(100);
    expect(body.activity).toEqual([]);
  });

  it("activity is anonymized, recent, and never the viewer's own actions", async () => {
    const token = await login(42);
    await login(43); // other user row
    // Other user's unlock + tip; viewer's own tip; an old unlock outside the window.
    db.exec(
      `INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at, confirmed_at)
       VALUES (43, 'v2', 'active', 'txn-a', 5000, ${NOW - 600}, ${NOW - 600}),
              (43, 'v1', 'active', 'txn-old', 5000, ${NOW - 8 * 86400}, ${NOW - 8 * 86400})`,
    );
    db.exec(
      `INSERT INTO tips (tg_id, profile_id, tokens, created_at)
       VALUES (43, 'p1', 20, ${NOW - 300}), (42, 'p2', 20, ${NOW - 60})`,
    );
    db.exec(
      `INSERT INTO extra_photos (id, profile_id, caption, token_price, image_key, thumb_key, is_published, created_at)
       VALUES ('ph1', 'p1', '', 5, 'img/ph1.jpg', 'thumb/ph1.jpg', 1, ${NOW - 120})`,
    );

    const body = await lounge(token);
    expect(body.activity.map((a) => [a.kind, a.profileId])).toEqual([
      ["new-extra", "p1"],
      ["tip", "p1"],
      ["unlock", "p2"],
    ]);
    const raw = JSON.stringify(body.activity);
    expect(raw).not.toContain("43");
    expect(raw).not.toContain("user43");
  });

  it("vote, change vote, real percentages, and a stable same-day snapshot", async () => {
    const tokenA = await login(42);
    const tokenB = await login(43);
    await lounge(tokenA); // snapshots today's options

    const vote = async (token: string, profileId: string) =>
      handle(req("POST", "/api/lounge/poll/vote", token, { profileId }), makeEnv(db), NOW);

    expect((await vote(tokenA, "nope")).status).toBe(400);
    expect((await vote(tokenA, "p1")).status).toBe(200);
    expect((await vote(tokenB, "p1")).status).toBe(200);

    let body = await lounge(tokenA);
    expect(body.poll.myVote).toBe("p1");
    expect(body.poll.totalVotes).toBe(2);
    expect(body.poll.options.find((o) => o.profileId === "p1")).toMatchObject({ votes: 2, percent: 100 });

    // Changing the vote moves it, never double-counts.
    expect((await vote(tokenA, "p2")).status).toBe(200);
    body = await lounge(tokenA);
    expect(body.poll.myVote).toBe("p2");
    expect(body.poll.totalVotes).toBe(2);
    expect(body.poll.options.find((o) => o.profileId === "p1")).toMatchObject({ votes: 1, percent: 50 });
    expect(body.poll.options.find((o) => o.profileId === "p2")).toMatchObject({ votes: 1, percent: 50 });
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM lounge_poll_votes")?.n).toBe(2);

    // A profile added mid-day does not reshuffle today's poll.
    profile("p0", "NewGirl", 0);
    video("v0", "p0");
    body = await lounge(tokenA);
    expect(body.poll.options.map((o) => o.profileId)).toEqual(["p1", "p2", "p3"]);
  });
});
