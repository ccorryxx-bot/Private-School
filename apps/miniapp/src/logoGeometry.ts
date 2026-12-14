/**
 * Frame-relative geometry for the AV-LIVE glass logo overlay.
 *
 * The player stage never matches every source aspect: inline the stage is a
 * fixed 16/9 box and the videos render with `object-fit: contain`, so a
 * portrait source is letterboxed with black bars left/right. Saved logo
 * percentages (width/height/bottom, migrations 0010/0011) mean "% of the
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
}

/** Right inset as % of frame width (matches the admin preview's 3.5%). */
export const LOGO_RIGHT_INSET_PCT = 3.5;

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
 * the frame's bottom edge, right inset is 3.5% of frame width from the
 * frame's right edge. The result is clamped inside the stage bounds so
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
  const right = frame.x + frame.width - (frame.width * LOGO_RIGHT_INSET_PCT) / 100;
  const bottom = frame.y + frame.height - (frame.height * spec.bottomPct) / 100;
  const clamp = (v: number, max: number) => Math.min(Math.max(0, v), Math.max(0, max));
  return {
    x: clamp(right - width, stageW - width),
    y: clamp(bottom - height, stageH - height),
    width,
    height,
  };
}
