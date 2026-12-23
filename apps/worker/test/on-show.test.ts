import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import {
  buildOnShowView,
  isRoomClosed,
  isRoomClosedForUser,
  pickOnShow,
  rotateOnShowView,
} from "../src/lib/onshow";
import { buildInitData, FakeR2, FakeTgApi, makeDeps, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;

// ---------------------------------------------------------------- pure logic

/** Deterministic rng so shuffles are reproducible. */
function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

const SETTINGS_ON = [
  { key: "on_show_enabled", value: "1" },
  { key: "on_show_count", value: "2" },
];
const pool = (...ids: string[]) => ids.map((id) => ({ id }));

describe("pickOnShow", () => {
  it("shows every room once per cycle and never repeats a room back to back (6 rooms, 2 at a time)", () => {
    const ids = ["a", "b", "c", "d", "e", "f"];
    let state = { seen: [] as string[], last: [] as string[] };
    let prev: string[] = [];
    const counts: Record<string, number> = {};
    const r = rng(7);
    for (let visit = 0; visit < 12; visit++) {
      const res = pickOnShow(ids, state, 2, r);
      state = res.state;
      expect(res.picked).toHaveLength(2);
      expect(res.picked.some((x) => prev.includes(x))).toBe(false);
      for (const x of res.picked) counts[x] = (counts[x] ?? 0) + 1;
      prev = res.picked;
    }
    expect(Object.values(counts)).toEqual([4, 4, 4, 4, 4, 4]);
  });

  it("returns everything when there are no more rooms than the count", () => {
    expect(pickOnShow(["a", "b"], { seen: [], last: [] }, 5, rng(1)).picked.sort()).toEqual(["a", "b"]);
    expect(pickOnShow([], { seen: [], last: [] }, 2, rng(1)).picked).toEqual([]);
  });
});

describe("buildOnShowView / rotateOnShowView", () => {
  it("creates a set for a user with no row, and keeps a valid row untouched", () => {
    const first = buildOnShowView(SETTINGS_ON, pool("a", "b", "c", "d"), null, rng(3));
    expect(first.enabled).toBe(true);
    expect(first.ids).toHaveLength(2);
    expect(first.changed).toBe(true);
    expect(first.stored.current).toEqual(first.ids);

    const row = {
      current: JSON.stringify(first.stored.current),
      seen: JSON.stringify(first.stored.seen),
      last: JSON.stringify(first.stored.last),
    };
    const again = buildOnShowView(SETTINGS_ON, pool("a", "b", "c", "d"), row, rng(99));
    expect(again.ids).toEqual(first.ids);
    expect(again.changed).toBe(false);
  });

  it("repairs a stale row: a vanished room is replaced, a higher count tops up, the rest is kept", () => {
    const row = { current: JSON.stringify(["a", "gone"]), seen: "[]", last: "[]" };
    const fixed = buildOnShowView(SETTINGS_ON, pool("a", "b", "c", "d"), row, rng(5));
    expect(fixed.ids).toHaveLength(2);
    expect(fixed.ids).toContain("a");
    expect(fixed.ids).not.toContain("gone");
    expect(fixed.changed).toBe(true);

    const three = buildOnShowView(
      [
        { key: "on_show_enabled", value: "1" },
        { key: "on_show_count", value: "3" },
      ],
      pool("a", "b", "c", "d"),
      { current: JSON.stringify(["a", "b"]), seen: "[]", last: "[]" },
      rng(5),
    );
    expect(three.ids).toHaveLength(3);
    expect(three.ids.slice(0, 2)).toEqual(["a", "b"]);
  });

  it("is empty when disabled or when no room exists, and rotate swaps the whole set", () => {
    const off = buildOnShowView([{ key: "on_show_enabled", value: "0" }], pool("a", "b"), null);
    expect(off).toMatchObject({ enabled: false, ids: [], changed: false });
    expect(buildOnShowView(SETTINGS_ON, [], null).ids).toEqual([]);

    const start = buildOnShowView(SETTINGS_ON, pool("a", "b", "c", "d"), null, rng(2));
    const row = {
      current: JSON.stringify(start.stored.current),
      seen: JSON.stringify(start.stored.seen),
      last: JSON.stringify(start.stored.last),
    };
    const next = rotateOnShowView(SETTINGS_ON, pool("a", "b", "c", "d"), row, rng(2));
    expect(next.ids.some((x) => start.ids.includes(x))).toBe(false);
  });

  it("isRoomClosed only closes a real room that is off, and never a video without a room", () => {
    const view = buildOnShowView(SETTINGS_ON, pool("a", "b", "c"), { current: '["a","b"]', seen: "[]", last: "[]" });
    expect(isRoomClosed(view, "a")).toBe(false);
    expect(isRoomClosed(view, "c")).toBe(true);
    expect(isRoomClosed(view, null)).toBe(false);
    expect(isRoomClosed(view, "unknown-room")).toBe(false);
    expect(isRoomClosed({ ...view, enabled: false }, "c")).toBe(false);
  });
});

// ------------------------------------------------------------- with the worker

let db: SqliteD1;
let env: Env;
let api: FakeTgApi;

beforeEach(() => {
  db = new SqliteD1();
  env = makeEnv(db);
  void (env.MEDIA as unknown as FakeR2);
  api = new FakeTgApi();
});

function seedRoom(profileId: string, videoId: string, published = 1): void {
  db.exec(`INSERT INTO profiles (id, name, sort_order, created_at) VALUES ('${profileId}', 'Room ${profileId}', 0, ${NOW})`);
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, is_published, created_at, profile_id)
     VALUES ('${videoId}', 'Video ${videoId}', 5000, 'MMK', 100, 10, 100,
             'full/${videoId}.mp4', 'blur/${videoId}.mp4', NULL, ${published}, ${NOW}, '${profileId}')`,
  );
}

function seedLoose(videoId: string): void {
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, is_published, created_at)
     VALUES ('${videoId}', 'Video ${videoId}', 5000, 'MMK', 100, 10, 100,
             'full/${videoId}.mp4', 'blur/${videoId}.mp4', NULL, 1, ${NOW})`,
  );
}

/** Four rooms r1..r4, one published video each (v1..v4). */
function seedFourRooms(): void {
  for (const n of [1, 2, 3, 4]) seedRoom(`r${n}`, `v${n}`);
}

async function login(id = 42, at = NOW): Promise<string> {
  const res = await handle(
    new Request("https://api.test/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: buildInitData(userFields(id, at - 5)) }),
    }),
    env,
    at,
    makeDeps(api),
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
    env,
    NOW,
    makeDeps(api),
  );
}

interface CatalogBody {
  onShowEnabled: boolean;
  profiles: { id: string; onShow?: boolean }[];
}

async function catalog(token: string): Promise<CatalogBody> {
  const res = await call("GET", "/api/videos", token);
  expect(res.status).toBe(200);
  return (await res.json()) as CatalogBody;
}

function onShowRooms(): string[] {
  const row = db.row<{ current: string }>("SELECT current FROM user_on_show WHERE tg_id = 42");
  return row ? (JSON.parse(row.current) as string[]) : [];
}

function seedEntitlement(videoId: string, status: string): void {
  db.exec(
    `INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at, confirmed_at, started_at, expires_at)
     VALUES (42, '${videoId}', '${status}', 'TXN-${videoId}', 5000, ${NOW - 1000}, ${NOW - 900}, NULL, NULL)`,
  );
}

describe("a login is a visit", () => {
  it("assigns On Show rooms at login, and the next login picks different ones", async () => {
    seedFourRooms();
    await login();
    const first = onShowRooms();
    expect(first).toHaveLength(2);
    await login();
    const second = onShowRooms();
    expect(second).toHaveLength(2);
    expect(second.some((r) => first.includes(r))).toBe(false);
  });

  it("does not fail the login when there are no rooms or the feature is off", async () => {
    await login();
    expect(onShowRooms()).toEqual([]);
    db.exec("UPDATE settings SET value = '0' WHERE key = 'on_show_enabled'");
    seedFourRooms();
    await login();
    expect(onShowRooms()).toEqual([]);
  });
});

describe("GET /api/videos On Show flags", () => {
  it("flags exactly the user's rooms, and leaves the All Videos group off", async () => {
    seedFourRooms();
    seedLoose("loose");
    const token = await login();
    const body = await catalog(token);
    expect(body.onShowEnabled).toBe(true);
    const on = body.profiles.filter((p) => p.onShow).map((p) => p.id).sort();
    expect(on).toEqual([...onShowRooms()].sort());
    const all = body.profiles.find((p) => p.id === "__all__");
    expect(all?.onShow).toBe(false);
  });

  it("repairs a user who has no row yet (first catalog load before any login rotation)", async () => {
    seedFourRooms();
    const token = await login();
    db.exec("DELETE FROM user_on_show");
    const body = await catalog(token);
    expect(body.profiles.filter((p) => p.onShow)).toHaveLength(2);
    expect(onShowRooms()).toHaveLength(2);
  });

  it("sends no per-profile flags and onShowEnabled=false when the owner switched it off", async () => {
    seedFourRooms();
    const token = await login();
    db.exec("UPDATE settings SET value = '0' WHERE key = 'on_show_enabled'");
    const body = await catalog(token);
    expect(body.onShowEnabled).toBe(false);
    expect(body.profiles.every((p) => p.onShow === undefined)).toBe(true);
  });
});

describe("closed rooms", () => {
  async function closedAndOpenVideo(): Promise<{ token: string; closed: string; open: string }> {
    seedFourRooms();
    const token = await login();
    const on = onShowRooms();
    const closedRoom = ["r1", "r2", "r3", "r4"].find((r) => !on.includes(r))!;
    return { token, closed: `v${closedRoom.slice(1)}`, open: `v${on[0]!.slice(1)}` };
  }

  it("play answers 403 show_over in a closed room, even for the preview, and 200 in an On Show room", async () => {
    const { token, closed, open } = await closedAndOpenVideo();
    const blocked = await call("POST", `/api/videos/${closed}/play`, token);
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ error: "show_over" });
    expect((await call("POST", `/api/videos/${open}/play`, token)).status).toBe(200);
  });

  it("a bought video stays playable in a closed room, and so does one waiting for approval", async () => {
    const { token, closed } = await closedAndOpenVideo();
    seedEntitlement(closed, "active");
    expect((await call("POST", `/api/videos/${closed}/play`, token)).status).toBe(200);

    const other = ["v1", "v2", "v3", "v4"].find((v) => v !== closed && !onShowRooms().includes(`r${v.slice(1)}`))!;
    seedEntitlement(other, "pending");
    expect((await call("POST", `/api/videos/${other}/play`, token)).status).toBe(200);
  });

  it("buying with balance is refused in a closed room and works in an On Show room", async () => {
    const { token, closed, open } = await closedAndOpenVideo();
    db.exec("UPDATE users SET balance_mmk = 50000 WHERE tg_id = 42");
    const blocked = await call("POST", "/api/pay", token, { videoId: closed });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toEqual({ error: "show_over" });
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM entitlements")?.n).toBe(0);
    expect(db.row<{ balance_mmk: number }>("SELECT balance_mmk FROM users WHERE tg_id = 42")?.balance_mmk).toBe(50000);

    expect((await call("POST", "/api/pay", token, { videoId: open })).status).toBe(201);
  });

  it("a Stars order for a video is refused: Stars buy tokens only (D86)", async () => {
    const { token, closed } = await closedAndOpenVideo();
    const res = await call("POST", "/api/stars/orders", token, { videoId: closed });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "tokens_only" });
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM star_orders")?.n).toBe(0);
  });

  it("never closes a video that has no room, and everything opens when the switch is off", async () => {
    const { token, closed } = await closedAndOpenVideo();
    seedLoose("loose");
    expect((await call("POST", "/api/videos/loose/play", token)).status).toBe(200);

    expect((await call("POST", `/api/videos/${closed}/play`, token)).status).toBe(403);
    db.exec("UPDATE settings SET value = '0' WHERE key = 'on_show_enabled'");
    expect((await call("POST", `/api/videos/${closed}/play`, token)).status).toBe(200);
  });

  it("a room with no published video is not a room: raising the count never breaks play", async () => {
    seedFourRooms();
    seedRoom("empty", "draft", 0);
    const token = await login();
    db.exec("UPDATE settings SET value = '9' WHERE key = 'on_show_count'");
    // every real room is On Show once the count covers them all
    for (const v of ["v1", "v2", "v3", "v4"]) {
      expect((await call("POST", `/api/videos/${v}/play`, token)).status).toBe(200);
    }
  });
});

describe("admins are never shut out of a room", () => {
  const ADMIN = 5887478855; // ADMIN_IDS[0]

  it("isRoomClosedForUser leaves a closed room closed for a normal user and open for an admin", () => {
    const view = buildOnShowView(SETTINGS_ON, [{ id: "a" }, { id: "b" }, { id: "c" }], null, rng(1));
    const closedRoom = ["a", "b", "c"].find((r) => !view.ids.includes(r))!;
    expect(isRoomClosedForUser(view, closedRoom, 42)).toBe(true);
    expect(isRoomClosedForUser(view, closedRoom, ADMIN)).toBe(false);
  });

  it("an admin can play and buy in a closed room, and /api/auth + /api/me report isAdmin", async () => {
    seedFourRooms();
    const token = await login(ADMIN);
    const row = db.row<{ current: string }>(`SELECT current FROM user_on_show WHERE tg_id = ${ADMIN}`);
    const on = JSON.parse(row!.current) as string[];
    const closedRoom = ["r1", "r2", "r3", "r4"].find((r) => !on.includes(r))!;
    const closed = `v${closedRoom.slice(1)}`;

    expect((await call("POST", `/api/videos/${closed}/play`, token)).status).toBe(200);
    db.exec(`UPDATE users SET balance_mmk = 50000 WHERE tg_id = ${ADMIN}`);
    expect((await call("POST", "/api/pay", token, { videoId: closed })).status).toBe(201);

    const me = (await (await call("GET", "/api/me", token)).json()) as { isAdmin?: boolean };
    expect(me.isAdmin).toBe(true);
  });

  it("a normal user stays shut out and is not flagged admin", async () => {
    seedFourRooms();
    const token = await login(42);
    const on = onShowRooms();
    const closedRoom = ["r1", "r2", "r3", "r4"].find((r) => !on.includes(r))!;
    expect((await call("POST", `/api/videos/v${closedRoom.slice(1)}/play`, token)).status).toBe(403);
    const me = (await (await call("GET", "/api/me", token)).json()) as { isAdmin?: boolean };
    expect(me.isAdmin).toBe(false);
  });
});

