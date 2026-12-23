-- D79: private "mark" image per profile, used only by the dashboard to match a video to its profile.
ALTER TABLE profiles ADD COLUMN mark_key TEXT;
