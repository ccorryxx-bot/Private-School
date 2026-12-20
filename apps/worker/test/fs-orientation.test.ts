import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { buildInitData, FakeR2, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const DASHBOARD_PASSWORD = "test-dashboard-password-at-least-long";
const ORIGIN = "https://app.example.test";

let db: SqliteD1;
let r2: FakeR2;
let adminToken: string;

interface OrientationVideo {
  id: string;
  fsOrientation?: string;
}

function env(overrides: Partial<Env> = {}): Env {
  return makeEnv(db, {
    MEDIA: r2 as unknown as R2Bucket,
    ADMIN_DASHBOARD_PASSWORD: DASHBOARD_PASSWORD,
    ...overrides,
  });
}

interface CallOpts {
  token?: string;
  json?: unknown;
}

async function call(method: string, path: string, opts: CallOpts = {}): Promise<Response> {
  const headers: Record<string, string> = { Origin: ORIGIN };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  }
  return handle(new Request(`https://api.test${path}`, { method, headers, body }), env(), NOW);
}

async function loginAdminToken(): Promise<string> {
  const res = await call("POST", "/admin/login", { json: { password: DASHBOARD_PASSWORD } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function userToken(id = 42): Promise<string> {
  const initData = buildInitData(userFields(id, NOW - 5));
  const res = await call("POST", "/api/auth", { json: { initData } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function publishedVideo(title: string): Promise<string> {
  const res = await call("POST", "/admin/videos", {
    token: adminToken,
    json: { title, price: 5000, preview_sec: 30 },
  });
  expect(res.status).toBe(201);
  const id = ((await res.json()) as { video: { id: string } }).video.id;
  db.exec(
    `UPDATE videos SET is_published = 1, preview_bytes = 100, full_key = 'full/${id}.mp4', blur_key = 'blur/${id}.mp4'
      WHERE id = '${id}'`,
  );
  return id;
}

function setOrientation(id: string, fsOrientation: string): Promise<Response> {
  return call("PATCH", `/admin/videos/${encodeURIComponent(id)}/fs-orientation`, {
    token: adminToken,
    json: { fsOrientation },
  });
}

beforeEach(async () => {
  db = new SqliteD1();
  r2 = new FakeR2();
  adminToken = await loginAdminToken();
});

describe("fullscreen orientation in public payloads (0020)", () => {
  it("catalog (GET /api/videos): landscape for the flagged video, auto for the rest", async () => {
    const wide = await publishedVideo("Wide one");
    const normal = await publishedVideo("Normal one");
    expect((await setOrientation(wide, "landscape")).status).toBe(200);

    const token = await userToken();
    const res = await call("GET", "/api/videos", { token });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { videos: OrientationVideo[] };
    expect(body.videos.find((v) => v.id === wide)?.fsOrientation).toBe("landscape");
    expect(body.videos.find((v) => v.id === normal)?.fsOrientation).toBe("auto");
  });

  it("/play exposes the flag, and a toggle back to auto is picked up on the next call", async () => {
    const id = await publishedVideo("Wide one");
    const token = await userToken();
    const play = async () => {
      const res = await call("POST", `/api/videos/${encodeURIComponent(id)}/play`, { token });
      expect(res.status).toBe(200);
      return (await res.json()) as OrientationVideo;
    };

    expect((await play()).fsOrientation).toBe("auto");
    await setOrientation(id, "landscape");
    expect((await play()).fsOrientation).toBe("landscape");
    await setOrientation(id, "auto");
    expect((await play()).fsOrientation).toBe("auto");
  });

  it("the DB refuses any value other than auto or landscape", async () => {
    const id = await publishedVideo("Guarded");
    expect(() => db.exec(`UPDATE videos SET fs_orientation = 'portrait' WHERE id = '${id}'`)).toThrow();
  });
});
