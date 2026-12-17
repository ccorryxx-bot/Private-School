import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { WINDOW_SEC } from "../src/lib/entitlements";
import { resolveRange } from "../src/lib/range";
import { streamSecret } from "../src/lib/secrets";
import {
  BLUR_TOKEN_TTL_SEC,
  ENTITLED_FULL_TOKEN_TTL_SEC,
  issueStreamToken,
  signStreamToken,
  STREAM_TOKEN_TTL_SEC,
  verifyStreamToken,
} from "../src/lib/stream-token";
import { buildInitData, FakeR2, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const PREVIEW_BYTES = 100;
const FULL_SIZE = 1000;
const BLUR_SIZE = 500;
// Position-encoded content, so a served slice can be matched byte for byte
// against the exact indices it is allowed to contain.
const FULL = Uint8Array.from({ length: FULL_SIZE }, (_, i) => i % 256);
const BLUR = Uint8Array.from({ length: BLUR_SIZE }, (_, i) => (i * 7 + 3) % 256);

let db: SqliteD1;
let env: Env;
let media: FakeR2;

beforeEach(() => {
  db = new SqliteD1();
  env = makeEnv(db);
  media = env.MEDIA as unknown as FakeR2;
});

async function seedVideo(
  id = "v1",
  opts: { previewBytes?: number; published?: number; withObjects?: boolean } = {},
): Promise<void> {
  const { previewBytes = PREVIEW_BYTES, published = 1, withObjects = true } = opts;
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, is_published, created_at)
     VALUES ('${id}', 'Video ${id}', 5000, 'MMK', 100, 10, ${previewBytes},
             'full/${id}.mp4', 'blur/${id}.mp4', NULL, ${published}, ${NOW})`,
  );
  if (withObjects) {
    await media.put(`full/${id}.mp4`, FULL);
    await media.put(`blur/${id}.mp4`, BLUR);
  }
}

function seedEntitlement(
  tgId: number,
  videoId: string,
  status: string,
  startedAt: number | null = null,
  expiresAt: number | null = null,
): void {
  db.exec(
    `INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at, confirmed_at, started_at, expires_at)
     VALUES (${tgId}, '${videoId}', '${status}', 'TXN-${tgId}-${videoId}-${status}', 5000, ${NOW - 1000}, ${NOW - 900},
             ${startedAt === null ? "NULL" : startedAt}, ${expiresAt === null ? "NULL" : expiresAt})`,
  );
}

async function login(id = 42): Promise<string> {
  const initData = buildInitData(userFields(id, NOW - 5));
  const res = await handle(
    new Request("https://api.test/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData }),
    }),
    env,
    NOW,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

interface PlayBody {
  now: number;
  fullUrl: string;
  blurUrl: string;
  tokenExpiresAt: number;
  blurTokenExpiresAt: number;
  resumePositionSec: number;
  previewSec: number;
  durationSec: number;
  window: { startedAt: number | null; expiresAt: number | null };
}

async function play(token: string, id = "v1", at = NOW, body?: unknown): Promise<Response> {
  return handle(
    new Request(`https://api.test/api/videos/${id}/play`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env,
    at,
  );
}

async function playOk(token: string, id = "v1", at = NOW): Promise<PlayBody> {
  const res = await play(token, id, at);
  expect(res.status).toBe(200);
  return (await res.json()) as PlayBody;
}

function streamGet(url: string, range?: string, at = NOW): Promise<Response> {
  return handle(
    new Request(`https://api.test${url}`, { headers: range ? { Range: range } : {} }),
    env,
    at,
  );
}

function tokenOf(url: string): string {
  return new URL(url, "https://api.test").searchParams.get("t") ?? "";
}

function expectBytes(actual: Uint8Array, expected: Uint8Array): void {
  expect([...actual]).toEqual([...expected]);
}

describe("stream tokens", () => {
  it("round-trips claims with a TTL expiry", async () => {
    const secret = await streamSecret(env);
    const { token, claims } = await issueStreamToken(
      { u: 42, v: "v1", k: "full", lim: PREVIEW_BYTES },
      NOW,
      secret,
    );
    expect(claims).toEqual({ u: 42, v: "v1", k: "full", lim: 100, exp: NOW + STREAM_TOKEN_TTL_SEC });
    expect(await verifyStreamToken(token, secret, NOW, { videoId: "v1", kind: "full" })).toEqual(claims);
  });

  it("caps exp at the entitlement expiry, never beyond", async () => {
    const secret = await streamSecret(env);
    const soon = await issueStreamToken({ u: 42, v: "v1", k: "full", lim: null }, NOW, secret, NOW + 10);
    expect(soon.claims.exp).toBe(NOW + 10);
    const later = await issueStreamToken(
      { u: 42, v: "v1", k: "full", lim: null },
      NOW,
      secret,
      NOW + WINDOW_SEC,
    );
    expect(later.claims.exp).toBe(NOW + ENTITLED_FULL_TOKEN_TTL_SEC);
  });

  it("applies the per-kind TTLs (D20): preview full 180s, entitled full and blur 900s", async () => {
    const secret = await streamSecret(env);
    const preview = await issueStreamToken({ u: 42, v: "v1", k: "full", lim: PREVIEW_BYTES }, NOW, secret);
    expect(preview.claims.exp).toBe(NOW + STREAM_TOKEN_TTL_SEC);
    const entitled = await issueStreamToken({ u: 42, v: "v1", k: "full", lim: null }, NOW, secret);
    expect(entitled.claims.exp).toBe(NOW + ENTITLED_FULL_TOKEN_TTL_SEC);
    const blur = await issueStreamToken({ u: 42, v: "v1", k: "blur", lim: null }, NOW, secret);
    expect(blur.claims.exp).toBe(NOW + BLUR_TOKEN_TTL_SEC);
    // The cap still wins over the long TTL for an entitled full token.
    const capped = await issueStreamToken(
      { u: 42, v: "v1", k: "full", lim: null },
      NOW,
      secret,
      NOW + 60,
    );
    expect(capped.claims.exp).toBe(NOW + 60);
  });

  it("rejects tampered payloads, tampered signatures, and foreign secrets", async () => {
    const secret = await streamSecret(env);
    const { token } = await issueStreamToken({ u: 42, v: "v1", k: "full", lim: 100 }, NOW, secret);
    const [, , sig] = token.split(".") as [string, string, string];
    const forgedBody = Buffer.from(
      JSON.stringify({ u: 42, v: "v1", k: "full", lim: null, exp: NOW + 99999 }),
    )
      .toString("base64url")
      .replace(/=+$/, "");
    expect(await verifyStreamToken(`v1.${forgedBody}.${sig}`, secret, NOW)).toBeNull();

    const flippedSig = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
    const body = token.split(".")[1];
    expect(await verifyStreamToken(`v1.${body}.${flippedSig}`, secret, NOW)).toBeNull();
    expect(await verifyStreamToken(token, "another-secret-another-secret-another-secret", NOW)).toBeNull();
  });

  it("rejects expired tokens and garbage", async () => {
    const secret = await streamSecret(env);
    const { token } = await issueStreamToken({ u: 42, v: "v1", k: "blur", lim: null }, NOW, secret);
    expect(await verifyStreamToken(token, secret, NOW + BLUR_TOKEN_TTL_SEC)).toBeNull();
    expect(await verifyStreamToken(token, secret, NOW + BLUR_TOKEN_TTL_SEC - 1)).not.toBeNull();
    for (const junk of ["", "garbage", "v1.a.b", "v2.a.b.c"]) {
      expect(await verifyStreamToken(junk, secret, NOW)).toBeNull();
    }
  });

  it("rejects wrong video, wrong kind, and wrong user", async () => {
    const secret = await streamSecret(env);
    const { token } = await issueStreamToken({ u: 42, v: "v1", k: "full", lim: null }, NOW, secret);
    expect(await verifyStreamToken(token, secret, NOW, { videoId: "v2", kind: "full" })).toBeNull();
    expect(await verifyStreamToken(token, secret, NOW, { videoId: "v1", kind: "blur" })).toBeNull();
    expect(await verifyStreamToken(token, secret, NOW, { userId: 43 })).toBeNull();
    expect(await verifyStreamToken(token, secret, NOW, { userId: 42 })).not.toBeNull();
  });
});

describe("resolveRange", () => {
  it("serves from 0 clamped to the limit when no Range header is sent", () => {
    expect(resolveRange(null, 1000, null)).toEqual({ ok: true, start: 0, end: 999 });
    expect(resolveRange(null, 1000, 100)).toEqual({ ok: true, start: 0, end: 99 });
    expect(resolveRange(null, 1000, 2000)).toEqual({ ok: true, start: 0, end: 999 });
    expect(resolveRange(null, 1000, 0)).toEqual({ ok: false });
  });

  it("clamps the inclusive end to lim - 1 on overshooting ranges", () => {
    expect(resolveRange("bytes=90-9999", 1000, 100)).toEqual({ ok: true, start: 90, end: 99 });
    expect(resolveRange("bytes=0-9999", 1000, 100)).toEqual({ ok: true, start: 0, end: 99 });
    expect(resolveRange("bytes=10-19", 1000, 100)).toEqual({ ok: true, start: 10, end: 19 });
    expect(resolveRange("bytes=99-99", 1000, 100)).toEqual({ ok: true, start: 99, end: 99 });
  });

  it("rejects requests starting at or past the limit, or past the object", () => {
    expect(resolveRange("bytes=100-200", 1000, 100)).toEqual({ ok: false });
    expect(resolveRange("bytes=500-", 1000, 100)).toEqual({ ok: false });
    expect(resolveRange("bytes=1000-", 1000, null)).toEqual({ ok: false });
    expect(resolveRange("bytes=500-", 1000, null)).toEqual({ ok: true, start: 500, end: 999 });
  });

  it("handles suffix ranges against size, then clamps to the limit", () => {
    expect(resolveRange("bytes=-50", 1000, null)).toEqual({ ok: true, start: 950, end: 999 });
    expect(resolveRange("bytes=-50", 1000, 100)).toEqual({ ok: false });
    expect(resolveRange("bytes=-950", 1000, 100)).toEqual({ ok: true, start: 50, end: 99 });
    expect(resolveRange("bytes=-2000", 1000, null)).toEqual({ ok: true, start: 0, end: 999 });
    expect(resolveRange("bytes=-0", 1000, null)).toEqual({ ok: false });
  });

  it("rejects inverted, malformed, and multi-range headers", () => {
    for (const bad of ["bytes=50-40", "bytes=", "bytes=-", "bytes=abc", "items=0-9", "bytes=0-1,5-9", "bytes=1 - 2"]) {
      expect(resolveRange(bad, 1000, null), bad).toEqual({ ok: false });
    }
  });
});

describe("POST /api/videos/:id/play", () => {
  it("issues a preview-limited full token and an unlimited blur token to a locked user", async () => {
    await seedVideo();
    const token = await login(42);
    const body = await playOk(token);
    const secret = await streamSecret(env);

    const full = await verifyStreamToken(tokenOf(body.fullUrl), secret, NOW, { videoId: "v1", kind: "full" });
    expect(full).toMatchObject({ u: 42, lim: PREVIEW_BYTES });
    const blur = await verifyStreamToken(tokenOf(body.blurUrl), secret, NOW, { videoId: "v1", kind: "blur" });
    expect(blur).toMatchObject({ u: 42, lim: null });

    expect(body.tokenExpiresAt).toBe(NOW + STREAM_TOKEN_TTL_SEC);
    expect(body.blurTokenExpiresAt).toBe(NOW + BLUR_TOKEN_TTL_SEC);
    expect(blur?.exp).toBe(NOW + BLUR_TOKEN_TTL_SEC);
    expect(body.resumePositionSec).toBe(0);
    expect(body.previewSec).toBe(10);
    expect(body.durationSec).toBe(100);
    expect(body.window).toEqual({ startedAt: null, expiresAt: null });
    expect(body.fullUrl.startsWith("/stream/v1/full?t=v1.")).toBe(true);
    expect(body.blurUrl.startsWith("/stream/v1/blur?t=v1.")).toBe(true);
  });

  it("binds tokens to the session user, ignoring any user id in the body", async () => {
    await seedVideo();
    const token = await login(42);
    const res = await play(token, "v1", NOW, { userId: 999, u: 999 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PlayBody;
    const claims = await verifyStreamToken(tokenOf(body.fullUrl), await streamSecret(env), NOW);
    expect(claims?.u).toBe(42);
  });

  it("returns the saved resume position", async () => {
    await seedVideo();
    const token = await login(42);
    db.exec(
      `INSERT INTO progress (tg_id, video_id, position_sec, updated_at) VALUES (42, 'v1', 33.5, ${NOW})`,
    );
    const body = await playOk(token);
    expect(body.resumePositionSec).toBe(33.5);
  });

  it("requires a valid session and a published video", async () => {
    await seedVideo("v1");
    await seedVideo("draft1", { published: 0 });
    const token = await login(42);
    expect((await play("", "v1")).status).toBe(401);
    expect((await play("garbage", "v1")).status).toBe(401);
    expect((await play(token, "draft1")).status).toBe(404);
    expect((await play(token, "nope1")).status).toBe(404);
    expect((await play(token, "Bad_Id")).status).toBe(404);
  });

  it("blocks banned users at play time", async () => {
    await seedVideo();
    const token = await login(42);
    db.exec("UPDATE users SET is_banned = 1 WHERE tg_id = 42");
    expect((await play(token)).status).toBe(403);
  });

  it("starts the 24h window on the first entitled play, exactly once", async () => {
    await seedVideo();
    const token = await login(42);
    seedEntitlement(42, "v1", "active");

    const first = await playOk(token, "v1", NOW);
    expect(first.window).toEqual({ startedAt: NOW, expiresAt: NOW + WINDOW_SEC });
    expect(first.tokenExpiresAt).toBe(NOW + ENTITLED_FULL_TOKEN_TTL_SEC);
    const full = await verifyStreamToken(tokenOf(first.fullUrl), await streamSecret(env), NOW, {
      videoId: "v1",
      kind: "full",
    });
    expect(full?.lim).toBeNull();

    const row = db.row<{ started_at: number; expires_at: number; status: string }>(
      "SELECT started_at, expires_at, status FROM entitlements WHERE tg_id = 42 AND video_id = 'v1'",
    );
    expect(row).toEqual({ started_at: NOW, expires_at: NOW + WINDOW_SEC, status: "active" });

    // A later play must not move the window.
    const second = await playOk(token, "v1", NOW + 600);
    expect(second.window).toEqual({ startedAt: NOW, expiresAt: NOW + WINDOW_SEC });
    expect(
      db.row<{ started_at: number }>(
        "SELECT started_at FROM entitlements WHERE tg_id = 42 AND video_id = 'v1'",
      )?.started_at,
    ).toBe(NOW);
  });

  it("caps the token expiry at the running window expiry", async () => {
    await seedVideo();
    const token = await login(42);
    seedEntitlement(42, "v1", "active", NOW - WINDOW_SEC + 10, NOW + 10);
    const body = await playOk(token);
    expect(body.tokenExpiresAt).toBe(NOW + 10);
    expect(body.window).toEqual({ startedAt: NOW - WINDOW_SEC + 10, expiresAt: NOW + 10 });
  });

  it("does not entitlement-cap the blur token (D20): blur outlives the window, full does not", async () => {
    await seedVideo();
    const token = await login(42);
    seedEntitlement(42, "v1", "active", NOW - WINDOW_SEC + 10, NOW + 10);
    const body = await playOk(token);
    expect(body.tokenExpiresAt).toBe(NOW + 10);
    expect(body.blurTokenExpiresAt).toBe(NOW + BLUR_TOKEN_TTL_SEC);
    const blur = await verifyStreamToken(tokenOf(body.blurUrl), await streamSecret(env), NOW, {
      videoId: "v1",
      kind: "blur",
    });
    expect(blur?.exp).toBe(NOW + BLUR_TOKEN_TTL_SEC);
    // The blur stream itself stays playable past the window end (it is the
    // layer locked users watch); the entitled full token dies at expires_at.
    expect((await streamGet(body.blurUrl, "bytes=0-", NOW + 11)).status).toBe(206);
    expect((await streamGet(body.fullUrl, "bytes=0-", NOW + 11)).status).toBe(401);
  });

  it("treats an active entitlement past its window as expired and re-locks", async () => {
    await seedVideo();
    const token = await login(42);
    seedEntitlement(42, "v1", "active", NOW - WINDOW_SEC - 3600, NOW - 3600);
    const body = await playOk(token);
    const full = await verifyStreamToken(tokenOf(body.fullUrl), await streamSecret(env), NOW, {
      videoId: "v1",
      kind: "full",
    });
    expect(full?.lim).toBe(PREVIEW_BYTES);
    expect(body.window).toEqual({ startedAt: null, expiresAt: null });
    expect(
      db.row<{ status: string }>(
        "SELECT status FROM entitlements WHERE tg_id = 42 AND video_id = 'v1'",
      )?.status,
    ).toBe("expired");
  });

  it("keeps pending and rejected entitlements locked and unstarted", async () => {
    await seedVideo();
    const token = await login(42);
    seedEntitlement(42, "v1", "pending");
    const pendingBody = await playOk(token);
    const pendingFull = await verifyStreamToken(tokenOf(pendingBody.fullUrl), await streamSecret(env), NOW);
    expect(pendingFull?.lim).toBe(PREVIEW_BYTES);
    expect(
      db.row<{ started_at: number | null }>(
        "SELECT started_at FROM entitlements WHERE tg_id = 42 AND video_id = 'v1'",
      )?.started_at,
    ).toBeNull();

    const otherToken = await login(43);
    seedEntitlement(43, "v1", "rejected");
    const rejectedBody = await playOk(otherToken);
    const rejectedFull = await verifyStreamToken(
      tokenOf(rejectedBody.fullUrl),
      await streamSecret(env),
      NOW,
    );
    expect(rejectedFull?.lim).toBe(PREVIEW_BYTES);
  });
});

describe("no concurrent-stream limit (owner decision, 2026-12-15)", () => {
  it("lets the same user play the same video from several devices at once", async () => {
    await seedVideo();
    const token = await login(42);
    for (const sessionId of ["session-aaaaaaaa", "session-bbbbbbbb", "session-cccccccc"]) {
      const res = await play(token, "v1", NOW, { sessionId });
      expect(res.status).toBe(200);
    }
    // an old or odd body is ignored, never a 400/409
    expect((await play(token, "v1", NOW, { sessionId: 123 })).status).toBe(200);
  });

  it("returns the server clock so the client can schedule refreshes without its own clock", async () => {
    await seedVideo();
    const body = await playOk(await login(42));
    expect(body.now).toBe(NOW);
  });

  it("keeps the heartbeat and release routes as authenticated no-ops for older cached clients", async () => {
    await seedVideo();
    const token = await login(42);
    for (const action of ["heartbeat", "release"]) {
      const ok = await handle(
        new Request(`https://api.test/api/stream-session/${action}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ videoId: "v1", sessionId: "session-aaaaaaaa" }),
        }),
        env,
        NOW,
      );
      expect(ok.status).toBe(200);
      const anon = await handle(
        new Request(`https://api.test/api/stream-session/${action}`, { method: "POST" }),
        env,
        NOW,
      );
      expect(anon.status).toBe(401);
    }
  });

  it("issues tokens that outlive a normal viewing session, so playback is never interrupted by a src swap", async () => {
    expect(ENTITLED_FULL_TOKEN_TTL_SEC).toBeGreaterThanOrEqual(3600);
    expect(BLUR_TOKEN_TTL_SEC).toBeGreaterThanOrEqual(3600);
    await seedVideo();
    const token = await login(42);
    seedEntitlement(42, "v1", "active", NOW, NOW + WINDOW_SEC);
    const body = await playOk(token);
    expect(body.tokenExpiresAt).toBe(NOW + ENTITLED_FULL_TOKEN_TTL_SEC);
  });
});

describe("GET /stream/:id/full byte limit (roadmap acceptance)", () => {
  it("never serves a byte at or past preview_bytes, by any Range form", async () => {
    await seedVideo();
    const token = await login(42);
    const { fullUrl } = await playOk(token);

    // Each case: header -> exact served slice. Slice equality against the
    // position-encoded source proves no byte index >= PREVIEW_BYTES was served.
    const cases: { range?: string; start: number; end: number }[] = [
      { start: 0, end: 99 },
      { range: "bytes=0-", start: 0, end: 99 },
      { range: "bytes=0-9999", start: 0, end: 99 },
      { range: "bytes=0-99", start: 0, end: 99 },
      { range: "bytes=0-100", start: 0, end: 99 },
      { range: "bytes=90-9999", start: 90, end: 99 },
      { range: "bytes=10-19", start: 10, end: 19 },
      { range: "bytes=99-99", start: 99, end: 99 },
      { range: "bytes=-1000", start: 0, end: 99 },
      { range: "bytes=-50", start: 50, end: 99 },
    ];
    for (const c of cases) {
      const res = await streamGet(fullUrl, c.range);
      expect(res.status, c.range ?? "no range").toBe(c.range ? 206 : 200);
      expect(res.headers.get("Cache-Control"), c.range ?? "no range").toBe("private, no-store");
      expect(res.headers.get("Content-Range"), c.range ?? "no range").toBe(
        c.range ? `bytes ${c.start}-${c.end}/${PREVIEW_BYTES}` : null,
      );
      const body = new Uint8Array(await res.arrayBuffer());
      expect(body.byteLength, c.range ?? "no range").toBe(c.end - c.start + 1);
      expect(Number(res.headers.get("Content-Length")), c.range ?? "no range").toBe(body.byteLength);
      expectBytes(body, FULL.subarray(c.start, c.end + 1));
    }
  });

  it("answers 416 with an empty body for ranges starting at or past the limit", async () => {
    await seedVideo();
    const token = await login(42);
    const { fullUrl } = await playOk(token);
    for (const range of ["bytes=100-", "bytes=100-9999", "bytes=500-", "bytes=9999-"]) {
      const res = await streamGet(fullUrl, range);
      expect(res.status, range).toBe(416);
      // The capped stream never advertises the real object size (D47).
      expect(res.headers.get("Content-Range"), range).toBe(`bytes */${PREVIEW_BYTES}`);
      expect(res.headers.get("Cache-Control"), range).toBe("private, no-store");
      expect(new Uint8Array(await res.arrayBuffer()).byteLength, range).toBe(0);
    }
  });

  it("serves the whole file to an entitled user, clamping only at the object size", async () => {
    await seedVideo();
    const token = await login(42);
    seedEntitlement(42, "v1", "active");
    const { fullUrl } = await playOk(token);

    const tail = await streamGet(fullUrl, "bytes=900-");
    expect(tail.status).toBe(206);
    expect(tail.headers.get("Content-Range")).toBe(`bytes 900-999/${FULL_SIZE}`);
    expectBytes(new Uint8Array(await tail.arrayBuffer()), FULL.subarray(900, 1000));

    const whole = await streamGet(fullUrl);
    expect(whole.status).toBe(200);
    expect(whole.headers.get("Content-Range")).toBeNull();
    expectBytes(new Uint8Array(await whole.arrayBuffer()), FULL);

    const fullRange = await streamGet(fullUrl, "bytes=0-9999");
    expect(fullRange.status).toBe(206);
    expect(fullRange.headers.get("Content-Range")).toBe(`bytes 0-999/${FULL_SIZE}`);
    expectBytes(new Uint8Array(await fullRange.arrayBuffer()), FULL);
  });

  it("dies with the window: a capped token stops working at expires_at", async () => {
    await seedVideo();
    const token = await login(42);
    seedEntitlement(42, "v1", "active", NOW - WINDOW_SEC + 10, NOW + 10);
    const { fullUrl } = await playOk(token);
    expect((await streamGet(fullUrl, "bytes=0-", NOW + 10)).status).toBe(401);
    expect((await streamGet(fullUrl, "bytes=0-", NOW + 9)).status).toBe(206);
  });
});

describe("GET /stream/:id/blur", () => {
  it("streams the whole blur file without any entitlement", async () => {
    await seedVideo();
    const token = await login(42);
    const { blurUrl } = await playOk(token);

    const res = await streamGet(blurUrl, "bytes=0-");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe(`bytes 0-499/${BLUR_SIZE}`);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expectBytes(new Uint8Array(await res.arrayBuffer()), BLUR);

    const whole = await streamGet(blurUrl);
    expect(whole.status).toBe(200);
    expectBytes(new Uint8Array(await whole.arrayBuffer()), BLUR);

    const beyond = await streamGet(blurUrl, "bytes=500-");
    expect(beyond.status).toBe(416);
  });

  it("rejects tokens minted for the other kind", async () => {
    await seedVideo();
    const token = await login(42);
    const { fullUrl, blurUrl } = await playOk(token);
    const asFull = `/stream/v1/full?t=${tokenOf(blurUrl)}`;
    const asBlur = `/stream/v1/blur?t=${tokenOf(fullUrl)}`;
    expect((await streamGet(asFull, "bytes=0-")).status).toBe(401);
    expect((await streamGet(asBlur, "bytes=0-")).status).toBe(401);
  });
});

describe("stream token rejection at the endpoint", () => {
  it("rejects missing, tampered, and expired tokens with 401", async () => {
    await seedVideo();
    const token = await login(42);
    const { fullUrl } = await playOk(token);

    expect((await streamGet("/stream/v1/full", "bytes=0-")).status).toBe(401);
    expect((await streamGet("/stream/v1/full?t=", "bytes=0-")).status).toBe(401);

    const parts = tokenOf(fullUrl).split(".");
    const sig = parts[2] ?? "";
    const flipped = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
    const tampered = `/stream/v1/full?t=${parts[0]}.${parts[1]}.${flipped}`;
    expect((await streamGet(tampered, "bytes=0-")).status).toBe(401);

    expect((await streamGet(fullUrl, "bytes=0-", NOW + STREAM_TOKEN_TTL_SEC)).status).toBe(401);
    expect((await streamGet(fullUrl, "bytes=0-", NOW + STREAM_TOKEN_TTL_SEC - 1)).status).toBe(206);
  });

  it("serves a session-bound token, rejects s-claim payload tampering, and stops suffix probes", async () => {
    await seedVideo();
    const secret = await streamSecret(env);
    const good = await signStreamToken(
      { u: 42, v: "v1", k: "full", lim: PREVIEW_BYTES, exp: NOW + 60, s: "session-a-1" },
      secret,
    );
    expect((await streamGet(`/stream/v1/full?t=${good}`, "bytes=0-9")).status).toBe(206);

    // Rebuild the payload with a different session id but keep the old signature.
    const parts = good.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({ u: 42, v: "v1", k: "full", lim: PREVIEW_BYTES, exp: NOW + 60, s: "session-b-2" }),
      "utf8",
    ).toString("base64url");
    const forged = `/stream/v1/full?t=${parts[0]}.${forgedPayload}.${parts[2]}`;
    expect((await streamGet(forged, "bytes=0-9")).status).toBe(401);

    // Suffix probing: the last byte of the file, and a suffix landing just past the limit.
    const token = await login(42);
    const { fullUrl } = await playOk(token);
    const lastByte = await streamGet(fullUrl, "bytes=-1");
    // A suffix counts back from the capped end (D47): the real last byte stays unreachable.
    expect(lastByte.status).toBe(206);
    expectBytes(new Uint8Array(await lastByte.arrayBuffer()), FULL.subarray(99, 100));

    const justInside = await streamGet(fullUrl, "bytes=-901");
    expect(justInside.status).toBe(206);
    expectBytes(new Uint8Array(await justInside.arrayBuffer()), FULL.subarray(0, 100));
  });

  it("rejects a token minted for another video", async () => {
    await seedVideo("v1");
    await seedVideo("v2");
    const token = await login(42);
    const { fullUrl } = await playOk(token, "v1");
    const wrongVideo = `/stream/v2/full?t=${tokenOf(fullUrl)}`;
    expect((await streamGet(wrongVideo, "bytes=0-")).status).toBe(401);
  });

  it("answers 404 for a validly signed token whose video is missing or unpublished", async () => {
    await seedVideo("draft1", { published: 0 });
    await seedVideo("empty1", { withObjects: false });
    const secret = await streamSecret(env);
    await login(42);

    const ghost = await signStreamToken(
      { u: 42, v: "ghost1", k: "full", lim: null, exp: NOW + 60 },
      secret,
    );
    expect((await streamGet(`/stream/ghost1/full?t=${ghost}`)).status).toBe(404);

    const draft = await signStreamToken(
      { u: 42, v: "draft1", k: "full", lim: null, exp: NOW + 60 },
      secret,
    );
    expect((await streamGet(`/stream/draft1/full?t=${draft}`)).status).toBe(404);

    const empty = await signStreamToken(
      { u: 42, v: "empty1", k: "full", lim: null, exp: NOW + 60 },
      secret,
    );
    expect((await streamGet(`/stream/empty1/full?t=${empty}`)).status).toBe(404);
  });
});

describe("stream route memo and timing (D34)", () => {
  function spyReads(): { dbReads: () => number; heads: () => number } {
    let dbReads = 0;
    let heads = 0;
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = ((sql: string) => {
      if (sql.includes("full_key, blur_key, is_published")) dbReads++;
      return prepare(sql);
    }) as typeof env.DB.prepare;
    const head = media.head.bind(media);
    media.head = (async (key: string) => {
      heads++;
      return head(key);
    }) as typeof media.head;
    return { dbReads: () => dbReads, heads: () => heads };
  }

  it("reads D1 and R2 head once for several Range requests inside the TTL", async () => {
    await seedVideo();
    const token = await login(42);
    const { fullUrl, blurUrl } = await playOk(token);
    const reads = spyReads();

    for (const range of ["bytes=0-9", "bytes=10-19", "bytes=20-29", undefined]) {
      const res = await streamGet(fullUrl, range);
      expect(res.status).toBe(range ? 206 : 200);
    }
    expect(reads.dbReads()).toBe(1);
    expect(reads.heads()).toBe(1);

    // Blur is a different object: one more head, the videos row is reused.
    const blur = await streamGet(blurUrl, "bytes=0-9");
    expect(blur.status).toBe(206);
    expect(reads.dbReads()).toBe(1);
    expect(reads.heads()).toBe(2);
  });

  it("goes back to D1 and R2 after the TTL, so an unpublish takes effect", async () => {
    await seedVideo();
    const token = await login(42);
    const { fullUrl } = await playOk(token);

    expect((await streamGet(fullUrl, "bytes=0-9")).status).toBe(206);
    db.exec("UPDATE videos SET is_published = 0 WHERE id = 'v1'");
    // Inside the TTL the memo still answers (documented trade-off).
    expect((await streamGet(fullUrl, "bytes=0-9")).status).toBe(206);
    // Past the TTL (and still inside the 180s token) the unpublish wins.
    expect((await streamGet(fullUrl, "bytes=0-9", NOW + 31)).status).toBe(404);
  });

  it("keeps the byte limit on memo hits (the limit comes from the token)", async () => {
    await seedVideo();
    const token = await login(42);
    const { fullUrl } = await playOk(token);
    await streamGet(fullUrl, "bytes=0-9"); // primes the memo
    const res = await streamGet(fullUrl, "bytes=90-9999");
    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Range")).toBe(`bytes 90-99/${PREVIEW_BYTES}`);
    const over = await streamGet(fullUrl, "bytes=100-");
    expect(over.status).toBe(416);
  });

  it("exposes Server-Timing (ms only) and marks the second request as a memo hit", async () => {
    await seedVideo();
    const token = await login(42);
    const { fullUrl } = await playOk(token);

    const first = await streamGet(fullUrl, "bytes=0-9");
    expect(first.headers.get("Server-Timing")).toMatch(
      /^db;desc="d1";dur=\d+, head;desc="r2";dur=\d+, get;desc="r2";dur=\d+$/,
    );
    const second = await streamGet(fullUrl, "bytes=10-19");
    expect(second.headers.get("Server-Timing")).toMatch(
      /^db;desc="memo";dur=\d+, head;desc="memo";dur=\d+, get;desc="r2";dur=\d+$/,
    );
    expect(second.headers.get("Timing-Allow-Origin")).toBe("*");
    expect(second.headers.get("Server-Timing")).not.toContain("v1");
  });
});
