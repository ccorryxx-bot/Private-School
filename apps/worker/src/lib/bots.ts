import type { Env } from "../env";
import { decryptSecret } from "./crypto";

const STRICT_TOKEN = /^\d{6,12}:[A-Za-z0-9_-]{30,60}$/;

/** Format check for tokens pasted by an admin. */
export function looksLikeToken(token: string): boolean {
  return STRICT_TOKEN.test(token);
}

/** Bot id = numeric part before the colon. Lenient on purpose, also used for the main token. */
export function botIdOf(token: string): number | null {
  const m = /^(\d{1,15}):/.exec(token);
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function mainBotId(env: Env): number {
  return botIdOf(env.BOT_TOKEN) ?? 0;
}

export function encKeyMaterial(env: Env): string {
  return env.TOKEN_ENC_KEY ? env.TOKEN_ENC_KEY : env.BOT_TOKEN;
}

export type BotStatus = "active" | "disabled" | "dead";

export interface BotRow {
  bot_id: number;
  username: string;
  token_enc: string;
  status: BotStatus;
  added_by: number;
  created_at: number;
  updated_at: number;
}

// Decrypted tokens are cached per isolate for a short time (keyed by DB handle).
const CACHE_TTL_MS = 60_000;
const caches = new WeakMap<object, Map<number, { token: string; exp: number }>>();

function cacheFor(env: Env) {
  let c = caches.get(env.DB as object);
  if (!c) {
    c = new Map();
    caches.set(env.DB as object, c);
  }
  return c;
}

export function invalidateBot(env: Env, botId: number): void {
  cacheFor(env).delete(botId);
}

/** Token of the main bot or of an active extra bot. Null for unknown, disabled or dead bots. */
export async function getBotToken(env: Env, botId: number): Promise<string | null> {
  if (botId === mainBotId(env)) return env.BOT_TOKEN;

  const cache = cacheFor(env);
  const hit = cache.get(botId);
  if (hit && hit.exp > Date.now()) return hit.token;

  const row = await env.DB.prepare("SELECT token_enc FROM bots WHERE bot_id = ?1 AND status = 'active'")
    .bind(botId)
    .first<{ token_enc: string }>();
  if (!row) return null;
  const token = await decryptSecret(encKeyMaterial(env), String(botId), row.token_enc);
  if (!token) return null;
  cache.set(botId, { token, exp: Date.now() + CACHE_TTL_MS });
  return token;
}

export async function getBotRow(db: D1Database, botId: number): Promise<BotRow | null> {
  return db.prepare("SELECT * FROM bots WHERE bot_id = ?1").bind(botId).first<BotRow>();
}

export async function listBots(db: D1Database): Promise<BotRow[]> {
  const res = await db.prepare("SELECT * FROM bots ORDER BY created_at ASC, bot_id ASC").all<BotRow>();
  return res.results;
}

export async function countActiveBots(db: D1Database): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) AS n FROM bots WHERE status = 'active'").first<{ n: number }>();
  return row?.n ?? 0;
}

export async function upsertBot(
  db: D1Database,
  bot: { botId: number; username: string; tokenEnc: string; addedBy: number; now: number },
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO bots (bot_id, username, token_enc, status, added_by, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'active', ?4, ?5, ?5)
       ON CONFLICT (bot_id) DO UPDATE SET
         username = excluded.username, token_enc = excluded.token_enc, status = 'active',
         added_by = excluded.added_by, updated_at = excluded.updated_at`,
    )
    .bind(bot.botId, bot.username, bot.tokenEnc, bot.addedBy, bot.now)
    .run();
}

export async function setBotStatus(
  db: D1Database,
  botId: number,
  status: BotStatus,
  now: number,
): Promise<boolean> {
  const res = await db
    .prepare("UPDATE bots SET status = ?1, updated_at = ?2 WHERE bot_id = ?3 AND status != ?1")
    .bind(status, now, botId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}
