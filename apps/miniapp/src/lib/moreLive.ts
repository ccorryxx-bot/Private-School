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

export function initialOf(username: string): string {
  return [...username][0]?.toUpperCase() ?? "?";
}
