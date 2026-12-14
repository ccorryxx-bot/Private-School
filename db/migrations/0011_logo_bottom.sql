-- Vertical offset for the AV-LIVE glass logo overlay (owner decision,
-- 2026-12-15): logo_bottom_pct is the distance from the player stage
-- bottom edge, as a percentage of stage height. 0 = flush with the frame
-- bottom edge (no empty gap below the logo); 45 = raised nearly halfway.
-- Default 4 preserves the pre-0011 position exactly. Bounds mirror the
-- PATCH /admin/videos/:id/logo-overlay validation (defense in depth).

ALTER TABLE videos ADD COLUMN logo_bottom_pct REAL NOT NULL DEFAULT 4 CHECK (logo_bottom_pct >= 0 AND logo_bottom_pct <= 45);
