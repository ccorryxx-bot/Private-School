-- D60 thumbnail preview clip (owner request, 2026-12-20), forward-only.
-- A new video can carry a tiny silent loop (3-6 s, H.264 MP4) that the mini app plays on
-- top of its poster inside "On Show" rooms. The owner picks the start second in the
-- dashboard at draft time (clip_start_sec, clip_len_sec); the processor cuts it from the
-- finished `full` file and reports clip_key on complete. NULL clip_start_sec = no clip
-- (every video made before this migration), NULL clip_key = nothing cut (yet, or the cut
-- failed, which never fails the job). Bounds mirror POST /admin/videos validation.

ALTER TABLE videos ADD COLUMN clip_start_sec INTEGER CHECK (clip_start_sec IS NULL OR (clip_start_sec >= 0 AND clip_start_sec <= 86400));
ALTER TABLE videos ADD COLUMN clip_len_sec INTEGER CHECK (clip_len_sec IS NULL OR (clip_len_sec >= 3 AND clip_len_sec <= 6));
ALTER TABLE videos ADD COLUMN clip_key TEXT;
