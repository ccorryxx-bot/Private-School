import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { buildInitData, makeEnv, SqliteD1, userFields } from "./helpers";

/** D146 own-UI Live Chat under the More room (owner mockup A). */

const NOW = 1_800_000_000;
const ORIGIN = "https://app.example.test";

let db: SqliteD1;
beforeEach(() => {
  db = new SqliteD1();
});

function req(method: string, path: string, token?: string, body?: unknown): Request {
  return new Request(`https://api.test${path}`, {
    method,
    headers: {
      Origin: ORIGIN,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function login(id = 42, name = "Aung"): Promise<string> {
  const fields = userFields(id, NOW - 5, `user${id}`);
  fields.user = JSON.stringify({ id, username: `user${id}`, first_name: name, language_code: "my" });
  const res = await handle(req("POST", "/api/auth", undefined, { initData: buildInitData(fields) }), makeEnv(db), NOW);
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

const post = (token: string | undefined, model: string, text: string, now = NOW) =>
  handle(req("POST", "/api/more/comments", token, { model, text }), makeEnv(db), now);
const list = (token: string | undefined, model: string) =>
  handle(req("GET", `/api/more/comments?model=${encodeURIComponent(model)}`, token), makeEnv(db), NOW);

describe("more comments (D146)", () => {
  it("requires auth on read and write", async () => {
    expect((await list(undefined, "quiet")).status).toBe(401);
    expect((await post(undefined, "quiet", "hi")).status).toBe(401);
  });

  it("posts and lists per model, case-insensitive, oldest first, mine flagged", async () => {
    const a = await login(42, "Aung");
    const b = await login(43, "SuSu");
    expect((await post(a, "QuietFox", "first!", NOW)).status).toBe(201);
    expect((await post(b, "quietfox", "second", NOW + 5)).status).toBe(201);
    expect((await post(a, "other_model", "elsewhere", NOW + 6)).status).toBe(201);

    const res = await list(a, "QUIETFOX");
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      total: number;
      comments: { username: string; text: string; mine: boolean }[];
    };
    expect(data.total).toBe(2);
    expect(data.comments.map((c) => [c.username, c.text, c.mine])).toEqual([
      ["Aung", "first!", true],
      ["SuSu", "second", false],
    ]);
  });

  it("validates model charset, empty, length and links", async () => {
    const token = await login();
    expect((await post(token, "bad/name", "hi")).status).toBe(400);
    expect((await post(token, "", "hi")).status).toBe(400);
    expect((await list(token, "bad name!")).status).toBe(400);
    expect((await post(token, "quiet", "   ")).status).toBe(400);
    expect((await post(token, "quiet", "x".repeat(301))).status).toBe(400);
    expect((await post(token, "quiet", "join t.me/spam")).status).toBe(400);
    expect((await post(token, "quiet", "see https://example.com")).status).toBe(400);
    expect(db.row("SELECT COUNT(*) AS n FROM more_comments")).toEqual({ n: 0 });
  });

  it("rate limits at 10 per minute per user", async () => {
    const token = await login();
    for (let i = 0; i < 10; i++) {
      expect((await post(token, "quiet", `msg ${i}`, NOW + i)).status).toBe(201);
    }
    expect((await post(token, "quiet", "one too many", NOW + 10)).status).toBe(429);
    // Window passes: allowed again.
    expect((await post(token, "quiet", "later", NOW + 61)).status).toBe(201);
  });

  it("caps the list at the latest 100, chronological", async () => {
    const token = await login();
    for (let i = 0; i < 105; i++) {
      db.exec(
        `INSERT INTO more_comments (model_username, model_lower, tg_id, display_name, body, created_at)
         VALUES ('quiet', 'quiet', 42, 'Aung', 'm${i}', ${NOW + i})`,
      );
    }
    const data = (await (await list(token, "quiet")).json()) as {
      total: number;
      comments: { text: string }[];
    };
    expect(data.total).toBe(105);
    expect(data.comments).toHaveLength(100);
    expect(data.comments[0]?.text).toBe("m5");
    expect(data.comments[99]?.text).toBe("m104");
  });
});
