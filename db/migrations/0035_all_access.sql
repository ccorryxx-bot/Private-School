-- D120 (2026-12-28): All-Access Pass. 24h from purchase, unlocks every
-- paid-show room video (Ticket Shows and extras NOT included). Buying again
-- while active stacks +24h onto the current expiry (users.pass_until is the
-- single expiry the access checks read, like member_until). Each purchase is
-- its own row keyed by the client's request id, so a double tap / retry
-- replays the same result instead of debiting twice; expires_at is the
-- resulting expiry after stacking (NULL while the claim is mid-purchase).
ALTER TABLE users ADD COLUMN pass_until INTEGER NOT NULL DEFAULT 0;

CREATE TABLE all_access_passes (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id        INTEGER NOT NULL REFERENCES users (tg_id),
  request_id   TEXT NOT NULL,
  tokens       INTEGER NOT NULL,
  purchased_at INTEGER NOT NULL,
  expires_at   INTEGER,
  UNIQUE (tg_id, request_id)
);
CREATE INDEX all_access_passes_by_user ON all_access_passes (tg_id, purchased_at);

-- Ledger kind for the debit (balance must always equal the ledger sum).
CREATE TABLE wallet_entries_new (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id             INTEGER NOT NULL REFERENCES users (tg_id),
  kind              TEXT NOT NULL CHECK (kind IN ('topup', 'purchase', 'refund', 'adjustment', 'tip', 'first_access', 'love_note', 'super_vote', 'all_access')),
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
