import { describe, expect, it } from "vitest";
import {
  issueSession,
  SESSION_MAX_AGE_SEC,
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

  it("refresh keeps the original login time and stops at the absolute max age", async () => {
    const first = await issueSession(42, NOW, SESSION_SECRET);
    const later = NOW + SESSION_MAX_AGE_SEC - 100;
    const refreshed = await issueSession(42, later, SESSION_SECRET, first.claims.oiat);
    expect(refreshed.claims.oiat).toBe(NOW);
    expect(refreshed.claims.exp).toBe(NOW + SESSION_MAX_AGE_SEC);

    const tooLate = NOW + SESSION_MAX_AGE_SEC + 1;
    const stale = await signSession(
      { u: 42, iat: tooLate - 10, exp: tooLate + 1000, oiat: NOW },
      SESSION_SECRET,
    );
    expect(await verifySession(stale, SESSION_SECRET, tooLate)).toBeNull();
  });
});
