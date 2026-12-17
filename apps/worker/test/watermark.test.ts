import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { buildInitData, FakeR2, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const DASHBOARD_PASSWORD = "test-dashboard-password-at-least-long";
const ORIGIN = "https://app.example.test";
const MINI_APP_URL = "https://private.example.test/app/?x=1";

let db: SqliteD1;
let r2: FakeR2;
let adminToken: string;

interface Wm {
  opacity: number;
  logoPct: number;
  urlPct: number;
  custom?: boolean;
  url: string;
}
interface AdminVideoLike {
  id: string;
  watermark: Wm;
}
interface CatalogVideoLike {
  id: string;
  watermark: Omit<Wm, "custom">;
}

function env(overrides: Partial<Env> = {}): Env {
  return makeEnv(db, {
    MEDIA: r2 as unknown as R2Bucket,
    ADMIN_DASHBOARD_PASSWORD: DASHBOARD_PASSWORD,
    MINI_APP_URL,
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

async function createVideo(title = "Watermark clip"): Promise<string> {
  const res = await call("POST", "/admin/videos", {
    token: adminToken,
    json: { title, price: 5000, preview_sec: 30 },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { video: { id: string } }).video.id;
}

function publish(id: string): void {
  db.exec(
    `UPDATE videos SET is_published = 1, preview_bytes = 100, full_key = 'full/${id}.mp4', blur_key = 'blur/${id}.mp4'
      WHERE id = '${id}'`,
  );
}

async function adminVideo(id: string): Promise<AdminVideoLike> {
  const res = await call("GET", "/admin/videos", { token: adminToken });
  expect(res.status).toBe(200);
  const found = ((await res.json()) as { videos: AdminVideoLike[] }).videos.find((v) => v.id === id);
  if (!found) throw new Error(`video ${id} missing from admin list`);
  return found;
}

async function catalogVideo(id: string): Promise<CatalogVideoLike | undefined> {
  const res = await call("GET", "/api/videos", { token: await userToken() });
  expect(res.status).toBe(200);
  return ((await res.json()) as { videos: CatalogVideoLike[] }).videos.find((v) => v.id === id);
}

function patchWm(id: string, json: unknown, token: string | undefined = adminToken): Promise<Response> {
  return call("PATCH", `/admin/videos/${encodeURIComponent(id)}/watermark`, { token, json });
}

const GOOD = { opacity: 0.25, logoPct: 30, urlPct: 4 };

beforeEach(async () => {
  db = new SqliteD1();
  r2 = new FakeR2();
  adminToken = await loginAdminToken();
});

describe("watermark defaults (migration 0016)", () => {
  it("a new video follows the built-in default: 0.18 / 22 / 3, not custom, brand URL", async () => {
    const id = await createVideo();
    const wm = (await adminVideo(id)).watermark;
    expect(wm).toEqual({ opacity: 0.18, logoPct: 22, urlPct: 3, custom: false, url: "https://avlive.fans" });
  });

  it("a new video row has NULL override columns", async () => {
    const id = await createVideo();
    const row = db.row<{ a: number | null; b: number | null; c: number | null }>(
      `SELECT wm_opacity AS a, wm_logo_pct AS b, wm_url_pct AS c FROM videos WHERE id = '${id}'`,
    );
    expect(row).toEqual({ a: null, b: null, c: null });
  });

  it("the URL is the fixed brand URL and ignores MINI_APP_URL (set, unset or malformed)", async () => {
    const id = await createVideo();
    for (const mini of [MINI_APP_URL, undefined, "not a url"]) {
      const res = await handle(
        new Request("https://api.test/admin/videos", {
          headers: { Origin: ORIGIN, Authorization: `Bearer ${adminToken}` },
        }),
        env({ MINI_APP_URL: mini }),
        NOW,
      );
      expect(res.status).toBe(200);
      const v = ((await res.json()) as { videos: AdminVideoLike[] }).videos.find((x) => x.id === id);
      expect(v?.watermark.url).toBe("https://avlive.fans");
    }
  });

  it("a corrupt or out-of-range default row falls back to the built-in value per field", async () => {
    db.exec(
      `INSERT INTO settings (key, value, updated_at) VALUES ('wm_opacity', '9', 1), ('wm_logo_pct', 'abc', 1), ('wm_url_pct', '5', 1)`,
    );
    const id = await createVideo();
    const wm = (await adminVideo(id)).watermark;
    expect(wm.opacity).toBe(0.18);
    expect(wm.logoPct).toBe(22);
    expect(wm.urlPct).toBe(5);
  });

  it("DB CHECK rejects out-of-range overrides (defense in depth)", async () => {
    const id = await createVideo();
    expect(() => db.exec(`UPDATE videos SET wm_opacity = 0.9 WHERE id = '${id}'`)).toThrow();
    expect(() => db.exec(`UPDATE videos SET wm_logo_pct = 5 WHERE id = '${id}'`)).toThrow();
    expect(() => db.exec(`UPDATE videos SET wm_url_pct = 10 WHERE id = '${id}'`)).toThrow();
  });
});

describe("PATCH /admin/videos/:id/watermark (per-video override)", () => {
  it("saves an override, marks the video custom and persists it", async () => {
    const id = await createVideo();
    const res = await patchWm(id, GOOD);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { video: AdminVideoLike };
    expect(body.video.watermark).toMatchObject({ ...GOOD, custom: true });
    expect((await adminVideo(id)).watermark).toMatchObject({ ...GOOD, custom: true });
  });

  it("an override does not touch the default or other videos", async () => {
    const a = await createVideo("a");
    const b = await createVideo("b");
    expect((await patchWm(a, GOOD)).status).toBe(200);
    expect((await adminVideo(b)).watermark).toMatchObject({ opacity: 0.18, logoPct: 22, urlPct: 3, custom: false });
    expect(db.row("SELECT key FROM settings WHERE key LIKE 'wm_%'")).toBeNull();
  });

  it("re-saving the same values is idempotent", async () => {
    const id = await createVideo();
    expect((await patchWm(id, GOOD)).status).toBe(200);
    const first = (await adminVideo(id)).watermark;
    expect((await patchWm(id, GOOD)).status).toBe(200);
    expect((await adminVideo(id)).watermark).toEqual(first);
  });

  it("accepts snake_case and numeric strings", async () => {
    const id = await createVideo();
    const res = await patchWm(id, { opacity: "0.3", logo_pct: "20", url_pct: 3 });
    expect(res.status).toBe(200);
    expect((await adminVideo(id)).watermark).toMatchObject({ opacity: 0.3, logoPct: 20, urlPct: 3 });
  });

  it("accepts the bounds exactly", async () => {
    const id = await createVideo();
    expect((await patchWm(id, { opacity: 0.06, logoPct: 12, urlPct: 2 })).status).toBe(200);
    expect((await patchWm(id, { opacity: 0.4, logoPct: 36, urlPct: 6 })).status).toBe(200);
  });

  it.each([
    ["opacity below min", { ...GOOD, opacity: 0.05 }],
    ["opacity above max", { ...GOOD, opacity: 0.41 }],
    ["logoPct below min", { ...GOOD, logoPct: 11 }],
    ["logoPct above max", { ...GOOD, logoPct: 37 }],
    ["urlPct below min", { ...GOOD, urlPct: 1.9 }],
    ["urlPct above max", { ...GOOD, urlPct: 6.1 }],
    ["missing opacity", { logoPct: 22, urlPct: 3 }],
    ["missing logoPct", { opacity: 0.2, urlPct: 3 }],
    ["missing urlPct", { opacity: 0.2, logoPct: 22 }],
    ["NaN string", { ...GOOD, opacity: "abc" }],
    ["null field", { ...GOOD, urlPct: null }],
    ["non-boolean saveAsDefault", { ...GOOD, saveAsDefault: "yes" }],
  ])("400 bad_watermark: %s", async (_name, body) => {
    const id = await createVideo();
    const res = await patchWm(id, body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("bad_watermark");
    expect((await adminVideo(id)).watermark.custom).toBe(false);
  });

  it("404 for an unknown video, 400 for a malformed id", async () => {
    expect((await patchWm("no-such-video", GOOD)).status).toBe(404);
    expect((await patchWm("BAD ID!", GOOD)).status).toBe(400);
  });

  it("requires admin auth", async () => {
    const id = await createVideo();
    const noToken = await call("PATCH", `/admin/videos/${id}/watermark`, { json: GOOD });
    expect(noToken.status).toBe(401);
    const asUser = await patchWm(id, GOOD, await userToken());
    expect(asUser.status).toBeGreaterThanOrEqual(401);
    expect((await adminVideo(id)).watermark.custom).toBe(false);
  });
});

describe("saveAsDefault", () => {
  it("writes the default, clears this video's override and keeps it following the default", async () => {
    const id = await createVideo();
    expect((await patchWm(id, { opacity: 0.1, logoPct: 14, urlPct: 2 })).status).toBe(200);
    expect((await adminVideo(id)).watermark.custom).toBe(true);

    const res = await patchWm(id, { ...GOOD, saveAsDefault: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { video: AdminVideoLike }).video.watermark).toMatchObject({
      ...GOOD,
      custom: false,
    });
    const row = db.row<{ a: number | null }>(`SELECT wm_opacity AS a FROM videos WHERE id = '${id}'`);
    expect(row?.a).toBeNull();
  });

  it("a video created AFTER the default is set uses it with no tuning", async () => {
    const first = await createVideo("first");
    expect((await patchWm(first, { ...GOOD, saveAsDefault: true })).status).toBe(200);
    const later = await createVideo("later");
    expect((await adminVideo(later)).watermark).toMatchObject({ ...GOOD, custom: false });
  });

  it("changing the default again moves every non-custom video, custom ones stay put", async () => {
    const a = await createVideo("a");
    const b = await createVideo("b");
    const c = await createVideo("c");
    expect((await patchWm(c, { opacity: 0.35, logoPct: 34, urlPct: 5 })).status).toBe(200);

    expect((await patchWm(a, { ...GOOD, saveAsDefault: true })).status).toBe(200);
    expect((await adminVideo(b)).watermark).toMatchObject({ ...GOOD, custom: false });
    expect((await adminVideo(c)).watermark).toMatchObject({ opacity: 0.35, logoPct: 34, urlPct: 5, custom: true });

    const next = { opacity: 0.12, logoPct: 18, urlPct: 3 };
    expect((await patchWm(a, { ...next, saveAsDefault: true })).status).toBe(200);
    expect((await adminVideo(b)).watermark).toMatchObject({ ...next, custom: false });
    expect((await adminVideo(c)).watermark.custom).toBe(true);
  });

  it("an invalid body leaves the default untouched (atomic: no partial write)", async () => {
    const id = await createVideo();
    expect((await patchWm(id, { ...GOOD, urlPct: 99, saveAsDefault: true })).status).toBe(400);
    expect(db.row("SELECT key FROM settings WHERE key LIKE 'wm_%'")).toBeNull();
  });
});

describe("watermark in the player catalog", () => {
  it("GET /api/videos carries the resolved values (default for followers, override for custom)", async () => {
    const follower = await createVideo("follower");
    const custom = await createVideo("custom");
    publish(follower);
    publish(custom);
    expect((await patchWm(custom, GOOD)).status).toBe(200);

    expect((await catalogVideo(follower))?.watermark).toEqual({
      opacity: 0.18,
      logoPct: 22,
      urlPct: 3,
      url: "https://avlive.fans",
    });
    expect((await catalogVideo(custom))?.watermark).toEqual({ ...GOOD, url: "https://avlive.fans" });
  });

  it("saving a default is visible to the player on the next catalog load", async () => {
    const id = await createVideo();
    publish(id);
    expect((await patchWm(id, { ...GOOD, saveAsDefault: true })).status).toBe(200);
    expect((await catalogVideo(id))?.watermark).toMatchObject(GOOD);
  });

  it("does not leak the custom flag or any storage key", async () => {
    const id = await createVideo();
    publish(id);
    const res = await call("GET", "/api/videos", { token: await userToken() });
    const text = await res.text();
    expect(text).not.toContain("custom");
    expect(text).not.toContain("wm_opacity");
  });
});
