import { beforeEach, describe, expect, it, vi } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import {
  allowTrackingBurst,
  cleanDetail,
  parseClientEvent,
  purgeClientEvents,
  PURGE_BATCH,
  RETENTION_SEC,
} from "../src/lib/client-events";
import { makeEnv, SqliteD1 } from "./helpers";

const NOW = 1_800_000_000;
let db: SqliteD1;
let env: Env;
let ipCounter = 0;

beforeEach(() => {
  db = new SqliteD1();
  env = makeEnv(db);
  ipCounter += 1;
});

const good = { ev: "boot", sid: "abcd1234efgh", host: "private.cdnhelp.bid", online: true, net: "4g" };

function post(body: unknown, headers: Record<string, string> = {}, raw?: string): Promise<Response> {
  return handle(
    new Request("https://api.test/track", {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8", "CF-Connecting-IP": `10.0.0.${ipCounter}`, ...headers },
      body: raw ?? JSON.stringify(body),
    }),
    env,
    NOW,
  );
}

function rows(): Array<Record<string, unknown>> {
  return db.raw.prepare("SELECT * FROM client_events ORDER BY id").all() as Array<Record<string, unknown>>;
}

describe("POST /track (D51)", () => {
  it("stores a valid batch with server time, no auth needed", async () => {
    const res = await post({
      events: [good, { ev: "ready", sid: "abcd1234efgh", ms: 2300, tg: 5887478855, host: "private.cdnhelp.bid" }],
    });
    expect(res.status).toBe(204);
    const r = rows();
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ at: NOW, ev: "boot", sid: "abcd1234efgh", host: "private.cdnhelp.bid", online: 1, net: "4g", late: 0 });
    expect(r[1]).toMatchObject({ ev: "ready", ms: 2300, tg_id: 5887478855 });
  });

  it("uses the client's age for queued events, marks them late, clamps absurd ages", async () => {
    await post({ events: [{ ...good, ago: 3600 }, { ...good, sid: "zzzz9999yyyy", ago: 99_999_999 }] });
    const r = rows();
    expect(r[0]).toMatchObject({ at: NOW - 3600, late: 1 });
    // an out-of-range age is not trusted: treated as 0 (stored "now"), not as a huge backdate
    expect(r[1]).toMatchObject({ at: NOW, late: 0 });
  });

  it("drops malformed events but keeps the valid ones", async () => {
    const res = await post({
      events: [
        { ev: "hack", sid: "abcd1234efgh" },
        { ev: "boot", sid: "BAD SID!" },
        { ev: "boot", sid: "abcd1234efgh", host: "evil host/../x", net: "5g", ms: -4, tg: "7" },
        "string",
        null,
      ],
    });
    expect(res.status).toBe(204);
    const r = rows();
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ host: null, net: null, ms: null, tg_id: null });
  });

  it("rejects bad bodies: not JSON, wrong shape, empty, over 10 events, oversize", async () => {
    expect((await post(null, {}, "not json")).status).toBe(400);
    expect((await post({ nope: 1 })).status).toBe(400);
    expect((await post({ events: [] })).status).toBe(400);
    expect((await post({ events: Array.from({ length: 11 }, () => good) })).status).toBe(400);
    expect((await post({ events: [{ ...good, detail: "x".repeat(5000) }] })).status).toBe(413);
    expect(rows()).toHaveLength(0);
  });

  it("strips query strings (stream tokens) and caps detail length", async () => {
    await post({
      events: [{ ev: "api_fail", sid: "abcd1234efgh", detail: "GET /hls/v1/master.m3u8?t=SECRET.TOKEN failed" }],
    });
    await post({ events: [{ ev: "js_error", sid: "abcd1234efgh", detail: "a".repeat(290) + "\n\u0007" + "b".repeat(80) }] });
    const r = rows();
    expect(r[0]?.detail).toBe("GET /hls/v1/master.m3u8 failed");
    expect(String(r[0]?.detail)).not.toContain("SECRET");
    expect(String(r[1]?.detail).length).toBeLessThanOrEqual(300);
    expect(String(r[1]?.detail)).not.toMatch(/[\u0000-\u001f]/);
  });

  it("rate limits one IP per isolate", async () => {
    const batch = { events: Array.from({ length: 10 }, () => good) };
    let last = 204;
    for (let i = 0; i < 8; i++) last = (await post(batch)).status;
    expect(last).toBe(429);
  });

  it("answers 204 and does not throw when storage fails", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = {
      prepare: () => ({ bind: () => ({}) }),
      batch: async () => {
        throw new Error("d1 down");
      },
    };
    env = makeEnv(db, { DB: broken as unknown as D1Database });
    expect((await post({ events: [good] })).status).toBe(204);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it("allows the mini app origin through CORS and the preflight", async () => {
    const pre = await handle(
      new Request("https://api.test/track", { method: "OPTIONS", headers: { Origin: "https://app.example.test" } }),
      env,
      NOW,
    );
    expect(pre.status).toBe(204);
    const res = await post({ events: [good] }, { Origin: "https://app.example.test" });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://app.example.test");
  });

  it("does not accept other methods", async () => {
    const res = await handle(new Request("https://api.test/track"), env, NOW);
    expect(res.status).toBe(404);
  });
});

describe("client event helpers", () => {
  it("parseClientEvent keeps only whitelisted names", () => {
    expect(parseClientEvent({ ev: "boot", sid: "abcd1234efgh" }, NOW)?.ev).toBe("boot");
    expect(parseClientEvent({ ev: "drop table", sid: "abcd1234efgh" }, NOW)).toBeNull();
    expect(parseClientEvent([], NOW)).toBeNull();
  });

  it("cleanDetail returns null for empty or non-string input", () => {
    expect(cleanDetail("")).toBeNull();
    expect(cleanDetail("?only=query")).toBeNull();
    expect(cleanDetail(42)).toBeNull();
  });

  it("allowTrackingBurst resets after the window", () => {
    expect(allowTrackingBurst("k1", 60, 1000)).toBe(true);
    expect(allowTrackingBurst("k1", 1, 1001)).toBe(false);
    expect(allowTrackingBurst("k1", 1, 1061)).toBe(true);
  });
});

describe("purgeClientEvents", () => {
  function insert(at: number, n = 1): void {
    const stmt = db.raw.prepare("INSERT INTO client_events (at, ev, sid) VALUES (?, 'boot', 'abcd1234efgh')");
    for (let i = 0; i < n; i++) stmt.run(at);
  }

  it("deletes only rows past retention", async () => {
    insert(NOW - RETENTION_SEC - 10, 3);
    insert(NOW - RETENTION_SEC + 10, 2);
    expect(await purgeClientEvents(env, NOW)).toBe(3);
    expect(rows()).toHaveLength(2);
  });

  it("removes at most one batch per run", async () => {
    db.exec("BEGIN");
    insert(NOW - RETENTION_SEC - 10, PURGE_BATCH + 5);
    db.exec("COMMIT");
    expect(await purgeClientEvents(env, NOW)).toBe(PURGE_BATCH);
    expect(await purgeClientEvents(env, NOW)).toBe(5);
    expect(await purgeClientEvents(env, NOW)).toBe(0);
  });
});
