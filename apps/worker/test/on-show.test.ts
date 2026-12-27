import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { isRoomClosed, isRoomClosedForUser, type OnShowView } from "../src/lib/onshow";
import { buildInitData, FakeR2, FakeTgApi, makeDeps, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;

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
  const row = db.row<{ ids: string | null }>(
    "SELECT GROUP_CONCAT(profile_id) AS ids FROM (SELECT profile_id FROM daily_lineup ORDER BY position)",
  );
  return row?.ids ? row.ids.split(",") : [];
}

function seedEntitlement(videoId: string, status: string): void {
  db.exec(
    `INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at, confirmed_at, started_at, expires_at)
     VALUES (42, '${videoId}', '${status}', 'TXN-${videoId}', 5000, ${NOW - 1000}, ${NOW - 900}, NULL, NULL)`,
  );
}

describe("global daily lineup (D126)", () => {
  it("login generates today's lineup once; every user shares it", async () => {
    seedFourRooms();
    await login();
    const first = onShowRooms();
    expect(first).toHaveLength(2);
    await login();
    await login(43);
    expect(onShowRooms()).toEqual(first);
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

  it("generates the lineup lazily on first catalog load", async () => {
    seedFourRooms();
    const token = await login();
    db.exec("DELETE FROM daily_lineup");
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
    const view: OnShowView = {
      enabled: true, count: 2, pool: ["a", "b", "c"], ids: ["a", "b"], newIds: [],
      pinnedId: null, day: "2027-01-15", persist: [],
    };
    const closedRoom = "c";
    expect(isRoomClosed(view, "a")).toBe(false);
    expect(isRoomClosed(view, null)).toBe(false);
    expect(isRoomClosed(view, "unknown-room")).toBe(false);
    expect(isRoomClosedForUser(view, closedRoom, 42)).toBe(true);
    expect(isRoomClosedForUser(view, closedRoom, ADMIN)).toBe(false);
  });

  it("an admin can play and buy in a closed room, and /api/auth + /api/me report isAdmin", async () => {
    seedFourRooms();
    const token = await login(ADMIN);
    const on = onShowRooms();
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

