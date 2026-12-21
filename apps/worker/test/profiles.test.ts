import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { profilePicUrl } from "../src/lib/profile-pic";
import type { Env } from "../src/env";
import { FakeR2, buildInitData, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const ORIGIN = "https://app.example.test";
const DASHBOARD_PASSWORD = "test-dashboard-password-at-least-long";
const PROCESSOR = "test-processor-token-at-least-long";

let db: SqliteD1;
let r2: FakeR2;
let adminToken: string;

function env(overrides: Partial<Env> = {}): Env {
  return makeEnv(db, {
    MEDIA: r2 as unknown as R2Bucket,
    ADMIN_DASHBOARD_PASSWORD: DASHBOARD_PASSWORD,
    PROCESSOR_TOKEN: PROCESSOR,
    R2_S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
    R2_S3_ACCESS_KEY_ID: "test-access-key-id",
    R2_S3_SECRET_ACCESS_KEY: "test-secret-access-key",
    ...overrides,
  });
}

interface CallOptions {
  token?: string;
  json?: unknown;
  form?: FormData;
  now?: number;
}

async function call(method: string, path: string, opts: CallOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { Origin: ORIGIN };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: BodyInit | undefined;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  } else if (opts.form) {
    body = opts.form;
  }
  const req = new Request(`https://api.test${path}`, { method, headers, body });
  return handle(req, env(), opts.now ?? NOW);
}

async function loginToken(): Promise<string> {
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

interface ProfileDto {
  id: string;
  name: string;
  picKey: string | null;
  picUrl: string | null;
  sortOrder: number;
  createdAt: number;
}

async function createProfile(name: string, extra: Record<string, unknown> = {}): Promise<ProfileDto> {
  const res = await call("POST", "/admin/profiles", {
    token: adminToken,
    json: { name, ...extra },
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { profile: ProfileDto }).profile;
}

function seedProfile(id: string, name: string, opts: { picKey?: string | null; sortOrder?: number; createdAt?: number; label?: string | null } = {}): void {
  db.exec(
    `INSERT INTO profiles (id, name, pic_key, sort_order, created_at, label)
     VALUES ('${id}', '${name}', ${opts.picKey ? `'${opts.picKey}'` : "NULL"}, ${opts.sortOrder ?? 0}, ${opts.createdAt ?? NOW}, ${opts.label ? `'${opts.label}'` : "NULL"})`,
  );
}

function seedVideo(id: string, opts: { profileId?: string | null; published?: number; label?: string | null; createdAt?: number } = {}): void {
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, profile_id, label, is_published, created_at)
     VALUES ('${id}', 'Video ${id}', 5000, 'MMK', 100, 10, 100,
             'full/${id}.mp4', 'blur/${id}.mp4', NULL, ${opts.profileId ? `'${opts.profileId}'` : "NULL"}, ${opts.label ? `'${opts.label}'` : "NULL"}, ${opts.published ?? 1}, ${opts.createdAt ?? NOW})`,
  );
}

function picForm(bytes: Uint8Array, type: string, name = "pic.jpg"): FormData {
  const form = new FormData();
  form.append("file", new File([bytes as BlobPart], name, { type }));
  return form;
}

beforeEach(async () => {
  db = new SqliteD1();
  r2 = new FakeR2();
  adminToken = await loginToken();
});

describe("admin profile CRUD", () => {
  it("creates a profile with a slugged id and trims the name", async () => {
    const profile = await createProfile("  Kate  ");
    expect(profile.name).toBe("Kate");
    expect(profile.id).toMatch(/^kate-[a-z0-9]+$/);
    expect(profile.picKey).toBeNull();
    expect(profile.picUrl).toBeNull();
    expect(profile.sortOrder).toBe(0);
    const row = db.row<{ name: string; pic_key: string | null }>(
      "SELECT name, pic_key FROM profiles WHERE id = ?",
      profile.id,
    );
    expect(row).toEqual({ name: "Kate", pic_key: null });
  });

  it("falls back to a generic slug for non-latin names", async () => {
    const profile = await createProfile("မိတ်ဆွေ");
    expect(profile.id).toMatch(/^profile-[a-z0-9]+$/);
  });

  it("stores an explicit sort order and rejects a negative one", async () => {
    const profile = await createProfile("Second", { sortOrder: 5 });
    expect(profile.sortOrder).toBe(5);
    const bad = await call("POST", "/admin/profiles", {
      token: adminToken,
      json: { name: "Bad", sortOrder: -1 },
    });
    expect(bad.status).toBe(400);
    await expect(bad.json()).resolves.toEqual({ error: "bad_sort_order" });
  });

  it("rejects empty and missing names", async () => {
    for (const json of [{ name: "" }, { name: "   " }, {}, { name: 42 }]) {
      const res = await call("POST", "/admin/profiles", { token: adminToken, json });
      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toEqual({ error: "bad_name" });
    }
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM profiles")?.n).toBe(0);
  });

  it("requires admin auth on list and create", async () => {
    expect((await call("GET", "/admin/profiles")).status).toBe(401);
    expect((await call("GET", "/admin/profiles", { token: "nope" })).status).toBe(401);
    expect(
      (await call("POST", "/admin/profiles", { json: { name: "Nope" } })).status,
    ).toBe(401);
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM profiles")?.n).toBe(0);
  });

  it("lists profiles ordered by sort_order then created_at", async () => {
    seedProfile("b-profile", "B", { sortOrder: 2, createdAt: NOW });
    seedProfile("a-profile", "A", { sortOrder: 1, createdAt: NOW + 10 });
    seedProfile("c-profile", "C", { sortOrder: 1, createdAt: NOW - 10 });
    const res = await call("GET", "/admin/profiles", { token: adminToken });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { profiles: ProfileDto[] };
    expect(body.profiles.map((p) => p.id)).toEqual(["c-profile", "a-profile", "b-profile"]);
  });
});

describe("profile pic upload", () => {
  it("stores a jpeg in R2, links it on the profile and serves it back", async () => {
    const profile = await createProfile("Kate");
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0x01, 0x02]);
    const res = await call("PUT", `/admin/profiles/${profile.id}/pic`, {
      token: adminToken,
      form: picForm(bytes, "image/jpeg"),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { profile: ProfileDto };
    expect(body.profile.picUrl).toBe(profilePicUrl(profile.id, body.profile.picKey as string));
    expect(body.profile.picUrl).toMatch(new RegExp(`^/profile-pic/${profile.id}\\?v=[a-z0-9]+$`));
    expect(body.profile.picKey).toMatch(new RegExp(`^profiles/${profile.id}-[a-z0-9]+\\.jpg$`));
    expect(r2.objects.get(body.profile.picKey as string)).toEqual(bytes);

    // the versioned URL the apps use serves the picture (the query is ignored by the route)
    const pic = await call("GET", body.profile.picUrl as string);
    expect(pic.status).toBe(200);
    expect(pic.headers.get("Content-Type")).toBe("image/jpeg");
    expect(pic.headers.get("Cache-Control")).toContain("public");
    expect(pic.headers.get("Cache-Control")).toContain("max-age=31536000");
    expect(pic.headers.get("Cache-Control")).toContain("immutable");
    expect(pic.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(new Uint8Array(await pic.arrayBuffer())).toEqual(bytes);
  });

  it("replaces the pic: new key stored, old key deleted", async () => {
    const profile = await createProfile("Kate");
    const first = await call("PUT", `/admin/profiles/${profile.id}/pic`, {
      token: adminToken,
      form: picForm(new Uint8Array([1, 2, 3]), "image/jpeg"),
    });
    const firstProfile = ((await first.json()) as { profile: ProfileDto }).profile;

    const second = await call("PUT", `/admin/profiles/${profile.id}/pic`, {
      token: adminToken,
      form: picForm(new Uint8Array([4, 5, 6, 7]), "image/png", "pic.png"),
    });
    expect(second.status).toBe(200);
    const secondProfile = ((await second.json()) as { profile: ProfileDto }).profile;
    expect(secondProfile.picKey).toMatch(/\.png$/);
    expect(secondProfile.picKey).not.toBe(firstProfile.picKey);
    expect(r2.objects.has(firstProfile.picKey as string)).toBe(false);
    expect(r2.objects.has(secondProfile.picKey as string)).toBe(true);

    // a replaced picture gets a NEW url, so cached copies of the old one are never shown again
    expect(secondProfile.picUrl).not.toBe(firstProfile.picUrl);
    const pic = await call("GET", secondProfile.picUrl as string);
    expect(pic.headers.get("Content-Type")).toBe("image/png");
  });

  it("rejects non-image types, empty files, missing file part and oversize files", async () => {
    const profile = await createProfile("Kate");

    const wrongType = await call("PUT", `/admin/profiles/${profile.id}/pic`, {
      token: adminToken,
      form: picForm(new Uint8Array([1, 2]), "text/plain", "notes.txt"),
    });
    expect(wrongType.status).toBe(400);
    await expect(wrongType.json()).resolves.toEqual({ error: "bad_file_type" });

    const empty = await call("PUT", `/admin/profiles/${profile.id}/pic`, {
      token: adminToken,
      form: picForm(new Uint8Array(0), "image/jpeg"),
    });
    expect(empty.status).toBe(400);
    await expect(empty.json()).resolves.toEqual({ error: "bad_file" });

    const noFile = await call("PUT", `/admin/profiles/${profile.id}/pic`, {
      token: adminToken,
      form: new FormData(),
    });
    expect(noFile.status).toBe(400);
    await expect(noFile.json()).resolves.toEqual({ error: "bad_file" });

    const oversize = await call("PUT", `/admin/profiles/${profile.id}/pic`, {
      token: adminToken,
      form: picForm(new Uint8Array(5 * 1024 * 1024 + 1), "image/jpeg"),
    });
    expect(oversize.status).toBe(413);
    await expect(oversize.json()).resolves.toEqual({ error: "payload_too_large" });

    expect(db.row<{ pic_key: string | null }>("SELECT pic_key FROM profiles WHERE id = ?", profile.id)?.pic_key).toBeNull();
    expect(r2.objects.size).toBe(0);
  });

  it("404s unknown profiles and bad id formats, 401s without a token", async () => {
    expect(
      (
        await call("PUT", "/admin/profiles/ghost-profile/pic", {
          token: adminToken,
          form: picForm(new Uint8Array([1]), "image/jpeg"),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("PUT", "/admin/profiles/BAD_ID!/pic", {
          token: adminToken,
          form: picForm(new Uint8Array([1]), "image/jpeg"),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call("PUT", "/admin/profiles/whatever-profile/pic", {
          form: picForm(new Uint8Array([1]), "image/jpeg"),
        })
      ).status,
    ).toBe(401);
  });

  it("serves 404 for missing profiles, bad ids and profiles without a pic", async () => {
    const profile = await createProfile("NoPic");
    expect((await call("GET", `/profile-pic/${profile.id}`)).status).toBe(404);
    expect((await call("GET", "/profile-pic/ghost-profile")).status).toBe(404);
    expect((await call("GET", "/profile-pic/BAD_ID!")).status).toBe(404);
  });
});

describe("video create profile_id", () => {
  const base = { title: "Clip", price: 5000, preview_sec: 30 };

  it("links a valid profile and exposes profileId on the DTO", async () => {
    const profile = await createProfile("Kate");
    const res = await call("POST", "/admin/videos", {
      token: adminToken,
      json: { ...base, profileId: profile.id },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { video: { profileId: string | null } };
    expect(body.video.profileId).toBe(profile.id);
    expect(
      db.row<{ profile_id: string | null }>("SELECT profile_id FROM videos")?.profile_id,
    ).toBe(profile.id);
  });

  it("accepts the snake_case profile_id key too", async () => {
    const profile = await createProfile("Kate");
    const res = await call("POST", "/admin/videos", {
      token: adminToken,
      json: { ...base, profile_id: profile.id },
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { video: { profileId: string } }).video.profileId).toBe(profile.id);
  });

  it("defaults to null when omitted", async () => {
    const res = await call("POST", "/admin/videos", { token: adminToken, json: base });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { video: { profileId: string | null } }).video.profileId).toBeNull();
  });

  it("rejects unknown and malformed profile ids without creating a video", async () => {
    for (const profileId of ["ghost-profile", "BAD ID!", "../escape"]) {
      const res = await call("POST", "/admin/videos", {
        token: adminToken,
        json: { ...base, profileId },
      });
      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toEqual({ error: "bad_profile_id" });
    }
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM videos")?.n).toBe(0);
  });
});

describe("catalog profile grouping", () => {
  interface CatalogVideo {
    id: string;
    profileId: string | null;
  }
  interface Group {
    id: string;
    name: string;
    picUrl: string | null;
    videoCount: number;
    videos: CatalogVideo[];
  }
  interface Catalog {
    videos: CatalogVideo[];
    profiles: Group[];
  }

  async function catalog(token?: string): Promise<{ res: Response; body: Catalog }> {
    const res = await call("GET", "/api/videos", { token });
    return { res, body: (await res.json()) as Catalog };
  }

  it("groups published videos by profile, keeps the flat list, appends __all__ last", async () => {
    const token = await userToken();
    seedProfile("p2", "Second", { sortOrder: 2 });
    seedProfile("p1", "First", { sortOrder: 1, picKey: "profiles/p1-abc.jpg" });
    seedProfile("empty", "Empty", { sortOrder: 3 });
    seedVideo("v-p1-a", { profileId: "p1" });
    seedVideo("v-p1-b", { profileId: "p1" });
    seedVideo("v-p1-draft", { profileId: "p1", published: 0 });
    seedVideo("v-p2", { profileId: "p2" });
    seedVideo("v-free");

    const { res, body } = await catalog(token);
    expect(res.status).toBe(200);

    // Flat list stays back-compatible: every published video, no drafts.
    expect(body.videos.map((v) => v.id).sort()).toEqual(["v-free", "v-p1-a", "v-p1-b", "v-p2"]);
    expect(body.videos.find((v) => v.id === "v-p1-a")?.profileId).toBe("p1");
    expect(body.videos.find((v) => v.id === "v-free")?.profileId).toBeNull();

    // Grouped: sort order respected, empty profile hidden, __all__ appended last.
    expect(body.profiles.map((g) => g.id)).toEqual(["p1", "p2", "__all__"]);
    const [p1, p2, all] = body.profiles;
    expect(p1?.picUrl).toMatch(/^\/profile-pic\/p1\?v=[a-z0-9]+$/);
    expect(p1?.videoCount).toBe(2);
    expect(p1?.videos.map((v) => v.id).sort()).toEqual(["v-p1-a", "v-p1-b"]);
    expect(p2?.picUrl).toBeNull();
    expect(p2?.videoCount).toBe(1);
    expect(all?.videoCount).toBe(1);
    expect(all?.videos.map((v) => v.id)).toEqual(["v-free"]);
  });

  it("puts videos pointing at a missing profile into the fallback bucket", async () => {
    const token = await userToken();
    // FK enforcement makes orphans impossible via the API; disable it here to
    // prove the catalog grouping still never hides such a video.
    db.exec("PRAGMA foreign_keys = OFF");
    seedVideo("v-ghost", { profileId: "ghost-profile" });
    db.exec("PRAGMA foreign_keys = ON");
    const { body } = await catalog(token);
    expect(body.profiles.map((g) => g.id)).toEqual(["__all__"]);
    expect(body.profiles[0]?.videos.map((v) => v.id)).toEqual(["v-ghost"]);
  });

  it("returns an empty profiles list when nothing is published", async () => {
    const token = await userToken();
    seedVideo("v-draft", { published: 0 });
    const { body } = await catalog(token);
    expect(body.videos).toEqual([]);
    expect(body.profiles).toEqual([]);
  });

  it("requires auth and bans banned users", async () => {
    seedVideo("v1");
    expect((await call("GET", "/api/videos")).status).toBe(401);
    expect((await call("GET", "/api/videos", { token: "nope" })).status).toBe(401);

    const token = await userToken(77);
    db.exec("UPDATE users SET is_banned = 1 WHERE tg_id = 77");
    expect((await call("GET", "/api/videos", { token })).status).toBe(403);
  });
});

describe("content labels (0009)", () => {
  const base = { title: "Clip", price: 5000, preview_sec: 30 };

  it("stores a profile label at creation and exposes it on the DTO", async () => {
    const res = await call("POST", "/admin/profiles", {
      token: adminToken,
      json: { name: "Kate", label: "ai-generation" },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { profile: { id: string; label: string | null } };
    expect(body.profile.label).toBe("ai-generation");
    expect(db.row<{ label: string | null }>("SELECT label FROM profiles")?.label).toBe("ai-generation");
  });

  it("defaults profile and video labels to null when omitted", async () => {
    const profile = await createProfile("Kate");
    const res = await call("POST", "/admin/videos", {
      token: adminToken,
      json: { ...base, profileId: profile.id },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { video: { label: string | null } };
    expect(body.video.label).toBeNull();
  });

  it("stores a video label at draft creation", async () => {
    const res = await call("POST", "/admin/videos", {
      token: adminToken,
      json: { ...base, label: "honors" },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { video: { label: string | null } };
    expect(body.video.label).toBe("honors");
    expect(db.row<{ label: string | null }>("SELECT label FROM videos")?.label).toBe("honors");
  });

  it("rejects invalid labels on profile and video create with 400 bad_label", async () => {
    const badProfile = await call("POST", "/admin/profiles", {
      token: adminToken,
      json: { name: "Kate", label: "vip" },
    });
    expect(badProfile.status).toBe(400);
    await expect(badProfile.json()).resolves.toEqual({ error: "bad_label" });

    const badVideo = await call("POST", "/admin/videos", {
      token: adminToken,
      json: { ...base, label: "VIP" },
    });
    expect(badVideo.status).toBe(400);
    await expect(badVideo.json()).resolves.toEqual({ error: "bad_label" });

    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM profiles")?.n).toBe(0);
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM videos")?.n).toBe(0);
  });

  it("exposes per-profile and per-video labels plus createdAt in the catalog", async () => {
    const token = await userToken();
    seedProfile("p1", "First", { label: "classic" });
    seedVideo("v-p1", { profileId: "p1", label: "ai-generation", createdAt: NOW - 100 });
    seedVideo("v-free", { createdAt: NOW - 50 });

    const res = await call("GET", "/api/videos", { token });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      videos: { id: string; label: string | null; createdAt: number }[];
      profiles: { id: string; label: string | null; videos: { id: string }[] }[];
    };
    const flat = body.videos.find((v) => v.id === "v-p1");
    expect(flat?.label).toBe("ai-generation");
    expect(flat?.createdAt).toBe(NOW - 100);
    expect(body.videos.find((v) => v.id === "v-free")?.label).toBeNull();

    const [grouped, all] = body.profiles;
    expect(grouped?.id).toBe("p1");
    expect(grouped?.label).toBe("classic");
    expect(all?.id).toBe("__all__");
    expect(all?.label).toBeNull();
  });
});
