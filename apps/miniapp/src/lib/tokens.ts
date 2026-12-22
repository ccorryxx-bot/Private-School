/** Display layer only: the Worker ledger stays in MMK. Packs mirror PACK_CREDITS in the worker. */
export const TOKEN_MMK = 300;
export const PACKS = [
  { tokens: 30, mmk: 9_000, save: 0 },
  { tokens: 90, mmk: 25_500, save: 5 },
  { tokens: 200, mmk: 54_000, save: 10 },
  { tokens: 500, mmk: 127_500, save: 15 },
  { tokens: 1000, mmk: 240_000, save: 20 },
] as const;
/** D77 unlimited membership, priced in USD on the list; the payment page shows MMK. */
export const MEMBERSHIP = { usd: 25, mmk: 115_000, days: 30 } as const;

/** Balances round down and prices round up, so the screen never promises more than the user has. */
export const balanceTokens = (mmk: number) => Math.floor(mmk / TOKEN_MMK).toLocaleString("en-US");
export const priceTokens = (mmk: number) => Math.ceil(mmk / TOKEN_MMK).toLocaleString("en-US");
