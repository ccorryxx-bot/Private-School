-- D33 direct video pay + admin queue (owner request, 2026-12-16), forward-only.
-- 1. topups gains provider (kbz|wave) and an optional video_id: a row with video_id is a
--    direct video payment (admin confirm credits the amount then buys the video in the same
--    decision, net balance change 0); video_id NULL stays a plain wallet top-up.
-- 2. status gains 'cancelled' (system auto-cancel after 10 minutes without an admin decision).
-- 3. txn_ref uniqueness narrows to LIVE rows (pending/confirmed): a rejected or cancelled
--    request frees its txn id so the user can re-request after paying ("ထပ်မံတောင်းဆိုနိုင်ပါသည်").
--    SQLite cannot drop an inline UNIQUE, so the table is rebuilt (copy -> drop -> rename).
-- 4. users.first_name so the dashboard can show an account name (username is often NULL).

ALTER TABLE users ADD COLUMN first_name TEXT;

CREATE TABLE topups_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id       INTEGER NOT NULL REFERENCES users (tg_id),
  bot_id      INTEGER,
  amount_mmk  INTEGER NOT NULL CHECK (amount_mmk > 0),
  txn_ref     TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'rejected', 'cancelled')),
  created_at  INTEGER NOT NULL,
  decided_at  INTEGER,
  decided_by  INTEGER,
  provider    TEXT CHECK (provider IN ('kbz', 'wave')),
  video_id    TEXT REFERENCES videos (id)
);

INSERT INTO topups_new (id, tg_id, bot_id, amount_mmk, txn_ref, status, created_at, decided_at, decided_by)
  SELECT id, tg_id, bot_id, amount_mmk, txn_ref, status, created_at, decided_at, decided_by FROM topups;

DROP TABLE topups;
ALTER TABLE topups_new RENAME TO topups;

CREATE UNIQUE INDEX topups_txn_live ON topups (txn_ref) WHERE status IN ('pending', 'confirmed');
CREATE INDEX topups_by_status_created ON topups (status, created_at);
CREATE INDEX topups_by_user_created ON topups (tg_id, created_at);
