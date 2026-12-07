import type { Env } from "../env";

/** Bot id = numeric part before the colon of a token. Used for the main bot only. */
export function botIdOf(token: string): number | null {
  const m = /^(\d{1,15}):/.exec(token);
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function mainBotId(env: Env): number {
  return botIdOf(env.BOT_TOKEN) ?? 0;
}

export type BotStatus = "active" | "disabled";

export interface BotRow {
  bot_id: number;
  username: string;
  status: BotStatus;
  added_by: number;
  created_at: number;
  updated_at: number;
}

export interface BotListRow {
  bot_id: number;
  username: string;
  status: BotStatus;
  users: number;
}

/** Extra bots are an allowlist of ids. Telegram signs initData with the bot id, we only check it is registered. */
export async function isActiveBot(db: D1Database, botId: number): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM bots WHERE bot_id = ?1 AND status = 'active'")
    .bind(botId)
    .first<{ ok: number }>();
  return row !== null;
}

export async function getBotRow(db: D1Database, botId: number): Promise<BotRow | null> {
  return db.prepare("SELECT * FROM bots WHERE bot_id = ?1").bind(botId).first<BotRow>();
}

export async function listBots(db: D1Database): Promise<BotListRow[]> {
  const res = await db
    .prepare(
      `SELECT b.bot_id, b.username, b.status,
              (SELECT COUNT(*) FROM users u WHERE u.last_bot_id = b.bot_id) AS users
         FROM bots b ORDER BY b.created_at ASC, b.bot_id ASC`,
    )
    .all<BotListRow>();
  return res.results;
}

export async function countActiveBots(db: D1Database): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM bots WHERE status = 'active'").first<{ n: number }>();
  return row?.n ?? 0;
}

export async function upsertBot(
  db: D1Database,
  bot: { botId: number; username: string; addedBy: number; now: number },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO bots (bot_id, username, status, added_by, created_at, updated_at)
       VALUES (?1, ?2, 'active', ?3, ?4, ?4)
       ON CONFLICT (bot_id) DO UPDATE SET
         username = CASE WHEN excluded.username != '' THEN excluded.username ELSE bots.username END,
         status = 'active', added_by = excluded.added_by, updated_at = excluded.updated_at`,
    )
    .bind(bot.botId, bot.username, bot.addedBy, bot.now)
    .run();
}

export async function disableBot(db: D1Database, botId: number, now: number): Promise<boolean> {
  const res = await db
    .prepare("UPDATE bots SET status = 'disabled', updated_at = ?1 WHERE bot_id = ?2 AND status = 'active'")
    .bind(now, botId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}
