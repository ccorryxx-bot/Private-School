import { describe, expect, it } from "vitest";
import { verifyInitData } from "../src/lib/telegram";
import { BOT_TOKEN, buildInitData, userFields } from "./helpers";

const NOW = 1_800_000_000;

describe("verifyInitData", () => {
  it("accepts correctly signed, fresh initData", async () => {
    const data = buildInitData(userFields(42, NOW - 10));
    const res = await verifyInitData(data, BOT_TOKEN, NOW);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.user.id).toBe(42);
      expect(res.user.username).toBe("tester");
    }
  });

  it("rejects a tampered user id", async () => {
    const data = buildInitData(userFields(42, NOW - 10));
    const params = new URLSearchParams(data);
    params.set("user", JSON.stringify({ id: 43, username: "tester" }));
    const res = await verifyInitData(params.toString(), BOT_TOKEN, NOW);
    expect(res).toEqual({ ok: false, reason: "bad_hash" });
  });

  it("rejects data signed with another bot token", async () => {
    const data = buildInitData(userFields(42, NOW - 10), "999:other-token");
    const res = await verifyInitData(data, BOT_TOKEN, NOW);
    expect(res).toEqual({ ok: false, reason: "bad_hash" });
  });

  it("accepts correctly signed initData however old its auth_date is (no expiry)", async () => {
    const data = buildInitData(userFields(42, NOW - 30 * 24 * 3600));
    const res = await verifyInitData(data, BOT_TOKEN, NOW);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.user.id).toBe(42);
  });

  it("still rejects old initData with a tampered signature (signature, not time, is the gate)", async () => {
    const data = buildInitData(userFields(42, NOW - 30 * 24 * 3600));
    const params = new URLSearchParams(data);
    params.set("user", JSON.stringify({ id: 43, username: "tester" }));
    const res = await verifyInitData(params.toString(), BOT_TOKEN, NOW);
    expect(res).toEqual({ ok: false, reason: "bad_hash" });
  });

  it("rejects initData dated in the future", async () => {
    const data = buildInitData(userFields(42, NOW + 600));
    const res = await verifyInitData(data, BOT_TOKEN, NOW);
    expect(res).toEqual({ ok: false, reason: "future" });
  });

  it("rejects missing or malformed hash and empty input", async () => {
    expect(await verifyInitData("", BOT_TOKEN, NOW)).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(await verifyInitData("auth_date=1&user=%7B%7D", BOT_TOKEN, NOW)).toEqual({
      ok: false,
      reason: "malformed",
    });
    expect(await verifyInitData("hash=zz", BOT_TOKEN, NOW)).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("rejects a signed payload without a valid user", async () => {
    const data = buildInitData({ auth_date: String(NOW - 5), user: "not-json" });
    const res = await verifyInitData(data, BOT_TOKEN, NOW);
    expect(res).toEqual({ ok: false, reason: "no_user" });
  });
});
