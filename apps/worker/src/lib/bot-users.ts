/**
 * D156: a /start on the main bot records the user, so Bot Stats counts
 * bot starters even before they open the mini app. Idempotent upsert:
 * first_seen_at is stamped once and never moved; balance, age and bonus
 * fields are never touched, so first-top-up eligibility is unchanged
 * (a fresh row has first_bonus_at NULL and no payments = eligible).
 */
export async function recordBotStart(
  db: D1Database,
  user: { tgId: number; username?: string | null; firstName?: string | null },
  botId: number,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO users (tg_id, username, first_seen_at, first_bot_id, last_bot_id, first_name)
       VALUES (?1, ?2, ?3, ?4, ?4, ?5)
       ON CONFLICT (tg_id) DO UPDATE SET
         username = COALESCE(excluded.username, users.username),
         first_name = COALESCE(excluded.first_name, users.first_name),
         last_bot_id = excluded.last_bot_id,
         first_bot_id = COALESCE(users.first_bot_id, excluded.first_bot_id)`,
    )
    .bind(user.tgId, user.username ?? null, now, botId, user.firstName ?? null)
    .run();
}
