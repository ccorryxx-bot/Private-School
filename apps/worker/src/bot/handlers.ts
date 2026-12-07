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
import { getBotToken, invalidateBot, mainBotId, setBotStatus } from "../lib/bots";
import { addBots, listBotsText, removeBot, type BotDeps } from "./multi";
import { TgApiError, type TgApi } from "./tg-api";

export interface TgUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: { id: number; username?: string };
    chat: { id: number; type: string };
    text?: string;
  };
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
  "/user <tg_id>",
  "/ban <tg_id>",
  "/unban <tg_id>",
  "/stats",
  "/add_bots <token> ...",
  "/bots",
  "/remove_bot <bot_id>",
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
    } catch {
      // one unreachable admin must not block the others
    }
  }
}

/**
 * Sends through the bot the user came in with (they have a chat with it), then falls back to the main bot.
 * A 401 from an extra bot means the token was revoked or the bot was banned: mark it dead and tell the admins.
 */
async function notifyUser(
  env: Env,
  deps: BotDeps,
  tgId: number,
  botId: number | null,
  text: string,
  now: number,
): Promise<void> {
  const main = mainBotId(env);
  const routes: (number | null)[] = botId && botId !== main ? [botId, null] : [null];

  for (const route of routes) {
    let api: TgApi | null = deps.api;
    if (route !== null) {
      const token = await getBotToken(env, route);
      api = token ? deps.apiFor(token) : null;
    }
    if (!api) continue;
    try {
      await api.sendMessage(tgId, text);
      return;
    } catch (err) {
      if (route !== null && err instanceof TgApiError && err.code === 401) {
        await setBotStatus(env.DB, route, "dead", now);
        invalidateBot(env, route); // stop accepting logins through it immediately
        for (const adminId of ADMIN_IDS) {
          try {
            await deps.api.sendMessage(adminId, `Bot ${route} is dead (token rejected).`);
          } catch {
            // ignore
          }
        }
      }
    }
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
    env,
    deps,
    res.row.tg_id,
    res.row.bot_id,
    decision === "active" ? "Payment confirmed. Video unlocked." : "Payment rejected.",
    now,
  );
  return decision === "active" ? `Confirmed #${id}.` : `Rejected #${id}.`;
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

  const msg = update.message;
  if (!msg?.text || !msg.from || msg.chat.type !== "private") return;

  const [rawCmd, ...args] = msg.text.trim().split(/\s+/);
  if (!rawCmd?.startsWith("/")) return;
  const cmd = (rawCmd.split("@")[0] ?? "").toLowerCase();
  const chatId = msg.chat.id;
  const fromId = msg.from.id;
  const reply = (text: string) => api.sendMessage(chatId, text);

  // Public commands
  if (cmd === "/start") {
    if (env.MINI_APP_URL) {
      await api.sendMessage(chatId, "Private School.", {
        buttons: [[{ text: "Open", web_app: { url: env.MINI_APP_URL } }]],
      });
    } else {
      await reply("Private School.");
    }
    return;
  }
  if (cmd === "/whoami") return reply(`ID: ${fromId}`);

  // Everything below is admin only. Non-admins get no reply, so the commands stay hidden.
  if (!isAdmin(fromId)) return;

  switch (cmd) {
    case "/admin":
      return reply(ADMIN_HELP);

    case "/pending": {
      const rows = await listPending(env.DB);
      if (rows.length === 0) return reply("No pending payments.");
      for (const p of rows) {
        await api.sendMessage(chatId, formatPending(p), { buttons: pendingButtons(p.id) });
      }
      return;
    }

    case "/confirm":
    case "/reject": {
      const id = parseId(args[0]);
      if (!id) return reply(`Usage: ${cmd} <id>`);
      return reply(await decide(env, deps, id, cmd === "/confirm" ? "active" : "rejected", fromId, now));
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
          `Active: ${u.active}  Pending: ${u.pending}`,
        ].join("\n"),
      );
    }

    case "/stats": {
      const s = await getStats(env.DB);
      return reply(`Users ${s.users}\nPending ${s.pending}\nActive ${s.active}\nVideos ${s.videos}`);
    }

    case "/add_bots": {
      // The message holds secrets. Delete it first, whatever happens next.
      let deleted = true;
      try {
        await api.deleteMessage(chatId, msg.message_id);
      } catch {
        deleted = false;
      }
      const lines = await addBots(env, deps, origin, now, fromId, args);
      if (!deleted) lines.push("Could not delete your message. Delete it manually.");
      return reply(lines.join("\n"));
    }

    case "/bots":
      return reply(await listBotsText(env));

    case "/remove_bot": {
      const botId = parseId(args[0]);
      if (!botId) return reply("Usage: /remove_bot <bot_id>");
      return reply(await removeBot(env, deps, now, botId));
    }

    default:
      return;
  }
}

async function handleCallback(
  cb: NonNullable<TgUpdate["callback_query"]>,
  env: Env,
  deps: BotDeps,
  now: number,
): Promise<void> {
  const api = deps.api;
  if (!isAdmin(cb.from.id)) {
    await api.answerCallbackQuery(cb.id);
    return;
  }

  const match = /^(cf|rj):(\d{1,12})$/.exec(cb.data ?? "");
  if (!match) {
    await api.answerCallbackQuery(cb.id);
    return;
  }
  const id = Number(match[2]);
  const decision = match[1] === "cf" ? "active" : "rejected";
  const result = await decide(env, deps, id, decision, cb.from.id, now);

  await api.answerCallbackQuery(cb.id, result);
  if (cb.message) {
    try {
      await api.editMessageText(cb.message.chat.id, cb.message.message_id, `${cb.message.text ?? `#${id}`}\n\n${result} (${cb.from.id})`);
    } catch {
      // message may be unchanged or too old to edit
    }
  }
}
