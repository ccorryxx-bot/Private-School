-- D123 (2026-12-28): First Top-Up Bonus. users.first_bonus_at is the
-- once-only claim: stamped by the first confirmed money top-up (manual or
-- Stars) that wins the guarded UPDATE, NULL until then. Users who already
-- topped up before D123 keep NULL but are ineligible by the hasToppedUp
-- check (confirmed top-up / paid Stars order / 'topup' ledger credit).
ALTER TABLE users ADD COLUMN first_bonus_at INTEGER;

-- Ledger kind for the bonus credit (balance must always equal ledger sum).
CREATE TABLE wallet_entries_new (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id             INTEGER NOT NULL REFERENCES users (tg_id),
  kind              TEXT NOT NULL CHECK (kind IN ('topup', 'purchase', 'refund', 'adjustment', 'tip', 'first_access', 'love_note', 'super_vote', 'all_access', 'checkin', 'first_bonus')),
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
