import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { buildInitData, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const ORIGIN = "https://app.example.test";

let db: SqliteD1;

beforeEach(() => {
  db = new SqliteD1();
  insertVideo("v1", 1);
  insertVideo("v2", 1);
  insertVideo("hidden", 0);
});

function insertVideo(id: string, published: number): void {
  db.exec(
    `INSERT INTO videos (id, title, price, duration_sec, preview_sec, preview_bytes, full_key, blur_key, is_published, created_at)
     VALUES ('${id}', '${id}', 5000, 100, 10, 100, 'full/${id}.mp4', 'blur/${id}.mp4', ${published}, ${NOW})`,
  );
}

function post(path: string, body: unknown, token?: string): Request {
  return new Request(`https://api.test${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: ORIGIN,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

function get(path: string, token?: string): Request {
  return new Request(`https://api.test${path}`, {
    headers: token ? { Authorization: `Bearer ${token}`, Origin: ORIGIN } : { Origin: ORIGIN },
  });
}

async function login(id = 42, username = "tester"): Promise<string> {
  const initData = buildInitData(userFields(id, NOW - 5, username));
  const res = await handle(post("/api/auth", { initData }), makeEnv(db), NOW);
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

describe("comments API (real SQL)", () => {
  it("requires a verified session for list and post", async () => {
    expect((await handle(get("/api/videos/v1/comments"), makeEnv(db), NOW)).status).toBe(401);
    expect((await handle(post("/api/videos/v1/comments", { text: "hi" }), makeEnv(db), NOW)).status).toBe(401);
    expect((await handle(get("/api/videos/v1/comments", "nope"), makeEnv(db), NOW)).status).toBe(401);
  });

  it("returns 404 for unknown, malformed, or unpublished videos", async () => {
    const token = await login();
    for (const id of ["missing", "hidden", "bad%20id"]) {
      expect((await handle(get(`/api/videos/${id}/comments`, token), makeEnv(db), NOW)).status).toBe(404);
      expect((await handle(post(`/api/videos/${id}/comments`, { text: "hi" }, token), makeEnv(db), NOW)).status).toBe(404);
    }
  });

  it("posts a comment, normalizes whitespace, and returns the stored row", async () => {
    const token = await login(42, "Satorugo29");
    const res = await handle(
      post("/api/videos/v1/comments", { text: "  hello\n\t  world  " }, token),
      makeEnv(db),
      NOW,
    );
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const body = (await res.json()) as {
      comment: { id: number; username: string; text: string; createdAt: number; mine: boolean };
    };
    expect(body.comment).toMatchObject({
      username: "Satorugo29",
      text: "hello world",
      createdAt: NOW,
      mine: true,
    });
    expect(body.comment.id).toBeGreaterThan(0);
    expect(db.row<{ body: string }>("SELECT body FROM comments WHERE id = ?", body.comment.id)?.body).toBe("hello world");
  });

  it("validates text: rejects empty/non-string, allows 120 chars, rejects 121", async () => {
    const token = await login();
    for (const bad of ["", "   ", "\n\t", null, 123, undefined]) {
      const res = await handle(post("/api/videos/v1/comments", { text: bad }, token), makeEnv(db), NOW);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_comment" });
    }
    const exact = "a".repeat(120);
    const ok = await handle(post("/api/videos/v1/comments", { text: exact }, token), makeEnv(db), NOW);
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as { comment: { text: string } }).comment.text).toBe(exact);

    const tooLong = await handle(
      post("/api/videos/v1/comments", { text: "a".repeat(121) }, token),
      makeEnv(db),
      NOW,
    );
    expect(tooLong.status).toBe(400);
    expect(await tooLong.json()).toEqual({ error: "comment_too_long" });
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM comments")?.n).toBe(1);
  });

  it("lists latest comments oldest-first, scoped to the video, with mine flag", async () => {
    const tokenA = await login(42, "Satorugo29");
    const tokenB = await login(43, "Mina");
    await handle(post("/api/videos/v1/comments", { text: "first" }, tokenA), makeEnv(db), NOW);
    await handle(post("/api/videos/v1/comments", { text: "second" }, tokenB), makeEnv(db), NOW + 1);
    await handle(post("/api/videos/v2/comments", { text: "other video" }, tokenA), makeEnv(db), NOW + 2);

    const res = await handle(get("/api/videos/v1/comments", tokenA), makeEnv(db), NOW + 3);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      comments: { username: string; text: string; mine: boolean; createdAt: number }[];
    };
    expect(body.comments.map((c) => [c.username, c.text, c.mine])).toEqual([
      ["Satorugo29", "first", true],
      ["Mina", "second", false],
    ]);

    const asB = (await (await handle(get("/api/videos/v1/comments", tokenB), makeEnv(db), NOW + 3)).json()) as {
      comments: { mine: boolean }[];
    };
    expect(asB.comments.map((c) => c.mine)).toEqual([false, true]);
  });

  it("falls back to Guest when the user has no username", async () => {
    const initData = buildInitData(userFields(44, NOW - 5, ""));
    const auth = await handle(post("/api/auth", { initData }), makeEnv(db), NOW);
    const token = ((await auth.json()) as { token: string }).token;
    const res = await handle(post("/api/videos/v1/comments", { text: "anon" }, token), makeEnv(db), NOW);
    expect(res.status).toBe(201);
    expect(((await res.json()) as { comment: { username: string } }).comment.username).toBe("Guest");
  });

  it("rate limits to 8 comments per user per minute", async () => {
    const token = await login();
    for (let i = 0; i < 8; i++) {
      const res = await handle(post("/api/videos/v1/comments", { text: `c${i}` }, token), makeEnv(db), NOW);
      expect(res.status).toBe(201);
    }
    const limited = await handle(post("/api/videos/v1/comments", { text: "c8" }, token), makeEnv(db), NOW);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });

    const later = await handle(
      post("/api/videos/v1/comments", { text: "later" }, token),
      makeEnv(db),
      NOW + 61,
    );
    expect(later.status).toBe(201);
  });

  it("does not leak comments across videos and survives 50-row pagination", async () => {
    const token = await login();
    for (let i = 0; i < 55; i++) {
      db.exec(
        `INSERT INTO comments (video_id, tg_id, body, created_at) VALUES ('v1', 42, 'old ${i}', ${NOW + i})`,
      );
    }
    const res = await handle(get("/api/videos/v1/comments", token), makeEnv(db), NOW + 100);
    const body = (await res.json()) as { comments: { text: string }[] };
    expect(body.comments).toHaveLength(50);
    expect(body.comments[0]?.text).toBe("old 5");
    expect(body.comments[49]?.text).toBe("old 54");
  });
});
