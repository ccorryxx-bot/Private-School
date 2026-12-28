import type { Env } from "../env";
import { HttpError } from "./http";
import { sessionSecret } from "./secrets";
import { verifySession, type SessionClaims } from "./session";

export interface UserRow {
  member_until: number;
  /** D120 All-Access Pass expiry (epoch sec); 0 = never bought. */
  pass_until: number;
  tg_id: number;
  username: string | null;
  /** D145: display-name snapshot for support history; absent on the auth upsert row. */
  first_name?: string | null;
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

const USER_SQL =
  "SELECT tg_id, username, first_name, age_confirmed_at, is_banned, last_bot_id, balance_mmk, member_until, pass_until FROM users WHERE tg_id = ?1";

/** Checks the Bearer session token (no database involved). */
async function sessionClaims(req: Request, env: Env, now: number): Promise<SessionClaims> {
  const match = /^Bearer (.+)$/.exec(req.headers.get("Authorization") ?? "");
  if (!match?.[1]) throw new HttpError(401, "unauthorized");
  const claims = await verifySession(match[1], await sessionSecret(env), now);
  if (!claims) throw new HttpError(401, "unauthorized");
  return claims;
}

function checkedUser(user: UserRow | null | undefined): UserRow {
  if (!user) throw new HttpError(401, "unauthorized");
  if (user.is_banned) throw new HttpError(403, "banned");
  return user;
}

/** Resolves the caller from the Bearer session token. Every protected route starts here. */
export async function requireUser(
  req: Request,
  env: Env,
  now: number,
): Promise<{ claims: SessionClaims; user: UserRow }> {
  const claims = await sessionClaims(req, env, now);
  const user = await env.DB.prepare(USER_SQL).bind(claims.u).first<UserRow>();
  return { claims, user: checkedUser(user) };
}

/**
 * requireUser plus the route's own reads in the SAME D1 round trip (D46). `build`
 * receives the caller's id (known from the token before any database work) and
 * returns READ statements; their results come back in order. A bad token, a
 * missing user or a banned user fails exactly as requireUser does, and the extra
 * results are then discarded. From Myanmar each sequential D1 call is a long trip
 * to the database region, so collapsing guard + reads into one batch is the saving.
 */
export async function requireUserBatch(
  req: Request,
  env: Env,
  now: number,
  build: (tgId: number) => D1PreparedStatement[],
): Promise<{ claims: SessionClaims; user: UserRow; results: D1Result<unknown>[] }> {
  const claims = await sessionClaims(req, env, now);
  const [userRes, ...results] = await env.DB.batch<unknown>([
    env.DB.prepare(USER_SQL).bind(claims.u),
    ...build(claims.u),
  ]);
  const user = checkedUser((userRes?.results as UserRow[] | undefined)?.[0]);
  return { claims, user, results };
}
