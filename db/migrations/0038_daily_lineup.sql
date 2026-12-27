-- D126: global daily lineup replaces per-user On Show rotation.
-- One lineup per Asia/Yangon day, same for every user. Generation is lazy
-- and deterministic; rows are INSERT OR IGNORE so concurrent first loads
-- converge. source: 'auto' (generated) | 'admin' (manual override swap).
CREATE TABLE daily_lineup (
  day        TEXT NOT NULL,
  profile_id TEXT NOT NULL REFERENCES profiles (id),
  position   INTEGER NOT NULL,
  is_new     INTEGER NOT NULL DEFAULT 0,
  source     TEXT NOT NULL DEFAULT 'auto' CHECK (source IN ('auto', 'admin')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (day, profile_id),
  UNIQUE (day, position)
);

-- Per-room daily engagement. taps/views are deduped per user per day via
-- room_stat_events; pays are server-side successful unlocks attributed to
-- the profile (All-Access Pass buys are not attributed).
CREATE TABLE room_stats (
  day        TEXT NOT NULL,
  profile_id TEXT NOT NULL REFERENCES profiles (id),
  taps       INTEGER NOT NULL DEFAULT 0,
  views      INTEGER NOT NULL DEFAULT 0,
  pays       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, profile_id)
);

CREATE TABLE room_stat_events (
  day        TEXT NOT NULL,
  tg_id      INTEGER NOT NULL REFERENCES users (tg_id),
  profile_id TEXT NOT NULL REFERENCES profiles (id),
  kind       TEXT NOT NULL CHECK (kind IN ('tap', 'view')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (day, tg_id, profile_id, kind)
);

-- Nightly broadcast: one claim row per day; per-user sends are claim-first
-- so cron resumes never double-send.
CREATE TABLE broadcast_log (
  day        TEXT PRIMARY KEY,
  sent_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);

CREATE TABLE broadcast_sends (
  day        TEXT NOT NULL,
  tg_id      INTEGER NOT NULL REFERENCES users (tg_id),
  status     TEXT NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed', 'sent', 'failed')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (day, tg_id)
);
