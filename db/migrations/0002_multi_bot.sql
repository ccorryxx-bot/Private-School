-- Multi-bot support: extra bots only host the mini app. One account per Telegram user id.

CREATE TABLE bots (
  bot_id     INTEGER PRIMARY KEY,                       -- Telegram bot id (numeric prefix of the token)
  username   TEXT NOT NULL,
  token_enc  TEXT NOT NULL,                             -- AES-GCM ciphertext, never plaintext
  status     TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'dead')),
  added_by   INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

ALTER TABLE users ADD COLUMN first_bot_id INTEGER;
ALTER TABLE users ADD COLUMN last_bot_id INTEGER;
ALTER TABLE entitlements ADD COLUMN bot_id INTEGER;     -- bot the payment came through (notification route)
