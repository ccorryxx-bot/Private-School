-- D149 crypto top-up (owner decision 2026-12-28): KBZ Pay removed, USDT (BEP20)
-- + BTC added, Wave/Stars kept. topups.provider gains usdt|btc (kbz stays in
-- the CHECK only so legacy rows survive; the Worker rejects new kbz requests).
-- crypto_amount/crypto_rate record the expected send amount the admin checks
-- on-chain (manual confirm, no auto-verification this pass).
-- btc_quotes stores the 15-minute locked BTC quote a submission must match.
-- Payment settings seed the owner's public receiving addresses + USDT rate.

CREATE TABLE topups_new (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id         INTEGER NOT NULL REFERENCES users (tg_id),
  bot_id        INTEGER,
  amount_mmk    INTEGER NOT NULL CHECK (amount_mmk > 0),
  txn_ref       TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'rejected', 'cancelled')),
  created_at    INTEGER NOT NULL,
  decided_at    INTEGER,
  decided_by    INTEGER,
  provider      TEXT CHECK (provider IN ('kbz', 'wave', 'usdt', 'btc')),
  video_id      TEXT REFERENCES videos (id),
  crypto_amount TEXT,
  crypto_rate   TEXT
);

INSERT INTO topups_new (id, tg_id, bot_id, amount_mmk, txn_ref, status, created_at, decided_at, decided_by, provider, video_id)
  SELECT id, tg_id, bot_id, amount_mmk, txn_ref, status, created_at, decided_at, decided_by, provider, video_id FROM topups;

DROP TABLE topups;
ALTER TABLE topups_new RENAME TO topups;

CREATE UNIQUE INDEX topups_txn_live ON topups (txn_ref) WHERE status IN ('pending', 'confirmed');
CREATE INDEX topups_by_status_created ON topups (status, created_at);
CREATE INDEX topups_by_user_created ON topups (tg_id, created_at);

CREATE TABLE btc_quotes (
  id          TEXT PRIMARY KEY,
  tg_id       INTEGER NOT NULL REFERENCES users (tg_id),
  tokens      INTEGER NOT NULL,
  amount_btc  TEXT NOT NULL,
  rate_usd    TEXT NOT NULL,
  usdt_rate   INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER
);
CREATE INDEX btc_quotes_by_user_created ON btc_quotes (tg_id, created_at);

INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('btc_address', 'bc1pkt0yasd7y5pyu895uhdhh7sw80r8mjpsc7e89yu4jxh5q5j83lrqhpfxj2', 0),
  ('usdt_address', '0x57c3ec7df0439739463bbabc2f1f817f1cb93f50', 0),
  ('usdt_rate_mmk', '4500', 0);
