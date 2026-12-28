-- D153 (2026-12-28): quick-chip auto-replies (owner). Chips never reach the
-- AI; the canned exchange is still recorded for the admin Support tab with
-- kind 'auto'. Rebuild only to widen the kind CHECK.
CREATE TABLE support_messages_new (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id        INTEGER NOT NULL REFERENCES users (tg_id),
  username     TEXT,
  display_name TEXT,
  role         TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  kind         TEXT NOT NULL CHECK (kind IN ('user', 'ai', 'fallback', 'escalation', 'auto')),
  content      TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);

INSERT INTO support_messages_new (id, tg_id, username, display_name, role, kind, content, created_at)
  SELECT id, tg_id, username, display_name, role, kind, content, created_at FROM support_messages;

DROP TABLE support_messages;
ALTER TABLE support_messages_new RENAME TO support_messages;

CREATE INDEX support_messages_by_user ON support_messages (tg_id, created_at, id);
CREATE INDEX support_messages_recent ON support_messages (created_at DESC, id DESC);
