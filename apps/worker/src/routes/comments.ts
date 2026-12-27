import type { Env } from "../env";
import { requireUserBatch } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import { VIDEO_ID_RE } from "./stream";
import { topFansDto, topFansStatement, type TipperRow } from "../lib/leaderboard";

export const COMMENTS_ROUTE_RE = /^\/api\/videos\/([^/]+)\/comments$/;
export const COMMENT_MAX_LEN = 120;
export const COMMENT_RATE_MAX = 8;
export const COMMENT_RATE_WINDOW_SEC = 60;
export const COMMENT_LIST_LIMIT = 50;

interface CommentRow {
  id: number;
  body: string;
  created_at: number;
  tg_id: number;
  username: string | null;
}

export interface CommentDto {
  id: number;
  username: string;
  text: string;
  createdAt: number;
  mine: boolean;
}

/** Collapses whitespace/control chars and trims; null when nothing is left. */
export function normalizeCommentBody(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const text = raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 0 ? text : null;
}

function toDto(row: CommentRow, viewerId: number): CommentDto {
  return {
    id: row.id,
    username: row.username?.trim() || "Guest",
    text: row.body,
    createdAt: row.created_at,
    mine: row.tg_id === viewerId,
  };
}

/** GET /api/videos/:id/comments — latest 50 comments, oldest first, + D122 Top Fans. */
export async function handleListComments(req: Request, env: Env, now: number): Promise<Response> {
  const videoId = COMMENTS_ROUTE_RE.exec(new URL(req.url).pathname)?.[1] ?? "";
  const { user, results } = await requireUserBatch(req, env, now, () => [
    env.DB.prepare("SELECT id FROM videos WHERE id = ?1 AND is_published = 1 AND kind = 'room'").bind(videoId),
    env.DB.prepare(
      `SELECT c.id, c.body, c.created_at, c.tg_id, u.username
         FROM comments c
         JOIN users u ON u.tg_id = c.tg_id
        WHERE c.video_id = ?1
        ORDER BY c.id DESC
        LIMIT ?2`,
    ).bind(videoId, COMMENT_LIST_LIMIT),
    // D122 Top Fans ride the comments payload (no extra round trip).
    topFansStatement(env.DB, videoId, now),
  ]);

  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");
  const video = (results[0]?.results as { id: string }[] | undefined)?.[0];
  if (!video) throw new HttpError(404, "not_found");

  const rows = (results[1]?.results as CommentRow[] | undefined) ?? [];
  rows.reverse();
  const topFans = topFansDto(
    (results[2]?.results as TipperRow[] | undefined) ?? [],
    user.tg_id,
  );
  return json({ comments: rows.map((row) => toDto(row, user.tg_id)), topFans });
}

/** POST /api/videos/:id/comments { text } — verified author, 120-char limit, 8/min per user. */
export async function handlePostComment(req: Request, env: Env, now: number): Promise<Response> {
  const videoId = COMMENTS_ROUTE_RE.exec(new URL(req.url).pathname)?.[1] ?? "";
  const body = await readJson(req, 2048);
  const { user, results } = await requireUserBatch(req, env, now, (tgId) => [
    env.DB.prepare("SELECT id FROM videos WHERE id = ?1 AND is_published = 1 AND kind = 'room'").bind(videoId),
    env.DB.prepare("SELECT COUNT(*) AS n FROM comments WHERE tg_id = ?1 AND created_at > ?2").bind(
      tgId,
      now - COMMENT_RATE_WINDOW_SEC,
    ),
  ]);

  if (!VIDEO_ID_RE.test(videoId)) throw new HttpError(404, "not_found");
  const video = (results[0]?.results as { id: string }[] | undefined)?.[0];
  if (!video) throw new HttpError(404, "not_found");

  const text = normalizeCommentBody(body.text);
  if (!text) throw new HttpError(400, "bad_comment");
  if (text.length > COMMENT_MAX_LEN) throw new HttpError(400, "comment_too_long");

  const recent = (results[1]?.results as { n: number }[] | undefined)?.[0];
  if ((recent?.n ?? 0) >= COMMENT_RATE_MAX) throw new HttpError(429, "rate_limited");

  const row = await env.DB.prepare(
    `INSERT INTO comments (video_id, tg_id, body, created_at)
     VALUES (?1, ?2, ?3, ?4)
     RETURNING id, body, created_at, tg_id`,
  )
    .bind(video.id, user.tg_id, text, now)
    .first<Omit<CommentRow, "username">>();
  if (!row) throw new Error("comment_insert_failed");

  return json({ comment: toDto({ ...row, username: user.username }, user.tg_id) }, 201);
}
