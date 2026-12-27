import type { CatalogVideo, ProfileGroup } from "../api";

/**
 * D124 My Shows derivation (pure, unit-tested): individually bought shows
 * only. Pass/membership coverage is a header banner, never list rows —
 * the server marks own entitlements with `owned` so coverage folded into
 * state/expiresAt cannot leak in here.
 */
export interface MyShow {
  video: CatalogVideo;
  profileId: string | null;
  name: string;
  picUrl: string | null;
  ticket: boolean;
  /** Own expiry epoch sec; null = bought, 24h window not started yet. */
  expiresAt: number | null;
}

export function deriveMyShows(
  videos: CatalogVideo[],
  profiles: ProfileGroup[],
  nowSec: number,
): MyShow[] {
  const byId = new Map(profiles.map((p) => [p.id, p]));
  return videos
    .filter(
      (v) =>
        v.owned === true &&
        v.access !== "free" &&
        (v.ownedExpiresAt == null || v.ownedExpiresAt > nowSec),
    )
    .map((v) => {
      const profile = v.profileId ? byId.get(v.profileId) : undefined;
      return {
        video: v,
        profileId: v.profileId,
        name: profile?.name ?? v.title,
        picUrl: profile?.picUrl ?? null,
        ticket: v.ticketTokens != null,
        expiresAt: v.ownedExpiresAt ?? null,
      };
    })
    .sort((a, b) => {
      if (a.expiresAt === null) return b.expiresAt === null ? 0 : 1;
      if (b.expiresAt === null) return -1;
      return a.expiresAt - b.expiresAt;
    });
}

/** "21h 14m" / "46m" / "<1m" from seconds left (clamped at 0). */
export function formatTimeLeft(secLeft: number): string {
  const sec = Math.max(0, Math.floor(secLeft));
  if (sec < 60) return "<1m";
  const totalMin = Math.floor(sec / 60);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
}

/** "18:42:10" countdown for the pass/membership banner. */
export function formatCountdown(secLeft: number): string {
  const sec = Math.max(0, Math.floor(secLeft));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export type Urgency = "ok" | "soon" | "urgent";

export function urgency(secLeft: number): Urgency {
  if (secLeft <= 3600) return "urgent";
  if (secLeft <= 3 * 3600) return "soon";
  return "ok";
}
