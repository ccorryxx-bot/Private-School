-- D121 (2026-12-28): Daily Check-in Streak. One row per user per
-- Asia/Yangon day; streak_day is the 1..7 cycle position claimed that day.
-- gated=1 rows are Day 4+ claims by users who have never topped up: the
-- streak advances (preserved) but 0 tokens credit until they top up and
-- claim again the same day, which upgrades the row in place.
CREATE TABLE checkins (
  day        TEXT NOT NULL,
  tg_id      INTEGER NOT NULL REFERENCES users (tg_id),
  streak_day INTEGER NOT NULL CHECK (streak_day BETWEEN 1 AND 7),
  tokens     INTEGER NOT NULL DEFAULT 0,
  gated      INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (day, tg_id)
);
CREATE INDEX checkins_by_user ON checkins (tg_id, day);

-- Ledger kind for the credit (balance must always equal the ledger sum).
CREATE TABLE wallet_entries_new (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id             INTEGER NOT NULL REFERENCES users (tg_id),
  kind              TEXT NOT NULL CHECK (kind IN ('topup', 'purchase', 'refund', 'adjustment', 'tip', 'first_access', 'love_note', 'super_vote', 'all_access', 'checkin')),
  amount_mmk        INTEGER NOT NULL,
  balance_after_mmk INTEGER NOT NULL,
  ref_type          TEXT NOT NULL,
  ref_id            INTEGER NOT NULL,
  created_at        INTEGER NOT NULL
);
INSERT INTO wallet_entries_new (id, tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at)
  SELECT id, tg_id, kind, amount_mmk, balance_after_mmk, ref_type, ref_id, created_at FROM wallet_entries;
DROP TABLE wallet_entries;
ALTER TABLE wallet_entries_new RENAME TO wallet_entries;
CREATE INDEX wallet_entries_by_user ON wallet_entries (tg_id, id);
CREATE INDEX wallet_entries_by_ref ON wallet_entries (ref_type, ref_id);
