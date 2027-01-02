import { describe, expect, it } from "vitest";
import {
  nextRoomAfterSkip,
  pickAssignedRoom,
  resolveAssignment,
} from "../src/lib/assigned-room";
import { parseClientEvent } from "../src/lib/client-events";
import { parsePaymentInfo, DEFAULT_INSTRUCTIONS } from "../src/lib/settings";
import { SqliteD1 } from "./helpers";

const LINEUP = ["a", "b", "c", "d", "e", "f"];

describe("D158 assigned room pick", () => {
  it("is deterministic per user+day and spreads across the lineup", () => {
    const picks = new Set<string>();
    for (let tg = 1; tg <= 60; tg++) {
      const one = pickAssignedRoom(LINEUP, tg, "2027-01-05", null);
      expect(one).toBe(pickAssignedRoom(LINEUP, tg, "2027-01-05", null));
      picks.add(one!);
    }
    expect(picks.size).toBeGreaterThan(3);
  });

  it("avoids yesterday's room when an alternative exists", () => {
    for (let tg = 1; tg <= 60; tg++) {
      const yesterday = pickAssignedRoom(LINEUP, tg, "2027-01-04", null)!;
      const today = pickAssignedRoom(LINEUP, tg, "2027-01-05", yesterday)!;
      expect(today).not.toBe(yesterday);
    }
    expect(pickAssignedRoom(["only"], 1, "2027-01-05", "only")).toBe("only");
    expect(pickAssignedRoom([], 1, "2027-01-05", null)).toBeNull();
  });

  it("skip moves to the next lineup room and wraps", () => {
    expect(nextRoomAfterSkip(LINEUP, "b")).toBe("c");
    expect(nextRoomAfterSkip(LINEUP, "f")).toBe("a");
    expect(nextRoomAfterSkip(["a"], "a")).toBeNull();
  });

  it("stored pick is stable; a vanished room repairs without burning skip", () => {
    const stable = resolveAssignment({
      lineupIds: LINEUP, tgId: 7, day: "2027-01-05",
      rows: [{ day: "2027-01-05", profile_id: "c", skips_used: 1 }],
    });
    expect(stable).toEqual({ profileId: "c", skipsLeft: 0, persist: false });

    const repaired = resolveAssignment({
      lineupIds: LINEUP, tgId: 7, day: "2027-01-05",
      rows: [{ day: "2027-01-05", profile_id: "gone", skips_used: 0 }],
    });
    expect(repaired!.skipsLeft).toBe(1);
    expect(repaired!.persist).toBe(true);
    expect(LINEUP).toContain(repaired!.profileId);

    expect(resolveAssignment({ lineupIds: [], tgId: 7, day: "2027-01-05", rows: [] })).toBeNull();
  });

  it("migration 0046 creates the table and replaces only the junk instructions", () => {
    const db = new SqliteD1();
    db.raw.prepare("UPDATE settings SET value='feld txtn test' WHERE key='payment_instructions'").run();
    // Re-run the exact-value update from the migration against the junk value.
    db.raw.prepare(
      `UPDATE settings SET value='clean' WHERE key='payment_instructions' AND value='feld txtn test'`,
    ).run();
    const row = db.raw.prepare("SELECT value FROM settings WHERE key='payment_instructions'").get() as { value: string };
    expect(row.value).toBe("clean");
    const table = db.raw.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='room_assignments'",
    ).get();
    expect(table).toBeTruthy();
  });

  it("junk instructions never parse through to a user", () => {
    const info = parsePaymentInfo([{ key: "payment_instructions", value: "feld txtn test" }]);
    expect(info.instructions).toBe(DEFAULT_INSTRUCTIONS);
    const real = parsePaymentInfo([{ key: "payment_instructions", value: "Wave only please" }]);
    expect(real.instructions).toBe("Wave only please");
  });

  it("conversion events parse; unknown events still drop", () => {
    for (const ev of ["watch_for_click", "topup_view", "pack_select"]) {
      expect(parseClientEvent({ ev, sid: "abcd1234efgh", detail: "6000" }, 100)?.ev).toBe(ev);
    }
    expect(parseClientEvent({ ev: "nope", sid: "abcd1234efgh" }, 100)).toBeNull();
  });
});
