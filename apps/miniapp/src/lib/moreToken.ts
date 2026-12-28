/**
 * D141 More token features — pure entitlement/countdown logic for MoreView.
 * Tokens unlock OUR app features (fullscreen, sound, grid pin) only.
 */

export interface MoreEntitlements {
  morePassUntil: number;
  allAccessUntil: number;
  sound: Record<string, number>;
}

/** Watch Pass or All-Access active: fullscreen + sound everywhere. */
export function morePassActive(e: MoreEntitlements, nowSec: number): boolean {
  return e.morePassUntil > nowSec || e.allAccessUntil > nowSec;
}

export function morePassUntil(e: MoreEntitlements): number {
  return Math.max(e.morePassUntil, e.allAccessUntil);
}

/** Sound entitled in this room (pass, or per-model unlock still running). */
export function moreSoundActive(e: MoreEntitlements, username: string, nowSec: number): boolean {
  if (morePassActive(e, nowSec)) return true;
  return (e.sound[username.toLowerCase()] ?? 0) > nowSec;
}

/** "42:17" under an hour, "5:42:17" above; never negative. */
export function formatCountdown(untilSec: number, nowSec: number): string {
  const left = Math.max(0, Math.floor(untilSec - nowSec));
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = left % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Client request id for claim-first purchases (server replays duplicates). */
export function moreRequestId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `more-${Date.now().toString(36)}-${rand}`;
}
