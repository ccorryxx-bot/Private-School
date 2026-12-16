import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PROCESSING_ALIVE_SEC,
  redispatchStalledQueue,
  STALLED_QUEUE_AFTER_SEC,
} from "../src/lib/queue-retry";
import { PROCESS_VIDEOS_DISPATCH_URL } from "../src/lib/github-dispatch";
import { makeEnv, SqliteD1 } from "./helpers";

const NOW = 1_800_000_000;
let db: SqliteD1;
let calls: string[];
let dispatchStatus: number;

function env() {
  return { ...makeEnv(db), GITHUB_DISPATCH_TOKEN: "t0ken" };
}

function seedJob(id: string, status: string, updatedAt: number): void {
  db.exec(
    `INSERT INTO upload_jobs (id, video_id, raw_key, status, created_by, created_at, updated_at)
     VALUES ('${id}', 'v1', 'raw/v1/source.mp4', '${status}', 'admin', ${updatedAt}, ${updatedAt})`,
  );
}

beforeEach(() => {
  db = new SqliteD1();
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, is_published, created_at)
     VALUES ('v1', 'V1', 5000, 'MMK', 100, 10, 100, 'full/v1.mp4', 'blur/v1.mp4', NULL, 0, ${NOW})`,
  );
  calls = [];
  dispatchStatus = 204;
  vi.stubGlobal("fetch", async (input: unknown) => {
    calls.push(String(input));
    return new Response(null, { status: dispatchStatus });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("redispatchStalledQueue (D36)", () => {
  it("does nothing when nothing is queued", async () => {
    expect(await redispatchStalledQueue(env(), NOW)).toBe("idle");
    expect(calls).toEqual([]);
  });

  it("leaves a fresh queued job alone: its own upload-complete dispatch is still in flight", async () => {
    seedJob("j1", "queued", NOW - (STALLED_QUEUE_AFTER_SEC - 5));
    expect(await redispatchStalledQueue(env(), NOW)).toBe("idle");
    expect(calls).toEqual([]);
  });

  it("re-fires the dispatch for a job queued past the threshold", async () => {
    seedJob("j1", "queued", NOW - STALLED_QUEUE_AFTER_SEC - 1);
    expect(await redispatchStalledQueue(env(), NOW)).toBe("dispatched");
    expect(calls).toEqual([PROCESS_VIDEOS_DISPATCH_URL]);
  });

  it("does not double up while a processing job is alive", async () => {
    seedJob("j1", "queued", NOW - 3600);
    seedJob("j2", "processing", NOW - 600);
    expect(await redispatchStalledQueue(env(), NOW)).toBe("busy");
    expect(calls).toEqual([]);
  });

  it("treats a processing row older than the alive window as dead and re-fires", async () => {
    seedJob("j1", "queued", NOW - 3600);
    seedJob("j2", "processing", NOW - PROCESSING_ALIVE_SEC - 1);
    expect(await redispatchStalledQueue(env(), NOW)).toBe("dispatched");
    expect(calls).toHaveLength(1);
  });

  it("reports a refused dispatch as failed without throwing", async () => {
    dispatchStatus = 403;
    seedJob("j1", "queued", NOW - 3600);
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await redispatchStalledQueue(env(), NOW)).toBe("failed");
    expect(spy.mock.calls[0]?.[0]).toBe("github_dispatch_failed");
    expect(spy.mock.calls[0]?.[1]).toBe(403);
    expect(String(spy.mock.calls[0]?.[2])).not.toContain("t0ken");
    spy.mockRestore();
  });

  it("ignores finished jobs", async () => {
    seedJob("j1", "ready", NOW - 99999);
    seedJob("j2", "failed", NOW - 99999);
    expect(await redispatchStalledQueue(env(), NOW)).toBe("idle");
    expect(calls).toEqual([]);
  });
});
