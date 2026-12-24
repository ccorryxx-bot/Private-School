import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import { buildInitData, FakeTgApi, makeDeps, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;

let db: SqliteD1;
let env: Env;
let api: FakeTgApi;

beforeEach(() => {
  db = new SqliteD1();
  env = makeEnv(db);
  api = new FakeTgApi();
  db.exec(
    `INSERT INTO profiles (id, name, pic_key, sort_order, created_at)
     VALUES ('andy', 'Andy', NULL, 0, ${NOW - 100_000})`,
  );
  db.exec(
    `INSERT INTO videos (id, title, price, currency, duration_sec, preview_sec, preview_bytes,
                         full_key, blur_key, poster_key, is_published, created_at, profile_id)
     VALUES ('v1', 'Video v1', 6000, 'MMK', 100, 10, 100,
             'full/v1.mp4', 'blur/v1.mp4', NULL, 1, ${NOW - 420}, 'andy')`,
  );
});

async function login(id = 42): Promise<string> {
  const initData = buildInitData(userFields(id, NOW - 5));
  const res = await handle(
    new Request("https://api.test/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData }),
    }),
    env,
    NOW,
    makeDeps(api),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

function setBalance(amountMmk: number): void {
  db.exec(`UPDATE users SET balance_mmk = ${amountMmk} WHERE tg_id = 42`);
}
const balanceOf = () =>
  db.row<{ balance_mmk: number }>("SELECT balance_mmk FROM users WHERE tg_id = 42")?.balance_mmk;

async function post(token: string, path: string, body: unknown): Promise<Response> {
  return handle(
    new Request(`https://api.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
    env,
    NOW,
    makeDeps(api),
  );
}

describe("Off Show actions (D100)", () => {
  it("First Access charges 10 tk once; repeats are free; catalog reflects it", async () => {
    const token = await login();
    setBalance(30_000);

    const ok = await post(token, "/api/first-access", { profileId: "andy" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ already: false, balanceMmk: 27_000 });
    expect(balanceOf()).toBe(27_000);
    const entry = db.row<{ kind: string; amount_mmk: number }>(
      "SELECT kind, amount_mmk FROM wallet_entries WHERE tg_id = 42 ORDER BY id DESC LIMIT 1",
    );
    expect(entry).toMatchObject({ kind: "first_access", amount_mmk: -3_000 });

    const again = await post(token, "/api/first-access", { profileId: "andy" });
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ already: true, balanceMmk: 27_000 });
    expect(balanceOf()).toBe(27_000);

    const catalog = await handle(
      new Request("https://api.test/api/videos", {
        headers: { Authorization: `Bearer ${token}` },
      }),
      env,
      NOW,
      makeDeps(api),
    );
    const body = (await catalog.json()) as {
      profiles: { id: string; firstAccess?: boolean; lastSeenAt?: number | null }[];
    };
    const andy = body.profiles.find((p) => p.id === "andy");
    expect(andy?.firstAccess).toBe(true);
    // Real last-seen fallback: her newest published video's created_at.
    expect(andy?.lastSeenAt).toBe(NOW - 420);
  });

  it("First Access with insufficient balance charges nothing and releases the claim", async () => {
    const token = await login();
    setBalance(1_000);
    const broke = await post(token, "/api/first-access", { profileId: "andy" });
    expect(broke.status).toBe(409);
    expect(balanceOf()).toBe(1_000);
    expect(db.row("SELECT * FROM first_access WHERE tg_id = 42")).toBeNull();

    setBalance(30_000);
    const retry = await post(token, "/api/first-access", { profileId: "andy" });
    expect(retry.status).toBe(200);
    expect(balanceOf()).toBe(27_000);
  });

  it("Love Note charges 5 tk, stores the note, validates input", async () => {
    const token = await login();
    setBalance(30_000);

    const ok = await post(token, "/api/love-note", {
      profileId: "andy",
      text: "  Miss   you, Andy  ",
    });
    expect(ok.status).toBe(200);
    expect(balanceOf()).toBe(28_500);
    const note = db.row<{ body: string; tokens: number; profile_id: string }>(
      "SELECT body, tokens, profile_id FROM love_notes WHERE tg_id = 42",
    );
    expect(note).toMatchObject({ body: "Miss you, Andy", tokens: 5, profile_id: "andy" });
    const entry = db.row<{ kind: string; ref_id: number }>(
      "SELECT kind, ref_id FROM wallet_entries WHERE tg_id = 42 ORDER BY id DESC LIMIT 1",
    );
    expect(entry?.kind).toBe("love_note");
    expect(entry?.ref_id).toBeGreaterThan(0);

    expect((await post(token, "/api/love-note", { profileId: "andy", text: "   " })).status).toBe(400);
    expect(
      (await post(token, "/api/love-note", { profileId: "andy", text: "x".repeat(201) })).status,
    ).toBe(400);
    expect((await post(token, "/api/love-note", { profileId: "nope", text: "hi" })).status).toBe(404);
    expect(balanceOf()).toBe(28_500);
  });

  it("Offline Tip attributes the tip to the profile", async () => {
    const token = await login();
    setBalance(30_000);
    const ok = await post(token, "/api/tip", { tokens: 20, profileId: "andy" });
    expect(ok.status).toBe(200);
    const tip = db.row<{ profile_id: string; tokens: number }>(
      "SELECT profile_id, tokens FROM tips WHERE tg_id = 42",
    );
    expect(tip).toMatchObject({ profile_id: "andy", tokens: 20 });
    expect((await post(token, "/api/tip", { tokens: 20, profileId: "nope" })).status).toBe(404);
    expect(balanceOf()).toBe(24_000);
  });
});
