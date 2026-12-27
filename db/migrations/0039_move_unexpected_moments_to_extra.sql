-- D130: 'UNEXPECTED MOMENTS' (DayaFox) was intended as an Extra video but was
-- uploaded through the main Room upload form on 2026-12-28, so as the newest
-- kind='room' video it took the room main video's place and nothing showed
-- under the Off Show buttons. Owner rule: an extra video appears only under
-- the profile while Offline, below the 3 buttons; it never takes the main
-- room video's place. No entitlements existed on this row at fix time.
-- Idempotent: the kind='room' + price guard makes a re-run a no-op.
UPDATE videos
   SET kind = 'extra',
       ticket_tokens = 35,
       clip_len_sec = 3
 WHERE id = 'unexpected-moments-60f567ab'
   AND kind = 'room'
   AND price = 10500;
