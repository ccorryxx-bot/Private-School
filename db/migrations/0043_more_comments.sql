-- D146 (2026-12-28): More live-room own-UI comments (owner picked mockup A).
-- Private-School users comment per third-party model username; no Stripchat
-- chat data is fetched or shown. Display name is a snapshot at send time.
-- Body capped at 300 chars by the Worker; rate limit 10/min per user.
CREATE TABLE more_comments (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  model_username TEXT NOT NULL,
  model_lower    TEXT NOT NULL,
  tg_id          INTEGER NOT NULL REFERENCES users (tg_id),
  display_name   TEXT NOT NULL,
  body           TEXT NOT NULL,
  created_at     INTEGER NOT NULL
);
CREATE INDEX more_comments_by_model ON more_comments (model_lower, created_at, id);
CREATE INDEX more_comments_by_user ON more_comments (tg_id, created_at);
