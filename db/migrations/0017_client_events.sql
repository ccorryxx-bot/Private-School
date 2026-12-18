-- D51: client-side tracking (visits, slow/failed boots, network failures).
-- Rows are written by POST /track (no auth: a boot beacon fires before login) and purged
-- by the cron after 30 days. tg_id is the UNVERIFIED id the page read from Telegram, for
-- diagnosis only: never use it for access decisions.
CREATE TABLE client_events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,              -- server epoch seconds (now - client "ago", clamped)
  ev      TEXT    NOT NULL,              -- boot | ready | slow_boot | res_fail | js_error | boot_error | api_fail
  sid     TEXT    NOT NULL,              -- random per page load; ties boot -> ready together
  host    TEXT,                          -- page host the user opened (domain that worked / failed)
  tg_id   INTEGER,                       -- unverified Telegram id, diagnosis only
  ms      INTEGER,                       -- boot -> ready time for `ready`, 10000 for `slow_boot`
  net     TEXT,                          -- navigator.connection.effectiveType when known
  online  INTEGER,                       -- navigator.onLine at event time (1/0)
  late    INTEGER NOT NULL DEFAULT 0,    -- 1 = queued offline, delivered on a later visit
  colo    TEXT,                          -- Cloudflare edge colo that received it
  country TEXT,
  detail  TEXT                           -- <= 300 chars, query strings stripped
);

CREATE INDEX idx_client_events_at ON client_events(at);
CREATE INDEX idx_client_events_ev_at ON client_events(ev, at);
