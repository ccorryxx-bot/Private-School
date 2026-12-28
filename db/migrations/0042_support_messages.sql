-- D145 (2026-12-28): Support chat history for admin review (owner request).
-- One row per turn: the user's message (kind 'user') and the assistant reply
-- (kind 'ai' | 'fallback' | 'escalation'). Username/display name are a
-- snapshot at send time; the admin list joins users for the current values.
-- Content is capped by the Worker (500 user / 1500 assistant chars). Terms
-- copy tells users support chats may be reviewed by an admin.
CREATE TABLE support_messages (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id        INTEGER NOT NULL REFERENCES users (tg_id),
  username     TEXT,
  display_name TEXT,
  role         TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  kind         TEXT NOT NULL CHECK (kind IN ('user', 'ai', 'fallback', 'escalation')),
  content      TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE INDEX support_messages_by_user ON support_messages (tg_id, created_at, id);
CREATE INDEX support_messages_recent ON support_messages (created_at DESC, id DESC);
