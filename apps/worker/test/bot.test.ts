import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { ADMIN_IDS } from "../src/config";
import { decideEntitlement } from "../src/lib/entitlements";
import { webhookSecrets } from "../src/lib/secrets";
import { ADMIN_A, ADMIN_B, buildInitData, FakeTgApi, makeDeps, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const USER = 42;

let db: SqliteD1;
let api: FakeTgApi;

beforeEach(() => {
  db = new SqliteD1();
  api = new FakeTgApi();
  db.exec(`
    INSERT INTO users (tg_id, username, first_seen_at) VALUES (${USER}, 'alice', ${NOW - 100});
    INSERT INTO videos (id, title, price, duration_sec, preview_sec, preview_bytes, full_key, blur_key, is_published, created_at)
      VALUES ('v1', 'Video One', 5000, 1800, 60, 1000, 'full/v1.mp4', 'blur/v1.mp4', 1, ${NOW - 50});
    INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at)
      VALUES (${USER}, 'v1', 'pending', 'TXN1', 5000, ${NOW - 10});
  `);
});

async function send(update: unknown, opts: { path?: string; header?: string } = {}) {
  const env = makeEnv(db);
  const s = await webhookSecrets(env);
  const req = new Request(`https://api.test/tg/webhook/${opts.path ?? s.path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": opts.header ?? s.header,
    },
    body: JSON.stringify(update),
  });
  return handle(req, env, NOW, makeDeps(api));
}

function msg(fromId: number, text: string) {
  return {
    update_id: 1,
    message: { message_id: 10, from: { id: fromId, username: "u" }, chat: { id: fromId, type: "private" }, text },
  };
}

function press(fromId: number, data: string, text = "#1 original") {
  return {
    update_id: 2,
    callback_query: { id: "cb1", from: { id: fromId }, data, message: { message_id: 77, chat: { id: fromId }, text } },
  };
}

const status = () => db.row<{ status: string; confirmed_by: number | null }>("SELECT status, confirmed_by FROM entitlements WHERE id = 1");

describe("webhook security", () => {
  it("hides the route when the path secret or the header secret is wrong", async () => {
    expect((await send(msg(USER, "/start"), { path: "x".repeat(40) })).status).toBe(404);
    expect((await send(msg(USER, "/start"), { header: "wrong" })).status).toBe(404);
    expect(api.sent).toHaveLength(0);
  });

  it("answers 200 even when handling fails, so Telegram does not retry in a loop", async () => {
    api.sendMessage = async () => {
      throw new Error("telegram down");
    };
    expect((await send(msg(USER, "/start"))).status).toBe(200);
  });
});

describe("public commands", () => {
  it("/start and /whoami work for everyone", async () => {
    await send(msg(USER, "/start"));
    await send(msg(USER, "/whoami"));
    expect(api.sent.map((s) => s.text)).toEqual(["Private School.", `ID: ${USER}`]);
  });

  it("/start shows the Open button when MINI_APP_URL is set", async () => {
    const env = makeEnv(db, { MINI_APP_URL: "https://app.example.test" });
    const s = await webhookSecrets(env);
    const req = new Request(`https://api.test/tg/webhook/${s.path}`, {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": s.header },
      body: JSON.stringify(msg(USER, "/start")),
    });
    await handle(req, env, NOW, makeDeps(api));
    expect(api.sent[0]?.opts?.buttons?.[0]?.[0]).toEqual({ text: "Open", web_app: { url: "https://app.example.test" } });
  });

  it("ignores group chats and non-command text", async () => {
    await send({ update_id: 1, message: { message_id: 1, from: { id: USER }, chat: { id: -100, type: "group" }, text: "/start" } });
    await send(msg(USER, "hello"));
    expect(api.sent).toHaveLength(0);
  });
});

describe("admin gating", () => {
  it("gives non-admins no reply and no effect on admin commands", async () => {
    for (const c of ["/admin", "/pending", "/confirm 1", "/reject 1", "/ban 42", "/user 42", "/stats"]) {
      await send(msg(USER, c));
    }
    expect(api.sent).toHaveLength(0);
    expect(status()?.status).toBe("pending");
  });

  it("hardcodes exactly the two owner admin ids", () => {
    expect([...ADMIN_IDS]).toEqual([ADMIN_A, ADMIN_B]);
  });
});

describe("admin commands", () => {
  it("/pending lists the queue with Confirm and Reject buttons", async () => {
    await send(msg(ADMIN_A, "/pending"));
    expect(api.sent).toHaveLength(1);
    expect(api.sent[0]?.text).toContain("#1");
    expect(api.sent[0]?.text).toContain("Video One");
    expect(api.sent[0]?.text).toContain("TXN1");
    expect(api.sent[0]?.opts?.buttons?.[0]?.map((b) => b.callback_data)).toEqual(["cf:1", "rj:1"]);
  });

  it("/pending reports an empty queue", async () => {
    db.exec("UPDATE entitlements SET status = 'rejected'");
    await send(msg(ADMIN_A, "/pending"));
    expect(api.sent[0]?.text).toBe("No pending payments.");
  });

  it("/confirm activates once, notifies the user once, and is idempotent", async () => {
    await send(msg(ADMIN_A, "/confirm 1"));
    await send(msg(ADMIN_B, "/confirm 1"));
    expect(status()).toMatchObject({ status: "active", confirmed_by: ADMIN_A });
    expect(api.sent.filter((s) => s.chatId === USER)).toHaveLength(1);
    expect(api.sent.map((s) => s.text)).toContain("#1 already decided.");
  });

  it("/reject rejects and notifies the user", async () => {
    await send(msg(ADMIN_B, "/reject 1"));
    expect(status()?.status).toBe("rejected");
    expect(api.sent.find((s) => s.chatId === USER)?.text).toBe("Payment rejected.");
  });

  it("still decides when the user has blocked the bot", async () => {
    api.blockedUsers.add(USER);
    await send(msg(ADMIN_A, "/confirm 1"));
    expect(status()?.status).toBe("active");
  });

  it("validates ids and reports unknown ones", async () => {
    await send(msg(ADMIN_A, "/confirm"));
    await send(msg(ADMIN_A, "/confirm abc"));
    await send(msg(ADMIN_A, "/confirm 999"));
    expect(api.sent.map((s) => s.text)).toEqual(["Usage: /confirm <id>", "Usage: /confirm <id>", "#999 not found."]);
    expect(status()?.status).toBe("pending");
  });

  it("/ban and /unban toggle the flag and block login", async () => {
    await send(msg(ADMIN_A, `/ban ${USER}`));
    expect(db.row<{ is_banned: number }>("SELECT is_banned FROM users WHERE tg_id = ?", USER)?.is_banned).toBe(1);
    const initData = buildInitData(userFields(USER, NOW - 5));
    const login = new Request("https://api.test/api/auth", { method: "POST", body: JSON.stringify({ initData }) });
    expect((await handle(login, makeEnv(db), NOW, makeDeps(api))).status).toBe(403);

    await send(msg(ADMIN_A, `/unban ${USER}`));
    const again = new Request("https://api.test/api/auth", { method: "POST", body: JSON.stringify({ initData }) });
    expect((await handle(again, makeEnv(db), NOW, makeDeps(api))).status).toBe(200);

    await send(msg(ADMIN_A, "/ban 123456"));
    expect(api.sent.at(-1)?.text).toBe("User not found.");
  });

  it("/user and /stats report counters", async () => {
    await send(msg(ADMIN_A, `/user ${USER}`));
    await send(msg(ADMIN_A, "/stats"));
    expect(api.sent[0]?.text).toContain("@alice");
    expect(api.sent[0]?.text).toContain("Pending: 1");
    expect(api.sent[1]?.text).toBe("Users 1\nPending 1\nActive 0\nVideos 1");
  });
});

describe("inline buttons", () => {
  it("confirm button activates, answers the callback and edits the message", async () => {
    await send(press(ADMIN_A, "cf:1"));
    expect(status()?.status).toBe("active");
    expect(api.answers[0]?.text).toBe("Confirmed #1.");
    expect(api.edits[0]?.text).toContain("Confirmed #1.");
    expect(api.edits[0]?.messageId).toBe(77);
  });

  it("a second tap on a decided payment changes nothing", async () => {
    await send(press(ADMIN_A, "cf:1"));
    await send(press(ADMIN_B, "rj:1"));
    expect(status()).toMatchObject({ status: "active", confirmed_by: ADMIN_A });
    expect(api.answers[1]?.text).toBe("#1 already decided.");
  });

  it("command-then-callback and callback-then-command decide exactly once", async () => {
    // Command first, then a stale Reject button tap: decision and notify stick.
    await send(msg(ADMIN_A, "/confirm 1"));
    expect(status()).toMatchObject({ status: "active", confirmed_by: ADMIN_A });
    const userNotices = () => api.sent.filter((s) => s.chatId === USER && s.text.includes("Payment")).length;
    expect(userNotices()).toBe(1);
    await send(press(ADMIN_B, "rj:1"));
    expect(status()).toMatchObject({ status: "active", confirmed_by: ADMIN_A });
    expect(userNotices()).toBe(1);
    expect(api.answers[api.answers.length - 1]?.text).toBe("#1 already decided.");
  });

  it("a callback reject followed by a /confirm command changes nothing", async () => {
    await send(press(ADMIN_B, "rj:1"));
    expect(status()).toMatchObject({ status: "rejected", confirmed_by: ADMIN_B });
    await send(msg(ADMIN_A, "/confirm 1"));
    expect(status()).toMatchObject({ status: "rejected", confirmed_by: ADMIN_B });
    expect(api.sent.filter((s) => s.chatId === USER)).toHaveLength(1);
    expect(api.sent[api.sent.length - 1]?.text).toBe("#1 already decided.");
  });

  it("racing confirm vs reject decisions settle exactly once at the module layer", async () => {
    const env = makeEnv(db);
    const [a, b] = await Promise.all([
      decideEntitlement(env.DB, 1, "active", ADMIN_A, NOW),
      decideEntitlement(env.DB, 1, "rejected", ADMIN_B, NOW),
    ]);
    const oks = [a, b].filter((r) => r.ok);
    const losers = [a, b].filter((r) => !r.ok);
    expect(oks).toHaveLength(1);
    expect(losers).toEqual([{ ok: false, reason: "not_pending" }]);
    const winner = a.ok
      ? { status: "active", confirmed_by: ADMIN_A }
      : { status: "rejected", confirmed_by: ADMIN_B };
    expect(status()).toMatchObject(winner);
  });

  it("non-admin taps are ignored", async () => {
    await send(press(USER, "cf:1"));
    expect(status()?.status).toBe("pending");
    expect(api.edits).toHaveLength(0);
  });

  it("malformed callback data is ignored", async () => {
    await send(press(ADMIN_A, "cf:1; DROP TABLE users"));
    await send(press(ADMIN_A, "zz:1"));
    expect(status()?.status).toBe("pending");
  });
});

describe("one open entitlement per user per video (real index)", () => {
  it("rejects a second pending row for the same user and video", () => {
    expect(() =>
      db.exec(`INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at) VALUES (${USER}, 'v1', 'pending', 'TXN2', 5000, ${NOW})`),
    ).toThrow();
  });
  it("rejects a reused txn id", () => {
    db.exec("UPDATE entitlements SET status = 'rejected'");
    expect(() =>
      db.exec(`INSERT INTO entitlements (tg_id, video_id, status, txn_id, amount, created_at) VALUES (${USER}, 'v1', 'pending', 'TXN1', 5000, ${NOW})`),
    ).toThrow();
  });
});

describe("GET /tg/setup", () => {
  const setup = (env = makeEnv(db, { SETUP_ENABLED: "true" })) =>
    handle(new Request("https://private-school-api.example.workers.dev/tg/setup"), env, NOW, makeDeps(api));

  it("is hidden unless SETUP_ENABLED is true", async () => {
    expect((await setup(makeEnv(db))).status).toBe(404);
    expect((await setup(makeEnv(db, { SETUP_ENABLED: "false" }))).status).toBe(404);
    expect(api.webhookCalls).toHaveLength(0);
  });

  it("registers the webhook and per-admin command menus without leaking the secret url", async () => {
    const res = await setup();
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ webhook: "set", commands: "ok", admins: { [ADMIN_A]: "ok", [ADMIN_B]: "ok" } });
    const secrets = await webhookSecrets(makeEnv(db));
    expect(text).not.toContain(secrets.path);
    expect(api.webhookCalls[0]?.url).toBe(`https://private-school-api.example.workers.dev/tg/webhook/${secrets.path}`);
    expect(api.webhookCalls[0]?.secret).toBe(secrets.header);
    const adminCall = api.commandCalls.find((c) => c.chatId === ADMIN_A);
    expect(adminCall?.commands.map((c) => c.command)).toContain("confirm");
    const publicCall = api.commandCalls.find((c) => c.chatId === undefined);
    expect(publicCall?.commands.map((c) => c.command)).toEqual(["start", "whoami"]);
  });

  it("is idempotent and tolerates an admin chat that does not exist yet", async () => {
    api.failCommandsFor.add(ADMIN_B);
    await setup();
    const second = await (await setup()).json();
    expect(second).toMatchObject({ webhook: "unchanged", admins: { [ADMIN_A]: "ok", [ADMIN_B]: "failed" } });
    expect(api.webhookCalls).toHaveLength(1);
  });
});
