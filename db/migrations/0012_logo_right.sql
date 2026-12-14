-- Horizontal offset for the AV-LIVE glass logo overlay (owner decision,
-- 2026-12-15): logo_right_pct is the distance from the video frame's
-- right edge, as a percentage of frame width. 0 = flush with the frame
-- right edge (no empty gap); 45 = moved left nearly halfway. Default 3.5
-- preserves the pre-0012 position exactly. Bounds mirror the
-- PATCH /admin/videos/:id/logo-overlay validation (defense in depth).

ALTER TABLE videos ADD COLUMN logo_right_pct REAL NOT NULL DEFAULT 3.5 CHECK (logo_right_pct >= 0 AND logo_right_pct <= 45);
