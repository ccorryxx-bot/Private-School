/**
 * D123 First Top-Up Bonus: the first confirmed money top-up earns an extra
 * percent of the credited amount (default 100% = x2 total), once per user
 * ever. Percent is an admin-editable settings value; 0 disables the bonus
 * (the first top-up still consumes the claim, so raising the percent later
 * never retro-grants).
 *
 * Eligibility mirrors the D121 check-in gate exactly: never topped up =
 * no confirmed manual top-up, no paid Stars order, no 'topup' ledger
 * credit — so users who paid before D123 are ineligible even though their
 * first_bonus_at is NULL. A membership payment grants no tokens, so it
 * earns no bonus, but it counts as having topped up (same as the check-in
 * gate) and consumes the claim.
 *
 * The claim is the guarded UPDATE on users.first_bonus_at in lib/wallet.ts:
 * only the winner credits the bonus, so concurrent confirms grant it once.
 */

export const FIRST_BONUS_DEFAULT_PERCENT = 100;
export const FIRST_BONUS_MAX_PERCENT = 500;
export const FIRST_BONUS_PERCENT_KEY = "first_bonus_percent";

/** The settings read, so a route can run it inside one batch. */
export function firstBonusPercentStatement(db: D1Database): D1PreparedStatement {
  return db.prepare("SELECT key, value FROM settings WHERE key = ?1").bind(FIRST_BONUS_PERCENT_KEY);
}

export function parseFirstBonusPercent(rows: { key: string; value: string }[]): number {
  for (const row of rows) {
    if (row.key !== FIRST_BONUS_PERCENT_KEY) continue;
    const n = Number(row.value);
    if (Number.isSafeInteger(n) && n >= 0 && n <= FIRST_BONUS_MAX_PERCENT) return n;
  }
  return FIRST_BONUS_DEFAULT_PERCENT;
}

export async function getFirstBonusPercent(db: D1Database): Promise<number> {
  const res = await firstBonusPercentStatement(db).all<{ key: string; value: string }>();
  return parseFirstBonusPercent(res.results ?? []);
}

/** Validates a PUT body {percent}: whole percent 0..500 (0 disables). */
export function parseFirstBonusPercentInput(body: Record<string, unknown>): number | null {
  const n = body.percent;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 || n > FIRST_BONUS_MAX_PERCENT) {
    return null;
  }
  return n;
}

export async function updateFirstBonusPercent(
  db: D1Database,
  percent: number,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(FIRST_BONUS_PERCENT_KEY, String(percent), now)
    .run();
}

/** Bonus MMK for a credited amount at a percent (floored, never over-grants). */
export function firstBonusMmk(creditMmk: number, percent: number): number {
  return Math.floor((creditMmk * percent) / 100);
}

/**
 * "Never topped up and bonus unclaimed" as one read. The EXISTS trio is the
 * same definition as checkin.ts hasToppedUpStatement — keep them in step.
 */
export function firstBonusEligibleStatement(db: D1Database, tgId: number): D1PreparedStatement {
  return db
    .prepare(
      `SELECT (
         u.first_bonus_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM topups WHERE tg_id = ?1 AND status = 'confirmed')
         AND NOT EXISTS (SELECT 1 FROM star_orders WHERE tg_id = ?1 AND status = 'paid')
         AND NOT EXISTS (SELECT 1 FROM wallet_entries WHERE tg_id = ?1 AND kind = 'topup')
       ) AS eligible
       FROM users u WHERE u.tg_id = ?1`,
    )
    .bind(tgId);
}

export interface FirstBonusInfo {
  eligible: boolean;
  percent: number;
}

export async function getFirstBonusInfo(db: D1Database, tgId: number): Promise<FirstBonusInfo> {
  const [percent, row] = await Promise.all([
    getFirstBonusPercent(db),
    firstBonusEligibleStatement(db, tgId).first<{ eligible: number }>(),
  ]);
  return { eligible: percent > 0 && (row?.eligible ?? 0) === 1, percent };
}
