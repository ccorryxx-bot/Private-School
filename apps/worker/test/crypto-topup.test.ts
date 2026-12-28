import { beforeEach, describe, expect, it, vi } from "vitest";
import { handle } from "../src";
import type { Env } from "../src/env";
import {
  btcForTokens,
  createBtcQuote,
  explorerUrl,
  resetBtcPriceCache,
  usdtForTokens,
} from "../src/lib/crypto-topup";
import { parsePaymentInfoInput } from "../src/lib/settings";
import { decideTopup, normalizeTopupTxn } from "../src/lib/wallet";
import { ADMIN_A, buildInitData, FakeTgApi, makeDeps, makeEnv, SqliteD1, userFields } from "./helpers";

const NOW = 1_800_000_000;
const USDT_TX = "0x" + "ab".repeat(32);
const BTC_TX = "cd".repeat(32);

let db: SqliteD1;
let env: Env;
let api: FakeTgApi;

beforeEach(() => {
  db = new SqliteD1();
  env = makeEnv(db);
  api = new FakeTgApi();
  resetBtcPriceCache();
  vi.unstubAllGlobals();
});

async function login(id = 42): Promise<string> {
  const res = await handle(
    new Request("https://api.test/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: buildInitData(userFields(id, NOW - 5)) }),
    }),
    env, NOW, makeDeps(api),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function post(token: string, path: string, body: unknown, at = NOW): Promise<Response> {
  return handle(
    new Request(`https://api.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
    env, at, makeDeps(api, new FakeTgApi()),
  );
}

describe("D149 crypto pricing", () => {
  it("USDT packages: 1 USDT = 15 tk at 4500", () => {
    expect(usdtForTokens(30, 4500)).toBe("2");
    expect(usdtForTokens(75, 4500)).toBe("5");
    expect(usdtForTokens(150, 4500)).toBe("10");
    expect(usdtForTokens(750, 4500)).toBe("50");
    expect(usdtForTokens(90, 4500)).toBe("6");
  });
  it("BTC amount rounds up to 8dp", () => {
    // 150 tk = 45000 MMK = $10 at 4500; at $100k/BTC = 0.0001 BTC
    expect(btcForTokens(150, 4500, 100_000)).toBe("0.0001");
    const v = Number(btcForTokens(30, 4500, 97_531));
    expect(v).toBeGreaterThanOrEqual((30 * 300) / 4500 / 97_531);
    expect(v - (30 * 300) / 4500 / 97_531).toBeLessThan(1e-8);
  });
  it("explorer links", () => {
    expect(explorerUrl("usdt", USDT_TX)).toBe(`https://bscscan.com/tx/${USDT_TX}`);
    expect(explorerUrl("btc", BTC_TX)).toBe(`https://mempool.space/tx/${BTC_TX}`);
    expect(explorerUrl("wave", "123")).toBeNull();
  });
});

describe("D149 txid + settings validation", () => {
  it("normalizes crypto txids, rejects bad shapes", () => {
    expect(normalizeTopupTxn(USDT_TX.toUpperCase().replace("0X", "0x"), "usdt")).toEqual({ ok: true, txnRef: USDT_TX });
    expect(normalizeTopupTxn("123456", "usdt").ok).toBe(false);
    expect(normalizeTopupTxn(BTC_TX.toUpperCase(), "btc")).toEqual({ ok: true, txnRef: BTC_TX });
    expect(normalizeTopupTxn("0x" + BTC_TX, "btc").ok).toBe(false);
    expect(normalizeTopupTxn("12345", "wave")).toEqual({ ok: true, txnRef: "12345" });
    expect(normalizeTopupTxn("123456", "wave").ok).toBe(false); // D150: exactly 5 digits
    expect(normalizeTopupTxn("1234", "wave").ok).toBe(false);
    expect(normalizeTopupTxn("12a45", "wave").ok).toBe(false);
  });
  it("settings: address formats + rate validated, defaults seeded", () => {
    expect(parsePaymentInfoInput({ usdtAddress: "0x123" })).toBeNull();
    expect(parsePaymentInfoInput({ btcAddress: "1BoatSLRHtKNngkdXEeobR76b53LETtpyT" })).toBeNull();
    expect(parsePaymentInfoInput({ usdtRateMmk: 50 })).toBeNull();
    const ok = parsePaymentInfoInput({ usdtRateMmk: 4600 });
    expect(ok?.usdtRateMmk).toBe(4600);
    expect(ok?.usdtAddress).toMatch(/^0x[0-9a-f]{40}$/);
    expect(ok?.btcAddress).toMatch(/^bc1/);
  });
});

describe("D149 crypto top-up flow", () => {
  it("USDT package submits, duplicate TxID rejected, confirm credits exact tokens", async () => {
    const token = await login();
    const res = await post(token, "/api/topups", { provider: "usdt", tokens: 150, txnId: USDT_TX });
    expect(res.status).toBe(201);
    const row = db.row<{ amount_mmk: number; crypto_amount: string; provider: string }>(
      "SELECT amount_mmk, crypto_amount, provider FROM topups",
    );
    expect(row).toEqual({ amount_mmk: 45_000, crypto_amount: "10", provider: "usdt" });

    const dup = await post(token, "/api/topups", { provider: "usdt", tokens: 150, txnId: USDT_TX }, NOW + 120);
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ error: "duplicate_txn" });

    const id = db.row<{ id: number }>("SELECT id FROM topups")!.id;
    const decided = await decideTopup(env.DB, id, "confirmed", ADMIN_A, NOW + 180);
    expect(decided.ok).toBe(true);
    // 45000 credit + first bonus (default 100%) = 90000
    expect(db.row<{ balance_mmk: number }>("SELECT balance_mmk FROM users WHERE tg_id = 42")?.balance_mmk).toBe(90_000);
  });

  it("BTC quote locks 15 min; expired/stale quote cannot submit", async () => {
    const token = await login();
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ data: { amount: "100000" } }), { status: 200 }),
    );
    const q = await post(token, "/api/topups/btc-quote", { tokens: 150 });
    expect(q.status).toBe(200);
    const quote = (await q.json()) as { quoteId: string; amountBtc: string; expiresAt: number };
    expect(quote.amountBtc).toBe("0.0001");
    expect(quote.expiresAt).toBe(NOW + 900);

    const stale = await post(token, "/api/topups", { provider: "btc", tokens: 150, quoteId: quote.quoteId, txnId: BTC_TX }, NOW + 901);
    expect(stale.status).toBe(400);
    expect(await stale.json()).toEqual({ error: "quote_expired" });

    const ok = await post(token, "/api/topups", { provider: "btc", tokens: 150, quoteId: quote.quoteId, txnId: BTC_TX }, NOW + 60);
    expect(ok.status).toBe(201);
    const row = db.row<{ crypto_amount: string; crypto_rate: string }>("SELECT crypto_amount, crypto_rate FROM topups");
    expect(row).toEqual({ crypto_amount: "0.0001", crypto_rate: "100000" });

    // Quote is consumed: reuse with a fresh TxID fails.
    const reuse = await post(token, "/api/topups", { provider: "btc", tokens: 150, quoteId: quote.quoteId, txnId: "ef".repeat(32) }, NOW + 180);
    expect(reuse.status).toBe(400);
  });

  it("BTC price failure answers btc_unavailable, USDT unaffected", async () => {
    const token = await login();
    vi.stubGlobal("fetch", async () => new Response("no", { status: 500 }));
    const q = await post(token, "/api/topups/btc-quote", { tokens: 30 });
    expect(q.status).toBe(503);
    expect(await q.json()).toEqual({ error: "btc_unavailable" });
    const usdt = await post(token, "/api/topups", { provider: "usdt", tokens: 30, txnId: USDT_TX });
    expect(usdt.status).toBe(201);
  });

  it("quote belongs to its user and token amount", async () => {
    await login(42);
    const quote = await createBtcQuote(env.DB, { tgId: 42, tokens: 30, usdtRate: 4500, btcUsd: 100_000, now: NOW });
    const other = await login(43);
    const res = await post(other, "/api/topups", { provider: "btc", tokens: 30, quoteId: quote.id, txnId: BTC_TX });
    expect(res.status).toBe(400);
  });
});
