-- D119 (2026-12-28): Showtime schedule + bot reminder. A profile may carry
-- a daily-recurring showtime (minutes after midnight Asia/Yangon, NULL =
-- no schedule, so nothing ever claims a start time the admin did not set).
-- show_reminders is one row per user/profile/occurrence-day; sent_at is
-- claimed before the bot message goes out so a cron retry can never
-- double-send (a failed send stays claimed: no spam retry).
ALTER TABLE profiles ADD COLUMN showtime_min INTEGER
  CHECK (showtime_min IS NULL OR (showtime_min >= 0 AND showtime_min <= 1439));

CREATE TABLE show_reminders (
  day        TEXT NOT NULL,
  tg_id      INTEGER NOT NULL REFERENCES users (tg_id),
  profile_id TEXT NOT NULL REFERENCES profiles (id),
  created_at INTEGER NOT NULL,
  sent_at    INTEGER,
  PRIMARY KEY (day, tg_id, profile_id)
);
CREATE INDEX show_reminders_unsent ON show_reminders (sent_at, day);
