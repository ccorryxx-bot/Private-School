-- Content labels for ProfilesHome sections (owner decision, 2026-12-14): a single
-- optional label per profile and per video. NULL = unlabeled (all legacy rows);
-- the mini app falls back to the most common video label per profile, then "Others".
-- Effective video label = videos.label ?? parent profile.label (resolved client-side).
-- No index: no query filters by label yet; catalog grouping happens in the client.

ALTER TABLE profiles ADD COLUMN label TEXT CHECK (label IN ('ai-generation', 'classic', 'honors'));
ALTER TABLE videos ADD COLUMN label TEXT CHECK (label IN ('ai-generation', 'classic', 'honors'));
