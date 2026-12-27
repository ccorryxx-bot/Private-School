import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { loungeDay } from "../src/lib/lounge";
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
    superVote: { tokens: number; votes: number; maxPerDay: number; myBoosts: number };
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

    expect(body.poll.options.map((o) => o.profileId)).toEqual(["p1", "p2"]);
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
    expect(body.poll.options.map((o) => o.profileId)).toEqual(["p1", "p2"]);
  });

  it("super vote debits 5 tk for +5 votes and writes the ledger row", async () => {
    const token = await login(42);
    db.exec("UPDATE users SET balance_mmk = 30000 WHERE tg_id = 42");
    await lounge(token);
    await handle(req("POST", "/api/lounge/poll/vote", token, { profileId: "p1" }), makeEnv(db), NOW);

    const res = await handle(
      req("POST", "/api/lounge/poll/super-vote", token, { profileId: "p1" }),
      makeEnv(db),
      NOW,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as LoungeBody & { balanceMmk: number };
    expect(body.balanceMmk).toBe(30000 - 5 * 300);
    expect(body.poll.options.find((o) => o.profileId === "p1")).toMatchObject({ votes: 6, percent: 100 });
    expect(body.poll.superVote).toEqual({ tokens: 5, votes: 5, maxPerDay: 4, myBoosts: 1 });
    const ledger = db.row<{ kind: string; amount_mmk: number; balance_after_mmk: number }>(
      "SELECT kind, amount_mmk, balance_after_mmk FROM wallet_entries WHERE tg_id = 42",
    );
    expect(ledger).toEqual({ kind: "super_vote", amount_mmk: -1500, balance_after_mmk: 28500 });

    // Bought votes stay on p1 even when the free vote moves to p2.
    await handle(req("POST", "/api/lounge/poll/vote", token, { profileId: "p2" }), makeEnv(db), NOW);
    const after = await lounge(token);
    expect(after.poll.options.find((o) => o.profileId === "p1")?.votes).toBe(5);
    expect(after.poll.options.find((o) => o.profileId === "p2")?.votes).toBe(1);
  });

  it("super vote: insufficient balance charges nothing, cap is 4 per day", async () => {
    const token = await login(42);
    await lounge(token);

    const broke = await handle(
      req("POST", "/api/lounge/poll/super-vote", token, { profileId: "p1" }),
      makeEnv(db),
      NOW,
    );
    expect(broke.status).toBe(409);
    expect(((await broke.json()) as { error: string }).error).toBe("insufficient_balance");
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM lounge_poll_boosts")?.n).toBe(0);

    db.exec("UPDATE users SET balance_mmk = 30000 WHERE tg_id = 42");
    for (let i = 0; i < 4; i++) {
      const ok = await handle(
        req("POST", "/api/lounge/poll/super-vote", token, { profileId: "p1" }),
        makeEnv(db),
        NOW,
      );
      expect(ok.status).toBe(200);
    }
    const fifth = await handle(
      req("POST", "/api/lounge/poll/super-vote", token, { profileId: "p1" }),
      makeEnv(db),
      NOW,
    );
    expect(fifth.status).toBe(409);
    expect(((await fifth.json()) as { error: string }).error).toBe("boost_limit");
    expect(db.row<{ balance_mmk: number }>("SELECT balance_mmk FROM users WHERE tg_id = 42")?.balance_mmk).toBe(
      30000 - 4 * 1500,
    );
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM lounge_poll_boosts")?.n).toBe(4);
  });

  it("yesterday's winner is pinned as Tonight's Pick today", async () => {
    const token = await login(42);
    await login(43);
    const yesterday = loungeDay(NOW - 86400);
    // Yesterday: p1 got the only free vote, p2 got a +5 boost -> p2 wins.
    db.exec(
      `INSERT INTO lounge_poll_options (day, profile_id, position) VALUES
         ('${yesterday}', 'p1', 0), ('${yesterday}', 'p2', 1), ('${yesterday}', 'p3', 2)`,
    );
    db.exec(
      `INSERT INTO lounge_poll_votes (day, tg_id, profile_id, created_at, updated_at)
       VALUES ('${yesterday}', 43, 'p1', ${NOW - 90000}, ${NOW - 90000})`,
    );
    db.exec(
      `INSERT INTO lounge_poll_boosts (day, tg_id, profile_id, votes, tokens, created_at)
       VALUES ('${yesterday}', 43, 'p2', 5, 5, ${NOW - 89000})`,
    );

    const body = await lounge(token);
    expect(body.tonight[0]).toMatchObject({ profileId: "p2", kind: "pick" });
    expect(
      db.row<{ profile_id: string; total_votes: number }>(
        "SELECT profile_id, total_votes FROM lounge_poll_winners WHERE day = ?",
        yesterday,
      ),
    ).toEqual({ profile_id: "p2", total_votes: 5 });
  });
});
