/**
 * D141 More Boost (pin to grid top, 1h); D142 removed the Watch Pass and
 * Sound Unlock token gates — fullscreen and sound are free for everyone
 * in More rooms (owner reversal). Boost price is an admin-editable
 * setting. Tokens unlock OUR app features only — copy must never imply
 * the model is paid/tipped. Pass/sound tables and ledger kinds from
 * D141 stay dormant for history; nothing sells them anymore.
 */

export interface MorePrices {
  boost: number;
}

export const MORE_PRICE_DEFAULTS: MorePrices = {
  boost: 5,
};
export const MORE_PRICE_MAX = 10_000;

const PRICE_KEYS: Record<keyof MorePrices, string> = {
  boost: "more_boost_tokens",
};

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

/** Validates a PUT body with the Boost price; null = invalid. */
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
