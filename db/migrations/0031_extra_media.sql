-- D105: Extra Videos & Photos (owner request, 2026-12-24). Extra videos live in
-- the videos table as kind='extra' so the whole upload -> processor -> publish ->
-- wallet -> stream-token pipeline is reused; they carry ticket_tokens as the
-- admin-set token price (fully paid, preview_sec=1 placeholder, locked stream
-- byte limit 0, only a 3s hover clip as teaser). The catalog, On Show pool and
-- comments filter kind='room' so extras never leak into the room. Unlock is
-- permanent (the entitlement window is never started for kind='extra') and
-- Unlimited Membership opens extras like the reference Fan Club.
ALTER TABLE videos ADD COLUMN kind TEXT NOT NULL DEFAULT 'room'
  CHECK (kind IN ('room', 'extra'));
CREATE INDEX videos_profile_kind_published
  ON videos (profile_id, kind, is_published, created_at DESC);

-- Extra photos cannot reuse videos (duration/full/blur are processor-shaped),
-- so they get their own tables. image_key holds the paid bytes (served only
-- with a signed photo token); thumb_key is a separate blurred teaser object
-- generated in the admin browser — CSS blur over the full image would leak it.
-- token_price 0 = free teaser photo. Unlocks are permanent; the ledger reuses
-- kind='purchase' with ref_type='extra_photo_unlock', ref_id = unlock row id.
CREATE TABLE extra_photos (
  id           TEXT PRIMARY KEY,
  profile_id   TEXT NOT NULL REFERENCES profiles (id),
  caption      TEXT NOT NULL DEFAULT '',
  token_price  INTEGER NOT NULL DEFAULT 0 CHECK (token_price >= 0 AND token_price <= 1000),
  image_key    TEXT NOT NULL,
  thumb_key    TEXT NOT NULL,
  width        INTEGER,
  height       INTEGER,
  is_published INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);
CREATE INDEX extra_photos_profile_published
  ON extra_photos (profile_id, is_published, created_at DESC);

CREATE TABLE extra_photo_unlocks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id      INTEGER NOT NULL REFERENCES users (tg_id),
  photo_id   TEXT NOT NULL REFERENCES extra_photos (id),
  tokens     INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (tg_id, photo_id)
);
CREATE INDEX extra_photo_unlocks_by_user ON extra_photo_unlocks (tg_id, photo_id);
