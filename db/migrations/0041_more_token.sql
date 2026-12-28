-- D141 (2026-12-28): More token features (owner approved all-in-one mockup).
-- Watch Pass (fullscreen+sound, all More models) expiry lives on
-- users.more_pass_until like pass_until; Sound Unlock is per user+model;
-- Boost rows pin a model to the grid top while unexpired. Every purchase
-- is a more_purchases claim keyed by the client's request id (double tap
-- replays, never double-debits). Tokens buy OUR app features only —
-- nothing here pays or tips the third-party model.
ALTER TABLE users ADD COLUMN more_pass_until INTEGER NOT NULL DEFAULT 0;

CREATE TABLE more_purchases (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id        INTEGER NOT NULL REFERENCES users (tg_id),
  request_id   TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('more_pass', 'more_sound', 'more_boost')),
  tokens       INTEGER NOT NULL,
  username     TEXT,
  tier         TEXT,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER,
  UNIQUE (tg_id, request_id)
);
CREATE INDEX more_purchases_by_user ON more_purchases (tg_id, created_at);

CREATE TABLE more_sound (
  tg_id          INTEGER NOT NULL REFERENCES users (tg_id),
  username_lower TEXT NOT NULL,
  username       TEXT NOT NULL,
  expires_at     INTEGER NOT NULL,
  PRIMARY KEY (tg_id, username_lower)
);

CREATE TABLE more_boosts (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id          INTEGER NOT NULL REFERENCES users (tg_id),
  username_lower TEXT NOT NULL,
  username       TEXT NOT NULL,
  tokens         INTEGER NOT NULL,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL
);
CREATE INDEX more_boosts_active ON more_boosts (expires_at, username_lower);

-- Ledger kinds for the debits (balance must always equal the ledger sum).
CREATE TABLE wallet_entries_new (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id             INTEGER NOT NULL REFERENCES users (tg_id),
  kind              TEXT NOT NULL CHECK (kind IN ('topup', 'purchase', 'refund', 'adjustment', 'tip', 'first_access', 'love_note', 'super_vote', 'all_access', 'checkin', 'first_bonus', 'more_pass', 'more_sound', 'more_boost')),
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
