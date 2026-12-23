-- D80: the Pre Profile tab lists only cards created there, not profiles made on the Content tab.
ALTER TABLE profiles ADD COLUMN is_pre INTEGER NOT NULL DEFAULT 0;
-- A mark image can only have been added on the Pre Profile tab, so those rows are pre profiles.
UPDATE profiles SET is_pre = 1 WHERE mark_key IS NOT NULL;
