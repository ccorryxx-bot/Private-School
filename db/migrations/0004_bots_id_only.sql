-- Extra bots are registered by id only. We never store or use their tokens:
-- their webhooks belong to whatever system already runs them.

CREATE TABLE bots_v2 (
  bot_id     INTEGER PRIMARY KEY,
  username   TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
  added_by   INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO bots_v2 (bot_id, username, status, added_by, created_at, updated_at)
SELECT bot_id, username, CASE WHEN status = 'active' THEN 'active' ELSE 'disabled' END,
       added_by, created_at, updated_at
  FROM bots;

DROP TABLE bots;
ALTER TABLE bots_v2 RENAME TO bots;
