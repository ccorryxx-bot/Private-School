/**
 * Owner-editable settings stored in the `settings` KV table (migration 0007).
 * Payment-method info lives here — entered from the admin dashboard.
 * D149: KBZ removed; USDT (BEP20) + BTC addresses and the USDT MMK rate
 * joined Wave. Defaults seed the owner's public receiving addresses so
 * crypto top-up works before the first dashboard save.
 */

import { BTC_ADDRESS_RE, USDT_ADDRESS_RE } from "./crypto-topup";

export interface PaymentInfo {
  btcAddress: string;
  usdtAddress: string;
  usdtRateMmk: number;
  waveLabel: string;
  waveNumber: string;
  instructions: string;
}

export const DEFAULT_BTC_ADDRESS = "bc1pkt0yasd7y5pyu895uhdhh7sw80r8mjpsc7e89yu4jxh5q5j83lrqhpfxj2";
export const DEFAULT_USDT_ADDRESS = "0x57c3ec7df0439739463bbabc2f1f817f1cb93f50";
export const DEFAULT_USDT_RATE_MMK = 4500;

export const PAYMENT_INFO_LIMITS = {
  label: 64,
  number: 64,
  address: 128,
  instructions: 1000,
} as const;

const STRING_FIELDS = [
  ["btcAddress", "btc_address", PAYMENT_INFO_LIMITS.address],
  ["usdtAddress", "usdt_address", PAYMENT_INFO_LIMITS.address],
  ["waveLabel", "wave_label", PAYMENT_INFO_LIMITS.label],
  ["waveNumber", "wave_number", PAYMENT_INFO_LIMITS.number],
  ["instructions", "payment_instructions", PAYMENT_INFO_LIMITS.instructions],
] as const;

/** D158: shown until the owner writes their own; never junk test text. */
export const DEFAULT_INSTRUCTIONS =
  "ငွေလွှဲပြီးရင် Txn ID ကို အောက်မှာ ထည့်ပြီး Send Request နှိပ်ပါ။ Admin confirm လုပ်ပြီးရင် token ဝင်လာပါမယ် (များသောအားဖြင့် ၁၀ မိနစ်အတွင်း)။";

export const EMPTY_PAYMENT_INFO: PaymentInfo = {
  btcAddress: DEFAULT_BTC_ADDRESS,
  usdtAddress: DEFAULT_USDT_ADDRESS,
  usdtRateMmk: DEFAULT_USDT_RATE_MMK,
  waveLabel: "",
  waveNumber: "",
  instructions: DEFAULT_INSTRUCTIONS,
};

export function paymentInfoStatement(db: D1Database): D1PreparedStatement {
  const keys = [...STRING_FIELDS.map(([, key]) => key), "usdt_rate_mmk"];
  return db
    .prepare(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => "?").join(", ")})`)
    .bind(...keys);
}

export function parsePaymentInfo(rows: { key: string; value: string }[]): PaymentInfo {
  const info: PaymentInfo = { ...EMPTY_PAYMENT_INFO };
  const byKey = new Map<string, (typeof STRING_FIELDS)[number][0]>(STRING_FIELDS.map(([field, key]) => [key, field]));
  for (const row of rows) {
    if (row.key === "usdt_rate_mmk") {
      const rate = Number(row.value);
      if (Number.isSafeInteger(rate) && rate >= 100 && rate <= 100_000) info.usdtRateMmk = rate;
      continue;
    }
    const field = byKey.get(row.key);
    // D158: the old junk test value never reaches a user, migration or not.
    if (field === "instructions" && row.value === "feld txtn test") continue;
    if (field) info[field] = row.value ?? "";
  }
  return info;
}

export async function getPaymentInfo(db: D1Database): Promise<PaymentInfo> {
  const res = await paymentInfoStatement(db).all<{ key: string; value: string }>();
  return parsePaymentInfo(res.results);
}

/**
 * Validates a PUT body into a PaymentInfo. Missing string fields keep the
 * defaults/empty; addresses must match their format when non-empty (empty
 * disables that method); rate must be an integer 100..100000. Null = invalid.
 */
export function parsePaymentInfoInput(body: Record<string, unknown>): PaymentInfo | null {
  const info: PaymentInfo = { ...EMPTY_PAYMENT_INFO, waveLabel: "", waveNumber: "", instructions: "" };
  for (const [field, , limit] of STRING_FIELDS) {
    const raw = body[field];
    if (raw === undefined) continue;
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (trimmed.length > limit) return null;
    info[field] = trimmed;
  }
  if (info.btcAddress && !BTC_ADDRESS_RE.test(info.btcAddress)) return null;
  if (info.usdtAddress && !USDT_ADDRESS_RE.test(info.usdtAddress)) return null;
  const rate = body.usdtRateMmk;
  if (rate !== undefined) {
    const n = typeof rate === "string" ? Number(rate) : rate;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 100 || n > 100_000) return null;
    info.usdtRateMmk = n;
  }
  return info;
}

/** Upserts all values in one batch so a dashboard save lands atomically. */
export async function updatePaymentInfo(db: D1Database, info: PaymentInfo, now: number): Promise<void> {
  const entries: [string, string][] = [
    ...STRING_FIELDS.map(([field, key]) => [key, info[field]] as [string, string]),
    ["usdt_rate_mmk", String(info.usdtRateMmk)],
  ];
  const statements = entries.map(([key, value]) =>
    db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(key, value, now),
  );
  await db.batch(statements);
}
