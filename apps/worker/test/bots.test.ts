import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { MAX_BOTS_TOTAL } from "../src/config";
import { verifyInitDataSignature } from "../src/lib/telegram";
import {
  ADMIN_A,
  ADMIN_B,
  BOT_TOKEN,
  buildInitData,
  buildSignedInitData,
  FakeTgApi,
  makeDeps,
  makeEnv,
  SqliteD1,
  TG_PUBKEY_HEX,
  userFields,
} from "./helpers";
import { generateKeyPairSync } from "node:crypto";
import { webhookSecrets } from "../src/lib/secrets";

const NOW = 1_800_000_000;
const MAIN_ID = 123456;
const EXT1 = 9049600561;
const EXT2 = 9055463167;
const USER = 42;

let db: SqliteD1;
let main: FakeTgApi;

beforeEach(() => {
  db = new SqliteD1();
  main = new FakeTgApi();
});

async function adminSays(fromId: number, text: string, env = makeEnv(db)) {
  const s = await webhookSecrets(env);
  const req = new Request(`https://private-school-api.example.workers.dev/tg/webhook/${s.path}`, {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": s.header },
    body: JSON.stringify({
      update_id: 1,
      message: { message_id: 10, from: { id: fromId }, chat: { id: fromId, type: "private" }, text },
    }),
  });
  return handle(req, env, NOW, makeDeps(main));
}

const lastText = () => main.sent.at(-1)?.text ?? "";
const botRow = (id: number) => db.row<{ status: string; username: string }>("SELECT status, username FROM bots WHERE bot_id = ?", id);

async function login(initData: string, botId?: number, env = makeEnv(db)) {
  const body = botId === undefined ? { initData } : { initData, botId };
  return handle(new Request("https://api.test/api/auth", { method: "POST", body: JSON.stringify(body) }), env, NOW, makeDeps(main));
}

describe("/add_bots registers ids only", () => {
  it("adds a bot by id, gives its mini app url, never touches Telegram", async () => {
    await adminSays(ADMIN_A, `/add_bots ${EXT1} @Poweredbyoracle_bot`);
    expect(botRow(EXT1)).toEqual({ status: "active", username: "Poweredbyoracle_bot" });
    expect(lastText()).toContain(`Added ${EXT1} @Poweredbyoracle_bot`);
    expect(lastText()).toContain(`https://private-school-api.example.workers.dev/?b=${EXT1}`);
    expect(main.webhookCalls).toHaveLength(0);
    expect(main.deleted).toHaveLength(0);
    expect(main.menuButtons).toHaveLength(0);
  });

  it("uses MINI_APP_URL when set", async () => {
    await adminSays(ADMIN_B, `/add_bots ${EXT1}`, makeEnv(db, { MINI_APP_URL: "https://app.example.test/play" }));
    expect(lastText()).toContain(`https://app.example.test/play?b=${EXT1}`);
  });

  it("takes several bots, one per line", async () => {
    await adminSays(ADMIN_A, `/add_bots ${EXT1} @one_bot\n${EXT2} @two_bot`);
    expect(botRow(EXT1)?.status).toBe("active");
    expect(botRow(EXT2)?.username).toBe("two_bot");
  });

  it("works for both admins and ignores everyone else", async () => {
    await adminSays(USER, `/add_bots ${EXT1}`);
    expect(botRow(EXT1)).toBeNull();
    expect(main.sent).toHaveLength(0);
    await adminSays(ADMIN_B, `/add_bots ${EXT1}`);
    expect(botRow(EXT1)?.status).toBe("active");
  });

  it("rejects a pasted token, deletes the message, and stores nothing", async () => {
    const token = `${EXT1}:AAH${"x".repeat(32)}`;
    await adminSays(ADMIN_A, `/add_bots ${token}`);
    expect(main.deleted).toEqual([{ chatId: ADMIN_A, messageId: 10 }]);
    expect(lastText()).toContain("Tokens are not needed");
    expect(lastText()).not.toContain(token);
    expect(botRow(EXT1)).toBeNull();
  });

  it("validates ids and usernames, the main bot and duplicates", async () => {
    await adminSays(ADMIN_A, "/add_bots");
    expect(lastText()).toContain("Usage");
    await adminSays(ADMIN_A, "/add_bots abc");
    expect(lastText()).toBe("Invalid bot id: abc");
    await adminSays(ADMIN_A, `/add_bots ${EXT1} @a`);
    expect(lastText()).toContain("Invalid username");
    await adminSays(ADMIN_A, `/add_bots ${MAIN_ID}`);
    expect(lastText()).toBe("That is the main bot.");
    await adminSays(ADMIN_A, `/add_bots ${EXT1} @one_bot`);
    await adminSays(ADMIN_A, `/add_bots ${EXT1}`);
    expect(lastText()).toBe(`${EXT1} already added.`);
  });

  it("enforces the cap of 20 bots including main", async () => {
    for (let i = 1; i <= MAX_BOTS_TOTAL - 2; i++) {
      db.exec(`INSERT INTO bots (bot_id, username, status, added_by, created_at, updated_at) VALUES (${7100000000 + i}, '', 'active', ${ADMIN_A}, ${NOW}, ${NOW})`);
    }
    await adminSays(ADMIN_A, `/add_bots ${EXT1}`); // main + 18 + 1 = 20
    expect(botRow(EXT1)?.status).toBe("active");
    await adminSays(ADMIN_A, `/add_bots ${EXT2}`); // would be 21
    expect(lastText()).toBe("Limit reached (20 bots including main).");
    expect(botRow(EXT2)).toBeNull();
    await adminSays(ADMIN_A, "/bots");
    expect(lastText().split("\n")[0]).toBe("Bots 20/20");
  });
});

describe("/bots and /remove_bot", () => {
  it("lists bots with user counts and urls, and disables without calling Telegram", async () => {
    await adminSays(ADMIN_A, `/add_bots ${EXT1} @one_bot`);
    db.exec(`INSERT INTO users (tg_id, username, first_seen_at, last_bot_id) VALUES (${USER}, 'alice', ${NOW}, ${EXT1})`);
    await adminSays(ADMIN_A, "/bots");
    expect(lastText()).toContain(`${EXT1} @one_bot  active  users 1`);

    await adminSays(ADMIN_A, `/remove_bot ${EXT1}`);
    expect(lastText()).toBe(`Disabled ${EXT1}. Telegram was not touched.`);
    expect(botRow(EXT1)?.status).toBe("disabled");
    expect(main.webhooksDeleted).toBe(0);
    await adminSays(ADMIN_A, `/add_bots ${EXT1}`);
    expect(botRow(EXT1)).toEqual({ status: "active", username: "one_bot" }); // reactivated, name kept
  });

  it("guards the main bot, unknown ids, repeats and non-admins", async () => {
    await adminSays(ADMIN_A, `/remove_bot ${MAIN_ID}`);
    expect(lastText()).toBe("Main bot cannot be removed.");
    await adminSays(ADMIN_A, "/remove_bot 5551234");
    expect(lastText()).toBe("Bot not found.");
    await adminSays(ADMIN_A, `/add_bots ${EXT1}`);
    await adminSays(ADMIN_A, `/remove_bot ${EXT1}`);
    await adminSays(ADMIN_A, `/remove_bot ${EXT1}`);
    expect(lastText()).toBe(`${EXT1} already disabled.`);
    const before = main.sent.length;
    await adminSays(USER, `/remove_bot ${EXT1}`);
    expect(main.sent).toHaveLength(before);
  });
});

describe("login through registered bots (Ed25519 signature, no token)", () => {
  beforeEach(async () => {
    await adminSays(ADMIN_A, `/add_bots ${EXT1} @one_bot`);
  });

  it("accepts initData signed for the registered bot id and keeps a single account", async () => {
    const viaExt = buildSignedInitData(userFields(777, NOW - 5), EXT1);
    const res = await login(viaExt, EXT1);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { diag?: unknown }).diag).toBeUndefined();
    expect(db.row("SELECT first_bot_id, last_bot_id FROM users WHERE tg_id = 777")).toMatchObject({ first_bot_id: EXT1, last_bot_id: EXT1 });

    expect((await login(buildInitData(userFields(777, NOW - 5), BOT_TOKEN))).status).toBe(200);
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE tg_id = 777")?.n).toBe(1);
    expect(db.row("SELECT first_bot_id, last_bot_id FROM users WHERE tg_id = 777")).toMatchObject({ first_bot_id: EXT1, last_bot_id: MAIN_ID });
  });

  it("rejects unregistered, disabled and malformed bot ids", async () => {
    const forEXT2 = buildSignedInitData(userFields(777, NOW - 5), EXT2);
    expect((await login(forEXT2, EXT2)).status).toBe(401); // never registered
    await adminSays(ADMIN_A, `/remove_bot ${EXT1}`);
    expect((await login(buildSignedInitData(userFields(777, NOW - 5), EXT1), EXT1)).status).toBe(401); // disabled
    for (const bad of ["abc", -1, 0, 1.5]) {
      expect((await login(buildSignedInitData(userFields(777, NOW - 5), EXT1), bad as number)).status).toBe(401);
    }
    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM users")?.n).toBe(0);
  });

  it("rejects data signed for another bot id (a stranger's bot cannot borrow a registered id)", async () => {
    const signedForOther = buildSignedInitData(userFields(777, NOW - 5), 5550001);
    expect((await login(signedForOther, EXT1)).status).toBe(401);
  });

  it("rejects a forged signature, a tampered field and a missing signature", async () => {
    const attacker = generateKeyPairSync("ed25519");
    expect((await login(buildSignedInitData(userFields(777, NOW - 5), EXT1, attacker), EXT1)).status).toBe(401);

    const good = buildSignedInitData(userFields(777, NOW - 5), EXT1);
    const p = new URLSearchParams(good);
    p.set("user", JSON.stringify({ id: 1, username: "admin" }));
    expect((await login(p.toString(), EXT1)).status).toBe(401);

    expect((await login(buildInitData(userFields(777, NOW - 5), BOT_TOKEN), EXT1)).status).toBe(401); // hash only, no signature

    expect(db.row<{ n: number }>("SELECT COUNT(*) AS n FROM users")?.n).toBe(0);
  });

  it("accepts old but correctly signed initData (no freshness expiry on the extra-bot path either)", async () => {
    const old = buildSignedInitData(userFields(777, NOW - 30 * 24 * 3600), EXT1);
    expect((await login(old, EXT1)).status).toBe(200);
    expect(db.row("SELECT tg_id FROM users WHERE tg_id = 777")).not.toBeNull();
  });

  it("an extra bot id cannot be used to claim the main bot, and the main token is not accepted for extras", async () => {
    const hashOnly = buildInitData(userFields(777, NOW - 5), BOT_TOKEN);
    expect((await login(hashOnly, EXT1)).status).toBe(401);
  });
});

describe("signature self-test for admins on the main bot", () => {
  it("reports ok when the real initData carries a valid signature", async () => {
    const data = buildSignedInitData(userFields(ADMIN_A, NOW - 5, "owner"), MAIN_ID, undefined, BOT_TOKEN);
    const res = await login(data);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { diag: { signature: string } }).diag).toEqual({ signature: "ok" });
  });

  it("reports why it failed, and never shows diag to non-admins", async () => {
    const noSig = buildInitData(userFields(ADMIN_A, NOW - 5, "owner"), BOT_TOKEN);
    expect(((await (await login(noSig)).json()) as { diag: { signature: string } }).diag).toEqual({ signature: "no_signature" });

    const user = buildSignedInitData(userFields(USER, NOW - 5), MAIN_ID, undefined, BOT_TOKEN);
    expect(((await (await login(user)).json()) as { diag?: unknown }).diag).toBeUndefined();
  });
});

describe("verifyInitDataSignature", () => {
  it("accepts base64url padding variants and rejects a wrong public key", async () => {
    const data = buildSignedInitData(userFields(777, NOW - 5), EXT1);
    expect((await verifyInitDataSignature(data, EXT1, NOW, TG_PUBKEY_HEX)).ok).toBe(true);
    const other = Buffer.from((generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }) as { x: string }).x, "base64url").toString("hex");
    expect(await verifyInitDataSignature(data, EXT1, NOW, other)).toEqual({ ok: false, reason: "bad_signature" });
    expect(await verifyInitDataSignature(data, EXT1, NOW, "zz")).toEqual({ ok: false, reason: "bad_signature" });
    expect(await verifyInitDataSignature("", EXT1, NOW, TG_PUBKEY_HEX)).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("/sync_menu", () => {
  it("refreshes public and admin menus and checks the main webhook", async () => {
    await adminSays(ADMIN_A, "/sync_menu");
    expect(lastText().split("\n")).toEqual([
      "Commands: ok",
      `Admin menus: ${ADMIN_A} ok, ${ADMIN_B} ok`,
      "Webhook: set",
    ]);
    const adminMenu = main.commandCalls.find((c) => c.chatId === ADMIN_A);
    expect(adminMenu?.commands.map((c) => c.command)).toEqual(
      expect.arrayContaining(["add_bots", "bots", "remove_bot", "sync_menu", "confirm"]),
    );
    expect(main.commandCalls.find((c) => c.chatId === undefined)?.commands.map((c) => c.command)).toEqual(["start", "whoami"]);

    await adminSays(ADMIN_A, "/sync_menu");
    expect(lastText()).toContain("Webhook: set");
    expect(main.webhookCalls).toHaveLength(2);
  });

  it("reports failures per part and is admin only", async () => {
    main.failCommandsFor.add(ADMIN_B);
    await adminSays(ADMIN_A, "/sync_menu");
    expect(lastText()).toContain(`${ADMIN_B} failed`);
    const before = main.sent.length;
    await adminSays(USER, "/sync_menu");
    expect(main.sent).toHaveLength(before);
  });
});
