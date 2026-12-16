CREATE TABLE star_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id INTEGER NOT NULL REFERENCES users (tg_id),
  bot_id INTEGER,
  stars INTEGER NOT NULL CHECK (stars > 0),
  amount_mmk INTEGER NOT NULL CHECK (amount_mmk > 0),
  video_id TEXT REFERENCES videos (id),
  video_price INTEGER,
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'paid')),
  charge_id TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  paid_at INTEGER
);
CREATE INDEX star_orders_by_user ON star_orders (tg_id, created_at);
