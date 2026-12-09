-- Phase 2 admin upload pipeline: one row per local processing job.
-- The browser uploads the raw file to raw/{video_id}/source.mp4 (unpublished prefix);
-- the local processor claims the oldest queued job, produces full/blur/poster in R2,
-- then completes the job so publish can be enabled.

CREATE TABLE upload_jobs (
  id          TEXT PRIMARY KEY,
  video_id    TEXT NOT NULL REFERENCES videos (id),
  raw_key     TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'ready', 'failed')),
  error_text  TEXT,
  created_by  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  started_at  INTEGER,
  finished_at INTEGER
);

CREATE INDEX upload_jobs_status_created ON upload_jobs (status, created_at);
