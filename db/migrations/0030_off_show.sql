-- D100: Off Show profile (option A). Offline Tip attribution, First Access
-- (10 tk once per profile), Love Note (5 tk per note), real last-seen + bio.
ALTER TABLE profiles ADD COLUMN last_seen_at INTEGER;
ALTER TABLE profiles ADD COLUMN bio TEXT;

CREATE TABLE tips (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id      INTEGER NOT NULL REFERENCES users (tg_id),
  profile_id TEXT REFERENCES profiles (id),
  tokens     INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX tips_by_profile ON tips (profile_id, id DESC);

CREATE TABLE first_access (
  tg_id      INTEGER NOT NULL REFERENCES users (tg_id),
  profile_id TEXT NOT NULL REFERENCES profiles (id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tg_id, profile_id)
);
CREATE INDEX first_access_by_profile ON first_access (profile_id);

CREATE TABLE love_notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id      INTEGER NOT NULL REFERENCES users (tg_id),
  profile_id TEXT NOT NULL REFERENCES profiles (id),
  body       TEXT NOT NULL,
  tokens     INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX love_notes_by_profile ON love_notes (profile_id, id DESC);

-- Ledger kinds for the two new debits; also restores the indexes 0029 dropped.
CREATE TABLE wallet_entries_new (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id             INTEGER NOT NULL REFERENCES users (tg_id),
  kind              TEXT NOT NULL CHECK (kind IN ('topup', 'purchase', 'refund', 'adjustment', 'tip', 'first_access', 'love_note')),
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
