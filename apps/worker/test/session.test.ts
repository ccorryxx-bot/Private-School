import { describe, expect, it } from "vitest";
import {
  issueSession,
  SESSION_TTL_SEC,
  signSession,
  verifySession,
} from "../src/lib/session";
import { SESSION_SECRET } from "./helpers";

const NOW = 1_800_000_000;

describe("session tokens", () => {
  it("round-trips valid claims", async () => {
    const { token } = await issueSession(42, NOW, SESSION_SECRET);
    const claims = await verifySession(token, SESSION_SECRET, NOW + 5);
    expect(claims).toMatchObject({ u: 42, iat: NOW, oiat: NOW, exp: NOW + SESSION_TTL_SEC });
  });

  it("rejects a token signed with another secret", async () => {
    const { token } = await issueSession(42, NOW, "another-secret-another-secret-another-secret");
    expect(await verifySession(token, SESSION_SECRET, NOW)).toBeNull();
  });

  it("rejects a tampered payload", async () => {
    const { token } = await issueSession(42, NOW, SESSION_SECRET);
    const [v, , sig] = token.split(".");
    const forgedBody = btoa(
      JSON.stringify({ u: 1, iat: NOW, exp: NOW + 99999, oiat: NOW }),
    )
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(await verifySession(`${v}.${forgedBody}.${sig}`, SESSION_SECRET, NOW)).toBeNull();
  });

  it("rejects expired tokens and garbage", async () => {
    const { token } = await issueSession(42, NOW, SESSION_SECRET);
    expect(await verifySession(token, SESSION_SECRET, NOW + SESSION_TTL_SEC)).toBeNull();
    expect(await verifySession("garbage", SESSION_SECRET, NOW)).toBeNull();
    expect(await verifySession("v1.a.b", SESSION_SECRET, NOW)).toBeNull();
    expect(await verifySession("v2.a.b", SESSION_SECRET, NOW)).toBeNull();
  });

  it("refresh keeps the original login time and works indefinitely (no absolute ceiling)", async () => {
    const first = await issueSession(42, NOW, SESSION_SECRET);
    // 30 days after the original login — far past the former 12h ceiling.
    const later = NOW + 30 * 24 * 3600;
    const refreshed = await issueSession(42, later, SESSION_SECRET, first.claims.oiat);
    expect(refreshed.claims.oiat).toBe(NOW);
    // Per-token exp is now + TTL, never capped by the original login time.
    expect(refreshed.claims.exp).toBe(later + SESSION_TTL_SEC);
    expect(await verifySession(refreshed.token, SESSION_SECRET, later + 5)).toMatchObject({
      u: 42,
      oiat: NOW,
    });

    // A correctly signed token whose oiat is ancient but whose exp is still
    // in the future verifies: only the per-token exp gates validity now.
    const ancient = await signSession(
      { u: 42, iat: later - 10, exp: later + 1000, oiat: NOW },
      SESSION_SECRET,
    );
    expect(await verifySession(ancient, SESSION_SECRET, later)).not.toBeNull();
    // ...but once that per-token exp passes without a refresh, it is rejected.
    expect(await verifySession(ancient, SESSION_SECRET, later + 1000)).toBeNull();
  });
});
