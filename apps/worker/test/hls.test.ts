import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import {
  parseRungs,
  previewSegments,
  rewriteMaster,
  rewriteMediaPlaylist,
} from "../src/lib/hls";
import { buildInitData, FakeR2, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const PROCESSOR = "proc-token";
const PASSWORD = "dash-pass";
const RUNGS = ["240p", "360p", "720p"];
const SEGS = 10;
const SEG_SEC = 2;
const PREVIEW_SEC = 10; // => 5 preview segments

let db: SqliteD1;
let env: Env;
let media: FakeR2;

function playlist(initName: string): string {
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    `#EXT-X-MAP:URI="${initName}"`,
  ];
  for (let i = 0; i < SEGS; i++) {
    lines.push("#EXTINF:2.000000,", `seg_${String(i).padStart(5, "0")}.m4s`);
  }
  lines.push("#EXT-X-ENDLIST");
  return `${lines.join("\n")}\n`;
}

const MASTER = [
  "#EXTM3U",
  "#EXT-X-VERSION:7",
  '#EXT-X-STREAM-INF:BANDWIDTH=327800,RESOLUTION=426x240,CODECS="avc1.4d4015,mp4a.40.2"',
  "240p/index.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=730400,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"',
  "360p/index.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=2120800,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"',
  "720p/index.m3u8",
  "",
].join("\n");

async function seed(
  opts: { rollout?: "off" | "testers" | "on"; published?: number; withLadder?: boolean } = {},
): Promise<void> {
  const { rollout = "on", published = 1, withLadder = true } = opts;
  const ladder = withLadder
    ? `'hls/v1', ${SEG_SEC}, ${PREVIEW_SEC / SEG_SEC}, '${JSON.stringify(RUNGS)}'`
    : "NULL, NULL, NULL, NULL";
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, is_published, created_at,
                         hls_prefix, hls_seg_sec, hls_preview_segs, hls_renditions, hls_rollout)
     VALUES ('v1', 'V1', 5000, 'MMK', 20, ${PREVIEW_SEC}, 100, 'full/v1.mp4', 'blur/v1.mp4', NULL,
             ${published}, ${NOW}, ${ladder}, '${rollout}')`,
  );
  await media.put("full/v1.mp4", new Uint8Array(10));
  await media.put("blur/v1.mp4", new Uint8Array(10));
  if (!withLadder) return;
  await media.put("hls/v1/master.m3u8", MASTER);
  for (const [i, rung] of RUNGS.entries()) {
    await media.put(`hls/v1/${rung}/index.m3u8`, playlist(`init_${i}.mp4`));
    await media.put(`hls/v1/${rung}/init_${i}.mp4`, new Uint8Array([0xaa, i]));
    for (let s = 0; s < SEGS; s++) {
      await media.put(
        `hls/v1/${rung}/seg_${String(s).padStart(5, "0")}.m4s`,
        new Uint8Array([s, i, 0x77]),
      );
    }
  }
}

beforeEach(() => {
  db = new SqliteD1();
  env = makeEnv(db, {
    SEEK_TESTER_USER_IDS: "7",
    ADMIN_DASHBOARD_PASSWORD: PASSWORD,
    PROCESSOR_TOKEN: PROCESSOR,
  });
  media = env.MEDIA as unknown as FakeR2;
});

async function login(id: number): Promise<string> {
  const res = await handle(
    new Request("https://api.test/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: buildInitData(userFields(id, NOW - 5)) }),
    }),
    env,
    NOW,
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

interface PlayHls {
  url: string;
  tokenExpiresAt: number;
  segSec: number;
  previewSec: number;
  rungs: string[];
}

async function play(token: string): Promise<{ hls: PlayHls | null; fullUrl: string }> {
  const res = await handle(
    new Request("https://api.test/api/videos/v1/play", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    }),
    env,
    NOW,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { hls: PlayHls | null; fullUrl: string };
}

async function get(url: string, at = NOW): Promise<Response> {
  const abs = url.startsWith("http") ? url : `https://api.test${url}`;
  return handle(new Request(abs), env, at);
}

function tokenOf(url: string): string {
  return new URL(`https://x${url}`).searchParams.get("t") ?? "";
}

function entitle(tgId: number): void {
  db.exec(
    `INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at, confirmed_at, started_at, expires_at)
     VALUES (${tgId}, 'v1', 'active', 'TXN-${tgId}', 5000, ${NOW - 1000}, ${NOW - 900}, ${NOW - 10}, ${NOW + 86400})`,
  );
}

describe("hls helpers", () => {
  it("derives the preview boundary on the segment grid (never zero for a real preview)", () => {
    expect(previewSegments(90, 2)).toBe(45);
    expect(previewSegments(91, 2)).toBe(45);
    expect(previewSegments(1, 2)).toBe(1);
    expect(previewSegments(0, 2)).toBe(0);
  });

  it("parses only a clean rung list", () => {
    expect(parseRungs('["240p","360p"]')).toEqual(["240p", "360p"]);
    expect(parseRungs(null)).toBeNull();
    expect(parseRungs("[]")).toBeNull();
    expect(parseRungs('["../x"]')).toBeNull();
    expect(parseRungs('["360p","360p"]')).toBeNull();
    expect(parseRungs("not json")).toBeNull();
  });

  it("puts the token on every master URI and on the init map, and truncates a locked media playlist", () => {
    expect(rewriteMaster(MASTER, "TK")).toContain("360p/index.m3u8?t=TK");
    const locked = rewriteMediaPlaylist(playlist("init_1.mp4"), "TK", 3);
    expect(locked).toContain('#EXT-X-MAP:URI="init_1.mp4?t=TK"');
    expect(locked).toContain("seg_00002.m4s?t=TK");
    expect(locked).not.toContain("seg_00003.m4s");
    expect(locked.trimEnd().endsWith("#EXT-X-ENDLIST")).toBe(true);
    const full = rewriteMediaPlaylist(playlist("init_1.mp4"), "TK", null);
    expect(full).toContain("seg_00009.m4s?t=TK");
  });
});

describe("/play hls rollout", () => {
  it("returns no hls block while the rollout is off or no ladder is registered", async () => {
    await seed({ rollout: "off" });
    expect((await play(await login(42))).hls).toBeNull();
  });

  it("returns no hls block when a ladder is missing even if the rollout is on", async () => {
    await seed({ rollout: "on", withLadder: false });
    expect((await play(await login(42))).hls).toBeNull();
  });

  it("testers rollout reaches only SEEK_TESTER_USER_IDS", async () => {
    await seed({ rollout: "testers" });
    expect((await play(await login(42))).hls).toBeNull();
    const tester = (await play(await login(7))).hls;
    expect(tester).not.toBeNull();
    expect(tester?.rungs).toEqual(RUNGS);
    expect(tester?.segSec).toBe(SEG_SEC);
  });

  it("on reaches everyone, with the effective preview on the segment grid", async () => {
    await seed({ rollout: "on" });
    const hls = (await play(await login(42))).hls;
    expect(hls?.previewSec).toBe(PREVIEW_SEC);
    expect(hls?.url).toMatch(/^\/hls\/v1\/master\.m3u8\?t=/);
  });
});

describe("/hls paywall", () => {
  async function lockedUrl(): Promise<{ url: string; token: string }> {
    await seed();
    const hls = (await play(await login(42))).hls;
    if (!hls) throw new Error("no hls block");
    return { url: hls.url, token: tokenOf(hls.url) };
  }

  it("serves a master playlist with the token on each variant", async () => {
    const { url, token } = await lockedUrl();
    const res = await get(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/vnd.apple.mpegurl");
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await res.text()).toContain(`360p/index.m3u8?t=${token}`);
  });

  it("lists only the preview segments to a locked viewer and ends the playlist", async () => {
    const { token } = await lockedUrl();
    const res = await get(`/hls/v1/360p/index.m3u8?t=${token}`);
    const text = await res.text();
    expect(text).toContain("seg_00004.m4s");
    expect(text).not.toContain("seg_00005.m4s");
    expect(text.trimEnd().endsWith("#EXT-X-ENDLIST")).toBe(true);
  });

  it("serves preview segments and the init, refuses every segment at or past the boundary", async () => {
    const { token } = await lockedUrl();
    expect((await get(`/hls/v1/360p/init_1.mp4?t=${token}`)).status).toBe(200);
    const ok = await get(`/hls/v1/360p/seg_00004.m4s?t=${token}`);
    expect(ok.status).toBe(200);
    expect([...new Uint8Array(await ok.arrayBuffer())]).toEqual([4, 1, 0x77]);
    for (const n of ["00005", "00006", "00009"]) {
      const res = await get(`/hls/v1/360p/seg_${n}.m4s?t=${token}`);
      expect(res.status).toBe(403);
    }
  });

  it("gives an entitled viewer the whole ladder", async () => {
    await seed();
    const session = await login(42); // creates the user row the entitlement references
    entitle(42);
    const hls = (await play(session)).hls;
    const token = tokenOf(hls?.url ?? "");
    const text = await (await get(`/hls/v1/720p/index.m3u8?t=${token}`)).text();
    expect(text).toContain("seg_00009.m4s");
    expect((await get(`/hls/v1/720p/seg_00009.m4s?t=${token}`)).status).toBe(200);
  });

  it("rejects a missing, forged or wrong-kind token", async () => {
    await seed();
    const session = await login(42);
    const playRes = await handle(
      new Request("https://api.test/api/videos/v1/play", {
        method: "POST",
        headers: { Authorization: `Bearer ${session}` },
      }),
      env,
      NOW,
    );
    const body = (await playRes.json()) as { fullUrl: string; hls: PlayHls };
    expect((await get("/hls/v1/master.m3u8")).status).toBe(401);
    expect((await get("/hls/v1/master.m3u8?t=forged")).status).toBe(401);
    // a progressive full token must not open HLS, and an HLS token must not open /stream
    expect((await get(`/hls/v1/master.m3u8?t=${tokenOf(body.fullUrl)}`)).status).toBe(401);
    expect((await get(`/stream/v1/full?t=${tokenOf(body.hls.url)}`)).status).toBe(401);
  });

  it("refuses an expired token and a token for another video", async () => {
    const { token } = await lockedUrl();
    expect((await get(`/hls/v1/master.m3u8?t=${token}`, NOW + 7300)).status).toBe(401);
    db.exec(
      `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                           full_key, blur_key, poster_key, is_published, created_at)
       VALUES ('v2', 'V2', 5000, 'MMK', 20, 10, 100, 'full/v2.mp4', 'blur/v2.mp4', NULL, 1, ${NOW})`,
    );
    expect((await get(`/hls/v2/master.m3u8?t=${token}`)).status).toBe(401);
  });

  it("404s an unknown rung, a malformed name and an unpublished video", async () => {
    const { token } = await lockedUrl();
    expect((await get(`/hls/v1/999p/index.m3u8?t=${token}`)).status).toBe(404);
    expect((await get(`/hls/v1/360p/seg_1.m4s?t=${token}`)).status).toBe(404);
    db.exec("UPDATE videos SET is_published = 0 WHERE id = 'v1'");
    // inside the memo TTL the row may still answer; past it the unpublish wins
    expect((await get(`/hls/v1/master.m3u8?t=${token}`, NOW + 31)).status).toBe(404);
  });
});

describe("processor registration and rollout switch", () => {
  async function adminToken(): Promise<string> {
    const res = await handle(
      new Request("https://api.test/admin/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: PASSWORD }),
      }),
      env,
      NOW,
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  }

  function post(path: string, body: unknown, bearer: string, method = "POST"): Promise<Response> {
    return handle(
      new Request(`https://api.test${path}`, {
        method,
        headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      env,
      NOW,
    );
  }

  it("stores the ladder and derives the preview boundary itself", async () => {
    await seed({ withLadder: false, rollout: "off" });
    const res = await post(
      "/admin/videos/v1/hls",
      { prefix: "hls/v1", segSec: 2, renditions: RUNGS, hlsPreviewSegs: 999 },
      PROCESSOR,
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { hlsPreviewSegs: number }).hlsPreviewSegs).toBe(5);
    const row = db.raw
      .prepare("SELECT hls_rollout, hls_preview_segs FROM videos WHERE id = 'v1'")
      .get() as { hls_rollout: string; hls_preview_segs: number } | undefined;
    expect(row?.hls_rollout).toBe("off");
    expect(row?.hls_preview_segs).toBe(5);
  });

  it("rejects a wrong prefix, segment length or rung list, and a bad bearer", async () => {
    await seed({ withLadder: false });
    const bad = [
      { prefix: "hls/other", segSec: 2, renditions: RUNGS },
      { prefix: "hls/v1", segSec: 0, renditions: RUNGS },
      { prefix: "hls/v1", segSec: 2, renditions: [] },
      { prefix: "hls/v1", segSec: 2, renditions: ["../x"] },
      { prefix: "hls/v1", segSec: 2, renditions: ["360p", "360p"] },
    ];
    for (const body of bad) {
      expect((await post("/admin/videos/v1/hls", body, PROCESSOR)).status).toBe(400);
    }
    expect(
      (await post("/admin/videos/v1/hls", { prefix: "hls/v1", segSec: 2, renditions: RUNGS }, "nope")).status,
    ).toBe(401);
  });

  it("lets an admin set the rollout, but only once a ladder exists", async () => {
    await seed({ withLadder: false });
    const token = await adminToken();
    expect((await post("/admin/videos/v1/hls-rollout", { rollout: "on" }, token, "PATCH")).status).toBe(409);
    await post("/admin/videos/v1/hls", { prefix: "hls/v1", segSec: 2, renditions: RUNGS }, PROCESSOR);
    expect((await post("/admin/videos/v1/hls-rollout", { rollout: "testers" }, token, "PATCH")).status).toBe(200);
    expect((await post("/admin/videos/v1/hls-rollout", { rollout: "bogus" }, token, "PATCH")).status).toBe(400);
    expect((await post("/admin/videos/v1/hls-rollout", { rollout: "off" }, "nope", "PATCH")).status).toBe(401);
  });

  it("lists only ready videos that still lack a ladder, to the processor only", async () => {
    await seed({ withLadder: false, rollout: "off" });
    db.exec(
      `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                           full_key, blur_key, poster_key, is_published, created_at, hls_prefix)
       VALUES ('v2', 'V2', 5000, 'MMK', 20, 10, 100, 'full/v2.mp4', 'blur/v2.mp4', NULL, 1, ${NOW}, 'hls/v2'),
              ('v3', 'V3', 5000, 'MMK', 20, 10, 0, '', '', NULL, 0, ${NOW}, NULL)`,
    );
    const ok = await handle(
      new Request("https://api.test/admin/videos/hls-missing", {
        headers: { Authorization: `Bearer ${PROCESSOR}` },
      }),
      env,
      NOW,
    );
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { videos: { id: string }[] }).videos).toEqual([{ id: "v1" }]);
    const denied = await handle(
      new Request("https://api.test/admin/videos/hls-missing", {
        headers: { Authorization: "Bearer nope" },
      }),
      env,
      NOW,
    );
    expect(denied.status).toBe(401);
  });
});
