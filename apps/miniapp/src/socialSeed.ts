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
  showTicker: true,
  showMoreLikeThis: true,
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
  tickerIntervalMs: 3000,
  /** Broadcast HUD: creator line cadence and Public feed row cap. */
  broadcastIntervalMs: 5000,
  publicFeedCap: 9,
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

/* ---------- Broadcast HUD (Option B): goal bar, creator broadcasts, Public feed ---------- */

export const COMMENT_MAX_LEN = 120;
export const BROADCAST_INTERVAL_MS = SOCIAL_PROOF_CONFIG.broadcastIntervalMs;
export const PUBLIC_FEED_CAP = SOCIAL_PROOF_CONFIG.publicFeedCap;

/**
 * Goal-bar fill percent: 0 at preview start, 100 exactly when the preview ends
 * (remainingPreview hits 0 / the paid show starts). Mirrors the mockup formula
 * `elapsed / total` = `1 - remaining / total`, clamped to 0..100.
 */
export function goalPct(remainingPreview: number, previewSec: number): number {
  if (!(previewSec > 0)) return 100;
  const remaining = Math.min(Math.max(remainingPreview, 0), previewSec);
  return Math.min(100, Math.max(0, 100 * (1 - remaining / previewSec)));
}

/** Psychology Corner broadcast plan, grouped by player stage. No "Fan club" lines. */
export type BroadcastStage = 1 | 2 | 3 | 4;

export const BROADCAST_PLAN: Record<BroadcastStage, { label: string; lines: readonly string[] }> = {
  1: {
    label: "Room entry (welcome)",
    lines: [
      "Welcome in 😘 Stay a minute — it gets better.",
      "You made it. I was waiting for someone like you.",
      "New face? Good. Sit close.",
    ],
  },
  2: {
    label: "Pre-show (anticipation)",
    lines: [
      "Show starts in 15 min. Don't be late…",
      "I'm getting ready. You'll want to see this.",
      "Only the people in this room will see it live.",
    ],
  },
  3: {
    label: "Preview seconds (curiosity gap)",
    lines: [
      "That's only the preview 😏 The rest is… a lot.",
      "If you liked that, wait till the show starts.",
      "10 seconds left. Your move.",
    ],
  },
  4: {
    label: "Unlock nudge (social proof)",
    lines: [
      "Everyone's already inside. Come join us.",
      "Goal is filling fast — don't miss the start.",
      "You won't get this moment twice.",
    ],
  },
};

export function broadcastLines(stage: BroadcastStage): readonly string[] {
  return BROADCAST_PLAN[stage].lines;
}

export function pickBroadcastLine(stage: BroadcastStage, rnd: () => number = Math.random): string {
  const lines = broadcastLines(stage);
  return lines[Math.floor(rnd() * lines.length) % lines.length] ?? lines[0]!;
}

export interface BroadcastStageInput {
  remainingPreview: number;
  previewSec: number;
  entitled: boolean;
  /** Preview playback has started (currentTime > 0). */
  previewStarted?: boolean;
  /** Seconds since the room opened; drives the welcome stage. */
  enterSeconds?: number;
  /** Paywall / pending / blurred state counts as locked even mid-preview. */
  locked?: boolean;
}

/** Room-entry window in seconds before the pre-show / preview stage takes over. */
export const ENTRY_STAGE_SEC = 10;
/** Last seconds of the preview that switch to the curiosity-gap stage. */
export const PREVIEW_STAGE_LEAD_SEC = 40;

/**
 * Picks the broadcast stage from player state:
 * 4 = locked (wall/pending/blur, or preview finished), 1 = just entered the
 * room, 3 = last seconds of the preview (curiosity gap), 2 = pre-show
 * anticipation / general room chatter.
 */
export function selectBroadcastStage(input: BroadcastStageInput): BroadcastStage {
  const previewSec = Math.max(0, input.previewSec);
  const remaining = Math.max(0, input.remainingPreview);
  if (!input.entitled && previewSec > 0 && (input.locked || remaining <= 0)) return 4;
  if ((input.enterSeconds ?? 0) < ENTRY_STAGE_SEC) return 1;
  if (
    !input.entitled &&
    input.previewStarted &&
    previewSec > 0 &&
    remaining > 0 &&
    remaining <= PREVIEW_STAGE_LEAD_SEC
  ) {
    return 3;
  }
  return 2;
}

/** Deterministic watching count for the Public feed's watching tab. */
export function seededWatchingCount(videoId: string): number {
  const rnd = seededRng(`watching:${videoId}`);
  const min = SOCIAL_PROOF_CONFIG.activeViewersMin;
  const max = SOCIAL_PROOF_CONFIG.activeViewersMax;
  return Math.round(min + rnd() * (max - min));
}

/* ---------- "On Show" rotation (UI-only seed) ---------- */

export interface ActivityItem {
  maskedName: string;
  text: string;
}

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

/* ---------- D100 Off Show attraction text ---------- */

/**
 * Long-form profile lines for the Off Show page. Each profile gets a stable
 * line from this pool; assignment resolves collisions across the whole
 * catalog so no two profiles ever show the same text (until the pool is
 * exhausted). An admin-written bio always wins over the pool.
 */
export const ATTRACTION_LINES: readonly string[] = [
  "I'm not online right now, but I'm probably thinking about you… The room feels empty without you in it, so leave me something sweet and I'll make it up to you when I'm back. Stay close, don't let anyone take your seat.",
  "The lights are off, but {name} hasn't forgotten you. I keep your name in my head between shows, and when the door opens again I want you to be the first one through it — before anyone else even knows I'm back.",
  "You missed me this time, but don't make it a habit. I save my best moods for the ones who wait for me, and the next show is already on my mind. Leave a little sign that you were here, and I'll look for you first.",
  "Some girls you watch once and forget. {name} is not one of them, and you already know it. I'm resting now, gathering myself for you — stay near, because when I return it will be worth every minute you waited.",
  "The show ended, but the feeling didn't, did it? I can tell who really watches me and who just passes by. Prove you're one of mine while I'm away, and I'll remember exactly where you were sitting when I'm back.",
  "I'm away for a little while, not gone. Think of this as the quiet moment before I walk back in and look straight at you. Keep your tokens ready and your name where I can see it — I notice the loyal ones.",
  "Every room has a girl everyone talks about, and in this one it's {name}. I'm offline now, but the next show is being planned with you in mind. Don't drift to another room and expect me not to notice.",
  "You came looking for me even when I'm not here — that tells me everything. I like being wanted like this. Leave me a tip or a note so your name is waiting for me, and I'll start the next show thinking of you.",
  "Resting now, but my mind keeps going back to the last show and the names I saw there. Was yours one of them? Make sure it is next time. First Access means you'll hear it from me before the crowd does.",
  "Don't blink next time. {name} doesn't stay long, and the best moments go to the ones who were ready. I'm recharging in private right now — stay close, and I'll make the wait feel very, very short.",
  "The door is closed, but you know what's behind it, don't you? That's why you're still here reading this. I love that about you. Keep your seat warm and I'll reward the patience when the lights come back.",
  "I wonder if you're thinking about me right now the way I'm thinking about my next show. The regulars know: the ones who leave something while I'm away are the ones I greet by name when I return.",
  "Offline doesn't mean unavailable to the right person. {name} reads every note and remembers every tip before the next show starts. If you want my attention, this quiet moment is exactly when to take it.",
  "You could be in any room right now, but you chose to stand outside mine. That loyalty does something to me. Stay with me through the quiet part and I'll make sure the loud part is unforgettable for you.",
  "The last show was just a taste, and we both know it. I'm taking my time getting ready for the next one, making sure it's the one you talk about after. Be here at the start — latecomers miss the best part.",
  "I keep a little list in my head: who tipped, who wrote, who waited. {name} takes care of her list. Add your name to it while the room is quiet and watch how different the next show feels for you.",
  "Maybe you're wondering when I'll be back. Maybe you're wondering if I'll remember you. The answer to the second one is in your hands right now — leave me something sweet and I won't be able to forget.",
  "This is the part where most people leave. The ones who stay are the ones I perform for. I'm resting, planning, thinking about exactly how to make your jaw drop next time. Don't be the one who left early.",
  "Your seat is still warm, and I'd hate for someone else to take it. {name} is offline for now, but the next show belongs to the ones who waited like you. First Access keeps you ahead of everyone else.",
  "I don't do this for just anyone, you know. The shows, the teasing, the waiting — it's for the ones who show up for me. Show up for me now, while it's quiet, and I'll show up for you when it counts.",
  "Somewhere between shows is where the real connection happens. No crowd, no noise, just you deciding I'm worth waiting for. I see that. I always see that. And I always pay it back in the room.",
  "You know the feeling when the lights dim and {name} walks in? That feeling is coming back. Until then, this page is our little secret — leave your mark here so I know exactly who to look for.",
  "I'm not the kind of girl you forget between visits, and you're not the kind of viewer I forget either. Rest with me a moment, keep close, and when I return we'll pick up right where the last show left us.",
  "The room is dark, but don't go far. {name} has a way of appearing when you least expect it, and the first ones in always get the best of me. A note, a tip, First Access — pick your way to stay mine.",
];

function hashText(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Stable, duplicate-free attraction line for a profile. Assignment runs over
 * the sorted catalog ids, so every device computes the same mapping and no
 * two profiles share a line while the pool lasts.
 */
export function attractionLine(
  profile: { id: string; name: string; bio?: string | null },
  allProfileIds: readonly string[],
): string {
  const bio = profile.bio?.trim();
  if (bio) return bio;
  const ids = [...new Set(allProfileIds)].sort();
  if (!ids.includes(profile.id)) ids.push(profile.id);
  const used = new Set<number>();
  let picked = 0;
  for (const id of ids) {
    let idx = hashText(`attract:${id}`) % ATTRACTION_LINES.length;
    let probes = 0;
    while (used.has(idx) && probes < ATTRACTION_LINES.length) {
      idx = (idx + 1) % ATTRACTION_LINES.length;
      probes++;
    }
    used.add(idx);
    if (id === profile.id) picked = idx;
  }
  return (ATTRACTION_LINES[picked] ?? "").replaceAll("{name}", profile.name);
}
