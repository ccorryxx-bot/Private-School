/**
 * Social-proof seed data ("fake future" / Mockup A): per-video baselines
 * and the activity ticker pool.
 *
 * This is the single place to edit or switch it all off: set
 * `SOCIAL_PROOF_CONFIG.enabled` to false (or any per-section flag) to hide
 * a section. When a real reactions / recent-orders endpoint exists,
 * `CatalogVideo` fields win over the seeded baselines below and the pool
 * can be replaced by fetched data.
 */
import type { CatalogVideo, ProfileGroup, VideoReactions } from "./api";

export const SOCIAL_PROOF_CONFIG = {
  enabled: true,
  showReactions: true,
  showStats: true,
  showTicker: true,
  showPromo: true,
  showMoreLikeThis: true,
  showStickyCta: true,
  showActiveViewers: true,
  showProfileRatings: true,
  /** UI-only: marks a seeded subset of profiles "On Show". Set false (or send onShow from the server) before production. */
  seedOnShow: true,
  activeViewersMin: 150,
  activeViewersMax: 3000,
  activeViewersIntervalMs: 10000,
  tickerIntervalMs: 3000,
  promoIntervalMs: 3000,
} as const;

export interface VideoSocialStats {
  views: number;
  rating: number;
  reactions: VideoReactions;
}

/** 12400 -> "12.4K", 4200 -> "4.2K", 913 -> "913". */
export function formatK(n: number): string {
  const v = Math.max(0, Math.floor(n));
  if (v >= 1_000_000) return `${trim1(v / 1_000_000)}M`;
  if (v >= 1_000) return `${trim1(v / 1_000)}K`;
  return `${v}`;
}

function trim1(x: number): string {
  const s = x.toFixed(1);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}

/** "Aungthet" -> "A***t" (first + "***" + last); short names keep just the first letter. */
export function maskName(name: string): string {
  const clean = name.trim();
  if (clean.length <= 2) return `${clean.slice(0, 1)}***`;
  return `${clean[0]}***${clean[clean.length - 1]}`;
}

export function formatMinutesAgo(minutes: number): string {
  if (minutes < 60) return `${minutes} min ago`;
  const h = Math.floor(minutes / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

/** FNV-1a hash -> mulberry32 stream, so baselines are stable for a video id. */
function seededRng(seedText: string): () => number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seedText.length; i++) {
    h ^= seedText.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Server-provided fields win; missing fields fall back to deterministic
 * per-video-id baselines (different numbers per card, stable across renders).
 */
export function getVideoSocialStats(video: CatalogVideo): VideoSocialStats {
  const rnd = seededRng(video.id);
  const between = (min: number, max: number) => Math.round(min + rnd() * (max - min));
  const seeded: VideoSocialStats = {
    views: between(3_800, 18_400),
    rating: Math.round((4.6 + rnd() * 0.4) * 10) / 10,
    reactions: {
      heart: between(1_100, 5_800),
      fire: between(700, 3_800),
      wow: between(180, 1_280),
    },
  };
  return {
    views: video.views ?? seeded.views,
    rating: video.rating ?? seeded.rating,
    reactions: {
      heart: video.reactions?.heart ?? seeded.reactions.heart,
      fire: video.reactions?.fire ?? seeded.reactions.fire,
      wow: video.reactions?.wow ?? seeded.reactions.wow,
    },
  };
}

export interface ActivityItem {
  maskedName: string;
  text: string;
}

interface ActivitySeedEntry {
  name: string;
  action: string;
  minutesAgo: number;
  withAmount: boolean;
}

/** Curated recent-activity pool; names are masked before render. */
const ACTIVITY_SEED: ActivitySeedEntry[] = [
  { name: "Aungthet", action: "bought", minutesAgo: 2, withAmount: true },
  { name: "Khineko", action: "unlocked after Preview", minutesAgo: 5, withAmount: false },
  { name: "Maynandar", action: "reacted ❤️", minutesAgo: 8, withAmount: false },
  { name: "Thura", action: "bought", minutesAgo: 13, withAmount: true },
  { name: "Nanda", action: "unlocked after Preview", minutesAgo: 19, withAmount: false },
  { name: "Zwehtet", action: "bought", minutesAgo: 27, withAmount: true },
];

export function buildActivityItems(video: CatalogVideo): ActivityItem[] {
  return ACTIVITY_SEED.map((e) => {
    const amount = e.withAmount ? ` ${video.price.toLocaleString("en-US")} MMK` : "";
    return {
      maskedName: maskName(e.name),
      // Short English line: "bought 5,999 MMK · 2 min ago" (the title is left out on purpose).
      text: `${e.action}${amount} · ${formatMinutesAgo(e.minutesAgo)}`,
    };
  });
}

export interface ProfileSocialStats {
  rating: number;
  ratingCount: number;
  onShow: boolean;
}

/** Server fields win; otherwise deterministic per-profile-id baselines (stable across renders). */
export function getProfileSocialStats(profile: ProfileGroup): ProfileSocialStats {
  const rnd = seededRng(`profile:${profile.id}`);
  const rating = Math.round((4.5 + rnd() * 0.5) * 10) / 10;
  const ratingCount = Math.round(18 + rnd() * 302);
  const seededOnShow = SOCIAL_PROOF_CONFIG.seedOnShow && rnd() < 0.34;
  return {
    rating: profile.rating ?? rating,
    ratingCount: profile.ratingCount ?? ratingCount,
    onShow: profile.onShow ?? seededOnShow,
  };
}
