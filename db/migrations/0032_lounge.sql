-- D115 (2026-12-27): Lounge Daily Poll. One poll per Asia/Yangon day; the
-- option set is snapshotted on the day's first Lounge load so a profile
-- added mid-day never reshuffles a running poll. One vote per user per day,
-- changeable (upsert). No tokens move here: the poll is participation only.
CREATE TABLE lounge_poll_options (
  day        TEXT NOT NULL,
  profile_id TEXT NOT NULL REFERENCES profiles (id),
  position   INTEGER NOT NULL,
  PRIMARY KEY (day, profile_id)
);

CREATE TABLE lounge_poll_votes (
  day        TEXT NOT NULL,
  tg_id      INTEGER NOT NULL REFERENCES users (tg_id),
  profile_id TEXT NOT NULL REFERENCES profiles (id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (day, tg_id)
);
CREATE INDEX lounge_poll_votes_by_day ON lounge_poll_votes (day, profile_id);
