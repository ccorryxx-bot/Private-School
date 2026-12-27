-- D132: auto-delete yesterday's broadcast 10 min before the next one.
-- message_id is the Telegram message id recorded at send time (NULL for
-- sends before D132 — those can never be deleted). deleted_at is set when
-- deletion succeeds OR fails permanently (message/chat gone, bot blocked);
-- delete_error keeps the last Telegram error for inspection. Transient
-- failures leave deleted_at NULL so the next cron tick retries.
ALTER TABLE broadcast_sends ADD COLUMN message_id INTEGER;
ALTER TABLE broadcast_sends ADD COLUMN deleted_at INTEGER;
ALTER TABLE broadcast_sends ADD COLUMN delete_error TEXT;
