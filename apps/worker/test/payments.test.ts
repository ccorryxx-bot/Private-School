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
  env = makeEnv(db);
  db.exec("UPDATE settings SET value = 'WavePay', updated_at = 1 WHERE key = 'wave_label'");
  db.exec("UPDATE settings SET value = '09-12345', updated_at = 1 WHERE key = 'wave_number'");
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

function setBalance(tgId: number, amountMmk: number): void {
  db.exec(`UPDATE users SET balance_mmk = ${amountMmk} WHERE tg_id = ${tgId}`);
}

describe("POST /api/pay (buy from balance)", () => {
  it("requires auth and rejects banned users", async () => {
    seedVideo("v1");
    expect((await pay(null, { videoId: "v1" })).status).toBe(401);

    const token = await login();
    setBalance(42, 50000);
    db.exec("UPDATE users SET is_banned = 1 WHERE tg_id = 42");
    const res = await pay(token, { videoId: "v1" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "banned" });
    expect(db.row("SELECT COUNT(*) AS n FROM entitlements")?.n).toBe(0);
  });

  it("404s for unpublished, missing, malformed, or absent video ids", async () => {
    seedVideo("v1");
    seedVideo("draft", { published: 0 });
    const token = await login();
    setBalance(42, 50000);

    expect((await pay(token, { videoId: "draft" })).status).toBe(404);
    expect((await pay(token, { videoId: "missing" })).status).toBe(404);
    expect((await pay(token, { videoId: "Bad Id" })).status).toBe(404);
    expect((await pay(token, {})).status).toBe(404);
    expect((await pay(token, { videoId: 42 })).status).toBe(404);
    expect(db.row("SELECT COUNT(*) AS n FROM entitlements")?.n).toBe(0);
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries")?.n).toBe(0);
  });

  it("deducts the server price, activates immediately, and writes a purchase ledger row", async () => {
    seedVideo("v1");
    const token = await login();
    setBalance(42, 20000);

    // Client-sent amount/botId fields must be ignored.
    const res = await pay(token, { videoId: "v1", amount: 1, botId: 999 });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { entitlementId: number; videoId: string; state: string; balanceMmk: number };
    expect(body).toMatchObject({ videoId: "v1", state: "active", balanceMmk: 15000 });

    const row = db.row<{ txn_id: string; amount: number; bot_id: number; status: string; confirmed_at: number; started_at: number | null; expires_at: number | null }>(
      "SELECT txn_id, amount, bot_id, status, confirmed_at, started_at, expires_at FROM entitlements WHERE id = ?1",
      body.entitlementId,
    );
    expect(row?.txn_id).toMatch(/^BAL-[0-9A-F]{24}$/);
    expect(row).toMatchObject({ amount: 5000, bot_id: 123456, status: "active", confirmed_at: NOW, started_at: null, expires_at: null });

    const ledger = db.row<{ kind: string; amount_mmk: number; balance_after_mmk: number; ref_type: string; ref_id: number }>(
      "SELECT kind, amount_mmk, balance_after_mmk, ref_type, ref_id FROM wallet_entries",
    );
    expect(ledger).toEqual({
      kind: "purchase",
      amount_mmk: -5000,
      balance_after_mmk: 15000,
      ref_type: "entitlement",
      ref_id: body.entitlementId,
    });
    expect(db.row<{ balance_mmk: number }>("SELECT balance_mmk FROM users WHERE tg_id = 42")?.balance_mmk).toBe(15000);

    // Buying from balance never pings the admins.
    expect(api.sent).toEqual([]);
  });

  it("stores the extra-bot id from the verified session record, not from the client", async () => {
    seedVideo("v1");
    const token = await login();
    setBalance(42, 50000);
    db.exec("UPDATE users SET last_bot_id = 777000111 WHERE tg_id = 42");

    const res = await pay(token, { videoId: "v1", botId: 123456 });
    expect(res.status).toBe(201);
    expect(db.row<{ bot_id: number }>("SELECT bot_id FROM entitlements")?.bot_id).toBe(777000111);
  });

  it("402s with balance and price when the balance cannot cover the video, writing nothing", async () => {
    seedVideo("v1");
    const token = await login();
    setBalance(42, 4999);

    const res = await pay(token, { videoId: "v1" });
    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({ error: "insufficient_balance", balanceMmk: 4999, priceMmk: 5000 });
    expect(db.row("SELECT COUNT(*) AS n FROM entitlements")?.n).toBe(0);
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries")?.n).toBe(0);
    expect(db.row<{ balance_mmk: number }>("SELECT balance_mmk FROM users WHERE tg_id = 42")?.balance_mmk).toBe(4999);
  });

  it("allows an exact-balance buy down to zero", async () => {
    seedVideo("v1");
    const token = await login();
    setBalance(42, 5000);

    const res = await pay(token, { videoId: "v1" });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { balanceMmk: number }).balanceMmk).toBe(0);
  });

  it("409s while a legacy pending or active row is open, without debiting; legacy pending still decides", async () => {
    seedVideo("v1");
    seedVideo("v2");
    const token = await login();
    setBalance(42, 50000);
    seedEntitlement(42, "v1", "pending", { txn: "LEGACY-1" });

    const pending = await pay(token, { videoId: "v1" }, NOW + 600);
    expect(pending.status).toBe(409);
    expect(await pending.json()).toEqual({ error: "already_open", state: "pending" });

    // The legacy confirm path (cf:/rj: buttons) still activates the row.
    await decideEntitlement(env.DB, 1, "active", ADMIN_A, NOW + 700);
    const active = await pay(token, { videoId: "v1" }, NOW + 1200);
    expect(active.status).toBe(409);
    expect(await active.json()).toEqual({ error: "already_open", state: "active" });

    // A different video buys instantly — no per-minute rate limit on buys.
    expect((await pay(token, { videoId: "v2" }, NOW + 1200)).status).toBe(201);
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries")?.n).toBe(1);
    expect(db.row<{ balance_mmk: number }>("SELECT balance_mmk FROM users WHERE tg_id = 42")?.balance_mmk).toBe(45000);
  });

  it("allows buying again after rejection", async () => {
    seedVideo("v1");
    const token = await login();
    setBalance(42, 50000);
    seedEntitlement(42, "v1", "rejected", { txn: "LEGACY-2" });

    const res = await pay(token, { videoId: "v1" }, NOW + 600);
    expect(res.status).toBe(201);
    expect((await stateOf(token, "v1", NOW + 600)).state).toBe("active");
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

    it("tracks locked -> active (buy) -> expired with lazy expiry", async () => {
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

    setBalance(42, 5000);
    expect((await pay(token, { videoId: "v1" })).status).toBe(201);
    const bought = await stateOf(token, "v1");
    expect(bought.state).toBe("active");
    expect(bought.confirmedAt).toBe(NOW);
    expect(bought.startedAt).toBeNull();
    expect(bought.expiresAt).toBeNull();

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

  it("reports rejected, then a new purchase wins over the rejected row", async () => {
    seedVideo("v1");
    const token = await login();
    seedEntitlement(42, "v1", "rejected");
    expect((await stateOf(token, "v1")).state).toBe("rejected");

    setBalance(42, 5000);
    expect((await pay(token, { videoId: "v1" })).status).toBe(201);
    expect((await stateOf(token, "v1")).state).toBe("active");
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
      balanceMmk: number;
      paymentInfo: { btcAddress: string; usdtAddress: string; usdtRateMmk: number; waveLabel: string; waveNumber: string; instructions: string };
      videos: Array<Record<string, unknown>>;
    };
    expect(body.balanceMmk).toBe(0);
    expect(body.paymentInfo).toEqual({
      btcAddress: "bc1pkt0yasd7y5pyu895uhdhh7sw80r8mjpsc7e89yu4jxh5q5j83lrqhpfxj2",
      usdtAddress: "0x57c3ec7df0439739463bbabc2f1f817f1cb93f50",
      usdtRateMmk: 4500,
      waveLabel: "WavePay",
      waveNumber: "09-12345",
      instructions: "",
    });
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

describe("GET /clip/:id (thumbnail preview clip, 0018)", () => {
  const CLIP = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 1, 2, 3, 4, 5, 6, 7, 8]);

  async function clip(id: string, range?: string): Promise<Response> {
    return handle(
      new Request(`https://api.test/clip/${id}`, range ? { headers: { Range: range } } : undefined),
      env,
      NOW,
      makeDeps(api),
    );
  }

  function seedClip(id: string, published = 1): void {
    seedVideo(id, { published });
    db.exec(`UPDATE videos SET clip_start_sec = 30, clip_len_sec = 4, clip_key = 'clip/${id}.mp4' WHERE id = '${id}'`);
  }

  it("serves the whole file with 200 and Accept-Ranges when no Range is sent", async () => {
    seedClip("v1");
    await media.put("clip/v1.mp4", CLIP);
    const res = await clip("v1");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("video/mp4");
    expect(res.headers.get("Accept-Ranges")).toBe("bytes");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(CLIP);
  });

  it("answers Range with 206 + Content-Range (iPhone WebViews need it), and 416 past the end", async () => {
    seedClip("v1");
    await media.put("clip/v1.mp4", CLIP);

    const first = await clip("v1", "bytes=0-1");
    expect(first.status).toBe(206);
    expect(first.headers.get("Content-Range")).toBe(`bytes 0-1/${CLIP.length}`);
    expect(first.headers.get("Content-Length")).toBe("2");
    expect(new Uint8Array(await first.arrayBuffer())).toEqual(CLIP.slice(0, 2));

    const rest = await clip("v1", "bytes=8-");
    expect(rest.status).toBe(206);
    expect(new Uint8Array(await rest.arrayBuffer())).toEqual(CLIP.slice(8));

    const past = await clip("v1", `bytes=${CLIP.length + 5}-`);
    expect(past.status).toBe(416);
    expect(past.headers.get("Content-Range")).toBe(`bytes */${CLIP.length}`);
  });

  it("404s for drafts, videos with no clip, a missing object and malformed ids", async () => {
    seedClip("draft", 0);
    await media.put("clip/draft.mp4", CLIP);
    seedVideo("plain");
    seedClip("gone"); // object never uploaded
    expect((await clip("draft")).status).toBe(404);
    expect((await clip("plain")).status).toBe(404);
    expect((await clip("gone")).status).toBe(404);
    expect((await clip("Bad%20Id")).status).toBe(404);
  });

  it("lists clipUrl in the catalog only for videos that have a clip", async () => {
    seedClip("with");
    seedVideo("without");
    const token = await login();
    const res = await handle(
      new Request("https://api.test/api/videos", { headers: { Authorization: `Bearer ${token}` } }),
      env,
      NOW,
      makeDeps(api),
    );
    const body = (await res.json()) as { videos: { id: string; clipUrl: string | null }[] };
    expect(body.videos.find((v) => v.id === "with")?.clipUrl).toBe("/clip/with");
    expect(body.videos.find((v) => v.id === "without")?.clipUrl).toBeNull();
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

  it("also allows the origin of MINI_APP_URL (custom domain) without touching ALLOWED_ORIGIN", async () => {
    env.ALLOWED_ORIGIN = "https://admin.example.test";
    env.MINI_APP_URL = "https://app.custom.test/";
    const cases: Array<[string, string | null]> = [
      ["https://app.custom.test", "https://app.custom.test"],
      ["https://admin.example.test", "https://admin.example.test"],
      ["https://other.custom.test", null],
    ];
    for (const [origin, expected] of cases) {
      const res = await handle(
        new Request("https://api.test/api/videos", { method: "OPTIONS", headers: { Origin: origin } }),
        env,
        NOW,
        makeDeps(api),
      );
      expect(res.headers.get("Access-Control-Allow-Origin"), origin).toBe(expected);
    }
  });
});
