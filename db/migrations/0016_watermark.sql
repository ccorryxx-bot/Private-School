-- D39 side-alternating brand watermark (owner decision, 2026-12-16), forward-only.
-- The mini app player shows the AV-LIVE brand logo plus the app host on the left or
-- right side of the video frame (20s visible, fade, other side), as a UI overlay that
-- is never burned into the video file. Three knobs, tuned from the admin dashboard:
-- opacity, logo size (% of frame width) and URL text size (% of frame width).
--
-- A NULL column means "follow the default". The default lives in the `settings` table
-- (keys wm_opacity, wm_logo_pct, wm_url_pct; a missing row reads as the built-in value
-- in lib/watermark.ts), so a new video needs no tuning: it is created with NULLs and
-- uses whatever default the owner saved last. Saving a video with "set as default" on
-- writes the settings rows and clears that video's own override. Bounds mirror
-- PATCH /admin/videos/:id/watermark validation (defense in depth).

ALTER TABLE videos ADD COLUMN wm_opacity REAL CHECK (wm_opacity IS NULL OR (wm_opacity >= 0.06 AND wm_opacity <= 0.4));
ALTER TABLE videos ADD COLUMN wm_logo_pct REAL CHECK (wm_logo_pct IS NULL OR (wm_logo_pct >= 12 AND wm_logo_pct <= 36));
ALTER TABLE videos ADD COLUMN wm_url_pct REAL CHECK (wm_url_pct IS NULL OR (wm_url_pct >= 2 AND wm_url_pct <= 6));
