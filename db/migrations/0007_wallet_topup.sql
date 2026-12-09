-- Wallet model (owner decision 2026-12-09): users hold an MMK balance.
-- Top-ups are manual (KBZPay/WavePay txn id + admin confirm in the bot, same
-- trust model as the legacy per-video flow); buying a video deducts the price
-- from balance instantly. Every balance change writes a wallet_entries row in
-- the same unit of work — balance_mmk is never updated without an audit entry.
-- Payment-method info lives in settings (owner edits it from the dashboard);
-- the PAYMENT_INFO wrangler var is retired.

ALTER TABLE users ADD COLUMN balance_mmk INTEGER NOT NULL DEFAULT 0;

CREATE TABLE topups (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id       INTEGER NOT NULL REFERENCES users (tg_id),
  bot_id      INTEGER,
  amount_mmk  INTEGER NOT NULL CHECK (amount_mmk > 0),
  txn_ref     TEXT NOT NULL UNIQUE,
  status      TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'rejected')),
  created_at  INTEGER NOT NULL,
  decided_at  INTEGER,
  decided_by  INTEGER
);

CREATE INDEX topups_by_status_created ON topups (status, created_at);
CREATE INDEX topups_by_user_created ON topups (tg_id, created_at);

CREATE TABLE wallet_entries (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id             INTEGER NOT NULL REFERENCES users (tg_id),
  kind              TEXT NOT NULL CHECK (kind IN ('topup', 'purchase', 'refund', 'adjustment')),
  amount_mmk        INTEGER NOT NULL,
  balance_after_mmk INTEGER NOT NULL,
  ref_type          TEXT NOT NULL,
  ref_id            INTEGER NOT NULL,
  created_at        INTEGER NOT NULL
);

CREATE INDEX wallet_entries_by_user ON wallet_entries (tg_id, id);
CREATE INDEX wallet_entries_by_ref ON wallet_entries (ref_type, ref_id);

CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('kbz_label', '', 0),
  ('kbz_number', '', 0),
  ('wave_label', '', 0),
  ('wave_number', '', 0),
  ('payment_instructions', '', 0);
