/** Pure helpers for the HLS ladder (D38): validation, preview boundary, playlist rewriting. */

export const HLS_RUNG_RE = /^[a-z0-9]{3,8}$/;
export const HLS_PREFIX_RE = /^hls\/[a-z0-9][a-z0-9-]{0,63}$/;
export const HLS_SEG_RE = /^seg_(\d{5})\.m4s$/;
export const HLS_INIT_RE = /^init_\d{1,2}\.mp4$/;
export const HLS_MAX_RUNGS = 6;

/** Parses the stored rung list: a non-empty JSON array of unique rung names, lowest first. */
export function parseRungs(raw: string | null): string[] | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > HLS_MAX_RUNGS) return null;
  const out: string[] = [];
  for (const r of parsed) {
    if (typeof r !== "string" || !HLS_RUNG_RE.test(r) || out.includes(r)) return null;
    out.push(r);
  }
  return out;
}

/**
 * Preview boundary in whole segments. The ladder is cut on a segment grid, so a
 * preview that is not a multiple of the segment length plays up to one segment
 * short (documented, D38). A preview shorter than one segment still gets one.
 */
export function previewSegments(previewSec: number, segSec: number): number {
  if (previewSec <= 0 || segSec <= 0) return 0;
  return Math.max(1, Math.floor(previewSec / segSec));
}

function withToken(uri: string, token: string): string {
  return `${uri}?t=${token}`;
}

/** Adds the token to every URI="..." attribute of a tag line (EXT-X-MAP, EXT-X-MEDIA, ...). */
function rewriteTagUris(line: string, token: string): string {
  return line.replace(/URI="([^"]*)"/g, (_m, uri: string) => `URI="${withToken(uri, token)}"`);
}

/** Master playlist: every variant URI gets the token so the player can follow it. */
export function rewriteMaster(text: string, token: string): string {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line === "") continue;
    if (line.startsWith("#")) out.push(rewriteTagUris(line, token));
    else out.push(withToken(line, token));
  }
  return `${out.join("\n")}\n`;
}

/**
 * Media playlist for one rung. limit = number of preview segments for a locked
 * token (the playlist then lists only those and ends with EXT-X-ENDLIST, so the
 * player sees a short finished video), or null for an entitled token (all
 * segments). Every URI gets the token.
 */
export function rewriteMediaPlaylist(text: string, token: string, limit: number | null): string {
  const header: string[] = [];
  const segs: string[][] = [];
  let pending: string[] = [];
  let sawSegment = false;
  for (const line of text.split(/\r?\n/)) {
    if (line === "" || line.startsWith("#EXT-X-ENDLIST")) continue;
    if (line.startsWith("#")) {
      if (!sawSegment && !line.startsWith("#EXTINF")) header.push(rewriteTagUris(line, token));
      else pending.push(rewriteTagUris(line, token));
      if (line.startsWith("#EXTINF")) sawSegment = true;
      continue;
    }
    pending.push(withToken(line, token));
    segs.push(pending);
    pending = [];
  }
  const kept = limit === null ? segs : segs.slice(0, limit);
  const out = [...header, ...kept.flat(), "#EXT-X-ENDLIST"];
  return `${out.join("\n")}\n`;
}
