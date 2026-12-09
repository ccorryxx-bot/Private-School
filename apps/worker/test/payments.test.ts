import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { decideEntitlement, WINDOW_SEC } from "../src/lib/entitlements";
import { ADMIN_A, ADMIN_B, buildInitData, FakeR2, FakeTgApi, makeDeps, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const POSTER = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x11, 0x22]);

let db: SqliteD1;
let env: Env;
let media: FakeR2;
let api: FakeTgApi;

beforeEach(() => {
  db = new SqliteD1();
  env = makeEnv(db, { PAYMENT_INFO: "KBZPay 09-12345" });
  media = env.MEDIA as unknown as FakeR2;
  api = new FakeTgApi();
});

function seedVideo(id: string, opts: { published?: number; poster?: boolean; createdAt?: number; price?: number } = {}): void {
  const { published = 1, poster = false, createdAt = NOW, price = 5000 } = opts;
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, is_published, created_at)
     VALUES ('${id}', 'Video ${id}', ${price}, 'MMK', 100, 10, 100,
             'full/${id}.mp4', 'blur/${id}.mp4', ${poster ? `'poster/${id}.jpg'` : "NULL"}, ${published}, ${createdAt})`,
  );
}

function seedEntitlement(
  tgId: number,
  videoId: string,
  status: string,
  opts: { txn?: string; startedAt?: number | null; expiresAt?: number | null; createdAt?: number } = {},
): number {
  const txn = opts.txn ?? `TXN-${tgId}-${videoId}-${status}`;
  db.exec(
    `INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at, confirmed_at, started_at, expires_at)
     VALUES (${tgId}, '${videoId}', '${status}', '${txn}', 5000, ${opts.createdAt ?? NOW - 1000}, ${NOW - 900},
             ${opts.startedAt === null || opts.startedAt === undefined ? "NULL" : opts.startedAt},
             ${opts.expiresAt === null || opts.expiresAt === undefined ? "NULL" : opts.expiresAt})`,
  );
  return (db.row<{ id: number }>("SELECT id FROM entitlements WHERE txn_id = ?1", txn)?.id ?? 0);
}

async function login(id = 42, at = NOW): Promise<string> {
  const initData = buildInitData(userFields(id, at - 5));
  const res = await handle(
    new Request("https://api.test/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData }),
    }),
    env,
    at,
    makeDeps(api),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function pay(token: string | null, body: unknown, at = NOW): Promise<Response> {
  return handle(
    new Request("https://api.test/api/pay", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    }),
    env,
    at,
    makeDeps(api),
  );
}

async function getState(token: string | null, id: string, at = NOW): Promise<Response> {
  return handle(
    new Request(`https://api.test/api/videos/${id}/state`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }),
    env,
    at,
    makeDeps(api),
  );
}

interface StateBody {
  videoId: string;
  state: string;
  entitlementId: number | null;
  startedAt: number | null;
  expiresAt: number | null;
  confirmedAt: number | null;
}

async function stateOf(token: string, id: string, at = NOW): Promise<StateBody> {
  const res = await getState(token, id, at);
  expect(res.status).toBe(200);
  return (await res.json()) as StateBody;
}

describe("POST /api/pay", () => {
  it("requires auth and rejects banned users", async () => {
    seedVideo("v1");
    expect((await pay(null, { videoId: "v1", txnId: "ABC123" })).status).toBe(401);

    const token = await login();
    db.exec("UPDATE users SET is_banned = 1 WHERE tg_id = 42");
    const res = await pay(token, { videoId: "v1", txnId: "ABC123" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "banned" });
  });

  it("rejects bad txn ids and unpublished or missing videos", async () => {
    seedVideo("v1");
    seedVideo("draft", { published: 0 });
    const token = await login();

    for (const txnId of ["", "ab", "has space", "bad!chars#", 12345, null]) {
      const res = await pay(token, { videoId: "v1", txnId });
      expect(res.status, String(txnId)).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_txn_id" });
    }
    expect((await pay(token, { videoId: "draft", txnId: "ABC123" })).status).toBe(404);
    expect((await pay(token, { videoId: "missing", txnId: "ABC123" })).status).toBe(404);
    expect((await pay(token, { videoId: "Bad Id", txnId: "ABC123" })).status).toBe(404);
    expect(db.row("SELECT COUNT(*) AS n FROM entitlements")?.n).toBe(0);
  });

  it("creates a pending entitlement with server amount, normalized txn, caller bot_id, and notifies both admins", async () => {
    seedVideo("v1");
    const token = await login();

    // Client-sent amount/botId fields must be ignored.
    const res = await pay(token, { videoId: "v1", txnId: "  abc123 ", amount: 1, botId: 999 });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { entitlementId: number; videoId: string; state: string };
    expect(body).toMatchObject({ videoId: "v1", state: "pending" });

    const row = db.row<{ txn_id: string; amount: number; bot_id: number; status: string }>(
      "SELECT txn_id, amount, bot_id, status FROM entitlements WHERE id = ?1",
      body.entitlementId,
    );
    expect(row).toEqual({ txn_id: "ABC123", amount: 5000, bot_id: 123456, status: "pending" });

    expect(api.sent.map((s) => s.chatId)).toEqual([ADMIN_A, ADMIN_B]);
    for (const msg of api.sent) {
      expect(msg.text).toContain(`#${body.entitlementId}`);
      expect(msg.text).toContain("Video v1");
      expect(msg.text).toContain("Amount: 5000 MMK");
      expect(msg.text).toContain("Txn: ABC123");
      expect(msg.opts?.buttons?.[0]?.map((b) => b.callback_data)).toEqual([`cf:${body.entitlementId}`, `rj:${body.entitlementId}`]);
    }
  });

  it("stores the extra-bot id from the verified session record, not from the client", async () => {
    seedVideo("v1");
    const token = await login();
    db.exec("UPDATE users SET last_bot_id = 777000111 WHERE tg_id = 42");

    const res = await pay(token, { videoId: "v1", txnId: "XYZ999", botId: 123456 });
    expect(res.status).toBe(201);
    expect(db.row<{ bot_id: number }>("SELECT bot_id FROM entitlements")?.bot_id).toBe(777000111);
  });

  it("still succeeds when admin notification fails", async () => {
    seedVideo("v1");
    api.blockedUsers.add(ADMIN_A);
    api.blockedUsers.add(ADMIN_B);
    const token = await login();

    const res = await pay(token, { videoId: "v1", txnId: "ABC123" });
    expect(res.status).toBe(201);
    expect(db.row<{ status: string }>("SELECT status FROM entitlements")?.status).toBe("pending");
  });

  it("rejects a replayed txn id globally, even for another user and video", async () => {
    seedVideo("v1");
    seedVideo("v2");
    const tokenA = await login(42);
    expect((await pay(tokenA, { videoId: "v1", txnId: "dup-1" })).status).toBe(201);

    const res = await pay(tokenA, { videoId: "v2", txnId: " DUP-1 " });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "duplicate_txn" });

    const tokenB = await login(43);
    const other = await pay(tokenB, { videoId: "v2", txnId: "DUP-1" });
    expect(other.status).toBe(409);
    expect(await other.json()).toEqual({ error: "duplicate_txn" });
    expect(db.row("SELECT COUNT(*) AS n FROM entitlements")?.n).toBe(1);
  });

  it("rejects a second pay while pending or active for the same video", async () => {
    seedVideo("v1");
    seedVideo("v2");
    const token = await login();
    expect((await pay(token, { videoId: "v1", txnId: "ABC123" })).status).toBe(201);

    const pending = await pay(token, { videoId: "v1", txnId: "ABC456" }, NOW + 600);
    expect(pending.status).toBe(409);
    expect(await pending.json()).toEqual({ error: "already_open", state: "pending" });

    await decideEntitlement(env.DB, 1, "active", ADMIN_A, NOW + 700);
    const active = await pay(token, { videoId: "v1", txnId: "ABC789" }, NOW + 1200);
    expect(active.status).toBe(409);
    expect(await active.json()).toEqual({ error: "already_open", state: "active" });
    expect(db.row("SELECT COUNT(*) AS n FROM entitlements")?.n).toBe(1);
  });

  it("rate-limits a second successful pay within 60 seconds for a different video", async () => {
    seedVideo("v1");
    seedVideo("v2");
    const token = await login();
    expect((await pay(token, { videoId: "v1", txnId: "ABC123" })).status).toBe(201);

    const limited = await pay(token, { videoId: "v2", txnId: "ABC456" }, NOW + 30);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });

    // After the minute passes the same pay succeeds.
    expect((await pay(token, { videoId: "v2", txnId: "ABC456" }, NOW + 61)).status).toBe(201);
  });

  it("allows paying again after rejection", async () => {
    seedVideo("v1");
    const token = await login();
    expect((await pay(token, { videoId: "v1", txnId: "ABC123" })).status).toBe(201);
    await decideEntitlement(env.DB, 1, "rejected", ADMIN_A, NOW + 10);

    const res = await pay(token, { videoId: "v1", txnId: "ABC456" }, NOW + 600);
    expect(res.status).toBe(201);
    expect((await stateOf(token, "v1", NOW + 600)).state).toBe("pending");
  });

  it("rejects replaying a txn id after its entitlement was confirmed", async () => {
    seedVideo("v1");
    seedVideo("v2");
    const token = await login();
    expect((await pay(token, { videoId: "v1", txnId: "REPLAY-1" })).status).toBe(201);
    await decideEntitlement(env.DB, 1, "active", ADMIN_A, NOW + 10);
    expect((await stateOf(token, "v1", NOW + 20)).state).toBe("active");

    // Same user, same video, normalized variant of the confirmed txn.
    const same = await pay(token, { videoId: "v1", txnId: " replay-1 " }, NOW + 600);
    expect(same.status).toBe(409);
    expect(await same.json()).toEqual({ error: "duplicate_txn" });

    // Different user, different video, much later: the confirmed txn stays burned.
    const tokenB = await login(43, NOW + 3600);
    const other = await pay(tokenB, { videoId: "v2", txnId: "REPLAY-1" }, NOW + 3601);
    expect(other.status).toBe(409);
    expect(await other.json()).toEqual({ error: "duplicate_txn" });
    expect(db.row("SELECT COUNT(*) AS n FROM entitlements")?.n).toBe(1);
  });

  it("keeps a rejected txn id burned (replay after reject is still a duplicate)", async () => {
    seedVideo("v1");
    const token = await login();
    expect((await pay(token, { videoId: "v1", txnId: "BURNED-1" })).status).toBe(201);
    await decideEntitlement(env.DB, 1, "rejected", ADMIN_A, NOW + 10);

    // Documented current semantics: UNIQUE txn_id has no expiry, so even a
    // rejected txn cannot be resubmitted. The runbook tells admins to say so.
    const res = await pay(token, { videoId: "v1", txnId: " burned-1 " }, NOW + 600);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "duplicate_txn" });
    expect(db.row("SELECT COUNT(*) AS n FROM entitlements")?.n).toBe(1);
    expect((await stateOf(token, "v1", NOW + 600)).state).toBe("rejected");
  });
});

describe("GET /api/videos/:id/state", () => {
  it("requires auth and hides unpublished or malformed ids", async () => {
    seedVideo("v1");
    seedVideo("draft", { published: 0 });
    expect((await getState(null, "v1")).status).toBe(401);

    const token = await login();
    const res = await getState(token, "draft");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    expect((await getState(token, "missing")).status).toBe(404);
    expect((await getState(token, "Bad%20Id")).status).toBe(404);
  });

  it("tracks locked -> pending -> active -> expired with lazy expiry", async () => {
    seedVideo("v1");
    const token = await login();

    expect(await stateOf(token, "v1")).toEqual({
      videoId: "v1",
      state: "locked",
      entitlementId: null,
      startedAt: null,
      expiresAt: null,
      confirmedAt: null,
    });

    expect((await pay(token, { videoId: "v1", txnId: "ABC123" })).status).toBe(201);
    expect((await stateOf(token, "v1")).state).toBe("pending");

    await decideEntitlement(env.DB, 1, "active", ADMIN_A, NOW + 10);
    const active = await stateOf(token, "v1", NOW + 20);
    expect(active.state).toBe("active");
    expect(active.confirmedAt).toBe(NOW + 10);

    // Simulate the window having started at first play, then time passing it.
    const started = NOW + 30;
    db.exec(`UPDATE entitlements SET started_at = ${started}, expires_at = ${started + WINDOW_SEC} WHERE id = 1`);
    const expiredAt = started + WINDOW_SEC;
    expect((await stateOf(await login(42, expiredAt - 1), "v1", expiredAt - 1)).state).toBe("active");
    const expired = await stateOf(await login(42, expiredAt), "v1", expiredAt);
    expect(expired.state).toBe("expired");
    expect(expired.expiresAt).toBe(expiredAt);
    expect(db.row<{ status: string }>("SELECT status FROM entitlements WHERE id = 1")?.status).toBe("expired");
  });

  it("reports rejected, then a newer pending wins over the rejected row", async () => {
    seedVideo("v1");
    const token = await login();
    seedEntitlement(42, "v1", "rejected");
    expect((await stateOf(token, "v1")).state).toBe("rejected");

    expect((await pay(token, { videoId: "v1", txnId: "NEW123" })).status).toBe(201);
    expect((await stateOf(token, "v1")).state).toBe("pending");
  });

  it("does not leak another user's state", async () => {
    seedVideo("v1");
    const tokenA = await login(42);
    seedEntitlement(42, "v1", "pending");
    const tokenB = await login(43);
    expect((await stateOf(tokenB, "v1")).state).toBe("locked");
    expect((await stateOf(tokenA, "v1")).state).toBe("pending");
  });
});

describe("GET /api/videos catalog", () => {
  async function catalog(token: string | null, at = NOW): Promise<Response> {
    return handle(
      new Request("https://api.test/api/videos", {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      }),
      env,
      at,
      makeDeps(api),
    );
  }

  it("requires auth", async () => {
    seedVideo("v1");
    expect((await catalog(null)).status).toBe(401);
  });

  it("lists published videos newest first with per-user state, poster url, position, and paymentInfo", async () => {
    seedVideo("v1", { poster: true, createdAt: NOW - 200 });
    seedVideo("v2", { createdAt: NOW - 100 });
    seedVideo("v3", { poster: true, createdAt: NOW - 50 });
    seedVideo("draft", { published: 0, createdAt: NOW });
    const token = await login();

    seedEntitlement(42, "v1", "pending");
    seedEntitlement(42, "v2", "rejected");
    await login(43);
    seedEntitlement(43, "v3", "active", { startedAt: NOW - 10, expiresAt: NOW + 1000 });
    db.exec(`INSERT INTO progress (tg_id, video_id, position_sec, updated_at) VALUES (42, 'v1', 12.5, ${NOW})`);

    const res = await catalog(token);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      paymentInfo: string;
      videos: Array<Record<string, unknown>>;
    };
    expect(body.paymentInfo).toBe("KBZPay 09-12345");
    expect(body.videos.map((v) => v.id)).toEqual(["v3", "v2", "v1"]);

    const byId = Object.fromEntries(body.videos.map((v) => [v.id as string, v]));
    expect(byId.v3).toMatchObject({ state: "locked", posterUrl: "/poster/v3", durationSec: 100, previewSec: 10, price: 5000, currency: "MMK", positionSec: 0 });
    expect(byId.v2).toMatchObject({ state: "rejected", posterUrl: null });
    expect(byId.v1).toMatchObject({ state: "pending", posterUrl: "/poster/v1", positionSec: 12.5 });
    for (const v of body.videos) {
      expect(Object.keys(v)).not.toContain("full_key");
      expect(Object.keys(v)).not.toContain("blur_key");
      expect(Object.keys(v)).not.toContain("preview_bytes");
      expect(Object.keys(v)).not.toContain("txn_id");
    }
  });

  it("lazily expires an overdue active entitlement in the catalog", async () => {
    seedVideo("v1");
    const token = await login();
    const expiresAt = NOW + 100;
    seedEntitlement(42, "v1", "active", { startedAt: NOW - WINDOW_SEC + 100, expiresAt });

    const res = await catalog(token, expiresAt);
    const body = (await res.json()) as { videos: Array<{ state: string; expiresAt: number }> };
    expect(body.videos[0]?.state).toBe("expired");
    expect(db.row<{ status: string }>("SELECT status FROM entitlements")?.status).toBe("expired");
  });
});

describe("POST /api/progress", () => {
  async function progress(token: string | null, body: unknown): Promise<Response> {
    return handle(
      new Request("https://api.test/api/progress", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      }),
      env,
      NOW,
      makeDeps(api),
    );
  }

  it("requires auth, validates input, hides unpublished videos, and round-trips through /play", async () => {
    seedVideo("v1");
    seedVideo("draft", { published: 0 });
    const token = await login();

    expect((await progress(null, { videoId: "v1", positionSec: 5 })).status).toBe(401);
    for (const positionSec of [-1, "5", null]) {
      const res = await progress(token, { videoId: "v1", positionSec });
      expect(res.status, String(positionSec)).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_position" });
    }
    expect((await progress(token, { videoId: "draft", positionSec: 5 })).status).toBe(404);

    expect((await progress(token, { videoId: "v1", positionSec: 42.5 })).status).toBe(200);

    const play = await handle(
      new Request("https://api.test/api/videos/v1/play", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }),
      env,
      NOW,
      makeDeps(api),
    );
    expect(play.status).toBe(200);
    expect(((await play.json()) as { resumePositionSec: number }).resumePositionSec).toBe(42.5);
  });

  it("clamps positions past the duration instead of failing", async () => {
    seedVideo("v1");
    const token = await login();
    expect((await progress(token, { videoId: "v1", positionSec: 999999 })).status).toBe(200);
    expect(db.row<{ position_sec: number }>("SELECT position_sec FROM progress")?.position_sec).toBe(100);
  });

  it("blocks banned users on catalog, state, and progress (play/pay covered elsewhere)", async () => {
    seedVideo("v1");
    const token = await login();
    expect((await progress(token, { videoId: "v1", positionSec: 5 })).status).toBe(200);

    db.exec("UPDATE users SET is_banned = 1 WHERE tg_id = 42");
    const catalogRes = await handle(
      new Request("https://api.test/api/videos", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env,
      NOW,
      makeDeps(api),
    );
    expect(catalogRes.status).toBe(403);
    expect(await catalogRes.json()).toEqual({ error: "banned" });

    const stateRes = await getState(token, "v1");
    expect(stateRes.status).toBe(403);
    expect(await stateRes.json()).toEqual({ error: "banned" });

    const progressRes = await progress(token, { videoId: "v1", positionSec: 9 });
    expect(progressRes.status).toBe(403);
    expect(await progressRes.json()).toEqual({ error: "banned" });
    // The banned progress write must not have landed.
    expect(db.row<{ position_sec: number }>("SELECT position_sec FROM progress")?.position_sec).toBe(5);
  });
});

describe("GET /poster/:id", () => {
  async function poster(id: string): Promise<Response> {
    return handle(new Request(`https://api.test/poster/${id}`), env, NOW, makeDeps(api));
  }

  it("serves the poster bytes with a public cache header, no auth needed", async () => {
    seedVideo("v1", { poster: true });
    await media.put("poster/v1.jpg", POSTER);

    const res = await poster("v1");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(POSTER);
  });

  it("404s for unpublished, posterless, missing-object, and malformed ids", async () => {
    seedVideo("v1", { poster: true });
    seedVideo("v2");
    seedVideo("draft", { published: 0, poster: true });
    await media.put("poster/draft.jpg", POSTER);

    expect((await poster("v2")).status).toBe(404);
    expect((await poster("draft")).status).toBe(404);
    expect((await poster("v1")).status).toBe(404); // object missing in R2
    expect((await poster("missing")).status).toBe(404);
    expect((await poster("Bad%20Id")).status).toBe(404);
  });
});

describe("CORS allowlist", () => {
  it("allows comma-separated origins and rejects unknown ones", async () => {
    env.ALLOWED_ORIGIN = "https://admin.example.test, https://app.example.dev";
    const cases: Array<[string, string | null]> = [
      ["https://admin.example.test", "https://admin.example.test"],
      ["https://app.example.dev", "https://app.example.dev"],
      ["https://evil.example.test", null],
    ];
    for (const [origin, expected] of cases) {
      const res = await handle(
        new Request("https://api.test/api/videos", {
          method: "OPTIONS",
          headers: { Origin: origin },
        }),
        env,
        NOW,
        makeDeps(api),
      );
      expect(res.status).toBe(204);
      expect(res.headers.get("Access-Control-Allow-Origin"), origin).toBe(expected);
    }
  });
});
