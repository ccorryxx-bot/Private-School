-- D158: 1-user-1-room. One assigned lineup room per user per Yangon day,
-- with at most one skip. Deterministic pick lives in lib/assigned-room.ts;
-- this row only remembers the pick (and the skip) so it is stable all day.
CREATE TABLE room_assignments (
  tg_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  skips_used INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (tg_id, day)
);

-- D158: replace the junk test text an admin left in payment instructions.
-- Exact-value match only: a real instruction an admin wrote is never touched.
UPDATE settings
   SET value = 'ငွေလွှဲပြီးရင် Txn ID ကို အောက်မှာ ထည့်ပြီး Send Request နှိပ်ပါ။ Admin confirm လုပ်ပြီးရင် token ဝင်လာပါမယ် (များသောအားဖြင့် ၁၀ မိနစ်အတွင်း)။'
 WHERE key = 'payment_instructions' AND value = 'feld txtn test';
