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

interface AdminVideoLike {
  id: string;
  logoWidthPct: number;
  logoHeightPct: number;
  logoOpacity: number;
  logoBottomPct: number;
  logoRightPct: number;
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
  env?: Env;
  now?: number;
}

async function call(method: string, path: string, opts: CallOpts = {}): Promise<Response> {
  const headers: Record<string, string> = { Origin: ORIGIN };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  }
  const req = new Request(`https://api.test${path}`, { method, headers, body });
  return handle(req, opts.env ?? env(), opts.now ?? NOW);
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

async function createVideo(title = "Logo clip"): Promise<string> {
  const res = await call("POST", "/admin/videos", {
    token: adminToken,
    json: { title, price: 5000, preview_sec: 30 },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { video: { id: string } }).video.id;
}

async function adminVideo(id: string): Promise<AdminVideoLike> {
  const res = await call("GET", "/admin/videos", { token: adminToken });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { videos: AdminVideoLike[] };
  const found = body.videos.find((v) => v.id === id);
  if (!found) throw new Error(`video ${id} missing from admin list`);
  return found;
}

function patchLogo(id: string, json: unknown, token: string | undefined = adminToken): Promise<Response> {
  return call("PATCH", `/admin/videos/${encodeURIComponent(id)}/logo-overlay`, { token, json });
}

beforeEach(async () => {
  db = new SqliteD1();
  r2 = new FakeR2();
  adminToken = await loginAdminToken();
});

describe("logo overlay migration defaults (0010/0011/0012)", () => {
  it("new videos get the approved mockup defaults 28/13/1/4/3.5 in the admin payload", async () => {
    const id = await createVideo();
    const video = await adminVideo(id);
    expect(video.logoWidthPct).toBe(28);
    expect(video.logoHeightPct).toBe(13);
    expect(video.logoOpacity).toBe(1);
    // 0011: pre-existing position preserved (4% above the stage bottom).
    expect(video.logoBottomPct).toBe(4);
    // 0012: pre-existing position preserved (3.5% from the frame right edge).
    expect(video.logoRightPct).toBe(3.5);
  });

  it("rows inserted without logo columns (legacy shape) get the DB defaults", async () => {
    db.exec(
      `INSERT INTO videos (id, title, price, duration_sec, preview_sec, preview_bytes, full_key, blur_key, created_at)
       VALUES ('legacy-1', 'Legacy', 100, 10, 5, 0, 'f', 'b', ${NOW})`,
    );
    const row = db.row<{
      logo_width_pct: number;
      logo_height_pct: number;
      logo_opacity: number;
      logo_bottom_pct: number;
      logo_right_pct: number;
    }>(
      "SELECT logo_width_pct, logo_height_pct, logo_opacity, logo_bottom_pct, logo_right_pct FROM videos WHERE id = 'legacy-1'",
    );
    expect(row?.logo_width_pct).toBe(28);
    expect(row?.logo_height_pct).toBe(13);
    expect(row?.logo_opacity).toBe(1);
    expect(row?.logo_bottom_pct).toBe(4);
    expect(row?.logo_right_pct).toBe(3.5);
  });
});

describe("PATCH /admin/videos/:id/logo-overlay", () => {
  it("saves a valid full payload and persists it", async () => {
    const id = await createVideo();
    const res = await patchLogo(id, { widthPct: 40, heightPct: 20, opacity: 0.7, bottomPct: 0, rightPct: 9 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { video: AdminVideoLike };
    expect(body.video.logoWidthPct).toBe(40);
    expect(body.video.logoHeightPct).toBe(20);
    expect(body.video.logoOpacity).toBe(0.7);
    expect(body.video.logoBottomPct).toBe(0);
    expect(body.video.logoRightPct).toBe(9);

    const listed = await adminVideo(id);
    expect(listed.logoWidthPct).toBe(40);
    expect(listed.logoHeightPct).toBe(20);
    expect(listed.logoOpacity).toBe(0.7);
    expect(listed.logoBottomPct).toBe(0);
    expect(listed.logoRightPct).toBe(9);
  });

  it("accepts snake_case keys and partial patches (absent fields keep stored values)", async () => {
    const id = await createVideo();
    const snake = await patchLogo(id, { width_pct: 20, height_pct: 10, opacity: 0.8 });
    expect(snake.status).toBe(200);

    const partial = await patchLogo(id, { opacity: 0.6 });
    expect(partial.status).toBe(200);
    const body = (await partial.json()) as { video: AdminVideoLike };
    expect(body.video.logoWidthPct).toBe(20);
    expect(body.video.logoHeightPct).toBe(10);
    expect(body.video.logoOpacity).toBe(0.6);
  });

  it("accepts the exact scope boundaries", async () => {
    const id = await createVideo();
    expect((await patchLogo(id, { widthPct: 10, heightPct: 5, opacity: 0.4 })).status).toBe(200);
    expect((await patchLogo(id, { widthPct: 50, heightPct: 25, opacity: 1 })).status).toBe(200);
    const video = await adminVideo(id);
    expect(video.logoWidthPct).toBe(50);
    expect(video.logoHeightPct).toBe(25);
    expect(video.logoOpacity).toBe(1);
  });

  it("rejects every out-of-range value with 400 and leaves stored values untouched", async () => {
    const id = await createVideo();
    const valid = { widthPct: 28, heightPct: 13, opacity: 1 };
    const outOfRange: Array<Record<string, number>> = [
      { ...valid, widthPct: 9 },
      { ...valid, widthPct: 51 },
      { ...valid, heightPct: 4 },
      { ...valid, heightPct: 26 },
      { ...valid, opacity: 0.39 },
      { ...valid, opacity: 1.01 },
      { ...valid, bottomPct: -1 },
      { ...valid, bottomPct: 46 },
      { ...valid, rightPct: -1 },
      { ...valid, rightPct: 101 },
    ];
    for (const json of outOfRange) {
      const res = await patchLogo(id, json);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_logo_overlay" });
    }
    const video = await adminVideo(id);
    expect(video.logoWidthPct).toBe(28);
    expect(video.logoHeightPct).toBe(13);
    expect(video.logoOpacity).toBe(1);
    expect(video.logoBottomPct).toBe(4);
    expect(video.logoRightPct).toBe(3.5);
  });

  it("accepts the vertical boundaries 0 (flush with the frame bottom) and 45", async () => {
    const id = await createVideo();
    expect((await patchLogo(id, { bottomPct: 0 })).status).toBe(200);
    expect((await adminVideo(id)).logoBottomPct).toBe(0);
    expect((await patchLogo(id, { bottom_pct: 45 })).status).toBe(200);
    expect((await adminVideo(id)).logoBottomPct).toBe(45);
  });

  it("accepts the horizontal boundaries 0 (flush with the frame right) and 100", async () => {
    const id = await createVideo();
    expect((await patchLogo(id, { rightPct: 0 })).status).toBe(200);
    expect((await adminVideo(id)).logoRightPct).toBe(0);
    expect((await patchLogo(id, { right_pct: 100 })).status).toBe(200);
    expect((await adminVideo(id)).logoRightPct).toBe(100);
    expect((await patchLogo(id, { rightPct: 101 })).status).toBe(400);
  });

  it("rejects empty and non-numeric payloads with 400", async () => {
    const id = await createVideo();
    expect((await patchLogo(id, {})).status).toBe(400);
    expect((await patchLogo(id, { widthPct: "wide", heightPct: 13, opacity: 1 })).status).toBe(400);
    expect((await patchLogo(id, { widthPct: null, heightPct: 13, opacity: 1 })).status).toBe(400);
  });

  it("404s unknown videos and 400s malformed ids", async () => {
    const valid = { widthPct: 28, heightPct: 13, opacity: 1 };
    const missing = await patchLogo("no-such-video", valid);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });
    expect((await patchLogo("Bad Id!", valid)).status).toBe(400);
  });

  it("requires admin auth", async () => {
    const id = await createVideo();
    // No token at all (patchLogo's default-parameter token would mask this).
    const res = await call("PATCH", `/admin/videos/${encodeURIComponent(id)}/logo-overlay`, {
      json: { widthPct: 28, heightPct: 13, opacity: 1 },
    });
    expect(res.status).toBe(401);
  });
});

describe("logo fields in public payloads", () => {
  async function publishedVideoWithLogo(): Promise<string> {
    const id = await createVideo();
    expect(
      (await patchLogo(id, { widthPct: 40, heightPct: 20, opacity: 0.7, bottomPct: 12, rightPct: 12 })).status,
    ).toBe(200);
    db.exec(
      `UPDATE videos SET is_published = 1, preview_bytes = 100, full_key = 'full/${id}.mp4', blur_key = 'blur/${id}.mp4'
        WHERE id = '${id}'`,
    );
    return id;
  }

  it("catalog (GET /api/videos) exposes the per-video logo size", async () => {
    const id = await publishedVideoWithLogo();
    const token = await userToken();
    const res = await call("GET", "/api/videos", { token });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { videos: AdminVideoLike[] };
    const video = body.videos.find((v) => v.id === id);
    expect(video?.logoWidthPct).toBe(40);
    expect(video?.logoHeightPct).toBe(20);
    expect(video?.logoOpacity).toBe(0.7);
    expect(video?.logoBottomPct).toBe(12);
    expect(video?.logoRightPct).toBe(12);
  });

  it("/play exposes the per-video logo size", async () => {
    const id = await publishedVideoWithLogo();
    const token = await userToken();
    const res = await call("POST", `/api/videos/${encodeURIComponent(id)}/play`, { token });
    expect(res.status).toBe(200);
    const body = (await res.json()) as AdminVideoLike;
    expect(body.logoWidthPct).toBe(40);
    expect(body.logoHeightPct).toBe(20);
    expect(body.logoOpacity).toBe(0.7);
    expect(body.logoBottomPct).toBe(12);
    expect(body.logoRightPct).toBe(12);
  });
});

describe("GET /admin/videos/:id/poster (admin preview)", () => {
  async function videoWithPoster(published: boolean): Promise<string> {
    const id = await createVideo();
    db.exec(`UPDATE videos SET poster_key = 'poster/${id}.jpg', is_published = ${published ? 1 : 0} WHERE id = '${id}'`);
    await r2.put(`poster/${id}.jpg`, new Uint8Array([1, 2, 3]));
    return id;
  }

  it("serves an unpublished poster to admins (private, no-store)", async () => {
    const id = await videoWithPoster(false);
    const res = await call("GET", `/admin/videos/${encodeURIComponent(id)}/poster`, { token: adminToken });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2, 3]);
  });

  it("401s without admin auth", async () => {
    const id = await videoWithPoster(false);
    const res = await call("GET", `/admin/videos/${encodeURIComponent(id)}/poster`);
    expect(res.status).toBe(401);
  });

  it("404s unknown videos and videos without a poster yet", async () => {
    const missing = await call("GET", "/admin/videos/no-such-video/poster", { token: adminToken });
    expect(missing.status).toBe(404);
    const draftId = await createVideo("No poster yet");
    const res = await call("GET", `/admin/videos/${encodeURIComponent(draftId)}/poster`, { token: adminToken });
    expect(res.status).toBe(404);
  });

  it("leaves the public /poster/:id published-only (drafts 404, published 200)", async () => {
    const id = await videoWithPoster(false);
    expect((await call("GET", `/poster/${encodeURIComponent(id)}`)).status).toBe(404);
    db.exec(`UPDATE videos SET is_published = 1 WHERE id = '${id}'`);
    const res = await call("GET", `/poster/${encodeURIComponent(id)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
  });
});
