-- Per-video AV-LIVE glass logo overlay size (owner decision, 2026-12-15): the
-- mini app player renders the logo as a UI overlay (never burned into the
-- video file), sized as a percentage of the player stage. The admin adjusts
-- width/height/opacity per video in the dashboard before publishing; the
-- defaults below are the approved mockup values, so every existing video
-- gets the standard bottom-right logo with no backfill. Bounds mirror the
-- PATCH /admin/videos/:id/logo-overlay validation (defense in depth).

ALTER TABLE videos ADD COLUMN logo_width_pct REAL NOT NULL DEFAULT 28 CHECK (logo_width_pct >= 10 AND logo_width_pct <= 50);
ALTER TABLE videos ADD COLUMN logo_height_pct REAL NOT NULL DEFAULT 13 CHECK (logo_height_pct >= 5 AND logo_height_pct <= 25);
ALTER TABLE videos ADD COLUMN logo_opacity REAL NOT NULL DEFAULT 1 CHECK (logo_opacity >= 0.4 AND logo_opacity <= 1);
