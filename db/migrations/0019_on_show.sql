-- D62 On Show decided by the server (owner request, 2026-12-20), forward-only.
-- Which rooms (profiles) are "On Show" is now a per-user, per-visit pick made by the worker
-- instead of a per-device random in the mini app, so closed rooms can really be closed.
--   settings.on_show_enabled  '1' | '0'   master switch (0 = every room open, no On Show UI)
--   settings.on_show_count    N           how many rooms are On Show at once for each user
--   user_on_show              one row per user: the rooms On Show for them right now (current),
--                             the rooms shown so far in this cycle (seen) and on the previous
--                             visit (last). A login starts a new visit and rotates `current`.
INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('on_show_enabled', '1', 0),
  ('on_show_count', '2', 0);

CREATE TABLE user_on_show (
  tg_id      INTEGER PRIMARY KEY,
  current    TEXT    NOT NULL DEFAULT '[]',
  seen       TEXT    NOT NULL DEFAULT '[]',
  last       TEXT    NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
