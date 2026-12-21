import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { FREE_LOCK_SEC } from "../src/lib/free-views";
import { buildInitData, FakeR2, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const PASSWORD = "test-dashboard-password-at-least-long";

let db: SqliteD1;
let r2: FakeR2;

async function call(method: string, path: string, token?: string, json?: unknown, at = NOW): Promise<Response> {
  const headers: Record<string, string> = { Origin: "https://app.example.test" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (json !== undefined) headers["Content-Type"] = "application/json";
  const env = makeEnv(db, { MEDIA: r2 as unknown as R2Bucket, ADMIN_DASHBOARD_PASSWORD: PASSWORD });
  const body = json === undefined ? undefined : JSON.stringify(json);
  return handle(new Request(`https://api.test${path}`, { method, headers, body }), env, at);
}

const tokenOf = async (res: Response) => ((await res.json()) as { token: string }).token;
const admin = async () => tokenOf(await call("POST", "/admin/login", undefined, { password: PASSWORD }));
const user = async (at = NOW) =>
  tokenOf(await call("POST", "/api/auth", undefined, { initData: buildInitData(userFields(42, at - 5)) }, at));

const draft = { title: "clip", access: "free", label: "ai-generation", aiDeclared: true };

async function publishedFree(): Promise<string> {
  const res = await call("POST", "/admin/videos", await admin(), draft);
  expect(res.status).toBe(201);
  const id = ((await res.json()) as { video: { id: string } }).video.id;
  await db.prepare("UPDATE videos SET is_published = 1, duration_sec = 100, full_key = 'f', blur_key = 'b' WHERE id = ?").bind(id).run();
  return id;
}

async function lockOf(token: string, at = NOW): Promise<number> {
  const res = await call("GET", "/api/videos", token, undefined, at);
  return ((await res.json()) as { videos: { freeLockSec: number }[] }).videos[0]!.freeLockSec;
}

beforeEach(() => {
  db = new SqliteD1();
  r2 = new FakeR2();
});

describe("free videos (D72)", () => {
  it("requires the AI label and the declaration", async () => {
    const t = await admin();
    const wrongLabel = await call("POST", "/admin/videos", t, { ...draft, label: "classic" });
    expect(await wrongLabel.json()).toMatchObject({ error: "free_requires_ai" });
    const undeclared = await call("POST", "/admin/videos", t, { ...draft, aiDeclared: false });
    expect(await undeclared.json()).toMatchObject({ error: "ai_declaration_required" });
  });

  it("plays in full without payment and cannot be bought", async () => {
    const id = await publishedFree();
    const t = await user();
    const play = await call("POST", `/api/videos/${id}/play`, t, {});
    expect(play.status).toBe(200);
    expect(((await play.json()) as { window: { expiresAt: number | null } }).window.expiresAt).not.toBeNull();
    expect((await call("POST", "/api/pay", t, { videoId: id })).status).toBe(409);
  });

  it("locks for 24h from completion, resets resume, then reopens", async () => {
    const id = await publishedFree();
    const t = await user();
    await call("POST", "/api/progress", t, { videoId: id, positionSec: 89 });
    expect(await lockOf(t)).toBe(0);
    await call("POST", "/api/progress", t, { videoId: id, positionSec: 90 });
    await call("POST", "/api/progress", t, { videoId: id, positionSec: 100 }, NOW + 60);
    expect(await lockOf(t)).toBe(FREE_LOCK_SEC);
    expect((await call("POST", `/api/videos/${id}/play`, t, {})).status).toBe(403);

    const later = NOW + FREE_LOCK_SEC;
    const again = await user(later);
    const play = await call("POST", `/api/videos/${id}/play`, again, {}, later);
    expect(play.status).toBe(200);
    expect(await play.json()).toMatchObject({ resumePositionSec: 0 });
  });

  it("switching back to paid needs a price", async () => {
    const id = await publishedFree();
    const t = await admin();
    expect((await call("PATCH", `/admin/videos/${id}/access`, t, { access: "paid" })).status).toBe(400);
    const ok = await call("PATCH", `/admin/videos/${id}/access`, t, { access: "paid", price: 3000 });
    expect(await ok.json()).toMatchObject({ video: { access: "paid", price: 3000 } });
  });
});
