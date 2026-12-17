/**
 * Decides how the "active" chip is drawn so it always stays on the same row
 * as the other chips and never wraps to a new line.
 *
 *   0  full label + bars   "active 3,000"
 *   1  short label + bars  "Atv 3,000"
 *   2  short label only    "Atv 3,000" (bars dropped)
 *   3  hidden (not even the short form fits)
 *
 * Widths are the chip's WORST-CASE widths (max digits), so the tier does not
 * flip every 10s when the count changes. Pure function, easy to test.
 */
export type FitTier = 0 | 1 | 2 | 3;

export function pickFitTier(
  available: number,
  fullWidth: number,
  shortWidth: number,
  barsWidth: number,
): FitTier {
  const slack = 0.5; // sub-pixel rounding
  if (fullWidth <= available + slack) return 0;
  if (shortWidth <= available + slack) return 1;
  if (shortWidth - barsWidth <= available + slack) return 2;
  return 3;
}
