import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src";
import { ROUTER_CB_RE, formatAccount, formatPendingTopup, formatTopupNotice, notifyAdminsPendingTopup } from "../src/bot/handlers";
import { TgApiError } from "../src/bot/tg-api";
import { findPendingTopupRow, type PendingTopupRow } from "../src/lib/wallet";
import { ADMIN_A, ADMIN_B, FakeTgApi, makeDeps, makeEnv, SqliteD1 } from "./helpers";

const NOW = 1_800_000_000;
const USER = 9133071497;
const SECRET = "router-handler-secret-for-tests-only";
const URL_ = "https://api.test/api/telegram/admin-actions";

let db: SqliteD1;
let api: FakeTgApi; // main bot: tells the paying user
let routerApi: FakeTgApi; // shared admin bot: notice, tap answers, message edits

beforeEach(() => {
  db = new SqliteD1();
  api = new FakeTgApi();
  routerApi = new FakeTgApi();
  db.exec(`
    INSERT INTO users (tg_id, username, first_name, first_seen_at) VALUES (${USER}, 'testing_IsR', 'tst ac', ${NOW - 100});
    INSERT INTO videos (id, title, price, label, duration_sec, preview_sec, preview_bytes, full_key, blur_key, is_published, created_at)
      VALUES ('v1', 'twesr', 5999, 'classic', 1800, 60, 1000, 'full/v1.mp4', 'blur/v1.mp4', 1, ${NOW - 50});
  `);
});

function seedTopup(opts: { amount?: number; txn?: string; provider?: string; videoId?: string | null } = {}): number {
  const { amount = 5999, txn = "1234567890", provider = "wave", videoId = "v1" } = opts;
  db.exec(
    `INSERT INTO topups (tg_id, bot_id, amount_mmk, txn_ref, status, created_at, provider, video_id)
     VALUES (${USER}, 123456, ${amount}, '${txn}', 'pending', ${NOW - 10}, '${provider}', ${videoId ? `'${videoId}'` : "NULL"})`,
  );
  return db.row<{ id: number }>("SELECT id FROM topups WHERE txn_ref = ?1", txn)?.id ?? 0;
}

async function tap(update: unknown, opts: { secret?: string | null; envSecret?: string | null; routerOn?: boolean } = {}) {
  const { secret = SECRET, envSecret = SECRET, routerOn = true } = opts;
  const env = makeEnv(db, envSecret === null ? {} : { ROUTER_HANDLER_SECRET: envSecret });
  return handle(
    new Request(URL_, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(secret === null ? {} : { "X-Telegram-Bot-Api-Secret-Token": secret }),
      },
      body: JSON.stringify(update),
    }),
    env,
    NOW,
    makeDeps(api, routerOn ? routerApi : null),
  );
}

function press(fromId: number, data: string, text = "Payment Request Received!\n\nVideo payment #1") {
  return {
    update_id: 5,
    callback_query: { id: "cb9", from: { id: fromId }, data, message: { message_id: 321, chat: { id: fromId }, text } },
  };
}

const topup = () =>
  db.row<{ status: string; decided_by: number | null }>("SELECT status, decided_by FROM topups WHERE id = 1");
const balance = () => db.row<{ balance_mmk: number }>("SELECT balance_mmk FROM users WHERE tg_id = ?1", USER)?.balance_mmk;

const ROW: PendingTopupRow = {
  id: 1,
  tg_id: 9133071497,
  username: "testing_IsR",
  first_name: "tst ac",
  bot_id: 1,
  amount_mmk: 5999,
  txn_ref: "1234567890",
  created_at: NOW,
  provider: "wave",
  crypto_amount: null,
  crypto_rate: null,
  video_id: "v1",
  video_title: "twesr",
  label: "classic",
  profile_id: null,
  profile_name: null,
  profile_pic_key: null,
};

describe("payment notice format", () => {
  it("matches the owner's template exactly", () => {
    expect(formatTopupNotice(ROW)).toBe(
      [
        "Payment Request Received!",
        "",
        "Video payment #1",
        "Account: tst ac {@testing_IsR} (9133071497)",
        "Provider: Wave Money",
        "Txn: 1234567890",
        "Amount: 5999 MMK",
        "Video: twesr",
        "Tier: Classic",
        "Auto-cancels in 10 min if nobody decides.",
      ].join("\n"),
    );
  });

  it("a wallet top-up keeps the header and drops the video lines", () => {
    const text = formatTopupNotice({ ...ROW, video_id: null, video_title: null, label: null, provider: "kbz" });
    expect(text.split("\n").slice(0, 3)).toEqual(["Payment Request Received!", "", "Top-up #1"]);
    expect(text).toContain("Provider: KBZ Pay (legacy)");
    expect(text).not.toContain("Video:");
    expect(text).not.toContain("Tier:");
  });

  it("skips the parts of the account line that are unknown", () => {
    expect(formatAccount({ first_name: "tst ac", username: "u", tg_id: 42 })).toBe("tst ac {@u} (42)");
    expect(formatAccount({ first_name: null, username: "u", tg_id: 42 })).toBe("{@u} (42)");
    expect(formatAccount({ first_name: "Mya", username: null, tg_id: 42 })).toBe("Mya (42)");
    expect(formatAccount({ first_name: null, username: null, tg_id: 42 })).toBe("(42)");
  });

  it("the /pending list item has no header (it is a list, not a notice)", () => {
    expect(formatPendingTopup(ROW).startsWith("Video payment #1")).toBe(true);
  });
});

describe("notice delivery", () => {
  it("sends only through the router bot, to every admin, and its buttons match the receiver", async () => {
    const id = seedTopup();
    const row = await findPendingTopupRow(db as unknown as D1Database, id);
    expect(row).not.toBeNull();
    await notifyAdminsPendingTopup(routerApi, row as PendingTopupRow);

    expect(api.sent).toHaveLength(0);
    expect(routerApi.sent.map((s) => s.chatId)).toEqual([ADMIN_A, ADMIN_B]);
    const first = routerApi.sent[0];
    expect(first?.text).toContain("Account: tst ac {@testing_IsR} (9133071497)");
    const data = first?.opts?.buttons?.[0]?.map((b) => b.callback_data) ?? [];
    expect(data).toEqual(["ps_ok:1", "ps_no:1"]);
    // Sender and receiver share one contract.
    for (const d of data) expect(ROUTER_CB_RE.test(d ?? "")).toBe(true);
  });

  it("sends nothing when there is no router client (never falls back to the main bot)", async () => {
    const id = seedTopup();
    const row = await findPendingTopupRow(db as unknown as D1Database, id);
    await notifyAdminsPendingTopup(null, row as PendingTopupRow);
    expect(api.sent).toHaveLength(0);
    expect(routerApi.sent).toHaveLength(0);
  });

  it("one unreachable admin does not block the other", async () => {
    routerApi.blockedUsers.add(ADMIN_A);
    const id = seedTopup();
    const row = await findPendingTopupRow(db as unknown as D1Database, id);
    await notifyAdminsPendingTopup(routerApi, row as PendingTopupRow);
    expect(routerApi.sent.map((s) => s.chatId)).toEqual([ADMIN_B]);
  });
});

describe("POST /api/telegram/admin-actions (taps forwarded by admin-router)", () => {
  it("looks like a missing route without the right secret", async () => {
    seedTopup();
    for (const secret of [null, "", "wrong", `${SECRET}x`]) {
      const res = await tap(press(ADMIN_A, "ps_ok:1"), { secret });
      expect(res.status, String(secret)).toBe(404);
    }
    // Secret not configured on the Worker: nothing can authenticate.
    expect((await tap(press(ADMIN_A, "ps_ok:1"), { envSecret: null })).status).toBe(404);
    expect(topup()?.status).toBe("pending");
    expect(routerApi.answers).toHaveLength(0);
  });

  it("ps_ok confirms exactly once: credits, answers + edits via the router bot, tells the user via the main bot", async () => {
    seedTopup();
    const res = await tap(press(ADMIN_A, "ps_ok:1"));
    expect(res.status).toBe(200);

    expect(topup()).toMatchObject({ status: "confirmed", decided_by: ADMIN_A });
    // Direct video payment: the balance is credited AND spent on the video in the same decision.
    expect(balance()).toBe(0);
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries")?.n).toBe(2);

    expect(routerApi.answers).toEqual([{ id: "cb9", text: "Top-up #1 confirmed." }]);
    expect(routerApi.edits).toHaveLength(1);
    expect(routerApi.edits[0]).toMatchObject({ chatId: ADMIN_A, messageId: 321 });
    expect(routerApi.edits[0]?.text).toContain("Top-up #1 confirmed.");
    expect(routerApi.edits[0]?.text.startsWith("Payment Request Received!")).toBe(true);
    // The main bot owns neither the notice nor the tap.
    expect(api.answers).toHaveLength(0);
    expect(api.edits).toHaveLength(0);
    expect(api.sent.filter((s) => s.chatId === USER).map((s) => s.text)).toEqual(["Payment confirmed. Video unlocked."]);

    // Double tap, or the other admin tapping Reject afterwards, changes nothing.
    await tap(press(ADMIN_B, "ps_ok:1"));
    await tap(press(ADMIN_B, "ps_no:1"));
    expect(routerApi.answers.at(-1)?.text).toBe("Top-up #1 already decided.");
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries")?.n).toBe(2);
    expect(api.sent.filter((s) => s.chatId === USER)).toHaveLength(1);
  });

  it("ps_ok on a wallet top-up credits the balance once", async () => {
    seedTopup({ videoId: null, amount: 20000, txn: "5550001" });
    await tap(press(ADMIN_B, "ps_ok:1"));
    expect(topup()).toMatchObject({ status: "confirmed", decided_by: ADMIN_B });
    expect(balance()).toBe(40000); // D123 first top-up bonus x2
    await tap(press(ADMIN_A, "ps_ok:1"));
    expect(balance()).toBe(40000);
    expect(api.sent.filter((s) => s.chatId === USER).map((s) => s.text)).toEqual([
      "Top-up confirmed. Balance: 40000 MMK.\n🎁 First top-up bonus: +66 Token added.",
    ]);
  });

  it("ps_no rejects without crediting and tells the user", async () => {
    seedTopup();
    await tap(press(ADMIN_A, "ps_no:1"));
    expect(topup()).toMatchObject({ status: "rejected", decided_by: ADMIN_A });
    expect(balance()).toBe(0);
    expect(db.row("SELECT COUNT(*) AS n FROM wallet_entries")?.n).toBe(0);
    expect(routerApi.answers[0]?.text).toBe("Top-up #1 rejected.");
    expect(api.sent.filter((s) => s.chatId === USER)).toHaveLength(1);
  });

  it("an auto-cancelled request is reported, not decided", async () => {
    seedTopup();
    db.exec(`UPDATE topups SET created_at = ${NOW - 700}`);
    await tap(press(ADMIN_A, "ps_ok:1"));
    expect(topup()?.status).toBe("cancelled");
    expect(routerApi.answers[0]?.text).toBe("Top-up #1 was auto-cancelled (10 min without a decision).");
    expect(balance()).toBe(0);
  });

  it("ignores taps from non-admins without a reply text", async () => {
    seedTopup();
    await tap(press(USER, "ps_ok:1"));
    expect(topup()?.status).toBe("pending");
    expect(routerApi.answers).toEqual([{ id: "cb9", text: undefined }]);
    expect(routerApi.edits).toHaveLength(0);
    expect(api.sent).toHaveLength(0);
  });

  it("ignores callback data that is not a ps_ tap (main-bot tc:/tr:, other projects, junk)", async () => {
    seedTopup();
    for (const data of ["tc:1", "tr:1", "cf:1", "cd:1", "dep_ok:1", "ps_ok:", "ps_ok:abc", "ps_ok:1;DROP", "ps_ok:1234567890123", ""]) {
      await tap(press(ADMIN_A, data));
    }
    expect(topup()?.status).toBe("pending");
    expect(routerApi.edits).toHaveLength(0);
    expect(routerApi.answers.every((a) => a.text === undefined)).toBe(true);
  });

  it("answers 200 and does nothing for updates that are not taps", async () => {
    seedTopup();
    const res = await tap({ update_id: 1, message: { message_id: 1, from: { id: ADMIN_A }, chat: { id: ADMIN_A, type: "private" }, text: "/pending" } });
    expect(res.status).toBe(200);
    expect(routerApi.sent).toHaveLength(0);
    expect(topup()?.status).toBe("pending");
  });

  it("does nothing, and decides nothing, when the router bot is not configured", async () => {
    seedTopup();
    const res = await tap(press(ADMIN_A, "ps_ok:1"), { routerOn: false });
    expect(res.status).toBe(200);
    expect(topup()?.status).toBe("pending");
  });

  it("returns 500 (router shows a retry toast) when Telegram fails after the decision; the retry is a no-op", async () => {
    seedTopup({ videoId: null, amount: 8000, txn: "5550002" });
    let fail = true;
    const original = routerApi.answerCallbackQuery.bind(routerApi);
    routerApi.answerCallbackQuery = async (id: string, text?: string) => {
      if (fail) {
        fail = false;
        throw new TgApiError("answerCallbackQuery", "query is too old", 400);
      }
      return original(id, text);
    };
    const first = await tap(press(ADMIN_A, "ps_ok:1"));
    expect(first.status).toBe(500);
    expect(await first.json()).toEqual({ error: "retry" });
    expect(topup()?.status).toBe("confirmed");
    expect(balance()).toBe(16000); // D123 first top-up bonus x2

    const second = await tap(press(ADMIN_A, "ps_ok:1"));
    expect(second.status).toBe(200);
    expect(balance()).toBe(16000); // D123 first top-up bonus x2
    expect(routerApi.answers.at(-1)?.text).toBe("Top-up #1 already decided.");
  });
});
