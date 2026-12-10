-- D15 profile-first grouping (owner decision, 2026-12-10). Videos optionally belong to a
-- profile; the mini app opens on the profiles grid. profile_id NULL = unassigned, shown in
-- the synthetic "All Videos" group so published videos are never hidden. Existing rows get NULL.

CREATE TABLE profiles (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  pic_key    TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

ALTER TABLE videos ADD COLUMN profile_id TEXT REFERENCES profiles (id);

CREATE INDEX videos_profile_published
  ON videos (profile_id, is_published, created_at DESC);
