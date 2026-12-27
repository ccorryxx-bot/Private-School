import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { ADMIN_A, buildInitData, FakeR2, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const PASSWORD = "test-dashboard-password-at-least-long";
let db: SqliteD1;
let r2: FakeR2;

async function call(
  method: string,
  path: string,
  token?: string,
  json?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = { Origin: "https://app.example.test" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (json !== undefined) headers["Content-Type"] = "application/json";
  const env = makeEnv(db, { MEDIA: r2 as unknown as R2Bucket, ADMIN_DASHBOARD_PASSWORD: PASSWORD });
  const body = json === undefined ? undefined : JSON.stringify(json);
  return handle(new Request(`https://api.test${path}`, { method, headers, body }), env, NOW);
}
const tokenOf = async (res: Response) => ((await res.json()) as { token: string }).token;
const admin = async () => tokenOf(await call("POST", "/admin/login", undefined, { password: PASSWORD }));
const login = async (id = 42) =>
  tokenOf(await call("POST", "/api/auth", undefined, { initData: buildInitData(userFields(id, NOW - 5)) }));

function seedRoom(n: number): void {
  db.exec(
    `INSERT INTO profiles (id, name, sort_order, created_at) VALUES ('r${n}', 'Room ${n}', 0, ${NOW})`,
  );
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, is_published, created_at, profile_id, kind)
     VALUES ('v${n}', 'Show ${n}', 5000, 'MMK', 100, 10, 100,
             'full/v${n}.mp4', 'blur/v${n}.mp4', NULL, 1, ${NOW}, 'r${n}', 'room')`,
  );
}

function seedExtraVideo(profileId: string, id: string, tokens = 10): void {
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, clip_key, clip_start_sec, clip_len_sec,
                         is_published, created_at, profile_id, ticket_tokens, kind)
     VALUES ('${id}', 'Extra ${id}', ${tokens * 300}, 'MMK', 25, 1, 100,
             'full/${id}.mp4', 'blur/${id}.mp4', 'poster/${id}.jpg', 'clip/${id}.mp4', 0, 3,
             1, ${NOW}, '${profileId}', ${tokens}, 'extra')`,
  );
}

function seedPhoto(profileId: string, id: string, tokens: number): void {
  db.exec(
    `INSERT INTO extra_photos (id, profile_id, caption, token_price, image_key, thumb_key,
                               width, height, is_published, created_at)
     VALUES ('${id}', '${profileId}', 'Photo ${id}', ${tokens},
             'extra-photo/${id}.jpg', 'extra-photo-thumb/${id}.jpg', 800, 1000, 1, ${NOW})`,
  );
}

/** Four rooms; returns the caller's token plus one Offline and one On Show profile. */
async function setup(): Promise<{ token: string; closed: string; open: string }> {
  for (const n of [1, 2, 3, 4]) seedRoom(n);
  const token = await login();
  const on = (db.row<{ ids: string | null }>(
    "SELECT GROUP_CONCAT(profile_id) AS ids FROM (SELECT profile_id FROM daily_lineup ORDER BY position)",
  )?.ids?.split(",") ?? []);
  const closed = ["r1", "r2", "r3", "r4"].find((r) => !on.includes(r))!;
  return { token, closed, open: on[0]! };
}

beforeEach(() => {
  db = new SqliteD1();
  r2 = new FakeR2();
});

describe("extra videos & photos (D105)", () => {
  it("admin creates an extra draft with token price and a fixed 3s hover; catalog never shows it", async () => {
    const { token, closed } = await setup();
    const a = await admin();
    const noConsent = await call("POST", `/admin/profiles/${closed}/extra-videos`, a, {
      caption: "secret clip",
      tokenPrice: 99,
    });
    expect(await noConsent.json()).toMatchObject({ error: "consent_declaration_required" });

    const res = await call("POST", `/admin/profiles/${closed}/extra-videos`, a, {
      caption: "secret clip",
      tokenPrice: 99,
      consentDeclared: true,
    });
    expect(res.status).toBe(201);
    const video = ((await res.json()) as { video: Record<string, unknown> }).video;
    expect(video).toMatchObject({
      kind: "extra",
      ticketTokens: 99,
      price: 99 * 300,
      clipStartSec: 0,
      clipLenSec: 3,
      profileId: closed,
    });

    const repriced = await call("PATCH", `/admin/videos/${video.id}/token-price`, a, { tokenPrice: 50 });
    expect(((await repriced.json()) as { video: Record<string, unknown> }).video).toMatchObject({
      ticketTokens: 50,
      price: 15_000,
    });

    const catalog = (await (await call("GET", "/api/videos", token)).json()) as {
      videos: { id: string }[];
      profiles: { id: string; videoCount: number }[];
    };
    expect(catalog.videos.map((v) => v.id)).not.toContain(video.id);
    expect(catalog.profiles.find((p) => p.id === closed)?.videoCount).toBe(1);
  });

  it("lists extras only while the room is Offline; admins may preview anytime", async () => {
    const { token, closed, open } = await setup();
    seedExtraVideo(closed, "extra-closed");
    seedExtraVideo(open, "extra-open");
    seedPhoto(closed, "photo-closed", 5);
    seedPhoto(closed, "photo-free", 0);

    const list = await call("GET", `/api/profiles/${closed}/extra`, token);
    expect(list.status).toBe(200);
    const body = (await list.json()) as {
      videos: { id: string; tokens: number; unlocked: boolean }[];
      photos: { id: string; tokens: number; fullUrl: string | null }[];
    };
    expect(body.videos).toHaveLength(1);
    expect(body.videos[0]).toMatchObject({ id: "extra-closed", tokens: 10, unlocked: false });
    expect(body.photos.find((p) => p.id === "photo-closed")?.fullUrl).toBeNull();
    expect(body.photos.find((p) => p.id === "photo-free")?.fullUrl).toContain("/full?t=");

    const online = await call("GET", `/api/profiles/${open}/extra`, token);
    expect(online.status).toBe(403);
    expect(await online.json()).toMatchObject({ error: "extra_offline_only" });

    const adminToken = await login(ADMIN_A);
    expect((await call("GET", `/api/profiles/${open}/extra`, adminToken)).status).toBe(200);
  });

  it("buying an extra video offline is permanent: window never starts, re-buy is free-refused", async () => {
    const { token, closed } = await setup();
    seedExtraVideo(closed, "extra-buy");
    await r2.put("full/extra-buy.mp4", new Uint8Array(1000));
    await db.prepare("UPDATE users SET balance_mmk = 10000 WHERE tg_id = 42").run();

    const pay = await call("POST", "/api/pay", token, { videoId: "extra-buy" });
    expect(pay.status).toBe(201);
    expect(await pay.json()).toMatchObject({ state: "active", balanceMmk: 7000 });

    const play = await call("POST", "/api/videos/extra-buy/play", token, {});
    expect(play.status).toBe(200);
    const { fullUrl, window } = (await play.json()) as {
      fullUrl: string;
      window: { startedAt: number | null; expiresAt: number | null };
    };
    expect(window).toEqual({ startedAt: null, expiresAt: null });
    expect((await call("GET", fullUrl)).status).toBe(200);

    const ent = db.row<{ started_at: number | null; expires_at: number | null }>(
      "SELECT started_at, expires_at FROM entitlements WHERE video_id = 'extra-buy'",
    );
    expect(ent).toEqual({ started_at: null, expires_at: null });

    const again = await call("POST", "/api/pay", token, { videoId: "extra-buy" });
    expect(again.status).toBe(409);
    const balance = db.row<{ balance_mmk: number }>("SELECT balance_mmk FROM users WHERE tg_id = 42");
    expect(balance?.balance_mmk).toBe(7000);
  });

  it("a locked extra can neither be bought nor played while the room is On Show", async () => {
    const { token, open } = await setup();
    seedExtraVideo(open, "extra-online");
    await db.prepare("UPDATE users SET balance_mmk = 10000 WHERE tg_id = 42").run();
    const pay = await call("POST", "/api/pay", token, { videoId: "extra-online" });
    expect(pay.status).toBe(403);
    expect(await pay.json()).toMatchObject({ error: "extra_offline_only" });
    const play = await call("POST", "/api/videos/extra-online/play", token, {});
    expect(play.status).toBe(403);
    expect(await play.json()).toMatchObject({ error: "extra_offline_only" });
  });

  it("membership opens extras without a debit (Fan Club style)", async () => {
    const { token, closed } = await setup();
    seedExtraVideo(closed, "extra-member");
    seedPhoto(closed, "photo-member", 5);
    await r2.put("full/extra-member.mp4", new Uint8Array(1000));
    await db
      .prepare("UPDATE users SET member_until = ?, balance_mmk = 10000 WHERE tg_id = 42")
      .bind(NOW + 99999)
      .run();

    const list = (await (await call("GET", `/api/profiles/${closed}/extra`, token)).json()) as {
      member: boolean;
      videos: { unlocked: boolean }[];
      photos: { fullUrl: string | null }[];
    };
    expect(list.member).toBe(true);
    expect(list.videos[0]?.unlocked).toBe(true);
    expect(list.photos[0]?.fullUrl).toContain("/full?t=");

    const pay = await call("POST", "/api/pay", token, { videoId: "extra-member" });
    expect(pay.status).toBe(409);
    const play = await call("POST", "/api/videos/extra-member/play", token, {});
    const { fullUrl } = (await play.json()) as { fullUrl: string };
    expect((await call("GET", fullUrl)).status).toBe(200);
    const balance = db.row<{ balance_mmk: number }>("SELECT balance_mmk FROM users WHERE tg_id = 42");
    expect(balance?.balance_mmk).toBe(10000);
  });

  it("photo unlock debits once, is idempotent, and the full image needs its token", async () => {
    const { token, closed } = await setup();
    seedPhoto(closed, "photo-buy", 5);
    await r2.put("extra-photo/photo-buy.jpg", new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]));
    await r2.put("extra-photo-thumb/photo-buy.jpg", new Uint8Array([0xff, 0xd8, 0xff, 4, 5]));

    const poor = await call("POST", "/api/extra-photos/photo-buy/unlock", token, {});
    expect(poor.status).toBe(402);
    expect(await poor.json()).toMatchObject({ error: "insufficient_balance", tokens: 5, priceMmk: 1500 });

    // Blurred thumb is the public teaser; full bytes need the signed token.
    expect((await call("GET", "/extra-photo/photo-buy/thumb")).status).toBe(200);
    expect((await call("GET", "/extra-photo/photo-buy/full")).status).toBe(403);

    await db.prepare("UPDATE users SET balance_mmk = 10000 WHERE tg_id = 42").run();
    const unlock = await call("POST", "/api/extra-photos/photo-buy/unlock", token, {});
    expect(unlock.status).toBe(201);
    const body = (await unlock.json()) as { balanceMmk: number; fullUrl: string };
    expect(body.balanceMmk).toBe(8500);
    expect((await call("GET", body.fullUrl)).status).toBe(200);

    const again = await call("POST", "/api/extra-photos/photo-buy/unlock", token, {});
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ already: true, balanceMmk: 8500 });

    const ledger = db.row<{ kind: string; amount_mmk: number; ref_type: string }>(
      "SELECT kind, amount_mmk, ref_type FROM wallet_entries WHERE tg_id = 42",
    );
    expect(ledger).toEqual({ kind: "purchase", amount_mmk: -1500, ref_type: "extra_photo_unlock" });
  });

  it("admin uploads a photo (JPEG pair), lists it, and hiding removes it from the user list", async () => {
    const { token, closed } = await setup();
    const a = await admin();
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const form = new FormData();
    form.set("caption", "hello");
    form.set("tokenPrice", "7");
    form.set("width", "800");
    form.set("height", "1000");
    form.set("file", new File([jpeg], "full.jpg", { type: "image/jpeg" }));
    form.set("thumb", new File([jpeg], "thumb.jpg", { type: "image/jpeg" }));
    const env = makeEnv(db, { MEDIA: r2 as unknown as R2Bucket, ADMIN_DASHBOARD_PASSWORD: PASSWORD });
    const res = await handle(
      new Request(`https://api.test/admin/profiles/${closed}/extra-photos`, {
        method: "POST",
        headers: { Authorization: `Bearer ${a}` },
        body: form,
      }),
      env,
      NOW,
    );
    expect(res.status).toBe(201);
    const photo = ((await res.json()) as { photo: { id: string; tokens: number; isPublished: boolean } }).photo;
    expect(photo).toMatchObject({ tokens: 7, isPublished: true });

    const bad = new FormData();
    bad.set("caption", "x");
    bad.set("tokenPrice", "1");
    bad.set("file", new File([new Uint8Array([1, 2, 3])], "x.jpg", { type: "image/jpeg" }));
    bad.set("thumb", new File([jpeg], "t.jpg", { type: "image/jpeg" }));
    const badRes = await handle(
      new Request(`https://api.test/admin/profiles/${closed}/extra-photos`, {
        method: "POST",
        headers: { Authorization: `Bearer ${a}` },
        body: bad,
      }),
      env,
      NOW,
    );
    expect(badRes.status).toBe(400);

    const listed = (await (await call("GET", `/api/profiles/${closed}/extra`, token)).json()) as {
      photos: { id: string }[];
    };
    expect(listed.photos.map((p) => p.id)).toContain(photo.id);

    await call("PATCH", `/admin/extra-photos/${photo.id}`, a, { isPublished: false });
    const after = (await (await call("GET", `/api/profiles/${closed}/extra`, token)).json()) as {
      photos: { id: string }[];
    };
    expect(after.photos.map((p) => p.id)).not.toContain(photo.id);
  });

  it("publishing an extra does not stamp last-seen, and extras have no comments", async () => {
    const { token, closed } = await setup();
    const a = await admin();
    const res = await call("POST", `/admin/profiles/${closed}/extra-videos`, a, {
      caption: "quiet",
      tokenPrice: 3,
      consentDeclared: true,
    });
    const id = ((await res.json()) as { video: { id: string } }).video.id;
    db.exec(
      `UPDATE videos SET duration_sec = 25, preview_bytes = 100,
              full_key = 'full/${id}.mp4', blur_key = 'blur/${id}.mp4' WHERE id = '${id}'`,
    );
    db.exec(
      `INSERT INTO upload_jobs (id, video_id, raw_key, status, created_by, created_at, updated_at)
       VALUES ('job-${id}', '${id}', 'raw/${id}/source.mp4', 'ready', 'admin', ${NOW}, ${NOW})`,
    );
    const publish = await call("PATCH", `/admin/videos/${id}/publish`, a, { is_published: true });
    expect(publish.status).toBe(200);
    const profile = db.row<{ last_seen_at: number | null }>(
      `SELECT last_seen_at FROM profiles WHERE id = '${closed}'`,
    );
    expect(profile?.last_seen_at).toBeNull();

    const comments = await call("GET", `/api/videos/${id}/comments`, token);
    expect(comments.status).toBe(404);
  });
});

describe("move room video to extra (D130)", () => {
  function seedRoomVideo(
    profileId: string | null,
    id: string,
    opts: { price?: number; currency?: string; access?: string; ticketTokens?: number | null; createdAt?: number } = {},
  ): void {
    const price = opts.price ?? 10500;
    const currency = opts.currency ?? "MMK";
    const access = opts.access ?? "paid";
    const ticket = opts.ticketTokens === undefined ? "NULL" : String(opts.ticketTokens);
    const profile = profileId === null ? "NULL" : `'${profileId}'`;
    db.exec(
      `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                           full_key, blur_key, poster_key, clip_key, clip_start_sec, clip_len_sec,
                           is_published, created_at, profile_id, access, ticket_tokens, kind)
       VALUES ('${id}', 'Video ${id}', ${price}, '${currency}', 100, 15, 100,
               'full/${id}.mp4', 'blur/${id}.mp4', 'poster/${id}.jpg', 'clip/${id}.mp4', 0, 3,
               1, ${opts.createdAt ?? NOW + 60}, ${profile}, '${access}', ${ticket}, 'room')`,
    );
  }

  it("converts a misplaced room video: catalog falls back to the older room video, extra list shows it offline at derived tokens", async () => {
    const { token, closed } = await setup();
    const a = await admin();
    // Newest room video = the intended-extra that took the main place.
    seedRoomVideo(closed, "misplaced-extra");

    const res = await call("PATCH", "/admin/videos/misplaced-extra/kind", a, { kind: "extra" });
    expect(res.status).toBe(200);
    const video = ((await res.json()) as { video: Record<string, unknown> }).video;
    expect(video).toMatchObject({ kind: "extra", ticketTokens: 35, price: 10500, clipLenSec: 3 });

    const catalog = (await (await call("GET", "/api/videos", token)).json()) as {
      videos: { id: string }[];
    };
    expect(catalog.videos.map((v) => v.id)).not.toContain("misplaced-extra");
    // The profile's original room video is back in the catalog.
    expect(catalog.videos.map((v) => v.id)).toContain(`v${closed.slice(1)}`);

    const extra = (await (await call("GET", `/api/profiles/${closed}/extra`, token)).json()) as {
      videos: { id: string; tokens: number }[];
    };
    expect(extra.videos).toHaveLength(1);
    expect(extra.videos[0]).toMatchObject({ id: "misplaced-extra", tokens: 35 });
  });

  it("is idempotent for an already-extra video", async () => {
    const { closed } = await setup();
    const a = await admin();
    seedExtraVideo(closed, "already-extra", 12);
    const res = await call("PATCH", "/admin/videos/already-extra/kind", a, { kind: "extra" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { video: Record<string, unknown> }).video).toMatchObject({
      kind: "extra",
      ticketTokens: 12,
      price: 3600,
    });
  });

  it("tokenPrice overrides a non-multiple price; without it the conversion is refused", async () => {
    const { closed } = await setup();
    const a = await admin();
    seedRoomVideo(closed, "odd-price", { price: 5000 });
    const refused = await call("PATCH", "/admin/videos/odd-price/kind", a, { kind: "extra" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "bad_token_price" });

    const res = await call("PATCH", "/admin/videos/odd-price/kind", a, { kind: "extra", tokenPrice: 20 });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { video: Record<string, unknown> }).video).toMatchObject({
      kind: "extra",
      ticketTokens: 20,
      price: 6000,
    });

    seedRoomVideo(closed, "bad-tokens", { price: 5000 });
    const bad = await call("PATCH", "/admin/videos/bad-tokens/kind", a, { kind: "extra", tokenPrice: 0 });
    expect(bad.status).toBe(400);
  });

  it("rejects ticket, free, and profile-less videos, unknown ids, and non-admins", async () => {
    const { token, closed } = await setup();
    const a = await admin();
    seedRoomVideo(closed, "ticket-video", { ticketTokens: 8, price: 2400 });
    seedRoomVideo(closed, "free-video", { access: "free", price: 1 });
    seedRoomVideo(null, "orphan-video");

    for (const [id, error] of [
      ["ticket-video", "ticket_video"],
      ["free-video", "free_video"],
      ["orphan-video", "no_profile"],
    ] as const) {
      const res = await call("PATCH", `/admin/videos/${id}/kind`, a, { kind: "extra" });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error });
    }

    const missing = await call("PATCH", "/admin/videos/no-such-video/kind", a, { kind: "extra" });
    expect(missing.status).toBe(404);

    const noAuth = await call("PATCH", "/admin/videos/ticket-video/kind", undefined, { kind: "extra" });
    expect(noAuth.status).toBe(401);
    const userAuth = await call("PATCH", "/admin/videos/ticket-video/kind", token, { kind: "extra" });
    expect(userAuth.status).toBe(401);
  });
});
