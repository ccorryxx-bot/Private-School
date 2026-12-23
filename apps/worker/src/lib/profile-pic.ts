/**
 * Public URL of a profile picture (D63).
 *
 * The path alone never changes when the owner replaces a picture, and the route is cached for an
 * hour (browser, Telegram WebView, Cloudflare), so a replaced picture kept showing the old one.
 * Every upload gets a new random object key, so a short hash of the key goes in the query string:
 * a new picture means a new URL, and anything cached under the old URL is simply never asked for.
 * The route matches on the path only, so the query is ignored there.
 */
export function profilePicUrl(
  profileId: string,
  picKey: string | null | undefined,
  route: "profile-pic" | "profile-bg" = "profile-pic",
): string | null {
  if (!picKey) return null;
  let h = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < picKey.length; i++) {
    h ^= picKey.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `/${route}/${profileId}?v=${h.toString(36)}`;
}
