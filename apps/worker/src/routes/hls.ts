import type { Env } from "../env";
import { HLS_INIT_RE, HLS_SEG_RE, parseRungs, rewriteMaster, rewriteMediaPlaylist } from "../lib/hls";
import { HttpError } from "../lib/http";
import { memoGet, memoSet } from "../lib/memo";
import { streamSecret } from "../lib/secrets";
import { verifyStreamToken } from "../lib/stream-token";
import { VIDEO_ID_RE } from "./stream";

/** /hls/:videoId/master.m3u8 and /hls/:videoId/:rung/(index.m3u8 | init_N.mp4 | seg_NNNNN.m4s) */
export const HLS_ROUTE_RE =
  /^\/hls\/([^/]+)\/(master\.m3u8|[a-z0-9]{3,8}\/(?:index\.m3u8|init_\d{1,2}\.mp4|seg_\d{5}\.m4s))$/;

interface HlsVideoRow {
  is_published: number;
  hls_prefix: string | null;
  hls_preview_segs: number | null;
  hls_renditions: string | null;
}

const PLAYLIST_TYPE = "application/vnd.apple.mpegurl";

const NO_STORE = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};

/**
 * GET /hls/... (D38). The token (kind "hls") carries the number of preview
 * segments for a locked viewer, or null for an entitled one. The limit is
 * enforced twice: the media playlist lists only the preview segments, and a
 * segment request at or past the limit is refused, so a locked player cannot
 * fetch a paid segment by guessing its name. Rung names come from the stored
 * list, segment names from a strict pattern: no path is built from free input.
 */
export async function handleHls(
  req: Request,
  env: Env,
  now: number,
  videoId: string,
  subpath: string,
): Promise<Response> {
  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");

  const token = new URL(req.url).searchParams.get("t");
  if (!token) throw new HttpError(401, "unauthorized");
  const claims = await verifyStreamToken(token, await streamSecret(env), now, {
    videoId,
    kind: "hls",
  });
  if (!claims) throw new HttpError(401, "unauthorized");
  if (!env.MEDIA) throw new HttpError(500, "storage_not_configured");

  let video = memoGet<HlsVideoRow>(env.DB, `hls:${videoId}`, now);
  if (video === undefined) {
    const row = await env.DB.prepare(
      "SELECT is_published, hls_prefix, hls_preview_segs, hls_renditions FROM videos WHERE id = ?1",
    )
      .bind(videoId)
      .first<HlsVideoRow>();
    if (!row || row.is_published !== 1 || !row.hls_prefix) throw new HttpError(404, "not_found");
    video = row;
    memoSet(env.DB, `hls:${videoId}`, row, now);
  }
  const prefix = video.hls_prefix;
  const rungs = parseRungs(video.hls_renditions);
  if (!prefix || !rungs) throw new HttpError(404, "not_found");

  // A locked token can never exceed the stored preview boundary, even if the data changed after issue.
  const limit =
    claims.lim === null
      ? null
      : Math.min(claims.lim, video.hls_preview_segs ?? claims.lim);

  if (subpath === "master.m3u8") {
    const obj = await env.MEDIA.get(`${prefix}/master.m3u8`);
    if (!obj) throw new HttpError(404, "not_found");
    const text = rewriteMaster(await obj.text(), token);
    return new Response(text, { headers: { "Content-Type": PLAYLIST_TYPE, ...NO_STORE } });
  }

  const slash = subpath.indexOf("/");
  const rung = subpath.slice(0, slash);
  const name = subpath.slice(slash + 1);
  if (!rungs.includes(rung)) throw new HttpError(404, "not_found");
  const key = `${prefix}/${rung}/${name}`;

  if (name === "index.m3u8") {
    const obj = await env.MEDIA.get(key);
    if (!obj) throw new HttpError(404, "not_found");
    const text = rewriteMediaPlaylist(await obj.text(), token, limit);
    return new Response(text, { headers: { "Content-Type": PLAYLIST_TYPE, ...NO_STORE } });
  }

  const seg = HLS_SEG_RE.exec(name);
  if (seg) {
    if (limit !== null && Number(seg[1]) >= limit) throw new HttpError(403, "preview_over");
  } else if (!HLS_INIT_RE.test(name)) {
    throw new HttpError(404, "not_found");
  }

  const obj = await env.MEDIA.get(key);
  if (!obj) throw new HttpError(404, "not_found");
  return new Response(obj.body, {
    headers: {
      "Content-Type": "video/mp4",
      "Content-Length": String(obj.size),
      ...NO_STORE,
    },
  });
}
