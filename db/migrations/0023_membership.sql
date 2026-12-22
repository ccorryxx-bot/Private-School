-- D77: unlimited membership. Epoch seconds; 0 = never a member.
ALTER TABLE users ADD COLUMN member_until INTEGER NOT NULL DEFAULT 0;
