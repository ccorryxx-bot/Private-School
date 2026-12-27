/**
 * D121 Daily Check-in Streak: claim once per Asia/Yangon day, rewards on a
 * 7-day cycle (admin-editable settings list, default 1,1,2,2,3,3,7 tk).
 * A missed day resets to Day 1; Day 7 wraps to Day 1.
 *
 * Anti-abuse gate: users who have NEVER topped up may only collect Days
 * 1-3. A Day 4+ claim by a never-payer writes a gated row (streak advances
 * and is preserved, 0 tokens); topping up and claiming again the same day
 * upgrades that row and credits the reward. "Has topped up" = any
 * confirmed manual top-up, any paid Stars order, or any 'topup' ledger
 * credit (manual + Stars both write one; membership payments write none,
 * so the topups/star_orders checks cover membership-only payers).
 */

import { loungeDay, loungeYesterday } from "./lounge";
import { creditTokens, getBalance } from "./wallet";

export const CHECKIN_DEFAULT_REWARDS: readonly number[] = [1, 1, 2, 2, 3, 3, 7];
export const CHECKIN_MAX_REWARD = 100;
export const CHECKIN_FREE_DAYS = 3;
export const CHECKIN_REWARDS_KEY = "checkin_rewards";

export interface CheckinRow {
  day: string;
  streak_day: number;
  tokens: number;
  gated: number;
}

export interface CheckinState {
  /** Cycle position of today's claim, or of the next claim if unclaimed. */
  streakDay: number;
  claimedToday: boolean;
  gatedToday: boolean;
  /** True when a POST now would credit (unclaimed, or gated + topped up). */
  canClaim: boolean;
  rewards: number[];
  todayReward: number;
  hasToppedUp: boolean;
}

/** The settings read, so a route can run it inside one batch. */
export function checkinRewardsStatement(db: D1Database): D1PreparedStatement {
  return db.prepare("SELECT key, value FROM settings WHERE key = ?1").bind(CHECKIN_REWARDS_KEY);
}

export function parseCheckinRewards(rows: { key: string; value: string }[]): number[] {
  for (const row of rows) {
    if (row.key !== CHECKIN_REWARDS_KEY) continue;
    const parsed = parseRewardsList(row.value);
    if (parsed) return parsed;
  }
  return [...CHECKIN_DEFAULT_REWARDS];
}

function parseRewardsList(raw: string): number[] | null {
  const parts = raw.split(",").map((p) => Number(p.trim()));
  return validRewards(parts) ? parts : null;
}

function validRewards(value: unknown): value is number[] {
  return (
    Array.isArray(value) &&
    value.length === 7 &&
    value.every((n) => Number.isSafeInteger(n) && n >= 0 && n <= CHECKIN_MAX_REWARD)
  );
}

export async function getCheckinRewards(db: D1Database): Promise<number[]> {
  const res = await checkinRewardsStatement(db).all<{ key: string; value: string }>();
  return parseCheckinRewards(res.results ?? []);
}

/** Validates a PUT body {rewards: [7 non-negative ints, each <= cap]}. */
export function parseCheckinRewardsInput(body: Record<string, unknown>): number[] | null {
  return validRewards(body.rewards) ? [...body.rewards] : null;
}

export async function updateCheckinRewards(
  db: D1Database,
  rewards: number[],
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(CHECKIN_REWARDS_KEY, rewards.join(","), now)
    .run();
}

/** Ever paid real money in: confirmed top-up, paid Stars order, or topup credit. */
export function hasToppedUpStatement(db: D1Database, tgId: number): D1PreparedStatement {
  return db
    .prepare(
      `SELECT (
         EXISTS (SELECT 1 FROM topups WHERE tg_id = ?1 AND status = 'confirmed')
         OR EXISTS (SELECT 1 FROM star_orders WHERE tg_id = ?1 AND status = 'paid')
         OR EXISTS (SELECT 1 FROM wallet_entries WHERE tg_id = ?1 AND kind = 'topup')
       ) AS topped`,
    )
    .bind(tgId);
}

export async function hasToppedUp(db: D1Database, tgId: number): Promise<boolean> {
  const row = await hasToppedUpStatement(db, tgId).first<{ topped: number }>();
  return (row?.topped ?? 0) === 1;
}

/** Today's + yesterday's checkin rows for the viewer (one batch statement). */
export function checkinRowsStatement(
  db: D1Database,
  tgId: number,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      "SELECT day, streak_day, tokens, gated FROM checkins WHERE tg_id = ?1 AND day IN (?2, ?3)",
    )
    .bind(tgId, loungeDay(now), loungeYesterday(now));
}

export function checkinState(
  rows: CheckinRow[],
  rewards: number[],
  toppedUp: boolean,
  now: number,
): CheckinState {
  const today = rows.find((r) => r.day === loungeDay(now)) ?? null;
  const yesterday = rows.find((r) => r.day === loungeYesterday(now)) ?? null;
  const streakDay = today
    ? today.streak_day
    : yesterday
      ? (yesterday.streak_day % 7) + 1
      : 1;
  const gatedToday = today !== null && today.gated === 1;
  return {
    streakDay,
    claimedToday: today !== null && !gatedToday,
    gatedToday,
    canClaim: today === null || (gatedToday && toppedUp),
    rewards,
    todayReward: rewards[streakDay - 1] ?? 0,
    hasToppedUp: toppedUp,
  };
}

export interface CheckinClaimResult {
  checkin: CheckinState;
  /** Tokens credited by THIS call (0 for repeat/gated claims). */
  creditedTokens: number;
  balanceMmk: number;
}

/**
 * Claims today's check-in. Claim-first: the (day, tg_id) PK insert (or the
 * gated->paid guarded UPDATE) is the gate, so a double tap credits once.
 * A gated claim records the streak day at 0 tokens; after a top-up the
 * same-day re-claim upgrades it and credits.
 */
export async function claimCheckin(
  db: D1Database,
  tgId: number,
  now: number,
): Promise<CheckinClaimResult> {
  const [rewards, toppedUp] = await Promise.all([getCheckinRewards(db), hasToppedUp(db, tgId)]);
  const readRows = async (): Promise<CheckinRow[]> => {
    const res = await checkinRowsStatement(db, tgId, now).all<CheckinRow>();
    return res.results ?? [];
  };
  let rows = await readRows();
  let state = checkinState(rows, rewards, toppedUp, now);
  let credited = 0;

  if (state.claimedToday || (state.gatedToday && !toppedUp)) {
    return { checkin: state, creditedTokens: 0, balanceMmk: await getBalance(db, tgId) };
  }

  if (state.gatedToday && toppedUp) {
    const upgraded = await db
      .prepare(
        `UPDATE checkins SET gated = 0, tokens = ?3
          WHERE day = ?1 AND tg_id = ?2 AND gated = 1
          RETURNING streak_day`,
      )
      .bind(loungeDay(now), tgId, state.todayReward)
      .first<{ streak_day: number }>();
    if (upgraded) credited = state.todayReward;
  } else {
    const gated = state.streakDay > CHECKIN_FREE_DAYS && !toppedUp;
    const tokens = gated ? 0 : state.todayReward;
    const inserted = await db
      .prepare(
        `INSERT OR IGNORE INTO checkins (day, tg_id, streak_day, tokens, gated, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      )
      .bind(loungeDay(now), tgId, state.streakDay, tokens, gated ? 1 : 0, now)
      .run();
    if (Number(inserted.meta?.changes ?? 0) === 1) {
      credited = tokens;
    } else {
      // Lost a race with a concurrent claim: re-read and settle as a repeat
      // (or upgrade, if the winner wrote a gated row and we have topped up).
      rows = await readRows();
      state = checkinState(rows, rewards, toppedUp, now);
      if (state.gatedToday && toppedUp) {
        const upgraded = await db
          .prepare(
            `UPDATE checkins SET gated = 0, tokens = ?3
              WHERE day = ?1 AND tg_id = ?2 AND gated = 1
              RETURNING streak_day`,
          )
          .bind(loungeDay(now), tgId, state.todayReward)
          .first<{ streak_day: number }>();
        if (upgraded) credited = state.todayReward;
      }
    }
  }

  let balanceMmk = await getBalance(db, tgId);
  if (credited > 0) {
    balanceMmk = await creditTokens(db, {
      tgId,
      tokens: credited,
      now,
      kind: "checkin",
      refId: state.streakDay,
    });
  }
  rows = await readRows();
  return {
    checkin: checkinState(rows, rewards, toppedUp, now),
    creditedTokens: credited,
    balanceMmk,
  };
}
