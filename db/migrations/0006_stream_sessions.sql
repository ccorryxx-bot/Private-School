-- Phase 6 concurrent stream limit: one live playback session per user per video.
-- The mini app generates an opaque session id per player mount, claims it at /play,
-- and heartbeats while mounted. A session counts as live until release or until its
-- last heartbeat is older than the stale bound (evaluated lazily at claim time);
-- expires_at is bookkeeping aligned to that bound so stale rows can be swept.

CREATE TABLE stream_sessions (
  session_id   TEXT PRIMARY KEY,
  tg_id        INTEGER NOT NULL REFERENCES users (tg_id),
  video_id     TEXT NOT NULL REFERENCES videos (id),
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);

CREATE INDEX stream_sessions_user_video_seen
  ON stream_sessions (tg_id, video_id, last_seen_at);

CREATE INDEX stream_sessions_expires ON stream_sessions (expires_at);
