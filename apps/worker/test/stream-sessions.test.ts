import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { verifyStreamToken } from "../src/lib/stream-token";
import { streamSecret } from "../src/lib/secrets";
import { SESSION_STALE_SEC } from "../src/lib/stream-sessions";
import { buildInitData, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const SID_A = "session-a-0001";
const SID_B = "session-b-0002";

let db: SqliteD1;
let env: Env;

beforeEach(() => {
  db = new SqliteD1();
  env = makeEnv(db);
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, is_published, created_at)
     VALUES ('v1', 'Video v1', 5000, 'MMK', 100, 10, 100, 'full/v1.mp4', 'blur/v1.mp4', NULL, 1, ${NOW}),
            ('v2', 'Video v2', 5000, 'MMK', 100, 10, 100, 'full/v2.mp4', 'blur/v2.mp4', NULL, 1, ${NOW})`,
  );
});

async function login(id = 42): Promise<string> {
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

async function play(
  token: string,
  id = "v1",
  at = NOW,
  body?: unknown,
): Promise<Response> {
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

async function sessionCall(
  token: string,
  action: "heartbeat" | "release",
  body: unknown,
  at = NOW,
): Promise<Response> {
  return handle(
    new Request(`https://api.test/api/stream-session/${action}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
    at,
  );
}

function sessionRow(id: string) {
  return db.row<{ tg_id: number; video_id: string; last_seen_at: number }>(
    "SELECT tg_id, video_id, last_seen_at FROM stream_sessions WHERE session_id = ?",
    id,
  );
}

describe("POST /play concurrent session claim (Phase 6)", () => {
  it("stamps the session id into both tokens and refreshes by re-claim", async () => {
    const token = await login();
    const secret = await streamSecret(env);

    const first = await play(token, "v1", NOW, { sessionId: SID_A });
    expect(first.status).toBe(200);
    const body = (await first.json()) as { fullUrl: string; blurUrl: string };
    const fullTok = new URL(body.fullUrl, "https://api.test").searchParams.get("t") ?? "";
    const blurTok = new URL(body.blurUrl, "https://api.test").searchParams.get("t") ?? "";
    expect((await verifyStreamToken(fullTok, secret, NOW, { sessionId: SID_A }))?.s).toBe(SID_A);
    expect((await verifyStreamToken(blurTok, secret, NOW, { sessionId: SID_B }))).toBeNull();

    // Same session refreshing (the 150s token-refresh /play) succeeds.
    const refresh = await play(token, "v1", NOW + 150, { sessionId: SID_A });
    expect(refresh.status).toBe(200);
    expect(sessionRow(SID_A)?.tg_id).toBe(42);
  });

  it("denies a second live session for the same user and video, without minting tokens", async () => {
    const token = await login();
    expect((await play(token, "v1", NOW, { sessionId: SID_A })).status).toBe(200);

    const second = await play(token, "v1", NOW + 5, { sessionId: SID_B });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "stream_in_use" });
    expect(sessionRow(SID_B)).toBeNull();
    // The denied session must not start the entitlement window (no entitlement seeded:
    // a locked viewer stays locked, and tokens are never issued above).
  });

  it("frees the slot after the stale bound and after explicit release", async () => {
    const token = await login();
    expect((await play(token, "v1", NOW, { sessionId: SID_A })).status).toBe(200);
    const later = NOW + SESSION_STALE_SEC + 1;
    expect((await play(token, "v1", later, { sessionId: SID_B })).status).toBe(200);
    expect(sessionRow(SID_A)).toBeNull();

    const rel = await sessionCall(token, "release", { videoId: "v1", sessionId: SID_B }, later);
    expect(rel.status).toBe(200);
    expect((await play(token, "v1", later + 1, { sessionId: SID_A })).status).toBe(200);
  });

  it("denied second session does not start the 24h window", async () => {
    const token = await login();
    db.exec(
      `INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at, confirmed_at, started_at, expires_at)
       VALUES (42, 'v1', 'active', 'TXN-42-v1', 5000, ${NOW - 1000}, ${NOW - 900}, NULL, NULL)`,
    );
    expect((await play(token, "v1", NOW, { sessionId: SID_A })).status).toBe(200);
    const rowAfterA = db.row<{ started_at: number | null }>(
      "SELECT started_at FROM entitlements WHERE tg_id = 42 AND video_id = 'v1'",
    );
    expect(rowAfterA?.started_at).toBe(NOW);

    db.exec("UPDATE entitlements SET started_at = NULL, expires_at = NULL WHERE tg_id = 42");
    const denied = await play(token, "v1", NOW + 5, { sessionId: SID_B });
    expect(denied.status).toBe(409);
    const rowAfterB = db.row<{ started_at: number | null }>(
      "SELECT started_at FROM entitlements WHERE tg_id = 42 AND video_id = 'v1'",
    );
    expect(rowAfterB?.started_at).toBeNull();
  });

  it("scopes the limit per user and per video", async () => {
    const token42 = await login(42);
    const token43 = await login(43);
    expect((await play(token42, "v1", NOW, { sessionId: SID_A })).status).toBe(200);
    // Same user, different video: allowed.
    expect((await play(token42, "v2", NOW, { sessionId: SID_B })).status).toBe(200);
    // Different user, same video: allowed.
    const sidC = "session-c-0003";
    expect((await play(token43, "v1", NOW, { sessionId: sidC })).status).toBe(200);
  });

  it("cannot steal another user's session id; heartbeat of foreign id expires", async () => {
    const token42 = await login(42);
    const token43 = await login(43);
    expect((await play(token42, "v1", NOW, { sessionId: SID_A })).status).toBe(200);

    const steal = await play(token43, "v1", NOW, { sessionId: SID_A });
    expect(steal.status).toBe(409);
    const beat = await sessionCall(token43, "heartbeat", { videoId: "v1", sessionId: SID_A });
    expect(beat.status).toBe(409);
    expect(await beat.json()).toEqual({ error: "session_expired" });
    expect(sessionRow(SID_A)?.tg_id).toBe(42);
  });

  it("rejects malformed session ids and keeps bodiless /play working for old callers", async () => {
    const token = await login();
    const bad = await play(token, "v1", NOW, { sessionId: "x" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "bad_session_id" });

    const legacy = await play(token, "v1", NOW);
    expect(legacy.status).toBe(200);
  });
});

describe("stream-session heartbeat and release", () => {
  it("heartbeat extends a live session and never creates one", async () => {
    const token = await login();
    const ghost = await sessionCall(token, "heartbeat", { videoId: "v1", sessionId: SID_A });
    expect(ghost.status).toBe(409);
    expect(sessionRow(SID_A)).toBeNull();

    expect((await play(token, "v1", NOW, { sessionId: SID_A })).status).toBe(200);
    const beat = await sessionCall(
      token,
      "heartbeat",
      { videoId: "v1", sessionId: SID_A },
      NOW + 40,
    );
    expect(beat.status).toBe(200);
    expect(sessionRow(SID_A)?.last_seen_at).toBe(NOW + 40);

    // A heartbeat after release answers session_expired, not resurrection.
    expect(
      (await sessionCall(token, "release", { videoId: "v1", sessionId: SID_A }, NOW + 41)).status,
    ).toBe(200);
    const after = await sessionCall(
      token,
      "heartbeat",
      { videoId: "v1", sessionId: SID_A },
      NOW + 42,
    );
    expect(after.status).toBe(409);
  });

  it("release is idempotent and cannot delete another user's row", async () => {
    const token42 = await login(42);
    const token43 = await login(43);
    expect((await play(token42, "v1", NOW, { sessionId: SID_A })).status).toBe(200);

    const foreign = await sessionCall(token43, "release", { videoId: "v1", sessionId: SID_A });
    expect(foreign.status).toBe(200);
    expect(sessionRow(SID_A)?.tg_id).toBe(42);

    expect(
      (await sessionCall(token42, "release", { videoId: "v1", sessionId: SID_A })).status,
    ).toBe(200);
    expect(
      (await sessionCall(token42, "release", { videoId: "v1", sessionId: SID_A })).status,
    ).toBe(200);
    expect(sessionRow(SID_A)).toBeNull();
  });

  it("requires auth, validates input, and blocks banned users", async () => {
    const noAuth = await sessionCall("", "heartbeat", { videoId: "v1", sessionId: SID_A });
    // Empty bearer is rejected by requireUser before any body handling.
    expect(noAuth.status).toBe(401);

    const token = await login();
    const badVideo = await sessionCall(token, "heartbeat", { videoId: "NOPE!", sessionId: SID_A });
    expect(badVideo.status).toBe(404);
    const badSession = await sessionCall(token, "heartbeat", { videoId: "v1", sessionId: 123 });
    expect(badSession.status).toBe(400);

    db.exec("UPDATE users SET is_banned = 1 WHERE tg_id = 42");
    const bannedPlay = await play(token, "v1", NOW, { sessionId: SID_B });
    expect(bannedPlay.status).toBe(403);
    expect(await bannedPlay.json()).toEqual({ error: "banned" });
    const bannedBeat = await sessionCall(token, "heartbeat", { videoId: "v1", sessionId: SID_A });
    expect(bannedBeat.status).toBe(403);
    expect(sessionRow(SID_B)).toBeNull();
  });
});
