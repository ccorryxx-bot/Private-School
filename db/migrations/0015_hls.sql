-- Phase 2 (D38): adaptive HLS ladder, shipped dark.
-- The processor registers a ladder per video (prefix, segment length, the
-- preview boundary in segments, rung names lowest first). hls_rollout decides
-- who is served HLS instead of the progressive MP4: 'off' nobody (default),
-- 'testers' only SEEK_TESTER_USER_IDS, 'on' everyone. The progressive MP4
-- (full_key / preview_bytes) stays as the fallback and is never removed.
ALTER TABLE videos ADD COLUMN hls_prefix TEXT;
ALTER TABLE videos ADD COLUMN hls_seg_sec INTEGER;
ALTER TABLE videos ADD COLUMN hls_preview_segs INTEGER;
ALTER TABLE videos ADD COLUMN hls_renditions TEXT;
ALTER TABLE videos ADD COLUMN hls_rollout TEXT NOT NULL DEFAULT 'off'
  CHECK (hls_rollout IN ('off', 'testers', 'on'));
