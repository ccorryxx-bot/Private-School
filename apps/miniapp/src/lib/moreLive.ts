/**
 * D135 More live grid helpers (pure, tested): viewer-count formatting like
 * the approved mockup ("12.4k") and the deterministic gradient behind a
 * card whose preview image failed to load (mockup placeholder look).
 */

export function formatViewers(viewers: number): string {
  if (!Number.isFinite(viewers) || viewers <= 0) return "0";
  if (viewers < 1000) return String(Math.floor(viewers));
  const k = viewers / 1000;
  // One decimal, but "12.0k" reads as a fake round number — trim it.
  return `${k.toFixed(1).replace(/\.0$/, "")}k`;
}

/** Stable per-username hue so a model's fallback card keeps its color. */
export function fallbackGradient(username: string): string {
  let hash = 0;
  for (const ch of username) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  const hue = hash % 360;
  return `linear-gradient(160deg, hsl(${hue} 75% 62%), hsl(${(hue + 60) % 360} 70% 34%))`;
}

/** Same charset the Worker enforces on upstream usernames (lib/more-live.ts). */
const USERNAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * D136 in-app room player: the platform's official Player widget, embedded
 * in an iframe (host sends no X-Frame-Options, probed 2026-12-28).
 * strict=1 keeps the tapped model only (offline/private message otherwise,
 * never a substitute model); playerId turns on the postMessage bridge so
 * the room page can tell a playing stream from a blank frame. No affiliate
 * userId — More stays non-commercial; if the widget refuses without one,
 * the room page's external-open fallback is the way out. Returns null for
 * any username outside the Worker-validated charset: never build a URL
 * from unvalidated input.
 */
export function morePlayerUrl(username: string): string | null {
  if (!USERNAME_RE.test(username)) return null;
  return `https://creative.whitetrafsa.com/widgets/Player?modelName=${encodeURIComponent(username)}&strict=1&playerId=more-room`;
}

/** Origin the Player widget posts its ready/play/error events from. */
export const MORE_PLAYER_ORIGIN = "https://creative.whitetrafsa.com";

export function initialOf(username: string): string {
  return [...username][0]?.toUpperCase() ?? "?";
}
