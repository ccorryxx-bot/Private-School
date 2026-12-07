import { MAX_BOTS_TOTAL } from "../config";
import type { Env } from "../env";
import {
  botIdOf,
  countActiveBots,
  encKeyMaterial,
  getBotRow,
  getBotToken,
  invalidateBot,
  listBots,
  looksLikeToken,
  mainBotId,
  setBotStatus,
  upsertBot,
} from "../lib/bots";
import { encryptSecret } from "../lib/crypto";
import { botWebhookSecrets } from "../lib/secrets";
import type { TgUpdate } from "./handlers";
import type { TgApi } from "./tg-api";

export interface BotDeps {
  api: TgApi;
  apiFor(token: string): TgApi;
}

const MAX_TOKENS_PER_MESSAGE = 5;

/** Mini app URL for one bot. The bot id tells the Worker which token verifies initData. */
export function miniAppUrl(env: Env, botId: number): string | null {
  if (!env.MINI_APP_URL) return null;
  try {
    const u = new URL(env.MINI_APP_URL);
    u.searchParams.set("b", String(botId));
    return u.toString();
  } catch {
    return null;
  }
}

/** /add_bots <token> [<token> ...]  Returns reply lines. Tokens are never echoed. */
export async function addBots(
  env: Env,
  deps: BotDeps,
  origin: string,
  now: number,
  adminId: number,
  tokens: string[],
): Promise<string[]> {
  if (tokens.length === 0) return ["Usage: /add_bots <token> [<token> ...]"];
  const lines: string[] = [];
  if (tokens.length > MAX_TOKENS_PER_MESSAGE) {
    lines.push(`Only the first ${MAX_TOKENS_PER_MESSAGE} tokens are processed.`);
  }

  for (const token of tokens.slice(0, MAX_TOKENS_PER_MESSAGE)) {
    const id = botIdOf(token);
    if (!id || !looksLikeToken(token)) {
      lines.push("Invalid token format.");
      continue;
    }
    if (id === mainBotId(env)) {
      lines.push("That is the main bot.");
      continue;
    }

    const existing = await getBotRow(env.DB, id);
    if (existing?.status === "active") {
      lines.push(`@${existing.username} already added.`);
      continue;
    }
    if (1 + (await countActiveBots(env.DB)) >= MAX_BOTS_TOTAL) {
      lines.push(`Limit reached (${MAX_BOTS_TOTAL} bots including main).`);
      continue;
    }

    const api = deps.apiFor(token);
    let me: { id: number; username: string };
    try {
      me = await api.getMe();
    } catch {
      lines.push(`Token for bot ${id} rejected by Telegram.`);
      continue;
    }
    if (me.id !== id) {
      lines.push("Token mismatch.");
      continue;
    }

    const tokenEnc = await encryptSecret(encKeyMaterial(env), String(id), token);
    await upsertBot(env.DB, { botId: id, username: me.username, tokenEnc, addedBy: adminId, now });
    invalidateBot(env, id);

    const warnings: string[] = [];
    const secrets = await botWebhookSecrets(env, id);
    try {
      await api.setWebhook(`${origin}/tg/bot/${id}/${secrets.path}`, secrets.header);
    } catch {
      warnings.push("webhook failed");
    }
    const url = miniAppUrl(env, id);
    if (url) {
      try {
        await api.setChatMenuButton(url, "Open");
      } catch {
        warnings.push("menu button failed");
      }
    } else {
      warnings.push("menu button skipped (MINI_APP_URL not set)");
    }
    try {
      await api.setMyCommands([{ command: "start", description: "Open Private School" }]);
    } catch {
      warnings.push("commands failed");
    }
    lines.push(`Added @${me.username} (${id})${warnings.length ? `. ${warnings.join(", ")}.` : "."}`);
  }
  return lines;
}

export async function listBotsText(env: Env): Promise<string> {
  const rows = await listBots(env.DB);
  const active = rows.filter((r) => r.status === "active").length;
  const out = [`Bots ${1 + active}/${MAX_BOTS_TOTAL}`, `Main  ${mainBotId(env)}  active`];
  for (const r of rows) out.push(`@${r.username}  ${r.bot_id}  ${r.status}`);
  return out.join("\n");
}

export async function removeBot(
  env: Env,
  deps: BotDeps,
  now: number,
  botId: number,
): Promise<string> {
  if (botId === mainBotId(env)) return "Main bot cannot be removed.";
  const row = await getBotRow(env.DB, botId);
  if (!row) return "Bot not found.";
  if (row.status === "disabled") return `@${row.username} already disabled.`;

  const token = await getBotToken(env, botId);
  await setBotStatus(env.DB, botId, "disabled", now);
  invalidateBot(env, botId);
  if (token) {
    try {
      await deps.apiFor(token).deleteWebhook();
    } catch {
      // best effort; the Worker already rejects updates for a disabled bot
    }
  }
  return `Disabled @${row.username}.`;
}

/** Extra bots only open the mini app. No admin commands are reachable through them. */
export async function handleSecondaryUpdate(
  update: TgUpdate,
  env: Env,
  api: TgApi,
  botId: number,
): Promise<void> {
  const msg = update.message;
  if (!msg?.text || msg.chat.type !== "private") return;
  const cmd = (msg.text.trim().split(/\s+/)[0] ?? "").split("@")[0]?.toLowerCase();
  if (cmd !== "/start") return;

  const url = miniAppUrl(env, botId);
  if (url) {
    await api.sendMessage(msg.chat.id, "Private School.", {
      buttons: [[{ text: "Open", web_app: { url } }]],
    });
  } else {
    await api.sendMessage(msg.chat.id, "Private School.");
  }
}
