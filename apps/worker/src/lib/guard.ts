import type { Env } from "../env";
import { HttpError } from "./http";
import { sessionSecret } from "./secrets";
import { verifySession, type SessionClaims } from "./session";

export interface UserRow {
  tg_id: number;
  username: string | null;
  age_confirmed_at: number | null;
  is_banned: number;
  last_bot_id: number | null;
  balance_mmk: number;
}

export interface PublicUser {
  id: number;
  username: string | null;
  ageConfirmed: boolean;
  balanceMmk: number;
}

export function toPublicUser(row: UserRow): PublicUser {
  return {
    id: row.tg_id,
    username: row.username,
    ageConfirmed: row.age_confirmed_at !== null,
    balanceMmk: row.balance_mmk,
  };
}

/** Resolves the caller from the Bearer session token. Every protected route starts here. */
export async function requireUser(
  req: Request,
  env: Env,
  now: number,
): Promise<{ claims: SessionClaims; user: UserRow }> {
  const match = /^Bearer (.+)$/.exec(req.headers.get("Authorization") ?? "");
  if (!match?.[1]) throw new HttpError(401, "unauthorized");

  const claims = await verifySession(match[1], await sessionSecret(env), now);
  if (!claims) throw new HttpError(401, "unauthorized");

  const user = await env.DB.prepare(
    "SELECT tg_id, username, age_confirmed_at, is_banned, last_bot_id, balance_mmk FROM users WHERE tg_id = ?1",
  )
    .bind(claims.u)
    .first<UserRow>();
  if (!user) throw new HttpError(401, "unauthorized");
  if (user.is_banned) throw new HttpError(403, "banned");

  return { claims, user };
}
