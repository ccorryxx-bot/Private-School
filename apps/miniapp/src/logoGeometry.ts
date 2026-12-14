/**
 * Frame-relative geometry for the AV-LIVE glass logo overlay.
 *
 * The player stage never matches every source aspect: inline the stage is a
 * fixed 16/9 box and the videos render with `object-fit: contain`, so a
 * portrait source is letterboxed with black bars left/right. Saved logo
 * percentages (width/height/bottom/right, migrations 0010/0011/0012) mean "% of the
 * VIDEO FRAME" — the same meaning the admin preview uses on the natural-
 * aspect poster — so the logo box is computed from the rendered video
 * rect inside the stage, never from the stage itself. Anchoring to the
 * frame keeps the logo at the frame's bottom-right corner in inline,
 * theatre, and fullscreen alike.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LogoBoxSpec {
  /** Logo width as % of frame width. */
  widthPct: number;
  /** Logo height as % of frame height. */
  heightPct: number;
  /** Gap below the logo as % of frame height; 0 = flush with frame bottom. */
  bottomPct: number;
  /** Gap right of the logo as % of frame width; 0 = flush with frame right edge. */
  rightPct: number;
}

/** Pre-0012 right inset (% of frame width); preserved as the default. */
export const LOGO_RIGHT_DEFAULT_PCT = 3.5;

function positiveFinite(n: number): boolean {
  return Number.isFinite(n) && n > 0;
}

/**
 * The rendered content rect of a `object-fit: contain` video: the largest
 * rect with the source aspect that fits the stage, centered. Returns null
 * when any dimension is unknown (metadata not loaded yet) so callers can
 * render nothing instead of misplacing the logo.
 */
export function computeContainRect(
  stageW: number,
  stageH: number,
  vidW: number,
  vidH: number,
): Rect | null {
  if (!positiveFinite(stageW) || !positiveFinite(stageH) || !positiveFinite(vidW) || !positiveFinite(vidH)) {
    return null;
  }
  const scale = Math.min(stageW / vidW, stageH / vidH);
  const width = vidW * scale;
  const height = vidH * scale;
  return {
    x: (stageW - width) / 2,
    y: (stageH - height) / 2,
    width,
    height,
  };
}

/**
 * Logo box in stage px coordinates from frame-relative percentages:
 * width/height are % of the frame, bottom gap is % of frame height above
 * the frame's bottom edge, right gap is % of frame width from the frame's
 * right edge. Out-of-range inputs are clamped defensively (width+right
 * past 100% lands flush on the frame's left edge, never outside), and the
 * result is clamped inside both the frame and the stage bounds so
 * rounding can never push it outside.
 */
export function computeLogoBoxPx(
  frame: Rect,
  stageW: number,
  stageH: number,
  spec: LogoBoxSpec,
): Rect {
  const width = Math.min(Math.max(0, (frame.width * spec.widthPct) / 100), frame.width);
  const height = Math.min(Math.max(0, (frame.height * spec.heightPct) / 100), frame.height);
  const rightPct = Number.isFinite(spec.rightPct)
    ? Math.min(100, Math.max(0, spec.rightPct))
    : LOGO_RIGHT_DEFAULT_PCT;
  const right = frame.x + frame.width - (frame.width * rightPct) / 100;
  const bottom = frame.y + frame.height - (frame.height * spec.bottomPct) / 100;
  const clamp = (v: number, max: number) => Math.min(Math.max(0, v), Math.max(0, max));
  const inFrame = (v: number, lo: number, size: number, span: number) =>
    Math.min(Math.max(v, lo), Math.max(lo, lo + span - size));
  return {
    x: inFrame(clamp(right - width, stageW - width), frame.x, width, frame.width),
    y: inFrame(clamp(bottom - height, stageH - height), frame.y, height, frame.height),
    width,
    height,
  };
}
