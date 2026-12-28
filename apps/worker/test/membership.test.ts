import { describe, expect, it } from "vitest";
import { createTopup, decideTopup } from "../src/lib/wallet";
import { MEMBERSHIP_SEC } from "../src/lib/membership";
import { ADMIN_A, SqliteD1 } from "./helpers";

const NOW = 1_800_000_000;

describe("membership top-up", () => {
  it("adds 30 days once and leaves the balance alone", async () => {
    const db = new SqliteD1();
    db.exec(`INSERT INTO users (tg_id, first_seen_at) VALUES (42, ${NOW})`);
    const d1 = db as unknown as D1Database;
    const made = await createTopup(d1, { tgId: 42, amountMmk: 115_000, txnRef: "12345", botId: null, now: NOW, provider: "wave", videoId: null });
    if (!made.ok) throw new Error(made.reason);
    await decideTopup(d1, made.id, "confirmed", ADMIN_A, NOW);
    await decideTopup(d1, made.id, "confirmed", ADMIN_A, NOW);
    const user = db.row<{ balance_mmk: number; member_until: number }>("SELECT balance_mmk, member_until FROM users WHERE tg_id = ?1", 42);
    expect(user).toMatchObject({ balance_mmk: 0, member_until: NOW + MEMBERSHIP_SEC });
  });
});
