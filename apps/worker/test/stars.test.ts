import { describe, expect, it } from "vitest";
import { handleStarPaid, handlePreCheckout } from "../src/bot/stars";
import { findStarOrder, getBalance, starsFor } from "../src/lib/wallet";
import { FakeTgApi, makeDeps, makeEnv, SqliteD1 } from "./helpers";

const NOW = 1_800_000_000;

describe("telegram stars", () => {
  it("rounds prices up to whole stars", () => {
    expect([4000, 5000, 1000].map(starsFor)).toEqual([50, 63, 13]);
  });

  it("credits once and refunds a double charge", async () => {
    const db = new SqliteD1();
    const env = makeEnv(db);
    const api = new FakeTgApi();
    db.exec(`INSERT INTO users (tg_id, first_seen_at) VALUES (7, ${NOW})`);
    db.exec(`INSERT INTO star_orders (id, tg_id, stars, amount_mmk, created_at) VALUES (1, 7, 50, 4000, ${NOW})`);
    const q = { id: "q", from: { id: 7 }, currency: "XTR", total_amount: 50, invoice_payload: "star:1" };
    await handlePreCheckout(q, env, makeDeps(api), NOW);
    await handlePreCheckout({ ...q, total_amount: 1 }, env, makeDeps(api), NOW);
    const paid = (c: string) =>
      handleStarPaid({ ...q, telegram_payment_charge_id: c }, 7, env, makeDeps(api), NOW);
    await paid("a");
    await paid("a");
    await paid("b");
    expect(api.checkouts).toEqual([true, false]);
    expect(api.refunds).toEqual(["b"]);
    expect(await getBalance(env.DB, 7)).toBe(8000); // D123 first top-up bonus x2
    expect((await findStarOrder(env.DB, 1))?.status).toBe("paid");
  });
});
