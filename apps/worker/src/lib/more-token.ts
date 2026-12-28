/**
 * D141 More token features: Watch Pass (fullscreen+sound, all models),
 * Sound Unlock (per model, 1h), Boost (pin to grid top, 1h). Prices are
 * admin-editable settings with owner-approved defaults. Tokens unlock
 * OUR app features only — copy must never imply the model is paid/tipped.
 */

export interface MorePrices {
  pass10m: number;
  pass1h: number;
  passTonight: number;
  sound: number;
  boost: number;
}

export const MORE_PRICE_DEFAULTS: MorePrices = {
  pass10m: 5,
  pass1h: 15,
  passTonight: 30,
  sound: 3,
  boost: 5,
};
export const MORE_PRICE_MAX = 10_000;

const PRICE_KEYS: Record<keyof MorePrices, string> = {
  pass10m: "more_pass_10m_tokens",
  pass1h: "more_pass_1h_tokens",
  passTonight: "more_pass_tonight_tokens",
  sound: "more_sound_tokens",
  boost: "more_boost_tokens",
};

export type MorePassTier = "10m" | "1h" | "tonight";
export const MORE_PASS_TIERS: Record<MorePassTier, { sec: number; priceKey: keyof MorePrices }> = {
  "10m": { sec: 10 * 60, priceKey: "pass10m" },
  "1h": { sec: 60 * 60, priceKey: "pass1h" },
  tonight: { sec: 0, priceKey: "passTonight" },
};
export const MORE_SOUND_SEC = 60 * 60;
export const MORE_BOOST_SEC = 60 * 60;

export const MORE_USERNAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

function validPrice(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 1 && n <= MORE_PRICE_MAX;
}

export function parseMorePrices(rows: { key: string; value: string }[]): MorePrices {
  const prices = { ...MORE_PRICE_DEFAULTS };
  const byKey = new Map(Object.entries(PRICE_KEYS).map(([field, key]) => [key, field as keyof MorePrices]));
  for (const row of rows) {
    const field = byKey.get(row.key);
    if (!field) continue;
    const n = Number(row.value);
    if (validPrice(n)) prices[field] = n;
  }
  return prices;
}

export async function getMorePrices(db: D1Database): Promise<MorePrices> {
  const keys = Object.values(PRICE_KEYS);
  const res = await db
    .prepare(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => "?").join(", ")})`)
    .bind(...keys)
    .all<{ key: string; value: string }>();
  return parseMorePrices(res.results ?? []);
}

/** Validates a PUT body with all five prices; null = invalid. */
export function parseMorePricesInput(body: Record<string, unknown>): MorePrices | null {
  const out = { ...MORE_PRICE_DEFAULTS };
  for (const field of Object.keys(PRICE_KEYS) as (keyof MorePrices)[]) {
    if (!validPrice(body[field])) return null;
    out[field] = body[field] as number;
  }
  return out;
}

export async function updateMorePrices(db: D1Database, prices: MorePrices, now: number): Promise<void> {
  const statements = (Object.keys(PRICE_KEYS) as (keyof MorePrices)[]).map((field) =>
    db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(PRICE_KEYS[field], String(prices[field]), now),
  );
  await db.batch(statements);
}

/**
 * Next 06:00 Asia/Yangon (UTC+6:30, no DST) strictly after `now` (epoch sec).
 * Yangon wall time = UTC + 23400s; work in that shifted frame, then shift back.
 */
export function nextYangon6am(now: number): number {
  const OFFSET = 6 * 3600 + 30 * 60;
  const wall = now + OFFSET;
  const dayStart = Math.floor(wall / 86400) * 86400;
  const today6 = dayStart + 6 * 3600;
  const targetWall = wall < today6 ? today6 : today6 + 86400;
  return targetWall - OFFSET;
}

/** New pass expiry: extend from max(now, current); Tonight at least till 06:00. */
export function morePassExpiry(tier: MorePassTier, currentUntil: number, now: number): number {
  const base = Math.max(now, currentUntil);
  if (tier === "tonight") return Math.max(base, nextYangon6am(now));
  return base + MORE_PASS_TIERS[tier].sec;
}

export interface MoreBoostInfo {
  usernameLower: string;
  totalTokens: number;
  latestAt: number;
  expiresAt: number;
  topSupporter: string;
  topIsMe: boolean;
}

interface BoostRow {
  tg_id: number;
  username_lower: string;
  tokens: number;
  created_at: number;
  expires_at: number;
  first_name: string | null;
  username: string | null;
}

/**
 * Active boosts aggregated per model. Top supporter = highest token total
 * in the active window (ties: most recent). Display name only — first_name
 * as stored, else @username, else "A supporter"; never the telegram id.
 */
export async function loadActiveBoosts(
  db: D1Database,
  now: number,
  viewerTgId: number,
): Promise<Map<string, MoreBoostInfo>> {
  const res = await db
    .prepare(
      `SELECT b.tg_id, b.username_lower, b.tokens, b.created_at, b.expires_at,
              u.first_name, u.username
         FROM more_boosts b JOIN users u ON u.tg_id = b.tg_id
        WHERE b.expires_at > ?1
        ORDER BY b.created_at DESC
        LIMIT 500`,
    )
    .bind(now)
    .all<BoostRow>();
  const byModel = new Map<string, MoreBoostInfo>();
  const perSupporter = new Map<string, { total: number; latest: number; name: string; tgId: number }>();
  for (const row of res.results ?? []) {
    const info = byModel.get(row.username_lower) ?? {
      usernameLower: row.username_lower,
      totalTokens: 0,
      latestAt: 0,
      expiresAt: 0,
      topSupporter: "A supporter",
      topIsMe: false,
    };
    info.totalTokens += row.tokens;
    info.latestAt = Math.max(info.latestAt, row.created_at);
    info.expiresAt = Math.max(info.expiresAt, row.expires_at);
    byModel.set(row.username_lower, info);

    const key = `${row.username_lower}|${row.tg_id}`;
    const name = row.first_name?.trim() || (row.username ? `@${row.username}` : "A supporter");
    const sup = perSupporter.get(key) ?? { total: 0, latest: 0, name, tgId: row.tg_id };
    sup.total += row.tokens;
    sup.latest = Math.max(sup.latest, row.created_at);
    perSupporter.set(key, sup);
  }
  for (const [key, sup] of perSupporter) {
    const model = key.split("|")[0] ?? "";
    const info = byModel.get(model);
    if (!info) continue;
    const current = (info as MoreBoostInfo & { _topTotal?: number; _topLatest?: number });
    if (
      current._topTotal === undefined ||
      sup.total > current._topTotal ||
      (sup.total === current._topTotal && sup.latest > (current._topLatest ?? 0))
    ) {
      current._topTotal = sup.total;
      current._topLatest = sup.latest;
      info.topIsMe = sup.tgId === viewerTgId;
      info.topSupporter = info.topIsMe ? "You" : sup.name;
    }
  }
  for (const info of byModel.values()) {
    delete (info as MoreBoostInfo & { _topTotal?: number })._topTotal;
    delete (info as MoreBoostInfo & { _topLatest?: number })._topLatest;
  }
  return byModel;
}
