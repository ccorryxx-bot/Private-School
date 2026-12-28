import { isMembershipPayment } from "../lib/membership";
import { handlePreCheckout, handleStarPaid, type PreCheckoutQuery, type SuccessfulPayment } from "./stars";
import { ADMIN_IDS, isAdmin } from "../config";
import type { Env } from "../env";
import {
  decideEntitlement,
  getStats,
  getUserSummary,
  listPending,
  setBanned,
  type PendingRow,
} from "../lib/entitlements";
import {
  decideTopup,
  listPendingTopups,
  type DecideTopupResult,
  type PendingTopupRow,
} from "../lib/wallet";
import { addBots, listBotsText, removeBot, type BotDeps } from "./multi";
import { syncMenus } from "./sync";
import { mainBotId } from "../lib/bots";
import { recordBotStart } from "../lib/bot-users";
import { sendWelcome } from "../lib/welcome";
import type { NoticeApi, TgApi } from "./tg-api";

export interface TgUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: { id: number; username?: string; first_name?: string };
    chat: { id: number; type: string };
    text?: string;
    successful_payment?: SuccessfulPayment;
  };
  pre_checkout_query?: PreCheckoutQuery;
  callback_query?: {
    id: string;
    from: { id: number };
    data?: string;
    message?: { message_id: number; chat: { id: number }; text?: string };
  };
}

const ADMIN_HELP = [
  "Admin",
  "/pending",
  "/confirm <id>",
  "/reject <id>",
  "/tconfirm <id>",
  "/treject <id>",
  "/user <tg_id>",
  "/ban <tg_id>",
  "/unban <tg_id>",
  "/stats",
  "/add_bots <bot_id> [@username]",
  "/bots",
  "/remove_bot <bot_id>",
  "/sync_menu",
].join("\n");

function parseId(raw: string | undefined): number | null {
  if (!raw || !/^\d{1,16}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function who(username: string | null, tgId: number): string {
  return username ? `@${username} (${tgId})` : `${tgId}`;
}

export function formatPending(p: PendingRow): string {
  return [
    `#${p.id}  ${who(p.username, p.tg_id)}`,
    `Video: ${p.title}`,
    `Amount: ${p.amount} ${p.currency}`,
    `Txn: ${p.txn_id}`,
  ].join("\n");
}

export function pendingButtons(id: number) {
  return [
    [
      { text: "✅ Confirm", callback_data: `cf:${id}` },
      { text: "❌ Reject", callback_data: `rj:${id}` },
    ],
  ];
}

/** Used by the payment flow (Phase 4) to alert every admin about a new pending payment. */
export async function notifyAdminsPending(api: TgApi, p: PendingRow): Promise<void> {
  for (const adminId of ADMIN_IDS) {
    try {
      await api.sendMessage(adminId, formatPending(p), { buttons: pendingButtons(p.id) });
    } catch (err) {
      // one unreachable admin must not block the others
      console.warn(
        "notify_admin_failed",
        JSON.stringify({ entitlementId: p.id, name: err instanceof Error ? err.name : "unknown" }),
      );
    }
  }
}

const PROVIDER_NAME = { kbz: "KBZ Pay (legacy)", wave: "Wave Money", usdt: "USDT (BEP20)", btc: "BTC" } as const;
const LABEL_NAME = { "ai-generation": "AI Generation", classic: "Classic", honors: "Honors" } as const;

/** "tst ac {@testing_IsR} (9133071497)"; the name and {@username} parts are skipped when unknown. */
export function formatAccount(t: Pick<PendingTopupRow, "first_name" | "username" | "tg_id">): string {
  const parts = [t.first_name?.trim(), t.username ? `{@${t.username}}` : ""].filter(Boolean);
  return `${parts.length > 0 ? `${parts.join(" ")} ` : ""}(${t.tg_id})`;
}

export function formatPendingTopup(t: PendingTopupRow): string {
  const lines = [
    `${t.video_id ? "Video payment" : "Top-up"} #${t.id}`,
    `Account: ${formatAccount(t)}`,
    `Provider: ${t.provider ? PROVIDER_NAME[t.provider] : "-"}`,
    `Txn: ${t.txn_ref}`,
    `Amount: ${t.amount_mmk} MMK`,
  ];
  if (t.crypto_amount) {
    lines.push(`Expected: ${t.crypto_amount} ${t.provider === "btc" ? "BTC" : "USDT"}`);
    lines.push(t.provider === "btc" ? `Check: https://mempool.space/tx/${t.txn_ref}` : `Check: https://bscscan.com/tx/${t.txn_ref}`);
  }
  if (t.video_id) {
    const tier = t.label ? (LABEL_NAME[t.label as keyof typeof LABEL_NAME] ?? t.label) : "-";
    lines.push(`Video: ${t.video_title ?? t.video_id}`, `Tier: ${tier}`);
  }
  lines.push("Auto-cancels in 10 min if nobody decides.");
  return lines.join("\n");
}

/** Buttons for the MAIN bot (/pending list). Handled by the main bot webhook. */
export function topupButtons(id: number) {
  return [
    [
      { text: "✅ Confirm", callback_data: `tc:${id}` },
      { text: "❌ Reject", callback_data: `tr:${id}` },
    ],
  ];
}

/**
 * Buttons for the shared admin bot. admin-router matches the ps_ok:/ps_no: prefixes and forwards the
 * tap to POST /api/telegram/admin-actions. Prefixes must stay in sync with admin-router/src/routes.ts.
 */
export const ROUTER_CB_RE = /^(ps_ok|ps_no):(\d{1,12})$/;

export function routerTopupButtons(id: number) {
  return [
    [
      { text: "✅ Confirm", callback_data: `ps_ok:${id}` },
      { text: "❌ Reject", callback_data: `ps_no:${id}` },
    ],
  ];
}

/** The message every admin gets when a payment request arrives (shared admin bot only). */
export function formatTopupNotice(t: PendingTopupRow): string {
  return `Payment Request Received!\n\n${formatPendingTopup(t)}`;
}

/**
 * Alerts every admin about a new pending payment through the SHARED admin bot (admin-router).
 * The main bot is never used for this notice: with no router client configured nothing is sent
 * (logged), and admins can still decide from the dashboard queue or /pending in the main bot.
 */
export async function notifyAdminsPendingTopup(
  api: NoticeApi | null | undefined,
  t: PendingTopupRow,
): Promise<void> {
  if (!api) {
    console.error("admin_router_bot_not_configured", JSON.stringify({ topupId: t.id }));
    return;
  }
  for (const adminId of ADMIN_IDS) {
    try {
      await api.sendMessage(adminId, formatTopupNotice(t), { buttons: routerTopupButtons(t.id) });
    } catch (err) {
      // one unreachable admin must not block the others
      console.warn(
        "notify_admin_topup_failed",
        JSON.stringify({ topupId: t.id, name: err instanceof Error ? err.name : "unknown" }),
      );
    }
  }
}

/** Best effort. The mini app also polls the payment state, so a missed message never blocks the unlock. */
async function notifyUser(deps: BotDeps, tgId: number, text: string): Promise<void> {
  try {
    await deps.api.sendMessage(tgId, text);
  } catch (err) {
    // user never started the main bot, or blocked it
    console.warn(
      "notify_user_failed",
      JSON.stringify({ tgId, name: err instanceof Error ? err.name : "unknown" }),
    );
  }
}

async function decide(
  env: Env,
  deps: BotDeps,
  id: number,
  decision: "active" | "rejected",
  adminId: number,
  now: number,
): Promise<string> {
  const res = await decideEntitlement(env.DB, id, decision, adminId, now);
  if (!res.ok) return res.reason === "not_found" ? `#${id} not found.` : `#${id} already decided.`;
  await notifyUser(
    deps,
    res.row.tg_id,
    decision === "active" ? "Payment confirmed. Video unlocked." : "Payment rejected.",
  );
  return decision === "active" ? `Confirmed #${id}.` : `Rejected #${id}.`;
}

/** Text the user gets in the bot chat after an admin decision (best effort; the mini app polls too). */
export function topupDecisionMessage(
  decision: "confirmed" | "rejected",
  res: Extract<DecideTopupResult, { ok: true }>,
): string {
  if (decision === "rejected") {
    return "Admin မှ တောင်းဆိုမှုကို ပယ်ဖျက်ထားပါသည်။ ငွေလွှဲပြီးပါက ထပ်မံတောင်းဆိုနိုင်ပါသည်။";
  }
  const bonusLine =
    res.firstBonusMmk > 0
      ? `\n🎁 First top-up bonus: +${Math.floor(res.firstBonusMmk / 300)} Token added.`
      : "";
  if (res.purchase?.ok) return `Payment confirmed. Video unlocked.${bonusLine}`;
  if (res.purchase) {
    return `Payment confirmed. ${res.row.amount_mmk} MMK added to your balance. Balance: ${res.balanceAfterMmk} MMK.${bonusLine}`;
  }
  if (!res.row.video_id && isMembershipPayment(res.row.amount_mmk)) return "Membership confirmed. 30 days added.";
  return `Top-up confirmed. Balance: ${res.balanceAfterMmk} MMK.${bonusLine}`;
}

/** Sends the decision message to the paying user. Shared by the bot callbacks and the dashboard. */
export async function notifyTopupDecided(
  api: TgApi,
  decision: "confirmed" | "rejected",
  res: Extract<DecideTopupResult, { ok: true }>,
): Promise<void> {
  try {
    await api.sendMessage(res.row.tg_id, topupDecisionMessage(decision, res));
  } catch (err) {
    // user never started the main bot, or blocked it
    console.warn(
      "notify_user_failed",
      JSON.stringify({ tgId: res.row.tg_id, name: err instanceof Error ? err.name : "unknown" }),
    );
  }
}

async function applyTopupDecision(
  env: Env,
  deps: BotDeps,
  id: number,
  decision: "confirmed" | "rejected",
  adminId: number,
  now: number,
): Promise<string> {
  const res = await decideTopup(env.DB, id, decision, adminId, now);
  if (!res.ok) {
    if (res.reason === "not_found") return `Top-up #${id} not found.`;
    return res.status === "cancelled"
      ? `Top-up #${id} was auto-cancelled (10 min without a decision).`
      : `Top-up #${id} already decided.`;
  }
  await notifyTopupDecided(deps.api, decision, res);
  return decision === "confirmed" ? `Top-up #${id} confirmed.` : `Top-up #${id} rejected.`;
}

export async function handleUpdate(
  update: TgUpdate,
  env: Env,
  deps: BotDeps,
  now: number,
  origin: string,
): Promise<void> {
  const api = deps.api;
  if (update.callback_query) return handleCallback(update.callback_query, env, deps, now);

  if (update.pre_checkout_query) return handlePreCheckout(update.pre_checkout_query, env, deps, now);

  const msg = update.message;
  if (msg?.successful_payment && msg.from) {
    return handleStarPaid(msg.successful_payment, msg.from.id, env, deps, now);
  }
  if (!msg?.text || !msg.from || msg.chat.type !== "private") return;

  const [rawCmd, ...args] = msg.text.trim().split(/\s+/);
  if (!rawCmd?.startsWith("/")) return;
  const cmd = (rawCmd.split("@")[0] ?? "").toLowerCase();
  const chatId = msg.chat.id;
  const fromId = msg.from.id;
  const reply = async (text: string): Promise<void> => {
    await api.sendMessage(chatId, text);
  };

  // Public commands
  if (cmd === "/start") {
    // D156: count bot starters in Bot Stats even before they open the app.
    // Best effort — a failed upsert must never block the welcome.
    try {
      await recordBotStart(
        env.DB,
        { tgId: fromId, username: msg.from.username, firstName: msg.from.first_name },
        mainBotId(env),
        now,
      );
    } catch (err) {
      console.warn("record_bot_start_failed", err instanceof Error ? err.message : String(err));
    }
    // D155: Rich Welcome (A Full) with plain-text fallback inside sendWelcome.
    await sendWelcome(api, env.DB, chatId, fromId, now, env.MINI_APP_URL);
    return;
  }
  if (cmd === "/paysupport") return reply("Payment ပြဿနာရှိရင် Admin ကို ဆက်သွယ်ပါ။ ID: " + fromId);
  if (cmd === "/whoami") return reply(`ID: ${fromId}`);

  // Everything below is admin only. Non-admins get no reply, so the commands stay hidden.
  if (!isAdmin(fromId)) return;
  if (cmd === "/drm_check" && env.MINI_APP_URL) {
    const url = new URL("/drm-check.html", env.MINI_APP_URL).toString();
    await deps.api.sendMessage(fromId, "DRM check", { buttons: [[{ text: "Open", web_app: { url } }]] });
    return;
  }

  switch (cmd) {
    case "/admin":
      return reply(ADMIN_HELP);

    case "/pending": {
      const rows = await listPending(env.DB);
      const topups = await listPendingTopups(env.DB, now);
      if (rows.length === 0 && topups.length === 0) return reply("No pending payments.");
      for (const p of rows) {
        await api.sendMessage(chatId, formatPending(p), { buttons: pendingButtons(p.id) });
      }
      if (topups.length > 0) {
        await api.sendMessage(chatId, "Pending top-ups:");
        for (const t of topups) {
          await api.sendMessage(chatId, formatPendingTopup(t), { buttons: topupButtons(t.id) });
        }
      }
      return;
    }

    case "/confirm":
    case "/reject": {
      const id = parseId(args[0]);
      if (!id) return reply(`Usage: ${cmd} <id>`);
      return reply(await decide(env, deps, id, cmd === "/confirm" ? "active" : "rejected", fromId, now));
    }

    case "/tconfirm":
    case "/treject": {
      const id = parseId(args[0]);
      if (!id) return reply(`Usage: ${cmd} <id>`);
      return reply(
        await applyTopupDecision(env, deps, id, cmd === "/tconfirm" ? "confirmed" : "rejected", fromId, now),
      );
    }

    case "/ban":
    case "/unban": {
      const tgId = parseId(args[0]);
      if (!tgId) return reply(`Usage: ${cmd} <tg_id>`);
      const changed = await setBanned(env.DB, tgId, cmd === "/ban");
      if (!changed) return reply("User not found.");
      return reply(cmd === "/ban" ? `Banned ${tgId}.` : `Unbanned ${tgId}.`);
    }

    case "/user": {
      const tgId = parseId(args[0]);
      if (!tgId) return reply("Usage: /user <tg_id>");
      const u = await getUserSummary(env.DB, tgId);
      if (!u) return reply("User not found.");
      return reply(
        [
          who(u.username, u.tg_id),
          `Age confirmed: ${u.age_confirmed_at ? "yes" : "no"}`,
          `Banned: ${u.is_banned ? "yes" : "no"}`,
          `Via bot: ${u.last_bot_id ?? "-"}`,
          `Balance: ${u.balance_mmk} MMK`,
          `Active: ${u.active}  Pending: ${u.pending}`,
        ].join("\n"),
      );
    }

    case "/stats": {
      const s = await getStats(env.DB);
      return reply(
        `Users ${s.users}\nPending ${s.pending}\nPending top-ups ${s.pendingTopups}\nActive ${s.active}\nVideos ${s.videos}`,
      );
    }

    case "/add_bots": {
      // One bot per line: "<bot_id> [@username]". A pasted token is deleted from the chat.
      const rawLines = msg.text.split("\n");
      rawLines[0] = (rawLines[0] ?? "").replace(/^\/add_bots(@\w+)?/i, "");
      let note = "";
      if (/\d{6,12}:[A-Za-z0-9_-]{30,}/.test(msg.text)) {
        try {
          await api.deleteMessage(chatId, msg.message_id);
        } catch {
          note = "\nCould not delete your message. Delete it manually.";
        }
      }
      const out = await addBots(env, origin, now, fromId, rawLines);
      return reply(out.join("\n") + note);
    }

    case "/bots":
      return reply(await listBotsText(env, origin));

    case "/remove_bot": {
      const botId = parseId(args[0]);
      if (!botId) return reply("Usage: /remove_bot <bot_id>");
      return reply(await removeBot(env, now, botId));
    }

    case "/sync_menu":
      return reply((await syncMenus(env, deps, origin)).join("\n"));

    default:
      return;
  }
}

type TgCallback = NonNullable<TgUpdate["callback_query"]>;

/**
 * Answers the tap and rewrites the message with the outcome. Editing without reply_markup removes
 * the buttons, so a second tap is impossible (and the decision itself is idempotent anyway).
 * `api` must be the bot that OWNS the message: the main bot for tc:/tr:, the shared bot for ps_*.
 */
async function finishCallback(api: NoticeApi, cb: TgCallback, id: number, result: string): Promise<void> {
  await api.answerCallbackQuery(cb.id, result);
  if (cb.message) {
    try {
      await api.editMessageText(cb.message.chat.id, cb.message.message_id, `${cb.message.text ?? `#${id}`}\n\n${result} (${cb.from.id})`);
    } catch (err) {
      // message may be unchanged or too old to edit; the decision itself already applied
      console.warn(
        "callback_edit_failed",
        JSON.stringify({ entitlementId: id, name: err instanceof Error ? err.name : "unknown" }),
      );
    }
  }
}

async function handleCallback(
  cb: TgCallback,
  env: Env,
  deps: BotDeps,
  now: number,
): Promise<void> {
  const api = deps.api;
  if (!isAdmin(cb.from.id)) {
    await api.answerCallbackQuery(cb.id);
    return;
  }

  const match = /^(cf|rj|tc|tr):(\d{1,12})$/.exec(cb.data ?? "");
  if (!match) {
    await api.answerCallbackQuery(cb.id);
    return;
  }
  const prefix = match[1] ?? "";
  const id = Number(match[2]);
  const result =
    prefix === "cf" || prefix === "rj"
      ? await decide(env, deps, id, prefix === "cf" ? "active" : "rejected", cb.from.id, now)
      : await applyTopupDecision(env, deps, id, prefix === "tc" ? "confirmed" : "rejected", cb.from.id, now);

  await finishCallback(api, cb, id, result);
}

/**
 * An admin tap on the payment notice, forwarded by admin-router (ps_ok:/ps_no:). The router only
 * routes; the admin check, the decision and the idempotency live here. The paying user is told
 * through the main bot (deps.api), while the tap is answered and the notice edited through the
 * shared bot (deps.routerApi), because that bot owns the message.
 */
export async function handleRouterCallback(
  cb: TgCallback,
  env: Env,
  deps: BotDeps,
  now: number,
): Promise<void> {
  const api = deps.routerApi;
  if (!api) {
    console.error("admin_router_bot_not_configured", JSON.stringify({ action: "tap" }));
    return;
  }
  // Non-admins get no reply, so the buttons stay hidden (rule 13).
  if (!isAdmin(cb.from.id)) {
    await api.answerCallbackQuery(cb.id);
    return;
  }
  const match = ROUTER_CB_RE.exec(cb.data ?? "");
  if (!match) {
    await api.answerCallbackQuery(cb.id);
    return;
  }
  const id = Number(match[2]);
  const result = await applyTopupDecision(
    env,
    deps,
    id,
    match[1] === "ps_ok" ? "confirmed" : "rejected",
    cb.from.id,
    now,
  );
  await finishCallback(api, cb, id, result);
}
