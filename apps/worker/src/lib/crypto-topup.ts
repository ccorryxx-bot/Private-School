/**
 * D149 crypto top-up pricing + BTC quotes.
 * Token = 300 MMK. USDT rate is owner-set (default 4500 MMK = 15 tk/USDT).
 * BTC amount is quoted from a live BTC/USD spot, locked 15 minutes in
 * btc_quotes; submission must present a live quote. Admin confirms manually
 * against the explorer link — no on-chain auto-verification this pass.
 */

export const TOKEN_MMK_CRYPTO = 300;
export const CRYPTO_PACKAGES = [
  { tokens: 30, usdt: 2 },
  { tokens: 75, usdt: 5 },
  { tokens: 150, usdt: 10 },
  { tokens: 300, usdt: 20 },
  { tokens: 750, usdt: 50 },
] as const;
export const CRYPTO_MIN_TOKENS = 4;
export const CRYPTO_MAX_TOKENS = 3333;
export const BTC_QUOTE_TTL_SEC = 15 * 60;

export const BTC_ADDRESS_RE = /^bc1[ac-hj-np-z02-9]{25,71}$/;
export const USDT_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const USDT_TXID_RE = /^0x[0-9a-fA-F]{64}$/;
export const BTC_TXID_RE = /^[0-9a-fA-F]{64}$/;

/** Expected USDT for a token amount at the owner's MMK rate, 4dp string. */
export function usdtForTokens(tokens: number, rateMmk: number): string {
  return trimZeros((tokens * TOKEN_MMK_CRYPTO) / rateMmk, 4);
}

/** BTC for a token amount: tokens*300/rate = USD value, / spot. Rounded UP 8dp. */
export function btcForTokens(tokens: number, rateMmk: number, btcUsd: number): string {
  const raw = (tokens * TOKEN_MMK_CRYPTO) / rateMmk / btcUsd;
  const sats = Math.ceil(raw * 1e8);
  return (sats / 1e8).toFixed(8).replace(/0+$/, "").replace(/\.$/, ".0");
}

function trimZeros(n: number, dp: number): string {
  return n.toFixed(dp).replace(/0+$/, "").replace(/\.$/, "");
}

export function explorerUrl(provider: string | null, txnRef: string): string | null {
  if (provider === "usdt") return `https://bscscan.com/tx/${txnRef}`;
  if (provider === "btc") return `https://mempool.space/tx/${txnRef}`;
  return null;
}

// --- BTC spot price (5 min cache, two public sources) -----------------------

let priceCache: { atMs: number; usd: number } | null = null;
export function resetBtcPriceCache(): void {
  priceCache = null;
}

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`spot ${res.status}`);
  return res.json();
}

export async function fetchBtcUsd(nowMs: number): Promise<number> {
  if (priceCache && nowMs - priceCache.atMs < 5 * 60_000) return priceCache.usd;
  const sources: (() => Promise<number>)[] = [
    async () => {
      const j = (await fetchJson("https://api.coinbase.com/v2/prices/BTC-USD/spot")) as {
        data?: { amount?: string };
      };
      return Number(j.data?.amount);
    },
    async () => {
      const j = (await fetchJson("https://api.kraken.com/0/public/Ticker?pair=XBTUSD")) as {
        result?: Record<string, { c?: string[] }>;
      };
      const first = Object.values(j.result ?? {})[0];
      return Number(first?.c?.[0]);
    },
  ];
  let lastError: unknown = null;
  for (const source of sources) {
    try {
      const usd = await source();
      if (Number.isFinite(usd) && usd > 1000 && usd < 10_000_000) {
        priceCache = { atMs: nowMs, usd };
        return usd;
      }
      lastError = new Error("spot implausible");
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error("spot unavailable");
}

// --- Quotes ------------------------------------------------------------------

export interface BtcQuote {
  id: string;
  tgId: number;
  tokens: number;
  amountBtc: string;
  rateUsd: string;
  usdtRate: number;
  expiresAt: number;
}

export async function createBtcQuote(
  db: D1Database,
  input: { tgId: number; tokens: number; usdtRate: number; btcUsd: number; now: number },
): Promise<BtcQuote> {
  const quote: BtcQuote = {
    id: crypto.randomUUID(),
    tgId: input.tgId,
    tokens: input.tokens,
    amountBtc: btcForTokens(input.tokens, input.usdtRate, input.btcUsd),
    rateUsd: String(input.btcUsd),
    usdtRate: input.usdtRate,
    expiresAt: input.now + BTC_QUOTE_TTL_SEC,
  };
  await db
    .prepare(
      `INSERT INTO btc_quotes (id, tg_id, tokens, amount_btc, rate_usd, usdt_rate, created_at, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    )
    .bind(quote.id, quote.tgId, quote.tokens, quote.amountBtc, quote.rateUsd, quote.usdtRate, input.now, quote.expiresAt)
    .run();
  return quote;
}

/** Live, unused, own quote or null. Marks used only via consumeBtcQuote. */
export async function findLiveBtcQuote(
  db: D1Database,
  id: string,
  tgId: number,
  now: number,
): Promise<BtcQuote | null> {
  const row = await db
    .prepare(
      `SELECT id, tg_id, tokens, amount_btc, rate_usd, usdt_rate, expires_at FROM btc_quotes
       WHERE id = ?1 AND tg_id = ?2 AND used_at IS NULL AND expires_at > ?3`,
    )
    .bind(id, tgId, now)
    .first<{ id: string; tg_id: number; tokens: number; amount_btc: string; rate_usd: string; usdt_rate: number; expires_at: number }>();
  if (!row) return null;
  return {
    id: row.id, tgId: row.tg_id, tokens: row.tokens, amountBtc: row.amount_btc,
    rateUsd: row.rate_usd, usdtRate: row.usdt_rate, expiresAt: row.expires_at,
  };
}

export async function consumeBtcQuote(db: D1Database, id: string, now: number): Promise<void> {
  await db.prepare(`UPDATE btc_quotes SET used_at = ?2 WHERE id = ?1 AND used_at IS NULL`).bind(id, now).run();
}
