/**
 * Side-alternating brand watermark geometry (D39).
 *
 * The watermark is a UI overlay (never burned into the video): the AV-LIVE logo
 * with the app host under it, shown on the LEFT side for a while, faded out, then
 * on the RIGHT side, and so on. All numbers are relative to the rendered VIDEO
 * FRAME (logoGeometry.computeContainRect), so the mark never lands in a
 * letterbox bar and scales with inline, theatre and fullscreen alike.
 */

import type { Rect } from "./logoGeometry";

export type WatermarkSide = "left" | "right";

/** How long one side stays visible, and the opacity fade in/out. */
export const WM_VISIBLE_MS = 20_000;
export const WM_FADE_MS = 1_200;

/** Horizontal anchor (fraction of frame width) of the lockup's CENTER per side. */
const ANCHOR_X: Record<WatermarkSide, number> = { left: 0.2, right: 0.8 };
/** Random height band (fraction of frame height) so the spot is not predictable. */
export const WM_Y_MIN = 0.3;
export const WM_Y_MAX = 0.7;

/** BrandLogo viewBox is 276 x 100. */
const LOGO_ASPECT = 100 / 276;
/** Rough average glyph width of the URL text, in font sizes (system sans). */
const URL_CHAR_EM = 0.58;
const URL_MIN_FONT_PX = 8;

export interface WatermarkSpec {
  /** Logo width, % of frame width. */
  logoPct: number;
  /** URL text height, % of frame width. */
  urlPct: number;
  urlText: string;
}

export interface WatermarkLayout {
  /** Lockup center in stage px. */
  centerX: number;
  centerY: number;
  logoWidthPx: number;
  fontPx: number;
}

export function otherSide(side: WatermarkSide): WatermarkSide {
  return side === "left" ? "right" : "left";
}

/** Uniform pick inside the height band; `rand` is injectable for tests. */
export function pickHeightUnit(rand: () => number = Math.random): number {
  const r = Math.min(1, Math.max(0, rand()));
  return WM_Y_MIN + r * (WM_Y_MAX - WM_Y_MIN);
}

function clampCenter(center: number, lo: number, hi: number, size: number, margin: number): number {
  const min = lo + size / 2 + margin;
  const max = hi - size / 2 - margin;
  // A lockup wider than the frame cannot fit a side: center it instead of overflowing one edge.
  if (min > max) return (lo + hi) / 2;
  return Math.min(max, Math.max(min, center));
}

/**
 * Lockup placement for one side. The box size is estimated (text width is not
 * measurable before render) and the center is clamped so the whole lockup stays
 * inside the frame, including the widest URL at the largest allowed size.
 */
export function computeWatermarkLayout(
  frame: Rect,
  side: WatermarkSide,
  heightUnit: number,
  spec: WatermarkSpec,
): WatermarkLayout {
  const logoWidthPx = (frame.width * spec.logoPct) / 100;
  const logoHeightPx = logoWidthPx * LOGO_ASPECT;
  const fontPx = Math.max(URL_MIN_FONT_PX, (frame.width * spec.urlPct) / 100);
  const hasUrl = spec.urlText.length > 0;
  const urlWidthPx = hasUrl ? spec.urlText.length * fontPx * URL_CHAR_EM : 0;
  const boxW = Math.max(logoWidthPx, urlWidthPx);
  const boxH = logoHeightPx + (hasUrl ? fontPx * 0.3 + fontPx * 1.25 : 0);

  const centerX = clampCenter(
    frame.x + frame.width * ANCHOR_X[side],
    frame.x,
    frame.x + frame.width,
    boxW,
    frame.width * 0.02,
  );
  const centerY = clampCenter(
    frame.y + frame.height * heightUnit,
    frame.y,
    frame.y + frame.height,
    boxH,
    frame.height * 0.04,
  );
  return { centerX, centerY, logoWidthPx, fontPx };
}
