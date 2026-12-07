import type { Env } from "../env";
import { requireUser, toPublicUser, type UserRow } from "../lib/guard";
import { HttpError, json, parsePositiveInt, readJson } from "../lib/http";
import { sessionSecret } from "../lib/secrets";
import { issueSession } from "../lib/session";
import { verifyInitData } from "../lib/telegram";

/** POST /api/auth  { initData } -> { token, expiresAt, user } */
export async function handleAuth(req: Request, env: Env, now: number): Promise<Response> {
  const body = await readJson(req);
  const initData = typeof body.initData === "string" ? body.initData : "";
  const maxAge = parsePositiveInt(env.INIT_DATA_MAX_AGE_SEC, 3600);

  const result = await verifyInitData(initData, env.BOT_TOKEN, now, maxAge);
  if (!result.ok) {
    console.warn("auth_rejected", result.reason);
    throw new HttpError(401, "invalid_init_data");
  }

  const row = await env.DB.prepare(
    `INSERT INTO users (tg_id, username, first_seen_at)
     VALUES (?1, ?2, ?3)
     ON CONFLICT (tg_id) DO UPDATE SET username = excluded.username
     RETURNING tg_id, username, age_confirmed_at, is_banned`,
  )
    .bind(result.user.id, result.user.username ?? null, now)
    .first<UserRow>();
  if (!row) throw new HttpError(500, "user_upsert_failed");
  if (row.is_banned) throw new HttpError(403, "banned");

  const { token, claims } = await issueSession(row.tg_id, now, await sessionSecret(env));
  return json({ token, expiresAt: claims.exp, user: toPublicUser(row) });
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

/** GET /api/me -> { user } */
export async function handleMe(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  return json({ user: toPublicUser(user) });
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
