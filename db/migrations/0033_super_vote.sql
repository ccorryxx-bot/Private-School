-- D116 (2026-12-28): Super Vote. 5 tk buys +5 Daily Poll votes for one
-- profile, max 4 boosts per user per Asia/Yangon day (enforced in the
-- Worker claim insert). Each purchase is its own row so bought votes stay
-- on the profile they were bought for even if the free vote moves.
-- lounge_poll_winners records each day's winner; the next day that profile
-- is pinned into every viewer's On Show set ("Tonight's Pick").
CREATE TABLE lounge_poll_boosts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  day        TEXT NOT NULL,
  tg_id      INTEGER NOT NULL REFERENCES users (tg_id),
  profile_id TEXT NOT NULL REFERENCES profiles (id),
  votes      INTEGER NOT NULL,
  tokens     INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX lounge_poll_boosts_by_day ON lounge_poll_boosts (day, profile_id);
CREATE INDEX lounge_poll_boosts_by_user ON lounge_poll_boosts (day, tg_id);

CREATE TABLE lounge_poll_winners (
  day         TEXT PRIMARY KEY,
  profile_id  TEXT NOT NULL REFERENCES profiles (id),
  total_votes INTEGER NOT NULL,
  created_at  INTEGER NOT NULL
);

-- Ledger kind for the debit (balance must always equal the ledger sum).
CREATE TABLE wallet_entries_new (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id             INTEGER NOT NULL REFERENCES users (tg_id),
  kind              TEXT NOT NULL CHECK (kind IN ('topup', 'purchase', 'refund', 'adjustment', 'tip', 'first_access', 'love_note', 'super_vote')),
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
