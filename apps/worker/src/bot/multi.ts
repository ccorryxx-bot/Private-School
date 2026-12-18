import { MAX_BOTS_TOTAL } from "../config";
import type { Env } from "../env";
import { countActiveBots, disableBot, getBotRow, listBots, mainBotId, upsertBot } from "../lib/bots";

export interface BotDeps {
  api: import("./tg-api").TgApi;
  /** Client for the shared admin bot via admin-router. Null/absent when the ROUTER binding or secret is missing. */
  routerApi?: import("./tg-api").NoticeApi | null;
}

const MAX_LINES_PER_MESSAGE = 10;
const TOKEN_LIKE = /\d{6,12}:[A-Za-z0-9_-]{30,}/;

/** Mini app entry for one bot. `b` tells the Worker which registered bot id to expect in initData. */
export function miniAppUrl(env: Env, origin: string, botId: number): string {
  const u = new URL(env.MINI_APP_URL || `${origin}/`);
  u.searchParams.set("b", String(botId));
  return u.toString();
}

/**
 * /add_bots, one bot per line: `<bot_id> [@username]`.
 * Registers ids only. A token is never needed, stored, or used: the owning system keeps its webhook.
 */
export async function addBots(
  env: Env,
  origin: string,
  now: number,
  adminId: number,
  lines: string[],
): Promise<string[]> {
  const rows = lines.map((l) => l.trim()).filter(Boolean);
  if (rows.length === 0) return ["Usage: /add_bots <bot_id> [@username]  (one bot per line)"];

  const out: string[] = [];
  if (rows.length > MAX_LINES_PER_MESSAGE) out.push(`Only the first ${MAX_LINES_PER_MESSAGE} lines are processed.`);

  for (const row of rows.slice(0, MAX_LINES_PER_MESSAGE)) {
    if (TOKEN_LIKE.test(row)) {
      out.push("That looks like a token. Tokens are not needed. Send the bot id only.");
      continue;
    }
    const [idRaw = "", nameRaw = ""] = row.split(/\s+/);
    if (!/^\d{6,15}$/.test(idRaw)) {
      out.push(`Invalid bot id: ${idRaw.slice(0, 20)}`);
      continue;
    }
    const id = Number(idRaw);
    if (!Number.isSafeInteger(id)) {
      out.push(`Invalid bot id: ${idRaw.slice(0, 20)}`);
      continue;
    }
    const username = nameRaw.replace(/^@/, "");
    if (username && !/^[A-Za-z0-9_]{3,32}$/.test(username)) {
      out.push(`Invalid username: ${nameRaw.slice(0, 40)}`);
      continue;
    }
    if (id === mainBotId(env)) {
      out.push("That is the main bot.");
      continue;
    }

    const existing = await getBotRow(env.DB, id);
    if (existing?.status === "active") {
      out.push(`${id} already added.`);
      continue;
    }
    if (1 + (await countActiveBots(env.DB)) >= MAX_BOTS_TOTAL) {
      out.push(`Limit reached (${MAX_BOTS_TOTAL} bots including main).`);
      continue;
    }

    await upsertBot(env.DB, { botId: id, username, addedBy: adminId, now });
    const label = username || existing?.username || "";
    out.push(`Added ${id}${label ? ` @${label}` : ""}\n${miniAppUrl(env, origin, id)}`);
  }
  return out;
}

export async function listBotsText(env: Env, origin: string): Promise<string> {
  const rows = await listBots(env.DB);
  const active = rows.filter((r) => r.status === "active").length;
  const out = [`Bots ${1 + active}/${MAX_BOTS_TOTAL}`, `Main  ${mainBotId(env)}  active`];
  for (const r of rows) {
    out.push(`${r.bot_id}${r.username ? ` @${r.username}` : ""}  ${r.status}  users ${r.users}`);
    if (r.status === "active") out.push(`  ${miniAppUrl(env, origin, r.bot_id)}`);
  }
  return out.join("\n");
}

/** Disables only our side. Telegram is never called: the bot's webhook belongs to its own system. */
export async function removeBot(env: Env, now: number, botId: number): Promise<string> {
  if (botId === mainBotId(env)) return "Main bot cannot be removed.";
  const row = await getBotRow(env.DB, botId);
  if (!row) return "Bot not found.";
  if (row.status === "disabled") return `${botId} already disabled.`;
  await disableBot(env.DB, botId, now);
  return `Disabled ${botId}. Telegram was not touched.`;
}
