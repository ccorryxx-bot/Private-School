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
  /** UI-only: rotates "On Show" across profiles per visit. Set false (or send onShow from the server) before production. */
  seedOnShow: true,
  /** How many profiles are On Show at once. */
  onShowCount: 2,
  /**
   * Rooms that are not On Show are closed: their videos cannot be opened from the room and show
   * "The show is over now..." (D61). Videos the user already bought/is waiting on stay openable.
   * Only applies while On Show is known (seedOnShow on, or the server sends onShow).
   * UI-level only until the server decides On Show and enforces it.
   */
  lockOffShowRooms: true,
  activeViewersMin: 150,
  activeViewersMax: 3000,
  activeViewersStepMin: 20,
  activeViewersStepMax: 80,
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
}

/** Server fields win; otherwise deterministic per-profile-id baselines (stable across renders). */
export function getProfileSocialStats(profile: ProfileGroup): ProfileSocialStats {
  const rnd = seededRng(`profile:${profile.id}`);
  const rating = Math.round((4.5 + rnd() * 0.5) * 10) / 10;
  const ratingCount = Math.round(18 + rnd() * 302);
  return {
    rating: profile.rating ?? rating,
    ratingCount: profile.ratingCount ?? ratingCount,
  };
}

/* ---------- "On Show" rotation (UI-only seed) ---------- */

export interface OnShowState {
  /** Ids already shown in the current cycle (every profile gets a turn before any repeats). */
  seen: string[];
  /** Ids shown on the previous visit; avoided at cycle boundaries. */
  last: string[];
}

function shuffled<T>(list: T[], rnd: () => number): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/**
 * Picks `count` profiles for this visit. Each profile is shown once per cycle,
 * and two consecutive visits never share a profile (when enough profiles exist).
 * New profiles join the next pick automatically because the pool is rebuilt from `ids`.
 */
export function pickOnShow(
  ids: string[],
  state: OnShowState,
  count: number,
  rnd: () => number = Math.random,
): { picked: string[]; state: OnShowState } {
  const n = Math.min(count, ids.length);
  if (n <= 0) return { picked: [], state: { seen: [], last: [] } };
  let seen = state.seen.filter((id) => ids.includes(id));
  const last = state.last.filter((id) => ids.includes(id));
  const pool = ids.filter((id) => !seen.includes(id) && !last.includes(id));
  let picked = shuffled(pool, rnd).slice(0, n);
  if (picked.length < n) {
    // Cycle exhausted: start a new one, topping up from profiles not shown last visit.
    seen = [];
    const rest = ids.filter((id) => !picked.includes(id));
    const fresh = rest.filter((id) => !last.includes(id));
    const filler = [...shuffled(fresh, rnd), ...shuffled(rest.filter((id) => last.includes(id)), rnd)];
    picked = picked.concat(filler.slice(0, n - picked.length));
  }
  return { picked, state: { seen: [...seen, ...picked], last: picked } };
}

/** D62: what the server said in the last catalog. undefined = an older server that sends nothing. */
let serverOnShowEnabled: boolean | undefined;

export function setServerOnShowEnabled(enabled: boolean | undefined): void {
  serverOnShowEnabled = enabled;
}

const ON_SHOW_STORAGE_KEY = "ps_on_show_v1";
let sessionOnShow: Set<string> | null = null;

function loadOnShowState(): OnShowState {
  try {
    const raw = window.localStorage.getItem(ON_SHOW_STORAGE_KEY);
    if (raw) {
      const v = JSON.parse(raw) as Partial<OnShowState>;
      if (Array.isArray(v.seen) && Array.isArray(v.last)) {
        return { seen: v.seen.map(String), last: v.last.map(String) };
      }
    }
  } catch {
    /* storage unavailable: fall through to a fresh state */
  }
  return { seen: [], last: [] };
}

function saveOnShowState(state: OnShowState): void {
  try {
    window.localStorage.setItem(ON_SHOW_STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* ignore */
  }
}

/**
 * Which profiles are On Show right now. A server-sent `onShow` always wins.
 * Otherwise the seeded rotation is picked once per page load (stable while the
 * user browses) and remembered so the next visit shows different profiles.
 */
export function resolveOnShowIds(profiles: ProfileGroup[]): Set<string> {
  // The owner switched On Show off on the server: no room is On Show and nothing is seeded.
  if (serverOnShowEnabled === false) return new Set();
  if (profiles.some((p) => p.onShow !== undefined)) {
    return new Set(profiles.filter((p) => p.onShow === true).map((p) => p.id));
  }
  if (!SOCIAL_PROOF_CONFIG.enabled || !SOCIAL_PROOF_CONFIG.seedOnShow) return new Set();
  const ids = profiles.map((p) => p.id).filter((id) => id !== "__all__");
  if (ids.length === 0) return new Set();
  if (sessionOnShow) {
    const still = new Set(ids.filter((id) => sessionOnShow!.has(id)));
    if (still.size > 0) return still;
  }
  const { picked, state } = pickOnShow(ids, loadOnShowState(), SOCIAL_PROOF_CONFIG.onShowCount);
  saveOnShowState(state);
  sessionOnShow = new Set(picked);
  return sessionOnShow;
}
