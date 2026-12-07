import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { decryptSecret, encryptSecret } from "../src/lib/crypto";
import { botWebhookSecrets, webhookSecrets } from "../src/lib/secrets";
import {
  ADMIN_A,
  ADMIN_B,
  BOT_TOKEN,
  buildInitData,
  FakeTgApi,
  makeDeps,
  makeEnv,
  SqliteD1,
  tokenFor,
  userFields,
} from "./helpers";

const NOW = 1_800_000_000;
const USER = 42;
const MAIN_ID = 123456;
const SEC1 = 7000000001;
const SEC2 = 7000000002;

let db: SqliteD1;
let main: FakeTgApi;
let extras: Map<string, FakeTgApi>;

beforeEach(() => {
  db = new SqliteD1();
  main = new FakeTgApi();
  extras = new Map();
  db.exec(`
    INSERT INTO users (tg_id, username, first_seen_at) VALUES (${USER}, 'alice', ${NOW - 100});
    INSERT INTO videos (id, title, price, duration_sec, preview_sec, preview_bytes, full_key, blur_key, is_published, created_at)
      VALUES ('v1', 'Video One', 5000, 1800, 60, 1000, 'full/v1.mp4', 'blur/v1.mp4', 1, ${NOW - 50});
  `);
});

const deps = () => makeDeps(main, extras);

function fake(botId: number, username = `bot_${botId}`): FakeTgApi {
  const f = new FakeTgApi();
  f.me = { id: botId, username };
  extras.set(tokenFor(botId), f);
  return f;
}

async function adminSays(fromId: number, text: string, env = makeEnv(db)) {
  const s = await webhookSecrets(env);
  const req = new Request(`https://api.test/tg/webhook/${s.path}`, {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": s.header },
    body: JSON.stringify({
      update_id: 1,
      message: { message_id: 10, from: { id: fromId }, chat: { id: fromId, type: "private" }, text },
    }),
  });
  return handle(req, env, NOW, deps());
}

async function viaBot(botId: number, update: unknown, opts: { path?: string; header?: string } = {}) {
  const env = makeEnv(db);
  const s = await botWebhookSecrets(env, botId);
  const req = new Request(`https://api.test/tg/bot/${botId}/${opts.path ?? s.path}`, {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": opts.header ?? s.header },
    body: JSON.stringify(update),
  });
  return handle(req, env, NOW, deps());
}

async function seedBot(botId: number, status = "active") {
  const enc = await encryptSecret(BOT_TOKEN, String(botId), tokenFor(botId));
  db.exec(
    `INSERT INTO bots (bot_id, username, token_enc, status, added_by, created_at, updated_at) VALUES (${botId}, 'bot_${botId}', '${enc}', '${status}', ${ADMIN_A}, ${NOW}, ${NOW})`,
  );
}

const botRow = (id: number) => db.row<{ status: string; token_enc: string; username: string }>("SELECT * FROM bots WHERE bot_id = ?", id);
const lastText = () => main.sent.at(-1)?.text ?? "";

describe("token encryption", () => {
  it("round-trips, differs per call, and is bound to key and row", async () => {
    const a = await encryptSecret("key-material", "7000", "secret-token");
    const b = await encryptSecret("key-material", "7000", "secret-token");
    expect(a).not.toBe(b);
    expect(a).not.toContain("secret-token");
    expect(await decryptSecret("key-material", "7000", a)).toBe("secret-token");
    expect(await decryptSecret("other-key", "7000", a)).toBeNull();
    expect(await decryptSecret("key-material", "7001", a)).toBeNull();
    expect(await decryptSecret("key-material", "7000", a.slice(0, -2) + "AA")).toBeNull();
    expect(await decryptSecret("key-material", "7000", "garbage")).toBeNull();
  });
});

describe("/add_bots", () => {
  it("adds a bot, stores the token encrypted, deletes the message, never echoes the token", async () => {
    const sec = fake(SEC1, "sec_one_bot");
    await adminSays(ADMIN_A, `/add_bots ${tokenFor(SEC1)}`);

    expect(main.deleted).toEqual([{ chatId: ADMIN_A, messageId: 10 }]);
    const row = botRow(SEC1);
    expect(row).toMatchObject({ status: "active", username: "sec_one_bot" });
    expect(row?.token_enc).not.toContain(tokenFor(SEC1));
    expect(await decryptSecret(BOT_TOKEN, String(SEC1), row!.token_enc)).toBe(tokenFor(SEC1));

    const secrets = await botWebhookSecrets(makeEnv(db), SEC1);
    expect(sec.currentWebhook).toBe(`https://api.test/tg/bot/${SEC1}/${secrets.path}`);
    expect(lastText()).toContain(`Added @sec_one_bot (${SEC1})`);
    expect(lastText()).toContain("menu button skipped");
    expect(lastText()).not.toContain(tokenFor(SEC1));
    expect(JSON.stringify(main.sent)).not.toContain(tokenFor(SEC1));
  });

  it("sets the menu button with the bot id in the mini app url", async () => {
    const sec = fake(SEC1);
    await adminSays(ADMIN_B, `/add_bots ${tokenFor(SEC1)}`, makeEnv(db, { MINI_APP_URL: "https://app.example.test/play" }));
    expect(sec.menuButtons).toEqual([{ url: `https://app.example.test/play?b=${SEC1}`, text: "Open" }]);
  });

  it("works for both admins and ignores everyone else", async () => {
    fake(SEC1);
    await adminSays(USER, `/add_bots ${tokenFor(SEC1)}`);
    expect(botRow(SEC1)).toBeNull();
    expect(main.sent).toHaveLength(0);
    expect(main.deleted).toHaveLength(0);
    await adminSays(ADMIN_B, `/add_bots ${tokenFor(SEC1)}`);
    expect(botRow(SEC1)?.status).toBe("active");
  });

  it("adds several tokens from one message", async () => {
    fake(SEC1);
    fake(SEC2);
    await adminSays(ADMIN_A, `/add_bots ${tokenFor(SEC1)}\n${tokenFor(SEC2)}`);
    expect(botRow(SEC1)).not.toBeNull();
    expect(botRow(SEC2)).not.toBeNull();
    expect(lastText().split("\n")).toHaveLength(2);
  });

  it("rejects bad input without leaking it", async () => {
    await adminSays(ADMIN_A, "/add_bots");
    expect(lastText()).toBe("Usage: /add_bots <token> [<token> ...]");

    await adminSays(ADMIN_A, "/add_bots not-a-token");
    expect(lastText()).toBe("Invalid token format.");

    await adminSays(ADMIN_A, `/add_bots ${tokenFor(MAIN_ID)}`);
    expect(lastText()).toBe("That is the main bot.");

    await adminSays(ADMIN_A, `/add_bots ${tokenFor(SEC1)}`); // Telegram rejects: getMe throws
    expect(lastText()).toContain("rejected by Telegram");
    expect(botRow(SEC1)).toBeNull();

    fake(SEC2).me = { id: 999, username: "someone_else" };
    await adminSays(ADMIN_A, `/add_bots ${tokenFor(SEC2)}`);
    expect(lastText()).toBe("Token mismatch.");
    expect(botRow(SEC2)).toBeNull();
  });

  it("refuses duplicates and re-activates a disabled bot", async () => {
    fake(SEC1, "sec_one_bot");
    await adminSays(ADMIN_A, `/add_bots ${tokenFor(SEC1)}`);
    await adminSays(ADMIN_A, `/add_bots ${tokenFor(SEC1)}`);
    expect(lastText()).toBe("@sec_one_bot already added.");

    await adminSays(ADMIN_A, `/remove_bot ${SEC1}`);
    expect(botRow(SEC1)?.status).toBe("disabled");
    await adminSays(ADMIN_A, `/add_bots ${tokenFor(SEC1)}`);
    expect(botRow(SEC1)?.status).toBe("active");
  });

  it("enforces the 20 bot cap including the main bot", async () => {
    for (let i = 1; i <= 18; i++) await seedBot(7100000000 + i);
    fake(SEC1);
    await adminSays(ADMIN_A, `/add_bots ${tokenFor(SEC1)}`); // main + 18 + 1 = 20, allowed
    expect(botRow(SEC1)?.status).toBe("active");

    fake(SEC2);
    await adminSays(ADMIN_A, `/add_bots ${tokenFor(SEC2)}`); // would be 21
    expect(lastText()).toBe("Limit reached (20 bots including main).");
    expect(botRow(SEC2)).toBeNull();

    await adminSays(ADMIN_A, "/bots");
    expect(lastText().split("\n")[0]).toBe("Bots 20/20");
  });

  it("asks the admin to delete the message when the bot cannot", async () => {
    fake(SEC1);
    main.failDelete = true;
    await adminSays(ADMIN_A, `/add_bots ${tokenFor(SEC1)}`);
    expect(lastText()).toContain("Delete it manually.");
    expect(botRow(SEC1)?.status).toBe("active");
  });
});

describe("/bots and /remove_bot", () => {
  it("lists bots without tokens and disables one", async () => {
    await seedBot(SEC1);
    await adminSays(ADMIN_A, "/bots");
    expect(lastText()).toContain(`@bot_${SEC1}  ${SEC1}  active`);
    expect(lastText()).not.toContain("v1.");

    const sec = fake(SEC1);
    await adminSays(ADMIN_A, `/remove_bot ${SEC1}`);
    expect(lastText()).toBe(`Disabled @bot_${SEC1}.`);
    expect(botRow(SEC1)?.status).toBe("disabled");
    expect(sec.webhooksDeleted).toBe(1);
  });

  it("guards the main bot, unknown ids and non-admins", async () => {
    await adminSays(ADMIN_A, `/remove_bot ${MAIN_ID}`);
    expect(lastText()).toBe("Main bot cannot be removed.");
    await adminSays(ADMIN_A, "/remove_bot 5551234");
    expect(lastText()).toBe("Bot not found.");
    await adminSays(ADMIN_A, "/remove_bot");
    expect(lastText()).toBe("Usage: /remove_bot <bot_id>");
    await seedBot(SEC1);
    const before = main.sent.length;
    await adminSays(USER, `/remove_bot ${SEC1}`);
    expect(botRow(SEC1)?.status).toBe("active");
    expect(main.sent).toHaveLength(before);
  });
});

describe("extra bot webhook", () => {
  const start = { update_id: 1, message: { message_id: 1, from: { id: USER }, chat: { id: USER, type: "private" }, text: "/start" } };

  it("answers /start with an Open button carrying the bot id", async () => {
    await seedBot(SEC1);
    const sec = fake(SEC1);
    const env = makeEnv(db, { MINI_APP_URL: "https://app.example.test" });
    const s = await botWebhookSecrets(env, SEC1);
    const req = new Request(`https://api.test/tg/bot/${SEC1}/${s.path}`, {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": s.header },
      body: JSON.stringify(start),
    });
    expect((await handle(req, env, NOW, deps())).status).toBe(200);
    expect(sec.sent[0]?.opts?.buttons?.[0]?.[0]).toEqual({ text: "Open", web_app: { url: `https://app.example.test/?b=${SEC1}` } });
  });

  it("gives admins no commands through an extra bot", async () => {
    await seedBot(SEC1);
    const sec = fake(SEC1);
    await viaBot(SEC1, { update_id: 1, message: { message_id: 1, from: { id: ADMIN_A }, chat: { id: ADMIN_A, type: "private" }, text: "/stats" } });
    await viaBot(SEC1, { update_id: 1, message: { message_id: 1, from: { id: ADMIN_A }, chat: { id: ADMIN_A, type: "private" }, text: `/add_bots ${tokenFor(SEC2)}` } });
    expect(sec.sent).toHaveLength(0);
    expect(botRow(SEC2)).toBeNull();
  });

  it("hides the route for wrong secrets, unknown, disabled, dead and main ids", async () => {
    await seedBot(SEC1);
    await seedBot(SEC2, "disabled");
    fake(SEC1);
    expect((await viaBot(SEC1, start, { path: "x".repeat(40) })).status).toBe(404);
    expect((await viaBot(SEC1, start, { header: "wrong" })).status).toBe(404);
    expect((await viaBot(SEC2, start)).status).toBe(404);
    expect((await viaBot(5550001, start)).status).toBe(404);
    expect((await viaBot(MAIN_ID, start)).status).toBe(404);
    expect(extras.get(tokenFor(SEC1))?.sent).toHaveLength(0);
  });
});

describe("login through extra bots (one account per Telegram id)", () => {
  async function login(initData: string, botId?: number) {
    const body = botId === undefined ? { initData } : { initData, botId };
    return handle(new Request("https://api.test/api/auth", { method: "POST", body: JSON.stringify(body) }), makeEnv(db), NOW, deps());
  }
  const count = () => db.row<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE tg_id = ?", 777)?.n;

  it("verifies initData with the extra bot's token and keeps a single account", async () => {
    await seedBot(SEC1);
    const viaSec = buildInitData(userFields(777, NOW - 5), tokenFor(SEC1));
    expect((await login(viaSec, SEC1)).status).toBe(200);
    expect(db.row("SELECT first_bot_id, last_bot_id FROM users WHERE tg_id = 777")).toMatchObject({ first_bot_id: SEC1, last_bot_id: SEC1 });

    const viaMain = buildInitData(userFields(777, NOW - 5), BOT_TOKEN);
    expect((await login(viaMain)).status).toBe(200);
    expect(count()).toBe(1);
    expect(db.row("SELECT first_bot_id, last_bot_id FROM users WHERE tg_id = 777")).toMatchObject({ first_bot_id: SEC1, last_bot_id: MAIN_ID });
  });

  it("records the main bot id for main bot logins and accepts an explicit main id", async () => {
    const viaMain = buildInitData(userFields(777, NOW - 5), BOT_TOKEN);
    expect((await login(viaMain, MAIN_ID)).status).toBe(200);
    expect(db.row("SELECT first_bot_id FROM users WHERE tg_id = 777")).toMatchObject({ first_bot_id: MAIN_ID });
  });

  it("rejects initData signed by a different bot than the one claimed", async () => {
    await seedBot(SEC1);
    await seedBot(SEC2);
    const signedBySec1 = buildInitData(userFields(777, NOW - 5), tokenFor(SEC1));
    expect((await login(signedBySec1)).status).toBe(401); // claims main
    expect((await login(signedBySec1, SEC2)).status).toBe(401); // claims another extra bot
    expect(count()).toBe(0);
  });

  it("rejects unknown, disabled, dead and malformed bot ids", async () => {
    await seedBot(SEC1, "disabled");
    await seedBot(SEC2, "dead");
    for (const id of [SEC1, SEC2, 5550001]) {
      expect((await login(buildInitData(userFields(777, NOW - 5), tokenFor(id)), id)).status).toBe(401);
    }
    const data = buildInitData(userFields(777, NOW - 5), BOT_TOKEN);
    for (const bad of ["abc", -1, 0, 1.5]) {
      const res = await handle(new Request("https://api.test/api/auth", { method: "POST", body: JSON.stringify({ initData: data, botId: bad }) }), makeEnv(db), NOW, deps());
      expect(res.status).toBe(401);
    }
    expect(count()).toBe(0);
  });
});

describe("notification routing", () => {
  function pending(botId: number | null) {
    db.exec(`INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at, bot_id) VALUES (${USER}, 'v1', 'pending', 'TXN1', 5000, ${NOW}, ${botId ?? "NULL"})`);
  }

  it("notifies through the bot the user came in with", async () => {
    await seedBot(SEC1);
    const sec = fake(SEC1);
    pending(SEC1);
    await adminSays(ADMIN_A, "/confirm 1");
    expect(sec.sent).toEqual([{ chatId: USER, text: "Payment confirmed. Video unlocked.", opts: undefined }]);
    expect(main.sent.filter((s) => s.chatId === USER)).toHaveLength(0);
  });

  it("uses the main bot when the entitlement has no bot", async () => {
    pending(null);
    await adminSays(ADMIN_A, "/confirm 1");
    expect(main.sent.filter((s) => s.chatId === USER)).toHaveLength(1);
  });

  it("falls back to the main bot when the extra bot cannot reach the user", async () => {
    await seedBot(SEC1);
    fake(SEC1).blockedUsers.add(USER);
    pending(SEC1);
    await adminSays(ADMIN_A, "/confirm 1");
    expect(main.sent.filter((s) => s.chatId === USER)).toHaveLength(1);
    expect(botRow(SEC1)?.status).toBe("active");
  });

  it("marks a bot dead on 401, warns both admins, and stops accepting logins through it", async () => {
    await seedBot(SEC1);
    fake(SEC1).sendFailsWithCode = 401;
    pending(SEC1);
    await adminSays(ADMIN_A, "/confirm 1");

    expect(botRow(SEC1)?.status).toBe("dead");
    expect(main.sent.filter((s) => s.text.includes("is dead")).map((s) => s.chatId).sort()).toEqual([ADMIN_A, ADMIN_B].sort());
    expect(main.sent.filter((s) => s.chatId === USER)).toHaveLength(1); // still reached via main

    const initData = buildInitData(userFields(777, NOW - 5), tokenFor(SEC1));
    const res = await handle(new Request("https://api.test/api/auth", { method: "POST", body: JSON.stringify({ initData, botId: SEC1 }) }), makeEnv(db), NOW, deps());
    expect(res.status).toBe(401);
  });

  it("shows the bot a user came through in /user", async () => {
    db.exec(`UPDATE users SET last_bot_id = ${SEC1} WHERE tg_id = ${USER}`);
    await adminSays(ADMIN_A, `/user ${USER}`);
    expect(lastText()).toContain(`Via bot: ${SEC1}`);
  });
});
