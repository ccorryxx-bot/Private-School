import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { FakeR2, makeEnv, SqliteD1 } from "./helpers";

const NOW = 1_800_000_000;
const PASSWORD = "test-dashboard-password-at-least-long";
let db: SqliteD1;
let r2: FakeR2;
let token: string;

function call(method: string, path: string, body?: BodyInit, auth = true, json = false): Promise<Response> {
  const headers: Record<string, string> = { Origin: "https://app.example.test" };
  if (auth && token) headers.Authorization = `Bearer ${token}`;
  if (json) headers["Content-Type"] = "application/json";
  const env = makeEnv(db, { MEDIA: r2 as unknown as R2Bucket, ADMIN_DASHBOARD_PASSWORD: PASSWORD });
  return handle(new Request(`https://api.test${path}`, { method, headers, body }), env, NOW);
}

function image(type = "image/webp"): FormData {
  const form = new FormData();
  form.append("file", new File([new Uint8Array([1, 2, 3])], "m", { type }));
  return form;
}

type Dto = { id: string; markKey: string | null; picUrl: string | null };

async function create(): Promise<Dto> {
  const res = await call("POST", "/admin/profiles", JSON.stringify({ name: "Kate" }), true, true);
  return ((await res.json()) as { profile: Dto }).profile;
}

beforeEach(async () => {
  db = new SqliteD1();
  r2 = new FakeR2();
  token = "";
  const res = await call("POST", "/admin/login", JSON.stringify({ password: PASSWORD }), false, true);
  token = ((await res.json()) as { token: string }).token;
});

describe("profile mark image (D79)", () => {
  it("stores a mark without touching the public picture", async () => {
    const { id } = await create();
    const res = await call("PUT", `/admin/profiles/${id}/mark`, image());
    expect(res.status).toBe(200);
    const { profile } = (await res.json()) as { profile: Dto };
    expect(profile.markKey).toMatch(/^marks\//);
    expect(profile.picUrl).toBeNull();
    expect((await call("GET", `/profile-pic/${id}`)).status).toBe(404);
    const got = await call("GET", `/admin/profiles/${id}/mark`);
    expect(got.status).toBe(200);
    expect(got.headers.get("Content-Type")).toBe("image/webp");
    expect(got.headers.get("Cache-Control")).toContain("no-store");
  });

  it("flags only profiles created on the Pre Profile tab (D80)", async () => {
    await create();
    const res = await call("POST", "/admin/profiles", JSON.stringify({ name: "Pre", preProfile: true }), true, true);
    expect(((await res.json()) as { profile: { isPre: boolean } }).profile.isPre).toBe(true);
    const list = (await (await call("GET", "/admin/profiles")).json()) as { profiles: { isPre: boolean }[] };
    expect(list.profiles.filter((p) => p.isPre)).toHaveLength(1);
  });

  it("serves a background publicly and keeps it apart from the picture (D82)", async () => {
    const { id } = await create();
    const res = await call("PUT", `/admin/profiles/${id}/bg`, image());
    const { profile } = (await res.json()) as { profile: Dto & { bgUrl: string } };
    expect(profile.bgUrl).toContain(`/profile-bg/${id}?v=`);
    expect(profile.picUrl).toBeNull();
    expect((await call("GET", `/profile-bg/${id}`, undefined, false)).status).toBe(200);
    expect((await call("GET", `/profile-pic/${id}`, undefined, false)).status).toBe(404);
    expect((await call("PUT", `/admin/profiles/${id}/bg`, image(), false)).status).toBe(401);
  });

  it("lists room/extra video + extra photo counts (D129)", async () => {
    const { id } = await create();
    const ins = db.raw.prepare(
      `INSERT INTO videos (id, title, price, duration_sec, preview_sec, preview_bytes,
         full_key, blur_key, is_published, created_at, profile_id, kind)
       VALUES (?, 't', 5100, 60, 10, 100, 'f', 'b', 1, ?, ?, ?)`,
    );
    ins.run("v-room-1", NOW, id, "room");
    ins.run("v-room-2", NOW, id, "room");
    ins.run("v-extra-1", NOW, id, "extra");
    db.raw.prepare(
      `INSERT INTO extra_photos (id, profile_id, caption, token_price, image_key, thumb_key, is_published, created_at)
       VALUES ('ph1', ?, '', 5, 'i', 't', 1, ?)`,
    ).run(id, NOW);
    db.raw.prepare("UPDATE profiles SET bio = 'hello', last_seen_at = ? WHERE id = ?").run(NOW - 3600, id);
    const list = (await (await call("GET", "/admin/profiles")).json()) as {
      profiles: { roomVideos: number; extraVideos: number; extraPhotos: number; bio: string; lastSeenAt: number }[];
    };
    expect(list.profiles[0]).toMatchObject({
      roomVideos: 2, extraVideos: 1, extraPhotos: 1, bio: "hello", lastSeenAt: NOW - 3600,
    });
  });

  it("is admin only and rejects non-images", async () => {
    const { id } = await create();
    expect((await call("GET", `/admin/profiles/${id}/mark`, undefined, false)).status).toBe(401);
    expect((await call("PUT", `/admin/profiles/${id}/mark`, image(), false)).status).toBe(401);
    expect((await call("PUT", `/admin/profiles/${id}/mark`, image("text/html"))).status).toBe(400);
    expect((await call("GET", `/admin/profiles/${id}/mark`)).status).toBe(404);
  });
});
