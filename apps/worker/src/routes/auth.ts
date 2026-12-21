import type { Env } from "../env";
import { isActiveBot, mainBotId } from "../lib/bots";
import { isAdmin } from "../config";
import { requireUser, toPublicUser, type UserRow } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import { rotateOnShow } from "../lib/onshow";
import { sessionSecret } from "../lib/secrets";
import { issueSession } from "../lib/session";
import { TELEGRAM_PUBLIC_KEY_PROD, verifyInitData, verifyInitDataSignature } from "../lib/telegram";

/**
 * Tester-only player seek (D19): true when the verified Telegram id is in
 * `SEEK_TESTER_USER_IDS`. Env-driven (the miniapp must never hardcode ids);
 * absent/empty/invalid entries mean nobody. This is a UI flag only — it
 * grants no entitlement and no stream byte-limit bypass.
 */
export function canUserSeek(env: Env, tgId: number): boolean {
  const raw = env.SEEK_TESTER_USER_IDS;
  if (!raw) return false;
  const ids = new Set(
    raw
      .split(",")
      .map((part) => Number(part.trim()))
      .filter((n) => Number.isSafeInteger(n) && n > 0),
  );
  return ids.has(tgId);
}

/** POST /api/auth  { initData } -> { token, expiresAt, user, canSeek } */
export async function handleAuth(req: Request, env: Env, now: number): Promise<Response> {
  const body = await readJson(req);
  const initData = typeof body.initData === "string" ? body.initData : "";

  // Which bot opened the mini app? Default: main (verified with the token hash).
  // A registered extra bot is verified by Telegram's Ed25519 signature over its id. No token involved.
  const mainId = mainBotId(env);
  const pubKey = env.TG_PUBKEY || TELEGRAM_PUBLIC_KEY_PROD;
  let botId = mainId;
  let viaExtra = false;
  if (body.botId !== undefined) {
    const requested = Number(body.botId);
    if (!Number.isSafeInteger(requested) || requested <= 0) throw new HttpError(401, "invalid_init_data");
    if (requested !== mainId) {
      if (!(await isActiveBot(env.DB, requested))) throw new HttpError(401, "invalid_init_data");
      botId = requested;
      viaExtra = true;
    }
  }

  const result = viaExtra
    ? await verifyInitDataSignature(initData, botId, now, pubKey)
    : await verifyInitData(initData, env.BOT_TOKEN, now);
  if (!result.ok) {
    console.warn("auth_rejected", result.reason);
    throw new HttpError(401, "invalid_init_data");
  }

  const row = await env.DB.prepare(
    `INSERT INTO users (tg_id, username, first_seen_at, first_bot_id, last_bot_id, first_name)
     VALUES (?1, ?2, ?3, ?4, ?4, ?5)
     ON CONFLICT (tg_id) DO UPDATE SET
       username = excluded.username,
       first_name = COALESCE(excluded.first_name, users.first_name),
       last_bot_id = excluded.last_bot_id,
       first_bot_id = COALESCE(users.first_bot_id, excluded.first_bot_id)
     RETURNING tg_id, username, age_confirmed_at, is_banned`,
  )
    .bind(result.user.id, result.user.username ?? null, now, botId, result.user.first_name ?? null)
    .first<UserRow>();
  if (!row) throw new HttpError(500, "user_upsert_failed");
  if (row.is_banned) throw new HttpError(403, "banned");

  // A login is a new visit: rotate this user's On Show rooms (D62). Never blocks the login.
  try {
    await rotateOnShow(env.DB, row.tg_id, now);
  } catch (err) {
    console.warn("on_show_rotate_failed", err instanceof Error ? err.message : String(err));
  }

  const { token, claims } = await issueSession(row.tg_id, now, await sessionSecret(env));
  // Admins also get a self-test: does Telegram's signature check pass for the main bot's real initData?
  // This proves the token-free path before any extra bot relies on it.
  let diag: { signature: string } | undefined;
  if (isAdmin(row.tg_id) && !viaExtra) {
    const sig = await verifyInitDataSignature(initData, mainId, now, pubKey);
    diag = { signature: sig.ok ? "ok" : sig.reason };
  }
  return json({
    token,
    expiresAt: claims.exp,
    user: toPublicUser(row),
    canSeek: canUserSeek(env, row.tg_id),
    isAdmin: isAdmin(row.tg_id),
    ...(diag ? { diag } : {}),
  });
}

/** POST /api/session/refresh -> { token, expiresAt } (keeps the original login time) */
export async function handleRefresh(req: Request, env: Env, now: number): Promise<Response> {
  const { claims, user } = await requireUser(req, env, now);
  const { token, claims: next } = await issueSession(
    user.tg_id,
    now,
    await sessionSecret(env),
    claims.oiat,
  );
  return json({ token, expiresAt: next.exp });
}

/** GET /api/me -> { user, canSeek, isAdmin } (both additive; D19 tester seek, admin = may open closed rooms and skips the content guard) */
export async function handleMe(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  return json({ user: toPublicUser(user), canSeek: canUserSeek(env, user.tg_id), isAdmin: isAdmin(user.tg_id) });
}

/** POST /api/age-confirm  { confirmed: true } -> { ageConfirmed: true } */
export async function handleAgeConfirm(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const body = await readJson(req);
  if (body.confirmed !== true) throw new HttpError(400, "bad_request");

  await env.DB.prepare(
    "UPDATE users SET age_confirmed_at = COALESCE(age_confirmed_at, ?1) WHERE tg_id = ?2",
  )
    .bind(now, user.tg_id)
    .run();
  return json({ ageConfirmed: true });
}
