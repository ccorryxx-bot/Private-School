import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { makeEnv, SqliteD1 } from "./helpers";

const NOW = 1_800_000_000;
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
    new Request("https://api.test/admin/login", { method: "POST", body: JSON.stringify({ password: PASSWORD }) }),
    env,
    NOW,
  );
  token = ((await res.json()) as { token: string }).token;
});

function ev(
  at: number,
  name: string,
  sid: string,
  o: Partial<{ host: string; tg: number; ms: number; net: string; online: number; late: number; detail: string }> = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO client_events (at, ev, sid, host, tg_id, ms, net, online, late, colo, country, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'SIN', 'MM', ?)`,
    )
    .run(at, name, sid, o.host ?? "private.cdnhelp.bid", o.tg ?? null, o.ms ?? null, o.net ?? null, o.online ?? 1, o.late ?? 0, o.detail ?? null);
}

describe("GET /admin/tracking", () => {
  it("requires admin auth", async () => {
    expect((await call("/admin/tracking", false)).status).toBe(401);
  });

  it("is empty-safe on a fresh table", async () => {
    const res = await call("/admin/tracking");
    expect(res.status).toBe(200);
    const b = (await res.json()) as any;
    expect(b.totals).toMatchObject({ visits: 0, ready: 0, successPct: null, p50Ms: null, p90Ms: null });
    expect(b.days).toEqual([]);
    expect(b.recent).toEqual([]);
  });

  it("computes visits, success rate, users, percentiles, domains and failures", async () => {
    // 5 visits on domain A: 3 ready (ms 1000/2000/9000, two distinct users), 1 slow_boot, 1 silent.
    for (const [i, s] of ["sidaaaaaaaa1", "sidaaaaaaaa2", "sidaaaaaaaa3", "sidaaaaaaaa4", "sidaaaaaaaa5"].entries()) {
      ev(NOW - 600 + i, "boot", s);
    }
    ev(NOW - 590, "ready", "sidaaaaaaaa1", { ms: 1000, tg: 11 });
    ev(NOW - 580, "ready", "sidaaaaaaaa2", { ms: 2000, tg: 11 });
    ev(NOW - 570, "ready", "sidaaaaaaaa3", { ms: 9000, tg: 22 });
    ev(NOW - 500, "slow_boot", "sidaaaaaaaa4", { ms: 10000, net: "3g", detail: "rs=loading;fcss=0" });
    // 1 visit on domain B that never loads the app, offline failure queued and delivered late
    ev(NOW - 400, "boot", "sidbbbbbbbb1", { host: "other.example" });
    ev(NOW - 390, "api_fail", "sidbbbbbbbb1", { host: "other.example", online: 0, late: 1, detail: "/api/me" });
    // outside the 24h window: must not count
    ev(NOW - 3 * 86400, "boot", "sidoldoldold1");

    const b = (await (await call("/admin/tracking?hours=24")).json()) as any;
    expect(b.windowHours).toBe(24);
    expect(b.totals.visits).toBe(6);
    expect(b.totals.ready).toBe(3);
    expect(b.totals.successPct).toBe(50);
    expect(b.totals.users).toBe(2);
    expect(b.totals.problems).toBe(2);
    expect(b.totals.late).toBe(1);
    expect(b.totals.p50Ms).toBe(2000);
    expect(b.totals.p90Ms).toBe(9000);

    const a = b.domains.find((d: any) => d.host === "private.cdnhelp.bid");
    expect(a).toMatchObject({ visits: 5, ready: 3 });
    expect(b.domains.find((d: any) => d.host === "other.example")).toMatchObject({ visits: 1, ready: 0 });

    expect(b.failures[0]).toMatchObject({ n: 1 });
    expect(b.failures.map((f: any) => f.ev).sort()).toEqual(["api_fail", "slow_boot"]);
    expect(b.failures.find((f: any) => f.ev === "api_fail")).toMatchObject({ online: false, host: "other.example" });

    // 11 events in the window (5 boot + 3 ready + slow_boot + boot + api_fail); the 3-day-old boot is out
    expect(b.recent.length).toBe(11);
    expect(b.recent[0].id).toBeGreaterThan(b.recent[1].id);
    expect(b.recent.find((r: any) => r.ev === "api_fail")).toMatchObject({ online: false, late: true });
  });

  it("buckets days in the caller's timezone and only counts boots", async () => {
    ev(NOW - 100, "boot", "sidtzaaaaaa1");
    ev(NOW - 90, "ready", "sidtzaaaaaa1", { ms: 500, tg: 5 });
    const utc = (await (await call("/admin/tracking?tz=0")).json()) as any;
    const mm = (await (await call("/admin/tracking?tz=390")).json()) as any; // UTC+6:30
    expect(utc.days).toHaveLength(1);
    expect(utc.days[0]).toMatchObject({ visits: 1, ready: 1 });
    expect(mm.days[0].day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("filters recent events by ev and by 'problems'", async () => {
    ev(NOW - 10, "boot", "sidfilter0001");
    ev(NOW - 9, "js_error", "sidfilter0001", { detail: "boom" });
    ev(NOW - 8, "ready", "sidfilter0001", { ms: 800 });
    const only = (await (await call("/admin/tracking?ev=js_error")).json()) as any;
    expect(only.recent.map((r: any) => r.ev)).toEqual(["js_error"]);
    const probs = (await (await call("/admin/tracking?ev=problems")).json()) as any;
    expect(probs.recent.map((r: any) => r.ev)).toEqual(["js_error"]);
  });

  it("rejects bad parameters", async () => {
    expect((await call("/admin/tracking?hours=5")).status).toBe(400);
    expect((await call("/admin/tracking?hours=abc")).status).toBe(400);
    expect((await call("/admin/tracking?tz=9999")).status).toBe(400);
    expect((await call("/admin/tracking?ev=drop")).status).toBe(400);
  });
});

describe("GET /admin/users", () => {
  function seed(): void {
    db.exec(`
      INSERT INTO users (tg_id, username, first_name, first_seen_at, age_confirmed_at, is_banned, balance_mmk, last_bot_id) VALUES
        (1001, 'alice', 'Alice A', ${NOW - 100}, ${NOW - 90}, 0, 5000, 7),
        (1002, 'bob_100%', 'Bob', ${NOW - 3 * 86400}, NULL, 1, 0, NULL),
        (1003, NULL, 'Carol', ${NOW - 30 * 86400}, ${NOW - 30 * 86400}, 0, 2000, 7);
      INSERT INTO videos (id, title, price, duration_sec, preview_sec, preview_bytes, full_key, blur_key, is_published, created_at)
        VALUES ('v1', 'Clip', 5000, 100, 10, 1000, 'k', 'b', 1, ${NOW - 1000});
      INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at) VALUES
        (1001, 'v1', 'active', 'tx1', 5000, ${NOW - 80});
      INSERT INTO topups (tg_id, amount_mmk, txn_ref, status, created_at) VALUES
        (1001, 10000, 'r1', 'confirmed', ${NOW - 70}),
        (1003, 3000, 'r2', 'pending', ${NOW - 60});
      INSERT INTO progress (tg_id, video_id, position_sec, updated_at) VALUES (1001, 'v1', 12.5, ${NOW - 50});
    `);
  }

  it("requires admin auth", async () => {
    expect((await call("/admin/users", false)).status).toBe(401);
  });

  it("returns summary and newest-first rows with per-user status", async () => {
    seed();
    const b = (await (await call("/admin/users")).json()) as any;
    expect(b.summary).toMatchObject({
      total: 3, new24h: 1, new7d: 2, banned: 1, ageConfirmed: 2, withActive: 1, balanceTotalMmk: 7000, pendingTopups: 1,
    });
    expect(b.matching).toBe(3);
    expect(b.users.map((u: any) => u.tgId)).toEqual([1001, 1002, 1003]);
    expect(b.users[0]).toMatchObject({
      username: "alice", firstName: "Alice A", ageConfirmed: true, banned: false, balanceMmk: 5000,
      activeVideos: 1, pendingVideos: 0, toppedUpMmk: 10000, lastWatchAt: NOW - 50, botId: 7,
    });
    expect(b.users[1]).toMatchObject({ banned: true, ageConfirmed: false, lastWatchAt: null, toppedUpMmk: 0 });
  });

  it("searches by id, @username and name; escapes LIKE wildcards", async () => {
    seed();
    const ids = async (q: string) => ((await (await call(`/admin/users?q=${encodeURIComponent(q)}`)).json()) as any).users.map((u: any) => u.tgId);
    expect(await ids("1003")).toEqual([1003]);
    expect(await ids("@alice")).toEqual([1001]);
    expect(await ids("carol")).toEqual([1003]);
    expect(await ids("100%")).toEqual([1002]); // literal %, not "match everything"
    expect(await ids("%")).toEqual([1002]);
    expect(await ids("nobody")).toEqual([]);
  });

  it("filters banned and buyers, paginates, and reports the matching count", async () => {
    seed();
    const banned = (await (await call("/admin/users?filter=banned")).json()) as any;
    expect(banned.users.map((u: any) => u.tgId)).toEqual([1002]);
    expect(banned.matching).toBe(1);
    const buyers = (await (await call("/admin/users?filter=buyers")).json()) as any;
    expect(buyers.users.map((u: any) => u.tgId)).toEqual([1001]);
    const page = (await (await call("/admin/users?limit=1&offset=1")).json()) as any;
    expect(page.users.map((u: any) => u.tgId)).toEqual([1002]);
    expect(page.matching).toBe(3);
  });

  it("rejects bad parameters and does not leak SQL through q", async () => {
    seed();
    expect((await call("/admin/users?limit=0")).status).toBe(400);
    expect((await call("/admin/users?limit=500")).status).toBe(400);
    expect((await call("/admin/users?filter=all%27--")).status).toBe(400);
    expect((await call(`/admin/users?q=${"x".repeat(51)}`)).status).toBe(400);
    const inj = (await (await call(`/admin/users?q=${encodeURIComponent("' OR 1=1 --")}`)).json()) as any;
    expect(inj.users).toEqual([]);
  });
});
