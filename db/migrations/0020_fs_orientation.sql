-- D64 per-video fullscreen orientation (owner request, 2026-12-21), forward-only.
-- Wide (landscape) videos leave empty bars below the picture when a phone held upright goes
-- fullscreen. This flag only tells the mini app PLAYER how to behave: it never touches the
-- video, blur proxy, HLS or any stored object, so nothing needs re-uploading or re-processing.
--   'auto'      (default, every video made before this migration) = fullscreen exactly as before
--   'landscape' = fullscreen locks the screen to landscape, and unlocks again on exit
-- Set per video from the dashboard at any time (PATCH /admin/videos/:id/fs-orientation).

ALTER TABLE videos ADD COLUMN fs_orientation TEXT NOT NULL DEFAULT 'auto' CHECK (fs_orientation IN ('auto', 'landscape'));
