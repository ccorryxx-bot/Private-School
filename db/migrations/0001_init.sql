-- Private School: initial schema (Phase 1 uses users; the rest is created now so later phases only add code)

CREATE TABLE users (
  tg_id            INTEGER PRIMARY KEY,
  username         TEXT,
  first_seen_at    INTEGER NOT NULL,
  age_confirmed_at INTEGER,
  is_banned        INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE videos (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  price         INTEGER NOT NULL CHECK (price > 0),
  currency      TEXT NOT NULL DEFAULT 'MMK',
  duration_sec  INTEGER NOT NULL CHECK (duration_sec > 0),
  preview_sec   INTEGER NOT NULL CHECK (preview_sec >= 0),
  preview_bytes INTEGER NOT NULL CHECK (preview_bytes >= 0),
  full_key      TEXT NOT NULL,
  blur_key      TEXT NOT NULL,
  poster_key    TEXT,
  is_published  INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

CREATE TABLE entitlements (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id        INTEGER NOT NULL REFERENCES users (tg_id),
  video_id     TEXT NOT NULL REFERENCES videos (id),
  status       TEXT NOT NULL CHECK (status IN ('pending', 'active', 'expired', 'rejected')),
  txn_id       TEXT NOT NULL UNIQUE,
  amount       INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  confirmed_at INTEGER,
  confirmed_by INTEGER,
  started_at   INTEGER,
  expires_at   INTEGER
);

CREATE UNIQUE INDEX one_open_entitlement
  ON entitlements (tg_id, video_id)
  WHERE status IN ('pending', 'active');

CREATE INDEX entitlements_by_status ON entitlements (status, created_at);

CREATE TABLE progress (
  tg_id        INTEGER NOT NULL,
  video_id     TEXT NOT NULL,
  position_sec REAL NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (tg_id, video_id)
);
