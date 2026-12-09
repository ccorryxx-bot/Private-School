import { generateKeyPairSync, sign as nodeSign, type KeyObject } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { FakeR2, makeEnv, SqliteD1 } from "./helpers";

const NOW = 1_800_000_000;
const AUD = "test-access-aud-tag";
const ADMIN_EMAIL = "owner@example.com";
const PROCESSOR = "test-processor-token-at-least-long";
const KID = "test-access-key-1";

const ACCESS_KEYS = generateKeyPairSync("rsa", { modulusLength: 2048 });
const OTHER_KEYS = generateKeyPairSync("rsa", { modulusLength: 2048 });

function accessJwksJson(): string {
  const jwk = ACCESS_KEYS.publicKey.export({ format: "jwk" }) as Record<string, string>;
  jwk.kid = KID;
  jwk.alg = "RS256";
  jwk.use = "sig";
  return JSON.stringify({ keys: [jwk] });
}

function b64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

interface JwtOptions {
  kid?: string;
  key?: KeyObject;
}

function buildJwt(claims: Record<string, unknown>, opts: JwtOptions = {}): string {
  const header = { alg: "RS256", typ: "JWT", kid: opts.kid ?? KID };
  const payload = {
    iss: "https://test-team.cloudflareaccess.com",
    aud: AUD,
    exp: NOW + 600,
    iat: NOW - 10,
    email: ADMIN_EMAIL,
    sub: "admin-subject",
    ...claims,
  };
  const input = `${b64urlJson(header)}.${b64urlJson(payload)}`;
  const sig = nodeSign("sha256", Buffer.from(input), opts.key ?? ACCESS_KEYS.privateKey);
  return `${input}.${sig.toString("base64url")}`;
}

let db: SqliteD1;
let r2: FakeR2;

beforeEach(() => {
  db = new SqliteD1();
  r2 = new FakeR2();
});

function adminEnv(overrides: Partial<Env> = {}): Env {
  return makeEnv(db, {
    MEDIA: r2 as unknown as R2Bucket,
    ACCESS_AUD: AUD,
    ACCESS_TEAM_DOMAIN: "test-team.cloudflareaccess.com",
    ACCESS_JWKS_JSON: accessJwksJson(),
    ADMIN_EMAILS: "Owner@Example.com, second@example.com",
    PROCESSOR_TOKEN: PROCESSOR,
    ...overrides,
  });
}

interface CallOptions {
  env?: Env;
  jwt?: string;
  processor?: string;
  json?: unknown;
  bytes?: Uint8Array;
  contentType?: string;
  now?: number;
}

async function call(method: string, path: string, opts: CallOptions = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.jwt) headers.Authorization = `Bearer ${opts.jwt}`;
  if (opts.processor) headers.Authorization = `Bearer ${opts.processor}`;
  let body: unknown;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  } else if (opts.bytes) {
    headers["Content-Type"] = opts.contentType ?? "video/mp4";
    body = opts.bytes;
  }
  const req = new Request(`https://api.test${path}`, { method, headers, body: body as BodyInit });
  return handle(req, opts.env ?? adminEnv(), opts.now ?? NOW);
}

const adminJwt = () => buildJwt({ email: "Owner@Example.COM" });
const admin = () => ({ jwt: adminJwt() });
const processor = () => ({ processor: PROCESSOR });

async function createVideo(overrides: Record<string, unknown> = {}, now = NOW): Promise<string> {
  const res = await call("POST", "/admin/videos", {
    ...admin(),
    now,
    json: { title: "Test clip", price: 5000, preview_sec: 30, ...overrides },
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { video: { id: string } };
  return body.video.id;
}

async function uploadRaw(videoId: string, bytes = new TextEncoder().encode("fake-mp4-bytes"), now = NOW): Promise<string> {
  const res = await call("PUT", `/admin/videos/${videoId}/raw`, { ...admin(), bytes, now });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { job: { id: string } };
  return body.job.id;
}

interface JobRow {
  id: string;
  video_id: string;
  status: string;
  error_text: string | null;
  started_at: number | null;
  finished_at: number | null;
}

describe("Cloudflare Access admin auth", () => {
  it("accepts a valid RS256 JWT for an allowlisted email (case-insensitive)", async () => {
    const res = await call("GET", "/admin/me", admin());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ email: ADMIN_EMAIL, admin: true, dev: false });
  });

  it("rejects missing and garbage tokens", async () => {
    expect((await call("GET", "/admin/me")).status).toBe(401);
    expect((await call("GET", "/admin/me", { jwt: "not-a-jwt" })).status).toBe(401);
  });

  it("rejects a JWT with the wrong audience", async () => {
    const res = await call("GET", "/admin/me", { jwt: buildJwt({ aud: "some-other-app" }) });
    expect(res.status).toBe(401);
  });

  it("rejects an expired JWT", async () => {
    const res = await call("GET", "/admin/me", { jwt: buildJwt({ exp: NOW - 3600 }) });
    expect(res.status).toBe(401);
  });

  it("rejects a JWT signed by an unknown key and one with an unknown kid", async () => {
    const wrongKey = await call("GET", "/admin/me", { jwt: buildJwt({}, { key: OTHER_KEYS.privateKey }) });
    expect(wrongKey.status).toBe(401);
    const wrongKid = await call("GET", "/admin/me", { jwt: buildJwt({}, { kid: "nope" }) });
    expect(wrongKid.status).toBe(401);
  });

  it("forbids a valid Access user who is not on the email allowlist", async () => {
    const res = await call("GET", "/admin/me", { jwt: buildJwt({ email: "stranger@example.com" }) });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: "forbidden" });
  });

  it("fails closed (500) when Access is not configured at all", async () => {
    const env = adminEnv({ ACCESS_AUD: undefined, ACCESS_JWKS_JSON: undefined });
    expect((await call("GET", "/admin/me", { env, jwt: adminJwt() })).status).toBe(500);
  });

  it("honors the dev bypass locally, but never in production", async () => {
    const devEnv = adminEnv({
      ACCESS_AUD: undefined,
      ACCESS_JWKS_JSON: undefined,
      ADMIN_EMAILS: undefined,
      ADMIN_DEV_MODE: "true",
      ENVIRONMENT: "development",
    });
    const devRes = await call("GET", "/admin/me", { env: devEnv });
    expect(devRes.status).toBe(200);
    await expect(devRes.json()).resolves.toMatchObject({ dev: true });

    const prodEnv = adminEnv({ ADMIN_DEV_MODE: "true", ENVIRONMENT: "production" });
    expect((await call("GET", "/admin/me", { env: prodEnv })).status).toBe(401);
    expect((await call("GET", "/admin/me", { env: prodEnv, ...admin() })).status).toBe(200);
  });
});

describe("processor token auth", () => {
  it("requires the processor token on jobs/next and returns no job when idle", async () => {
    expect((await call("GET", "/admin/jobs/next")).status).toBe(401);
    expect((await call("GET", "/admin/jobs/next", { processor: "wrong-token" })).status).toBe(401);
    expect((await call("GET", "/admin/jobs/next", admin())).status).toBe(401);

    const res = await call("GET", "/admin/jobs/next", processor());
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ job: null });
  });

  it("fails closed when PROCESSOR_TOKEN is not configured", async () => {
    const env = adminEnv({ PROCESSOR_TOKEN: undefined });
    expect((await call("GET", "/admin/jobs/next", { env, processor: PROCESSOR })).status).toBe(500);
  });
});

describe("video creation", () => {
  it("creates a draft row with inert placeholders (0001 NOT NULL columns)", async () => {
    const res = await call("POST", "/admin/videos", {
      ...admin(),
      json: { title: "  Hello Kate  ", price: 3000, preview_sec: 15 },
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { video: Record<string, unknown> };
    expect(body.video).toMatchObject({
      title: "Hello Kate",
      price: 3000,
      currency: "MMK",
      previewSec: 15,
      durationSec: 1,
      previewBytes: 0,
      fullKey: "",
      isPublished: false,
      displayStatus: "draft",
      job: null,
    });
    expect(String(body.video.id)).toMatch(/^hello-kate-[0-9a-f]{8}$/);
    const row = db.row<{ full_key: string }>("SELECT full_key FROM videos WHERE id = ?", String(body.video.id));
    expect(row?.full_key).toBe("");
  });

  it("validates title, price, preview_sec and currency", async () => {
    const bad = async (json: unknown) =>
      (await call("POST", "/admin/videos", { ...admin(), json })).status;
    expect(await bad({ title: "", price: 100, preview_sec: 30 })).toBe(400);
    expect(await bad({ title: "x", price: 0, preview_sec: 30 })).toBe(400);
    expect(await bad({ title: "x", price: 100.5, preview_sec: 30 })).toBe(400);
    expect(await bad({ title: "x", price: 100, preview_sec: -1 })).toBe(400);
    expect(await bad({ title: "x", price: 100 })).toBe(400);
    expect(await bad({ title: "x", price: 100, preview_sec: 30, currency: "USDT!" })).toBe(400);
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM videos")?.n).toBe(0);
  });

  it("accepts an explicit id once and rejects the duplicate", async () => {
    const id = await createVideo({ id: "my-clip" });
    expect(id).toBe("my-clip");
    const dup = await call("POST", "/admin/videos", {
      ...admin(),
      json: { id: "my-clip", title: "Again", price: 100, preview_sec: 15 },
    });
    expect(dup.status).toBe(409);
  });

  it("requires admin auth (processor token is not enough)", async () => {
    const res = await call("POST", "/admin/videos", {
      processor: PROCESSOR,
      json: { title: "x", price: 100, preview_sec: 15 },
    });
    expect(res.status).toBe(401);
  });
});

describe("raw upload", () => {
  it("streams the file to raw/{id}/source.mp4 and queues a job", async () => {
    const videoId = await createVideo();
    const bytes = new TextEncoder().encode("fake-mp4-bytes");
    const jobId = await uploadRaw(videoId, bytes);

    const stored = r2.objects.get(`raw/${videoId}/source.mp4`);
    expect(stored).toBeDefined();
    expect(new TextDecoder().decode(stored)).toBe("fake-mp4-bytes");

    const job = db.row<JobRow>("SELECT * FROM upload_jobs WHERE id = ?", jobId);
    expect(job).toMatchObject({
      video_id: videoId,
      status: "queued",
      started_at: null,
      finished_at: null,
    });
    expect(db.row<{ raw_key: string }>("SELECT raw_key FROM upload_jobs WHERE id = ?", jobId)?.raw_key)
      .toBe(`raw/${videoId}/source.mp4`);
  });

  it("404s unknown videos, rejects empty bodies and double uploads", async () => {
    const missing = await call("PUT", "/admin/videos/nope/raw", {
      ...admin(),
      bytes: new TextEncoder().encode("x"),
    });
    expect(missing.status).toBe(404);

    const videoId = await createVideo();
    const empty = await call("PUT", `/admin/videos/${videoId}/raw`, {
      ...admin(),
      bytes: new Uint8Array(0),
    });
    expect(empty.status).toBe(400);

    await uploadRaw(videoId);
    const second = await call("PUT", `/admin/videos/${videoId}/raw`, {
      ...admin(),
      bytes: new TextEncoder().encode("again"),
    });
    expect(second.status).toBe(409);
    await expect(second.json()).resolves.toEqual({ error: "upload_in_progress" });
  });

  it("enforces MAX_UPLOAD_BYTES while streaming", async () => {
    const env = adminEnv({ MAX_UPLOAD_BYTES: "4" });
    const videoId = await createVideo({}, NOW);
    // createVideo used the default env; the row exists either way (shared db).
    const res = await call("PUT", `/admin/videos/${videoId}/raw`, {
      env,
      jwt: adminJwt(),
      bytes: new TextEncoder().encode("0123456789"),
    });
    expect(res.status).toBe(413);
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM upload_jobs")?.n).toBe(0);
  });
});

describe("upload -> claim -> complete happy path", () => {
  it("claims oldest first, completes with exact keys, fills the video row", async () => {
    const first = await createVideo({ title: "First clip" }, NOW);
    const second = await createVideo({ title: "Second clip" }, NOW);
    const firstJob = await uploadRaw(first, undefined, NOW);
    const secondJob = await uploadRaw(second, undefined, NOW + 10);

    const claim1 = await call("GET", "/admin/jobs/next", { ...processor(), now: NOW + 20 });
    expect(claim1.status).toBe(200);
    const claim1Body = (await claim1.json()) as { job: Record<string, unknown> };
    expect(claim1Body.job.id).toBe(firstJob);
    expect(claim1Body.job.status).toBe("processing");
    expect(claim1Body.job.previewSec).toBe(30);
    expect(db.row<JobRow>("SELECT * FROM upload_jobs WHERE id = ?", firstJob)).toMatchObject({
      status: "processing",
      started_at: NOW + 20,
    });

    const claim2 = await call("GET", "/admin/jobs/next", processor());
    expect(((await claim2.json()) as { job: { id: string } }).job.id).toBe(secondJob);
    expect(((await (await call("GET", "/admin/jobs/next", processor())).json()) as { job: unknown }).job).toBeNull();

    // complete job 2 first (out of order completion must still work per-job)
    const complete = await call("POST", `/admin/jobs/${secondJob}/complete`, {
      ...processor(),
      now: NOW + 30,
      json: {
        duration_sec: 300,
        preview_bytes: 12345,
        full_key: `full/${second}.mp4`,
        blur_key: `blur/${second}.mp4`,
        poster_key: `poster/${second}.jpg`,
      },
    });
    expect(complete.status).toBe(200);
    const body = (await complete.json()) as { job: { status: string }; video: Record<string, unknown> };
    expect(body.job.status).toBe("ready");
    expect(body.video).toMatchObject({
      durationSec: 300,
      previewBytes: 12345,
      fullKey: `full/${second}.mp4`,
      blurKey: `blur/${second}.mp4`,
      posterKey: `poster/${second}.jpg`,
      displayStatus: "ready",
    });
    expect(secondJob).toBeTruthy();
    expect(firstJob).toBeTruthy();
  });
});

describe("complete validation", () => {
  async function setupProcessing(): Promise<{ videoId: string; jobId: string }> {
    const videoId = await createVideo({ preview_sec: 30 });
    const jobId = await uploadRaw(videoId);
    await call("GET", "/admin/jobs/next", processor());
    return { videoId, jobId };
  }

  const attempt = (jobId: string, json: Record<string, unknown>) =>
    call("POST", `/admin/jobs/${jobId}/complete`, { ...processor(), json });

  it("rejects bad keys, bad numbers and preview >= duration, leaving the job processing", async () => {
    const { videoId, jobId } = await setupProcessing();
    const good = {
      duration_sec: 300,
      preview_bytes: 999,
      full_key: `full/${videoId}.mp4`,
      blur_key: `blur/${videoId}.mp4`,
      poster_key: `poster/${videoId}.jpg`,
    };

    expect((await attempt(jobId, { ...good, full_key: "full/other.mp4" })).status).toBe(400);
    expect((await attempt(jobId, { ...good, blur_key: `blur/${videoId}.mov` })).status).toBe(400);
    expect((await attempt(jobId, { ...good, poster_key: "poster/nope.jpg" })).status).toBe(400);
    expect((await attempt(jobId, { ...good, preview_bytes: 0 })).status).toBe(400);
    expect((await attempt(jobId, { ...good, duration_sec: 0 })).status).toBe(400);
    expect((await attempt(jobId, { ...good, duration_sec: 30 })).status).toBe(400);
    expect((await attempt(jobId, { ...good, duration_sec: 29 })).status).toBe(400);

    const wrongToken = await call("POST", `/admin/jobs/${jobId}/complete`, {
      processor: "nope",
      json: good,
    });
    expect(wrongToken.status).toBe(401);

    // nothing was written by the failures
    expect(db.row<JobRow>("SELECT * FROM upload_jobs WHERE id = ?", jobId)?.status).toBe("processing");
    expect(db.row<{ full_key: string }>("SELECT full_key FROM videos WHERE id = ?", videoId)?.full_key).toBe("");

    // and a correct completion still lands afterwards
    expect((await attempt(jobId, good)).status).toBe(200);
    expect(db.row<JobRow>("SELECT * FROM upload_jobs WHERE id = ?", jobId)?.status).toBe("ready");
  });

  it("rejects completing a job that was never claimed", async () => {
    const videoId = await createVideo({ preview_sec: 30 });
    const jobId = await uploadRaw(videoId);
    const res = await attempt(jobId, {
      duration_sec: 300,
      preview_bytes: 999,
      full_key: `full/${videoId}.mp4`,
      blur_key: `blur/${videoId}.mp4`,
    });
    expect(res.status).toBe(409);
  });
});

describe("fail and retry", () => {
  it("records a truncated error tail, then admin retry re-queues the job", async () => {
    const videoId = await createVideo();
    const jobId = await uploadRaw(videoId);
    await call("GET", "/admin/jobs/next", processor());

    const longError = "ffmpeg died\n" + "x".repeat(3000);
    const fail = await call("POST", `/admin/jobs/${jobId}/fail`, {
      ...processor(),
      now: NOW + 5,
      json: { error_text: longError },
    });
    expect(fail.status).toBe(200);
    const failed = db.row<JobRow>("SELECT * FROM upload_jobs WHERE id = ?", jobId);
    expect(failed?.status).toBe("failed");
    expect(failed?.error_text).toHaveLength(2000);
    expect(failed?.error_text?.endsWith("x".repeat(100))).toBe(true);
    expect(failed?.finished_at).toBe(NOW + 5);

    // processor token cannot retry; admin can
    expect((await call("POST", `/admin/jobs/${jobId}/retry`, processor())).status).toBe(401);
    const retry = await call("POST", `/admin/jobs/${jobId}/retry`, { ...admin(), now: NOW + 9 });
    expect(retry.status).toBe(200);
    expect(db.row<JobRow>("SELECT * FROM upload_jobs WHERE id = ?", jobId)).toMatchObject({
      status: "queued",
      error_text: null,
      started_at: null,
      finished_at: null,
    });

    // retry is only for failed jobs
    expect((await call("POST", `/admin/jobs/${jobId}/retry`, admin())).status).toBe(409);

    // and the re-queued job can be claimed again
    const claim = await call("GET", "/admin/jobs/next", processor());
    expect(((await claim.json()) as { job: { id: string } }).job.id).toBe(jobId);
  });

  it("404s unknown jobs on fail/retry", async () => {
    expect(
      (await call("POST", "/admin/jobs/nope/fail", { ...processor(), json: { error_text: "x" } })).status,
    ).toBe(404);
    expect((await call("POST", "/admin/jobs/nope/retry", admin())).status).toBe(404);
  });
});

describe("publish gate", () => {
  it("rejects publish before ready and allows it (idempotently) after", async () => {
    const videoId = await createVideo({ preview_sec: 30 });
    const publish = (flag: boolean) =>
      call("PATCH", `/admin/videos/${videoId}/publish`, { ...admin(), json: { is_published: flag } });

    // draft, no job at all
    expect((await publish(true)).status).toBe(409);

    const jobId = await uploadRaw(videoId);
    await call("GET", "/admin/jobs/next", processor());
    // claimed but not complete
    expect((await publish(true)).status).toBe(409);

    await call("POST", `/admin/jobs/${jobId}/complete`, {
      ...processor(),
      json: {
        duration_sec: 120,
        preview_bytes: 100,
        full_key: `full/${videoId}.mp4`,
        blur_key: `blur/${videoId}.mp4`,
        poster_key: `poster/${videoId}.jpg`,
      },
    });

    const pub = await publish(true);
    expect(pub.status).toBe(200);
    expect(((await pub.json()) as { video: { displayStatus: string } }).video.displayStatus).toBe("published");
    expect((await publish(true)).status).toBe(200);

    const unpub = await publish(false);
    expect(((await unpub.json()) as { video: { displayStatus: string } }).video.displayStatus).toBe("ready");
    expect((await publish(false)).status).toBe(200);
  });

  it("validates the boolean flag and video existence", async () => {
    const videoId = await createVideo();
    const bad = await call("PATCH", `/admin/videos/${videoId}/publish`, {
      ...admin(),
      json: { is_published: "yes" },
    });
    expect(bad.status).toBe(400);
    const missing = await call("PATCH", "/admin/videos/ghost/publish", {
      ...admin(),
      json: { is_published: false },
    });
    expect(missing.status).toBe(404);
  });
});

describe("videos list", () => {
  it("shows each video with its latest job status", async () => {
    const videoId = await createVideo({ title: "Listed clip", price: 7000 });
    await uploadRaw(videoId);

    const res = await call("GET", "/admin/videos", admin());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { videos: { id: string; displayStatus: string; job: { status: string } | null }[] };
    const found = body.videos.find((v) => v.id === videoId);
    expect(found).toMatchObject({ displayStatus: "queued", job: { status: "queued" } });
  });
});
