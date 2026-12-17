import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { instrumentDb, routeLabel, type DbMetrics } from "../src/lib/db-metrics";
import { buildInitData, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
let db: SqliteD1;
let env: Env;

beforeEach(() => {
  db = new SqliteD1();
  env = makeEnv(db);
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, is_published, created_at)
     VALUES ('v1', 'V1', 5000, 'MMK', 100, 10, 100, 'full/v1.mp4', 'blur/v1.mp4', NULL, 1, ${NOW})`,
  );
});

async function login(id: number): Promise<string> {
  const res = await handle(
    new Request("https://api.test/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: buildInitData(userFields(id, NOW - 5)) }),
    }),
    env,
    NOW,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

function call(method: string, path: string, token?: string): Promise<Response> {
  return handle(
    new Request(`https://api.test${path}`, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }),
    env,
    NOW,
  );
}

function trips(res: Response): number {
  const m = /db;desc="(\d+) trips"/.exec(res.headers.get("Server-Timing") ?? "");
  if (!m?.[1]) throw new Error(`no Server-Timing: ${res.headers.get("Server-Timing")}`);
  return Number(m[1]);
}

describe("D1 round trips per request (D46)", () => {
  it("catalog: the guard and every read are ONE trip", async () => {
    const token = await login(42);
    const res = await call("GET", "/api/videos", token);
    expect(res.status).toBe(200);
    expect(trips(res)).toBe(1);
    const body = (await res.json()) as { videos: { id: string }[] };
    expect(body.videos.map((v) => v.id)).toEqual(["v1"]);
  });

  it("play (locked): the guard, video, entitlement and progress are ONE trip", async () => {
    const token = await login(42);
    const res = await call("POST", "/api/videos/v1/play", token);
    expect(res.status).toBe(200);
    expect(trips(res)).toBe(1);
  });

  it("payment state poll: the guard, video and both entitlement reads are ONE trip", async () => {
    const token = await login(42);
    const res = await call("GET", "/api/videos/v1/state", token);
    expect(res.status).toBe(200);
    expect(trips(res)).toBe(1);
    expect(((await res.json()) as { state: string }).state).toBe("locked");
  });

  it("play after a purchase still starts the window and reads the resume position", async () => {
    const token = await login(42);
    db.exec(
      `INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at, confirmed_at)
       VALUES (42, 'v1', 'active', 'TXN-1', 5000, ${NOW - 100}, ${NOW - 90})`,
    );
    db.exec(`INSERT INTO progress (tg_id, video_id, position_sec, updated_at) VALUES (42, 'v1', 33, ${NOW})`);
    const res = await call("POST", "/api/videos/v1/play", token);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      resumePositionSec: number;
      window: { startedAt: number | null; expiresAt: number | null };
    };
    expect(body.resumePositionSec).toBe(33);
    expect(body.window.startedAt).toBe(NOW);
    expect(body.window.expiresAt).toBeGreaterThan(NOW);
    expect(trips(res)).toBeLessThanOrEqual(2); // the batch + the one write that starts the window
  });
});

describe("the guard keeps failing exactly as before", () => {
  it("answers 401 to a missing or forged token whatever the video id is", async () => {
    expect((await call("POST", "/api/videos/v1/play")).status).toBe(401);
    expect((await call("POST", "/api/videos/v1/play", "forged")).status).toBe(401);
    expect((await call("POST", "/api/videos/NOT_AN_ID!/play")).status).toBe(401);
    expect((await call("GET", "/api/videos")).status).toBe(401);
  });

  it("answers 404 (not 401) to a signed-in viewer for an unknown or unpublished video", async () => {
    const token = await login(42);
    expect((await call("POST", "/api/videos/nope/play", token)).status).toBe(404);
    expect((await call("GET", "/api/videos/nope/state", token)).status).toBe(404);
    db.exec("UPDATE videos SET is_published = 0 WHERE id = 'v1'");
    expect((await call("POST", "/api/videos/v1/play", token)).status).toBe(404);
  });

  it("answers 403 to a banned viewer and never leaks the batched reads", async () => {
    const token = await login(42);
    db.exec("UPDATE users SET is_banned = 1 WHERE tg_id = 42");
    for (const [method, path] of [
      ["GET", "/api/videos"],
      ["POST", "/api/videos/v1/play"],
      ["GET", "/api/videos/v1/state"],
    ] as const) {
      const res = await call(method, path, token);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json()).toEqual({ error: "banned" });
    }
  });

  it("answers 401 when the session is valid but the user row is gone", async () => {
    const token = await login(42);
    db.exec("DELETE FROM users WHERE tg_id = 42");
    expect((await call("GET", "/api/videos", token)).status).toBe(401);
  });
});

describe("db metrics wrapper", () => {
  it("counts a batch as one trip and still hands D1 the real statements", async () => {
    const m: DbMetrics = { calls: 0, ms: 0 };
    const wrapped = instrumentDb(db as unknown as D1Database, m);
    const a = wrapped.prepare("SELECT id FROM videos WHERE id = ?1").bind("v1");
    const b = wrapped.prepare("SELECT COUNT(*) AS n FROM users");
    const out = await wrapped.batch<unknown>([a, b]);
    expect(m.calls).toBe(1);
    expect((out[0]?.results as { id: string }[])[0]?.id).toBe("v1");
    expect((out[1]?.results as { n: number }[])[0]?.n).toBe(0);

    await wrapped.prepare("SELECT 1 AS x").first();
    await wrapped.prepare("SELECT 1 AS x").all();
    expect(m.calls).toBe(3);
  });

  it("labels routes without ids or query strings", () => {
    expect(routeLabel("POST", "/api/videos/test-0e737864/play")).toBe("POST /api/videos/:id/play");
    expect(routeLabel("GET", "/api/videos")).toBe("GET /api/videos");
    expect(routeLabel("GET", "/api/topups/123456/state")).toBe("GET /api/topups/:id/state");
  });
});
