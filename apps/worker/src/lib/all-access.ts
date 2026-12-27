/**
 * D120 All-Access Pass: 24h from purchase, every paid-show room video
 * unlocked (Ticket Shows and extras stay separate). Price is an
 * admin-editable settings value (tokens); absent/invalid reads as the
 * default. The expiry itself lives on users.pass_until (like member_until)
 * so every access check reads one column; all_access_passes rows are the
 * purchase claims that make a double tap replay instead of double-debit.
 */

export const PASS_DEFAULT_TOKENS = 99;
export const PASS_MAX_TOKENS = 10_000;
export const PASS_SEC = 24 * 60 * 60;
export const PASS_PRICE_KEY = "all_access_price_tokens";

/** The settings read, so a route can run it inside one batch (D46). */
export function passPriceStatement(db: D1Database): D1PreparedStatement {
  return db.prepare("SELECT key, value FROM settings WHERE key = ?1").bind(PASS_PRICE_KEY);
}

export function parsePassPrice(rows: { key: string; value: string }[]): number {
  for (const row of rows) {
    if (row.key !== PASS_PRICE_KEY) continue;
    const n = Number(row.value);
    if (Number.isSafeInteger(n) && n >= 1 && n <= PASS_MAX_TOKENS) return n;
  }
  return PASS_DEFAULT_TOKENS;
}

export async function getPassPrice(db: D1Database): Promise<number> {
  const res = await passPriceStatement(db).all<{ key: string; value: string }>();
  return parsePassPrice(res.results ?? []);
}

/** Validates a PUT body {priceTokens}: positive whole tokens within the cap. */
export function parsePassPriceInput(body: Record<string, unknown>): number | null {
  const n = body.priceTokens;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > PASS_MAX_TOKENS) {
    return null;
  }
  return n;
}

export async function updatePassPrice(db: D1Database, priceTokens: number, now: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(PASS_PRICE_KEY, String(priceTokens), now)
    .run();
}

/** Pass DTO for lounge/catalog: price always, expiry only while active. */
export function passDto(priceTokens: number, passUntil: number, now: number) {
  return { priceTokens, activeUntil: passUntil > now ? passUntil : null };
}
