import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { FakeR2, makeEnv, SqliteD1 } from "./helpers";

const NOW = 1_800_000_000;
const DASHBOARD_PASSWORD = "test-dashboard-password-at-least-long";
const PROCESSOR = "test-processor-token-at-least-long";
const SESSION_TTL_SEC = 12 * 60 * 60;

let db: SqliteD1;
let r2: FakeR2;
let adminToken: string;

interface S3Call {
  url: string;
  method: string;
}

let s3Calls: S3Call[] = [];
let s3CompleteStatus = 200;

const GITHUB_DISPATCH_TOKEN = "test-github-dispatch-token";
const GITHUB_DISPATCH_URL =
  "https://api.github.com/repos/ccorryxx-bot/Private-School/actions/workflows/process-videos.yml/dispatches";

interface GithubDispatchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  /** upload_jobs row count observed at dispatch time (proves ordering). */
  jobsAtDispatch: number;
}

let githubDispatchCalls: GithubDispatchCall[] = [];
let githubDispatchStatus = 204;
let githubDispatchThrows = false;

/** Stands in for the R2 S3 API: Create returns a fixed upload id, Complete
 *  answers 200 (or s3CompleteStatus), Abort answers 204. */
function installS3Mock(): void {
  vi.stubGlobal(
    "fetch",
    async (input: unknown, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const method = init?.method ?? "GET";
      s3Calls.push({ url, method });
      if (url === GITHUB_DISPATCH_URL) {
        const headers = init?.headers;
        const headerRecord: Record<string, string> =
          headers instanceof Headers
            ? Object.fromEntries(headers.entries())
            : ((headers as Record<string, string> | undefined) ?? {});
        githubDispatchCalls.push({
          url,
          method,
          headers: headerRecord,
          body: typeof init?.body === "string" ? init.body : null,
          jobsAtDispatch:
            db.row<{ n: number }>("SELECT COUNT(*) AS n FROM upload_jobs")?.n ?? -1,
        });
        if (githubDispatchThrows) throw new Error("network down");
        return new Response(null, { status: githubDispatchStatus });
      }
      if (method === "POST" && /[?&]uploads=(&|$)/.test(url)) {
        return new Response(
          "<InitiateMultipartUploadResult><Bucket>private-school-media</Bucket>" +
            "<UploadId>test-upload-id</UploadId></InitiateMultipartUploadResult>",
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      if (method === "POST" && url.includes("uploadId=")) {
        if (s3CompleteStatus !== 200) {
          return new Response("<Error><Code>NoSuchUpload</Code></Error>", {
            status: s3CompleteStatus,
          });
        }
        return new Response("<CompleteMultipartUploadResult></CompleteMultipartUploadResult>", {
          status: 200,
        });
      }
      if (method === "DELETE") return new Response(null, { status: 204 });
      return new Response("<Error><Code>Unexpected</Code></Error>", { status: 500 });
    },
  );
}

const s3CreateCalls = () => s3Calls.filter((c) => c.method === "POST" && /[?&]uploads=/.test(c.url));
const s3CompleteCalls = () =>
  s3Calls.filter((c) => c.method === "POST" && c.url.includes("uploadId="));

beforeEach(async () => {
  db = new SqliteD1();
  r2 = new FakeR2();
  s3Calls = [];
  s3CompleteStatus = 200;
  githubDispatchCalls = [];
  githubDispatchStatus = 204;
  githubDispatchThrows = false;
  installS3Mock();
  adminToken = await loginToken();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function adminEnv(overrides: Partial<Env> = {}): Env {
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
  env?: Env;
  token?: string;
  processor?: string;
  json?: unknown;
  bytes?: Uint8Array;
  contentType?: string;
  now?: number;
}

async function call(method: string, path: string, opts: CallOptions = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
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

async function login(
  password: unknown = DASHBOARD_PASSWORD,
  opts: { env?: Env; now?: number } = {},
): Promise<Response> {
  return call("POST", "/admin/login", { env: opts.env, now: opts.now, json: { password } });
}

async function loginToken(now = NOW, env?: Env): Promise<string> {
  const res = await login(DASHBOARD_PASSWORD, { now, env });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string };
  return body.token;
}

const admin = () => ({ token: adminToken });
const processor = () => ({ processor: PROCESSOR });

async function createVideo(overrides: Record<string, unknown> = {}, now = NOW): Promise<string> {
  const res = await call("POST", "/admin/videos", {
    ...admin(),
    now,
    json: { title: "Test clip", price: 5100, preview_sec: 30, ...overrides },
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { video: { id: string } };
  return body.video.id;
}

interface InitUploadResult {
  uploadId: string;
  key: string;
  partSize: number;
  parts: { partNumber: number; url: string }[];
}

async function initUpload(
  videoId: string,
  json: Record<string, unknown>,
  opts: { env?: Env; now?: number; token?: string; processor?: string } = {},
): Promise<Response> {
  return call("POST", `/admin/videos/${videoId}/uploads/init`, {
    env: opts.env,
    now: opts.now ?? NOW,
    token: opts.token,
    processor: opts.processor,
    json,
  });
}

async function completeUpload(
  videoId: string,
  json: Record<string, unknown>,
  opts: { env?: Env; now?: number; token?: string } = {},
): Promise<Response> {
  return call("POST", `/admin/videos/${videoId}/uploads/complete`, {
    env: opts.env,
    now: opts.now ?? NOW,
    token: opts.token ?? adminToken,
    json,
  });
}

/**
 * Simulates the browser flow: init -> parts PUT straight to R2 (seeded into
 * the fake bucket) -> complete. Returns the queued job id.
 */
async function uploadViaMultipart(
  videoId: string,
  bytes = new TextEncoder().encode("fake-mp4-bytes"),
  now = NOW,
  env?: Env,
): Promise<string> {
  const useEnv = env ?? adminEnv();
  const initRes = await initUpload(videoId, { size: bytes.byteLength }, { env: useEnv, now, token: adminToken });
  expect(initRes.status).toBe(200);
  const init = (await initRes.json()) as InitUploadResult;
  r2.objects.set(init.key, new Uint8Array(bytes));
  const res = await completeUpload(
    videoId,
    {
      uploadId: init.uploadId,
      parts: init.parts.map((part) => ({ partNumber: part.partNumber, etag: '"test-etag"' })),
      size: bytes.byteLength,
    },
    { env: useEnv, now },
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as { job: { id: string } };
  return body.job.id;
}

interface JobRow {
  id: string;
  video_id: string;
  status: string;
  error_text: string | null;
  created_by: string;
  started_at: number | null;
  finished_at: number | null;
}

describe("password dashboard auth", () => {
  it("logs in with the dashboard password and issues a 12h session token", async () => {
    const res = await login();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string; expiresAt: number };
    expect(body.token).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(body.expiresAt).toBe(NOW + SESSION_TTL_SEC);
    expect(JSON.stringify(body)).not.toContain(DASHBOARD_PASSWORD);

    const me = await call("GET", "/admin/me", admin());
    expect(me.status).toBe(200);
    const meBody = (await me.json()) as Record<string, unknown>;
    expect(meBody).toMatchObject({ admin: true, dev: false, devMode: false });
    expect(meBody).not.toHaveProperty("email");
  });

  it("rejects wrong, missing and non-string passwords with a generic 401", async () => {
    for (const bad of ["wrong-password", "", 12345, null]) {
      const res = await login(bad);
      expect(res.status).toBe(401);
      await expect(res.json()).resolves.toEqual({ error: "unauthorized" });
    }
    const missing = await call("POST", "/admin/login", { json: {} });
    expect(missing.status).toBe(401);
  });

  it("rejects missing and garbage session tokens", async () => {
    expect((await call("GET", "/admin/me")).status).toBe(401);
    expect((await call("GET", "/admin/me", { token: "not-a-token" })).status).toBe(401);
    expect((await call("GET", "/admin/me", { token: "v1.bad.sig" })).status).toBe(401);
  });

  it("rejects tampered tokens (signature and payload)", async () => {
    const parts = adminToken.split(".");
    const sig = parts[2] ?? "";
    const flippedSig = `${sig.slice(0, -1)}${sig.endsWith("A") ? "B" : "A"}`;
    expect(
      (await call("GET", "/admin/me", { token: `${parts[0]}.${parts[1]}.${flippedSig}` })).status,
    ).toBe(401);

    const body = parts[1] ?? "";
    const flippedBody = `${body[0] === "A" ? "B" : "A"}${body.slice(1)}`;
    expect(
      (await call("GET", "/admin/me", { token: `${parts[0]}.${flippedBody}.${sig}` })).status,
    ).toBe(401);
  });

  it("rejects an expired session token", async () => {
    expect((await call("GET", "/admin/me", { ...admin(), now: NOW + SESSION_TTL_SEC - 1 })).status).toBe(200);
    expect((await call("GET", "/admin/me", { ...admin(), now: NOW + SESSION_TTL_SEC })).status).toBe(401);
    expect((await call("GET", "/admin/me", { ...admin(), now: NOW + SESSION_TTL_SEC + 3600 })).status).toBe(401);
  });

  it("500s browser routes when the dashboard password is not configured, processor still works", async () => {
    const env = adminEnv({ ADMIN_DASHBOARD_PASSWORD: undefined });
    const loginRes = await login(DASHBOARD_PASSWORD, { env });
    expect(loginRes.status).toBe(500);
    await expect(loginRes.json()).resolves.toEqual({ error: "dashboard_not_configured" });

    expect((await call("GET", "/admin/me", { env, token: adminToken })).status).toBe(500);
    expect((await call("GET", "/admin/videos", { env, token: adminToken })).status).toBe(500);

    const proc = await call("GET", "/admin/jobs/next", { env, ...processor() });
    expect(proc.status).toBe(200);
    await expect(proc.json()).resolves.toEqual({ job: null });
  });

  it("password rotation invalidates outstanding sessions", async () => {
    const rotated = adminEnv({ ADMIN_DASHBOARD_PASSWORD: "rotated-dashboard-password-long" });
    expect((await call("GET", "/admin/me", { env: rotated, token: adminToken })).status).toBe(401);

    const rotatedLogin = await login("rotated-dashboard-password-long", { env: rotated });
    expect(rotatedLogin.status).toBe(200);
    const newToken = ((await rotatedLogin.json()) as { token: string }).token;
    expect((await call("GET", "/admin/me", { env: rotated, token: newToken })).status).toBe(200);
    // and the old password no longer logs in under the rotated env
    expect((await login(DASHBOARD_PASSWORD, { env: rotated })).status).toBe(401);
  });

  it("honors ADMIN_SESSION_SECRET as the signing-key override", async () => {
    const secretEnv = adminEnv({ ADMIN_SESSION_SECRET: "test-admin-session-secret-32chars!" });
    const secretToken = await loginToken(NOW, secretEnv);
    expect((await call("GET", "/admin/me", { env: secretEnv, token: secretToken })).status).toBe(200);
    // a token minted under the derived key does not verify under the override
    expect((await call("GET", "/admin/me", { env: secretEnv, token: adminToken })).status).toBe(401);
  });

  it("honors the dev bypass locally, but never in production", async () => {
    const devEnv = adminEnv({
      ADMIN_DASHBOARD_PASSWORD: undefined,
      ADMIN_DEV_MODE: "true",
      ENVIRONMENT: "development",
    });
    const devRes = await call("GET", "/admin/me", { env: devEnv });
    expect(devRes.status).toBe(200);
    await expect(devRes.json()).resolves.toMatchObject({ dev: true, devMode: true });

    const devLogin = await login("anything", { env: devEnv });
    expect(devLogin.status).toBe(200);
    await expect(devLogin.json()).resolves.toMatchObject({ token: null, dev: true });

    const prodEnv = adminEnv({ ADMIN_DEV_MODE: "true", ENVIRONMENT: "production" });
    expect((await call("GET", "/admin/me", { env: prodEnv })).status).toBe(401);
    expect((await call("GET", "/admin/me", { env: prodEnv, ...admin() })).status).toBe(200);
  });

  it("browser session token never authorizes processor endpoints", async () => {
    expect((await call("GET", "/admin/jobs/next", admin())).status).toBe(401);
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

  it("rejects an MMK price that is not a whole-token multiple (D114)", async () => {
    // 5,000 MMK would display as 17 tk against a 16 tk balance display.
    const res = await call("POST", "/admin/videos", {
      ...admin(),
      json: { title: "x", price: 5000, preview_sec: 30 },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "price_not_token_multiple" });
    // Whole-token MMK and non-MMK prices pass.
    const okMmk = await call("POST", "/admin/videos", {
      ...admin(),
      json: { title: "x", price: 5100, preview_sec: 30 },
    });
    expect(okMmk.status).toBe(201);
    const okUsd = await call("POST", "/admin/videos", {
      ...admin(),
      json: { title: "y", price: 5, preview_sec: 30, currency: "USD" },
    });
    expect(okUsd.status).toBe(201);
  });

  it("accepts an explicit id once and rejects the duplicate", async () => {
    const id = await createVideo({ id: "my-clip" });
    expect(id).toBe("my-clip");
    const dup = await call("POST", "/admin/videos", {
      ...admin(),
      json: { id: "my-clip", title: "Again", price: 300, preview_sec: 15 },
    });
    expect(dup.status).toBe(409);
  });

  it("requires admin auth (processor token is not enough)", async () => {
    const res = await call("POST", "/admin/videos", {
      processor: PROCESSOR,
      json: { title: "x", price: 300, preview_sec: 15 },
    });
    expect(res.status).toBe(401);
  });
});

describe("multipart raw upload", () => {
  it("queues a job after init + complete with the object at raw/{id}/source.mp4", async () => {
    const videoId = await createVideo();
    const bytes = new TextEncoder().encode("fake-mp4-bytes");
    const jobId = await uploadViaMultipart(videoId, bytes);

    const stored = r2.objects.get(`raw/${videoId}/source.mp4`);
    expect(stored).toBeDefined();
    expect(new TextDecoder().decode(stored)).toBe("fake-mp4-bytes");

    const job = db.row<JobRow>("SELECT * FROM upload_jobs WHERE id = ?", jobId);
    expect(job).toMatchObject({
      video_id: videoId,
      status: "queued",
      created_by: "admin",
      started_at: null,
      finished_at: null,
    });
    expect(db.row<{ raw_key: string }>("SELECT raw_key FROM upload_jobs WHERE id = ?", jobId)?.raw_key)
      .toBe(`raw/${videoId}/source.mp4`);
  });

  it("404s unknown videos, rejects empty sizes and blocks a parallel init", async () => {
    const missing = await initUpload("nope", { size: 5 }, { token: adminToken });
    expect(missing.status).toBe(404);

    const videoId = await createVideo();
    const empty = await initUpload(videoId, { size: 0 }, { token: adminToken });
    expect(empty.status).toBe(400);
    await expect(empty.json()).resolves.toEqual({ error: "empty_upload" });

    await uploadViaMultipart(videoId);
    const second = await initUpload(videoId, { size: 5 }, { token: adminToken });
    expect(second.status).toBe(409);
    await expect(second.json()).resolves.toEqual({ error: "upload_in_progress" });
  });

  it("enforces MAX_UPLOAD_BYTES at init before any part is created", async () => {
    const env = adminEnv({ MAX_UPLOAD_BYTES: "4" });
    const videoId = await createVideo({}, NOW);
    // createVideo used the default env; the row exists either way (shared db).
    const res = await initUpload(videoId, { size: 10 }, { env, token: adminToken });
    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toEqual({ error: "payload_too_large" });
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM upload_jobs")?.n).toBe(0);
    expect(s3CreateCalls()).toHaveLength(0);
  });

  it("accepts a >2 GiB declared size under the 10 GiB MAX_UPLOAD_BYTES env value", async () => {
    const size = 2 * 1024 * 1024 * 1024 + 1;
    const videoId = await createVideo({}, NOW);

    // Code fallback (var unset) still rejects anything over 2 GiB.
    const rejected = await initUpload(videoId, { size }, { token: adminToken });
    expect(rejected.status).toBe(413);
    await expect(rejected.json()).resolves.toEqual({ error: "payload_too_large" });
    expect(s3CreateCalls()).toHaveLength(0);

    const env = adminEnv({ MAX_UPLOAD_BYTES: "10737418240" });
    const res = await initUpload(videoId, { size }, { env, token: adminToken });
    expect(res.status).toBe(200);
    const body = (await res.json()) as InitUploadResult;
    expect(body.key).toBe(`raw/${videoId}/source.mp4`);
    expect(body.partSize).toBe(10485760);
    expect(body.parts).toHaveLength(Math.ceil(size / 10485760));
    expect(body.parts[0]?.partNumber).toBe(1);
    expect(body.parts[body.parts.length - 1]?.partNumber).toBe(Math.ceil(size / 10485760));
    expect(s3CreateCalls()).toHaveLength(1);
  });
});

describe("multipart upload endpoints", () => {
  const noS3Env = () =>
    adminEnv({ R2_S3_ACCESS_KEY_ID: undefined, R2_S3_SECRET_ACCESS_KEY: undefined });

  it("init requires the browser admin session (no token / processor token -> 401)", async () => {
    const videoId = await createVideo();
    expect((await initUpload(videoId, { size: 5 })).status).toBe(401);
    expect((await initUpload(videoId, { size: 5 }, { processor: PROCESSOR })).status).toBe(401);
    expect(s3CreateCalls()).toHaveLength(0);
  });

  it("returns 500 upload_not_configured on init/complete/abort when R2 S3 keys are missing", async () => {
    const videoId = await createVideo();
    const env = noS3Env();

    const initRes = await initUpload(videoId, { size: 5 }, { env, token: adminToken });
    expect(initRes.status).toBe(500);
    await expect(initRes.json()).resolves.toEqual({ error: "upload_not_configured" });

    const completeRes = await completeUpload(
      videoId,
      { uploadId: "up-1", parts: [{ partNumber: 1, etag: "e1" }] },
      { env },
    );
    expect(completeRes.status).toBe(500);
    await expect(completeRes.json()).resolves.toEqual({ error: "upload_not_configured" });

    const abortRes = await call("POST", `/admin/videos/${videoId}/uploads/abort`, {
      env,
      token: adminToken,
      json: { uploadId: "up-1" },
    });
    expect(abortRes.status).toBe(500);
    await expect(abortRes.json()).resolves.toEqual({ error: "upload_not_configured" });
  });

  it("init returns one presigned URL per 10 MiB part", async () => {
    const videoId = await createVideo();
    const res = await initUpload(videoId, { size: 25 * 1024 * 1024 }, { token: adminToken });
    expect(res.status).toBe(200);
    const body = (await res.json()) as InitUploadResult;
    expect(body.uploadId).toBe("test-upload-id");
    expect(body.key).toBe(`raw/${videoId}/source.mp4`);
    expect(body.partSize).toBe(10485760);
    expect(body.parts).toHaveLength(3);
    body.parts.forEach((part, i) => {
      expect(part.partNumber).toBe(i + 1);
      expect(part.url).toContain(`partNumber=${i + 1}`);
      expect(part.url).toContain("uploadId=test-upload-id");
      expect(part.url).toContain("X-Amz-Signature=");
      expect(part.url).toContain(`/raw/${videoId}/source.mp4`);
    });
    expect(s3CreateCalls()).toHaveLength(1);
  });

  it("init with an existing uploadId re-presigns without creating a new upload (resume)", async () => {
    const videoId = await createVideo();
    const res = await initUpload(
      videoId,
      { size: 5, uploadId: "resume-me" },
      { token: adminToken },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as InitUploadResult;
    expect(body.uploadId).toBe("resume-me");
    expect(body.parts[0]?.url).toContain("uploadId=resume-me");
    expect(s3CreateCalls()).toHaveLength(0);
  });

  it("complete 422s when the R2 object is missing and creates no job", async () => {
    const videoId = await createVideo();
    const res = await completeUpload(videoId, {
      uploadId: "up-1",
      parts: [{ partNumber: 1, etag: "e1" }],
      size: 5,
    });
    expect(res.status).toBe(422);
    await expect(res.json()).resolves.toEqual({ error: "upload_incomplete" });
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM upload_jobs")?.n).toBe(0);
  });

  it("complete 422s on size mismatch and creates no job", async () => {
    const videoId = await createVideo();
    r2.objects.set(`raw/${videoId}/source.mp4`, new TextEncoder().encode("four"));
    const res = await completeUpload(videoId, {
      uploadId: "up-1",
      parts: [{ partNumber: 1, etag: "e1" }],
      size: 999,
    });
    expect(res.status).toBe(422);
    await expect(res.json()).resolves.toEqual({ error: "upload_size_mismatch" });
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM upload_jobs")?.n).toBe(0);
  });

  it("complete creates exactly one queued job and is idempotent on retry", async () => {
    const videoId = await createVideo();
    r2.objects.set(`raw/${videoId}/source.mp4`, new TextEncoder().encode("hello!!"));
    const payload = {
      uploadId: "up-1",
      parts: [{ partNumber: 1, etag: '"e1"' }],
      size: 7,
    };

    const first = await completeUpload(videoId, payload);
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as {
      job: { id: string; status: string };
      videoId: string;
      rawKey: string;
    };
    expect(firstBody.job).toMatchObject({ status: "queued" });
    expect(firstBody.videoId).toBe(videoId);
    expect(firstBody.rawKey).toBe(`raw/${videoId}/source.mp4`);

    const second = await completeUpload(videoId, payload);
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as { job: { id: string } };
    expect(secondBody.job.id).toBe(firstBody.job.id);

    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM upload_jobs")?.n).toBe(1);
    expect(s3CompleteCalls()).toHaveLength(1);
  });

  it("complete recovers via HEAD when R2 already consumed the upload id (404)", async () => {
    const videoId = await createVideo();
    r2.objects.set(`raw/${videoId}/source.mp4`, new TextEncoder().encode("hello!!"));
    s3CompleteStatus = 404;
    const res = await completeUpload(videoId, {
      uploadId: "up-gone",
      parts: [{ partNumber: 1, etag: "e1" }],
      size: 7,
    });
    expect(res.status).toBe(201);
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM upload_jobs")?.n).toBe(1);
  });

  it("complete validates uploadId and parts shape", async () => {
    const videoId = await createVideo();
    expect(
      (await completeUpload(videoId, { parts: [{ partNumber: 1, etag: "e" }] })).status,
    ).toBe(400);
    expect((await completeUpload(videoId, { uploadId: "up", parts: [] })).status).toBe(400);
    expect(
      (
        await completeUpload(videoId, {
          uploadId: "up",
          parts: [
            { partNumber: 1, etag: "a" },
            { partNumber: 1, etag: "b" },
          ],
        })
      ).status,
    ).toBe(400);
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM upload_jobs")?.n).toBe(0);
  });

  it("abort calls the signed DELETE, requires auth + uploadId, and tolerates a gone upload", async () => {
    const videoId = await createVideo();
    const noAuth = await call("POST", `/admin/videos/${videoId}/uploads/abort`, {
      json: { uploadId: "up-1" },
    });
    expect(noAuth.status).toBe(401);

    const missingId = await call("POST", `/admin/videos/${videoId}/uploads/abort`, {
      ...admin(),
      json: {},
    });
    expect(missingId.status).toBe(400);

    const res = await call("POST", `/admin/videos/${videoId}/uploads/abort`, {
      ...admin(),
      json: { uploadId: "up-1" },
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ aborted: true });
    const deletes = s3Calls.filter((c) => c.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.url).toContain("uploadId=up-1");
  });

  it("the old PUT /raw route is gone (404)", async () => {
    const videoId = await createVideo();
    const res = await call("PUT", `/admin/videos/${videoId}/raw`, {
      ...admin(),
      bytes: new TextEncoder().encode("fake-mp4-bytes"),
    });
    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({ error: "not_found" });
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM upload_jobs")?.n).toBe(0);
  });
});

describe("github workflow dispatch on upload complete", () => {
  const dispatchEnv = () => adminEnv({ GITHUB_DISPATCH_TOKEN });

  async function seedAndComplete(env: Env) {
    const videoId = await createVideo();
    r2.objects.set(`raw/${videoId}/source.mp4`, new TextEncoder().encode("hello!!"));
    const res = await completeUpload(
      videoId,
      { uploadId: "up-1", parts: [{ partNumber: 1, etag: '"e1"' }], size: 7 },
      { env },
    );
    return { videoId, res };
  }

  const queuedJobs = () =>
    db.row<{ n: number }>(
      "SELECT COUNT(*) AS n FROM upload_jobs WHERE status = 'queued'",
    )?.n;

  it("dispatches process-videos exactly once, after the job is created", async () => {
    const { videoId, res } = await seedAndComplete(dispatchEnv());
    expect(res.status).toBe(201);
    const body = await res.clone().json();
    expect(JSON.stringify(body)).not.toContain(GITHUB_DISPATCH_TOKEN);

    expect(githubDispatchCalls).toHaveLength(1);
    const call = githubDispatchCalls[0]!;
    expect(call.url).toBe(GITHUB_DISPATCH_URL);
    expect(call.method).toBe("POST");
    expect(call.headers.Authorization).toBe(`Bearer ${GITHUB_DISPATCH_TOKEN}`);
    expect(call.headers.Accept).toBe("application/vnd.github+json");
    expect(call.body).not.toBeNull();
    expect(JSON.parse(call.body!)).toEqual({ ref: "main" });
    // The queued job row already existed when the dispatch fired.
    expect(call.jobsAtDispatch).toBe(1);
    expect(queuedJobs()).toBe(1);

    // Idempotent retry returns the existing job and must not dispatch again.
    const retry = await completeUpload(
      videoId,
      { uploadId: "up-1", parts: [{ partNumber: 1, etag: '"e1"' }], size: 7 },
      { env: dispatchEnv() },
    );
    expect(retry.status).toBe(200);
    expect(githubDispatchCalls).toHaveLength(1);
  });

  it("skips the dispatch silently when GITHUB_DISPATCH_TOKEN is unset", async () => {
    const { res } = await seedAndComplete(adminEnv({ GITHUB_DISPATCH_TOKEN: undefined }));
    expect(res.status).toBe(201);
    expect(githubDispatchCalls).toHaveLength(0);
    expect(queuedJobs()).toBe(1);
  });

  it("still succeeds when the dispatch fetch rejects", async () => {
    githubDispatchThrows = true;
    const { res } = await seedAndComplete(dispatchEnv());
    expect(res.status).toBe(201);
    expect(githubDispatchCalls).toHaveLength(1);
    expect(queuedJobs()).toBe(1);
  });

  it("still succeeds when the dispatch answers non-204", async () => {
    githubDispatchStatus = 500;
    const { res } = await seedAndComplete(dispatchEnv());
    expect(res.status).toBe(201);
    expect(githubDispatchCalls).toHaveLength(1);
    expect(queuedJobs()).toBe(1);
  });
});

describe("upload -> claim -> complete happy path", () => {
  it("claims oldest first, completes with exact keys, fills the video row", async () => {
    const first = await createVideo({ title: "First clip" }, NOW);
    const second = await createVideo({ title: "Second clip" }, NOW);
    const firstJob = await uploadViaMultipart(first, undefined, NOW);
    const secondJob = await uploadViaMultipart(second, undefined, NOW + 10);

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
    const jobId = await uploadViaMultipart(videoId);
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
    const jobId = await uploadViaMultipart(videoId);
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
    const jobId = await uploadViaMultipart(videoId);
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

    const jobId = await uploadViaMultipart(videoId);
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

describe("rename video", () => {
  const rename = (id: string, title: unknown, auth: object = admin()) =>
    call("PATCH", `/admin/videos/${id}/title`, { ...auth, json: { title } });

  it("renames a draft at any time, trims it, and keeps the id", async () => {
    const videoId = await createVideo({ title: "Old name", price: 5100 });
    const res = await rename(videoId, "  New name  ");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { video: { id: string; title: string; price: number } };
    expect(body.video).toMatchObject({ id: videoId, title: "New name", price: 5100 });

    const list = (await (await call("GET", "/admin/videos", admin())).json()) as {
      videos: { id: string; title: string }[];
    };
    expect(list.videos.find((v) => v.id === videoId)?.title).toBe("New name");
    // renaming again (e.g. to fix a typo) keeps working
    expect((await rename(videoId, "Fixed typo")).status).toBe(200);
  });

  it("renames a published video without touching its publish state", async () => {
    const videoId = await createVideo({ preview_sec: 30 });
    const jobId = await uploadViaMultipart(videoId);
    await call("GET", "/admin/jobs/next", processor());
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
    await call("PATCH", `/admin/videos/${videoId}/publish`, { ...admin(), json: { is_published: true } });

    const res = await rename(videoId, "Published rename");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { video: { title: string; displayStatus: string } };
    expect(body.video).toMatchObject({ title: "Published rename", displayStatus: "published" });
  });

  it("validates the title, the video id and the admin session", async () => {
    const videoId = await createVideo();
    expect((await rename(videoId, "")).status).toBe(400);
    expect((await rename(videoId, "   ")).status).toBe(400);
    expect((await rename(videoId, "x".repeat(201))).status).toBe(400);
    expect((await rename(videoId, 123)).status).toBe(400);
    expect((await rename(videoId, "x".repeat(200))).status).toBe(200);
    expect((await rename("ghost", "Whatever")).status).toBe(404);
    expect((await rename(videoId, "No auth", {})).status).toBe(401);
  });
});

describe("fullscreen orientation (0020)", () => {
  const setOrientation = (id: string, value: unknown, auth: object = admin()) =>
    call("PATCH", `/admin/videos/${id}/fs-orientation`, { ...auth, json: { fsOrientation: value } });
  const listed = async (id: string) => {
    const list = (await (await call("GET", "/admin/videos", admin())).json()) as {
      videos: { id: string; fsOrientation: string }[];
    };
    return list.videos.find((v) => v.id === id)?.fsOrientation;
  };

  it("defaults to auto, so every existing video keeps today's fullscreen", async () => {
    const videoId = await createVideo();
    expect(await listed(videoId)).toBe("auto");
  });

  it("sets landscape on a draft, survives a list reload, and goes back to auto", async () => {
    const videoId = await createVideo({ title: "Wide one", price: 5100 });
    const res = await setOrientation(videoId, "landscape");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { video: { id: string; title: string; fsOrientation: string } };
    expect(body.video).toMatchObject({ id: videoId, title: "Wide one", fsOrientation: "landscape" });
    expect(await listed(videoId)).toBe("landscape");

    expect((await setOrientation(videoId, "auto")).status).toBe(200);
    expect(await listed(videoId)).toBe("auto");
  });

  it("is idempotent: the same value twice is a harmless no-op", async () => {
    const videoId = await createVideo();
    expect((await setOrientation(videoId, "landscape")).status).toBe(200);
    expect((await setOrientation(videoId, "landscape")).status).toBe(200);
    expect(await listed(videoId)).toBe("landscape");
  });

  it("changes a published video without touching its publish state", async () => {
    const videoId = await createVideo({ preview_sec: 30 });
    const jobId = await uploadViaMultipart(videoId);
    await call("GET", "/admin/jobs/next", processor());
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
    await call("PATCH", `/admin/videos/${videoId}/publish`, { ...admin(), json: { is_published: true } });

    const res = await setOrientation(videoId, "landscape");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { video: { fsOrientation: string; displayStatus: string } };
    expect(body.video).toMatchObject({ fsOrientation: "landscape", displayStatus: "published" });
  });

  it("validates the value, the video id and the admin session", async () => {
    const videoId = await createVideo();
    expect((await setOrientation(videoId, "portrait")).status).toBe(400);
    expect((await setOrientation(videoId, "")).status).toBe(400);
    expect((await setOrientation(videoId, 1)).status).toBe(400);
    expect((await setOrientation(videoId, null)).status).toBe(400);
    expect((await setOrientation("ghost", "landscape")).status).toBe(404);
    expect((await setOrientation(videoId, "landscape", {})).status).toBe(401);
    expect(await listed(videoId)).toBe("auto");
  });
});

describe("thumbnail clip pick (0018)", () => {
  async function create(extra: Record<string, unknown>) {
    return call("POST", "/admin/videos", { ...admin(), json: { title: "Clip test", price: 5100, preview_sec: 30, ...extra } });
  }

  it("stores a clip pick on create, defaults the length to 4 s, and leaves it null when absent", async () => {
    const a = (await (await create({ clipStartSec: 75 })).json()) as { video: Record<string, unknown> };
    expect(a.video).toMatchObject({ clipStartSec: 75, clipLenSec: 4, hasClip: false });
    const b = (await (await create({ clipStartSec: 0, clipLenSec: 6 })).json()) as { video: Record<string, unknown> };
    expect(b.video).toMatchObject({ clipStartSec: 0, clipLenSec: 6 });
    const c = (await (await create({})).json()) as { video: Record<string, unknown> };
    expect(c.video).toMatchObject({ clipStartSec: null, clipLenSec: null, hasClip: false });
    const d = (await (await create({ clipStartSec: "" })).json()) as { video: Record<string, unknown> };
    expect(d.video).toMatchObject({ clipStartSec: null });
  });

  it("validates the pick", async () => {
    expect((await create({ clipStartSec: -1 })).status).toBe(400);
    expect((await create({ clipStartSec: 1.5 })).status).toBe(400);
    expect((await create({ clipStartSec: "abc" })).status).toBe(400);
    expect((await create({ clipStartSec: 86401 })).status).toBe(400);
    expect((await create({ clipStartSec: 10, clipLenSec: 2 })).status).toBe(400);
    expect((await create({ clipStartSec: 10, clipLenSec: 7 })).status).toBe(400);
  });

  it("hands the pick to the processor and accepts clip_key only for a video that asked for one", async () => {
    const videoId = await createVideo({ preview_sec: 30, clipStartSec: 20, clipLenSec: 5 });
    const jobId = await uploadViaMultipart(videoId);
    const claim = (await (await call("GET", "/admin/jobs/next", processor())).json()) as {
      job: { clipStartSec: number | null; clipLenSec: number | null };
    };
    expect(claim.job).toMatchObject({ clipStartSec: 20, clipLenSec: 5 });

    const base = {
      duration_sec: 120,
      preview_bytes: 100,
      full_key: `full/${videoId}.mp4`,
      blur_key: `blur/${videoId}.mp4`,
      poster_key: `poster/${videoId}.jpg`,
    };
    const wrong = await call("POST", `/admin/jobs/${jobId}/complete`, {
      ...processor(),
      json: { ...base, clip_key: "clip/someone-else.mp4" },
    });
    expect(wrong.status).toBe(400);
    const ok = await call("POST", `/admin/jobs/${jobId}/complete`, {
      ...processor(),
      json: { ...base, clip_key: `clip/${videoId}.mp4` },
    });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { video: { hasClip: boolean } }).video.hasClip).toBe(true);
  });

  it("rejects clip_key for a video with no clip pick, and completes fine without one", async () => {
    const videoId = await createVideo({ preview_sec: 30 });
    const jobId = await uploadViaMultipart(videoId);
    await call("GET", "/admin/jobs/next", processor());
    const base = {
      duration_sec: 120,
      preview_bytes: 100,
      full_key: `full/${videoId}.mp4`,
      blur_key: `blur/${videoId}.mp4`,
      poster_key: `poster/${videoId}.jpg`,
    };
    const bad = await call("POST", `/admin/jobs/${jobId}/complete`, {
      ...processor(),
      json: { ...base, clip_key: `clip/${videoId}.mp4` },
    });
    expect(bad.status).toBe(400);
    const ok = await call("POST", `/admin/jobs/${jobId}/complete`, { ...processor(), json: base });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { video: { hasClip: boolean } }).video.hasClip).toBe(false);
  });
});

describe("On Show settings (0019)", () => {
  const put = (json: unknown, auth: object = admin()) => call("PUT", "/admin/settings/on-show", { ...auth, json });

  it("reads the defaults and saves the switch and the count", async () => {
    const first = await call("GET", "/admin/settings/on-show", admin());
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ onShow: { enabled: true, count: 2, rooms: 0 } });

    const res = await put({ enabled: false, count: 5 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ onShow: { enabled: false, count: 5, rooms: 0 } });
    expect(
      ((await (await call("GET", "/admin/settings/on-show", admin())).json()) as { onShow: { count: number } }).onShow.count,
    ).toBe(5);
  });

  it("validates the input and needs an admin session", async () => {
    expect((await put({ enabled: true, count: 0 })).status).toBe(400);
    expect((await put({ enabled: true, count: 51 })).status).toBe(400);
    expect((await put({ enabled: true, count: 2.5 })).status).toBe(400);
    expect((await put({ enabled: "yes", count: 2 })).status).toBe(400);
    expect((await put({ count: 2 })).status).toBe(400);
    expect((await put({ enabled: true, count: 2 }, {})).status).toBe(401);
    expect((await call("GET", "/admin/settings/on-show", {})).status).toBe(401);
  });
});

describe("videos list", () => {
  it("shows each video with its latest job status", async () => {
    const videoId = await createVideo({ title: "Listed clip", price: 7200 });
    await uploadViaMultipart(videoId);

    const res = await call("GET", "/admin/videos", admin());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { videos: { id: string; displayStatus: string; job: { status: string } | null }[] };
    const found = body.videos.find((v) => v.id === videoId);
    expect(found).toMatchObject({ displayStatus: "queued", job: { status: "queued" } });
  });
});
