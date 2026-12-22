-- Public video comments (Broadcast HUD "Public" feed).
-- One row per posted comment. The author is always the verified session tg_id;
-- the client never supplies a user id. Body is normalized and length-checked by
-- the Worker (120 chars) before insert; CHECK is a second line of defense.

CREATE TABLE comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id   TEXT NOT NULL REFERENCES videos (id),
  tg_id      INTEGER NOT NULL REFERENCES users (tg_id),
  body       TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 120),
  created_at INTEGER NOT NULL
);

CREATE INDEX comments_by_video ON comments (video_id, id);
CREATE INDEX comments_by_user_created ON comments (tg_id, created_at);
