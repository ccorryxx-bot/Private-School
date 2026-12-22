-- D73: the logo may travel to the frame's left edge, so logo_right_pct is now 0..100 (was 0..45).
-- SQLite cannot edit a CHECK, so the column is rebuilt and saved values are copied over.
-- Anything past (100 - logo width) renders flush with the left edge; the player clamps it.
-- No NOT NULL on purpose: with CHECK it aborts ADD COLUMN on a table that has rows (SQLite 3.45).
-- Readers already fall back to 3.5.
ALTER TABLE videos ADD COLUMN logo_right_next REAL DEFAULT 3.5 CHECK (logo_right_next >= 0 AND logo_right_next <= 100);
UPDATE videos SET logo_right_next = logo_right_pct;
ALTER TABLE videos DROP COLUMN logo_right_pct;
ALTER TABLE videos RENAME COLUMN logo_right_next TO logo_right_pct;
