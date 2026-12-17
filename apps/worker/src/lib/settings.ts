/**
 * Owner-editable settings stored in the `settings` KV table (migration 0007).
 * Payment-method info lives here — entered from the admin dashboard — instead
 * of the retired PAYMENT_INFO wrangler var (plan decision 7/8).
 */

export interface PaymentInfo {
  kbzLabel: string;
  kbzNumber: string;
  waveLabel: string;
  waveNumber: string;
  instructions: string;
}

export const PAYMENT_INFO_LIMITS = {
  label: 64,
  number: 64,
  instructions: 1000,
} as const;

const FIELD_TO_KEY = [
  ["kbzLabel", "kbz_label"],
  ["kbzNumber", "kbz_number"],
  ["waveLabel", "wave_label"],
  ["waveNumber", "wave_number"],
  ["instructions", "payment_instructions"],
] as const;

type PaymentInfoField = (typeof FIELD_TO_KEY)[number][0];

const LIMIT_BY_FIELD: Record<PaymentInfoField, number> = {
  kbzLabel: PAYMENT_INFO_LIMITS.label,
  kbzNumber: PAYMENT_INFO_LIMITS.number,
  waveLabel: PAYMENT_INFO_LIMITS.label,
  waveNumber: PAYMENT_INFO_LIMITS.number,
  instructions: PAYMENT_INFO_LIMITS.instructions,
};

export const EMPTY_PAYMENT_INFO: PaymentInfo = {
  kbzLabel: "",
  kbzNumber: "",
  waveLabel: "",
  waveNumber: "",
  instructions: "",
};

/** Reads the five payment-info values; a missing row reads as "" (seeded empty by migration 0007). */
/** The read behind getPaymentInfo, so a route can run it inside one batch (D46). */
export function paymentInfoStatement(db: D1Database): D1PreparedStatement {
  const keys = FIELD_TO_KEY.map(([, key]) => key);
  return db
    .prepare(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => "?").join(", ")})`)
    .bind(...keys);
}

export function parsePaymentInfo(rows: { key: string; value: string }[]): PaymentInfo {
  const info: PaymentInfo = { ...EMPTY_PAYMENT_INFO };
  const byKey = new Map<string, PaymentInfoField>(FIELD_TO_KEY.map(([field, key]) => [key, field]));
  for (const row of rows) {
    const field = byKey.get(row.key);
    if (field) info[field] = row.value ?? "";
  }
  return info;
}

export async function getPaymentInfo(db: D1Database): Promise<PaymentInfo> {
  const res = await paymentInfoStatement(db).all<{ key: string; value: string }>();
  return parsePaymentInfo(res.results);
}

/**
 * Validates a PUT body into a PaymentInfo: every field must be a string when
 * present (missing = ""), trimmed, and within its length cap. Null = invalid.
 */
export function parsePaymentInfoInput(body: Record<string, unknown>): PaymentInfo | null {
  const info: PaymentInfo = { ...EMPTY_PAYMENT_INFO };
  for (const [field] of FIELD_TO_KEY) {
    const raw = body[field];
    if (raw === undefined) continue;
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (trimmed.length > LIMIT_BY_FIELD[field]) return null;
    info[field] = trimmed;
  }
  return info;
}

/** Upserts all five values in one batch so a dashboard save lands atomically. */
export async function updatePaymentInfo(db: D1Database, info: PaymentInfo, now: number): Promise<void> {
  const statements = FIELD_TO_KEY.map(([field, key]) =>
    db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(key, info[field], now),
  );
  await db.batch(statements);
}
