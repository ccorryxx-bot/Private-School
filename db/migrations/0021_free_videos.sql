-- D72 "Truly Free" videos (AI-Generation only). Forward-only.
-- videos.access: 'paid' (default, every older video) or 'free' (no price, no blur gate).
-- free_views: written when a viewer reaches 90% of a free video; closed to them until locked_until.
ALTER TABLE videos ADD COLUMN access TEXT NOT NULL DEFAULT 'paid' CHECK (access IN ('paid', 'free'));
-- When the owner declared the AI content rule (no real person's likeness, adults only).
ALTER TABLE videos ADD COLUMN ai_declared_at INTEGER;

CREATE TABLE free_views (
  tg_id        INTEGER NOT NULL,
  video_id     TEXT NOT NULL,
  completed_at INTEGER NOT NULL,
  locked_until INTEGER NOT NULL,
  PRIMARY KEY (tg_id, video_id)
);
