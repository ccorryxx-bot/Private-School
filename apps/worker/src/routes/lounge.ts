import type { Env } from "../env";
import { requireUser, requireUserBatch } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import { onShowStatements, onShowViewFromResults } from "../lib/onshow";
import { profilePicUrl } from "../lib/profile-pic";

/**
 * D115 Lounge: the non-video destination behind the bottom nav.
 * Three real-data cards, no invented numbers:
 *  - Tonight: this viewer's On Show rooms (server decision, D62) plus
 *    Ticket Show profiles. There is no schedule field in the schema, so
 *    nothing here claims a start time that does not exist.
 *  - Activity: anonymized events from the last 7 days (unlocks, tickets,
 *    tips, new extras). Never a username, tg id or amount, and never the
 *    viewer's own actions — it exists to feel other people, not yourself.
 *  - Daily Poll: one Asia/Yangon day, options snapshotted on first load,
 *    one changeable vote per user. Percentages are real votes only;
 *    a quiet day honestly shows 0%.
 */

export const LOUNGE_ACTIVITY_LIMIT = 8;
export const LOUNGE_ACTIVITY_WINDOW_SEC = 7 * 24 * 60 * 60;
export const LOUNGE_POLL_OPTIONS_MAX = 4;
export const LOUNGE_POLL_GOAL = 100;
export const LOUNGE_POLL_QUESTION = "Who should open first tonight?";

/** Asia/Yangon calendar day (UTC+6:30, no DST) for an epoch-second instant. */
export function loungeDay(now: number): string {
  return new Date((now + 6.5 * 3600) * 1000).toISOString().slice(0, 10);
}

interface ProfileRow {
  id: string;
  name: string;
  pic_key: string | null;
  ticket_tokens: number | null;
}

interface ActivityRow {
  kind: string;
  profile_id: string;
  profile_name: string;
  created_at: number;
}

interface PollOptionRow extends ProfileRow {
  position: number;
  votes: number;
}

const PROFILES_SQL = `
  SELECT p.id, p.name, p.pic_key,
         MIN(CASE WHEN v.kind = 'room' THEN v.ticket_tokens END) AS ticket_tokens
    FROM profiles p
    JOIN videos v ON v.profile_id = p.id AND v.is_published = 1 AND v.kind = 'room'
   WHERE p.is_pre = 0
   GROUP BY p.id
   ORDER BY p.sort_order, p.created_at, p.id`;

const ACTIVITY_SQL = `
  SELECT kind, profile_id, profile_name, created_at FROM (
    SELECT CASE WHEN v.ticket_tokens IS NOT NULL THEN 'ticket' ELSE 'unlock' END AS kind,
           p.id AS profile_id, p.name AS profile_name, e.confirmed_at AS created_at
      FROM entitlements e
      JOIN videos v ON v.id = e.video_id AND v.kind = 'room'
      JOIN profiles p ON p.id = v.profile_id
     WHERE e.status = 'active' AND e.confirmed_at > ?2 AND e.tg_id != ?1
    UNION ALL
    SELECT 'tip', p.id, p.name, t.created_at
      FROM tips t JOIN profiles p ON p.id = t.profile_id
     WHERE t.created_at > ?2 AND t.tg_id != ?1
    UNION ALL
    SELECT 'extra-unlock', p.id, p.name, u.created_at
      FROM extra_photo_unlocks u
      JOIN extra_photos ph ON ph.id = u.photo_id
      JOIN profiles p ON p.id = ph.profile_id
     WHERE u.created_at > ?2 AND u.tg_id != ?1 AND u.tokens > 0
    UNION ALL
    SELECT 'new-extra', p.id, p.name, MAX(ph.created_at)
      FROM extra_photos ph JOIN profiles p ON p.id = ph.profile_id
     WHERE ph.is_published = 1 AND ph.created_at > ?2
     GROUP BY p.id
    UNION ALL
    SELECT 'new-extra', p.id, p.name, MAX(v.created_at)
      FROM videos v JOIN profiles p ON p.id = v.profile_id
     WHERE v.kind = 'extra' AND v.is_published = 1 AND v.created_at > ?2
     GROUP BY p.id
  )
  ORDER BY created_at DESC
  LIMIT ?3`;

const POLL_OPTIONS_SQL = `
  SELECT o.profile_id AS id, p.name, p.pic_key, o.position,
         NULL AS ticket_tokens,
         (SELECT COUNT(*) FROM lounge_poll_votes vv
           WHERE vv.day = o.day AND vv.profile_id = o.profile_id) AS votes
    FROM lounge_poll_options o
    JOIN profiles p ON p.id = o.profile_id
   WHERE o.day = ?1
   ORDER BY o.position`;

function pollDto(day: string, rows: PollOptionRow[], myVote: string | null) {
  const totalVotes = rows.reduce((sum, r) => sum + r.votes, 0);
  return {
    day,
    question: LOUNGE_POLL_QUESTION,
    options: rows.map((r) => ({
      profileId: r.id,
      name: r.name,
      picUrl: profilePicUrl(r.id, r.pic_key),
      votes: r.votes,
      percent: totalVotes > 0 ? Math.round((r.votes / totalVotes) * 100) : 0,
    })),
    myVote,
    totalVotes,
    goal: LOUNGE_POLL_GOAL,
  };
}

/** Snapshot today's options from the current room pool (first load of the day). */
async function ensurePollOptions(env: Env, day: string, profiles: ProfileRow[]): Promise<PollOptionRow[]> {
  const picked = profiles.slice(0, LOUNGE_POLL_OPTIONS_MAX);
  if (picked.length < 2) return [];
  await env.DB.batch(
    picked.map((p, i) =>
      env.DB.prepare(
        "INSERT OR IGNORE INTO lounge_poll_options (day, profile_id, position) VALUES (?1, ?2, ?3)",
      ).bind(day, p.id, i),
    ),
  );
  const res = await env.DB.prepare(POLL_OPTIONS_SQL).bind(day).all<PollOptionRow>();
  return res.results ?? [];
}

/** GET /api/lounge — Tonight board, anonymized activity, today's poll. */
export async function handleLounge(req: Request, env: Env, now: number): Promise<Response> {
  const day = loungeDay(now);
  const { user, results } = await requireUserBatch(req, env, now, (tgId) => [
    env.DB.prepare(PROFILES_SQL),
    env.DB.prepare(ACTIVITY_SQL).bind(tgId, now - LOUNGE_ACTIVITY_WINDOW_SEC, LOUNGE_ACTIVITY_LIMIT),
    env.DB.prepare(POLL_OPTIONS_SQL).bind(day),
    env.DB.prepare("SELECT profile_id FROM lounge_poll_votes WHERE day = ?1 AND tg_id = ?2").bind(day, tgId),
    ...onShowStatements(env.DB, tgId),
  ]);

  const profiles = (results[0]?.results as ProfileRow[] | undefined) ?? [];
  const activity = (results[1]?.results as ActivityRow[] | undefined) ?? [];
  let pollRows = (results[2]?.results as PollOptionRow[] | undefined) ?? [];
  const myVote =
    ((results[3]?.results as { profile_id: string }[] | undefined)?.[0]?.profile_id) ?? null;
  const onShow = onShowViewFromResults(results, 4);
  void user;

  if (pollRows.length === 0) pollRows = await ensurePollOptions(env, day, profiles);

  const byId = new Map(profiles.map((p) => [p.id, p]));
  const tonight: unknown[] = [];
  // A profile with both a paid room and a Ticket Show appears once, as the
  // Ticket Show (the stronger call to action).
  const ticketIds = new Set(profiles.filter((p) => p.ticket_tokens !== null).map((p) => p.id));
  if (onShow.enabled) {
    for (const id of onShow.ids) {
      const p = byId.get(id);
      if (p && !ticketIds.has(p.id)) {
        tonight.push({
          profileId: p.id,
          name: p.name,
          picUrl: profilePicUrl(p.id, p.pic_key),
          kind: "on-show",
          ticketTokens: null,
        });
      }
    }
  }
  for (const p of profiles) {
    if (p.ticket_tokens !== null) {
      tonight.push({
        profileId: p.id,
        name: p.name,
        picUrl: profilePicUrl(p.id, p.pic_key),
        kind: "ticket",
        ticketTokens: p.ticket_tokens,
      });
    }
  }

  return json({
    tonight,
    activity: activity.map((a) => ({
      kind: a.kind,
      profileId: a.profile_id,
      profileName: a.profile_name,
      createdAt: a.created_at,
    })),
    poll: pollDto(day, pollRows, myVote),
  });
}

/** POST /api/lounge/poll/vote { profileId } — one vote per day, changeable. */
export async function handleLoungePollVote(req: Request, env: Env, now: number): Promise<Response> {
  const body = await readJson(req, 1024);
  const profileId = typeof body.profileId === "string" ? body.profileId : "";
  if (!profileId || profileId.length > 64) throw new HttpError(400, "bad_profile");

  const { user } = await requireUser(req, env, now);
  const day = loungeDay(now);

  // The vote only counts for an option snapshotted for today. If nobody has
  // loaded the Lounge yet today there is no poll to vote in.
  const option = await env.DB.prepare(
    "SELECT profile_id FROM lounge_poll_options WHERE day = ?1 AND profile_id = ?2",
  )
    .bind(day, profileId)
    .first<{ profile_id: string }>();
  if (!option) throw new HttpError(400, "bad_option");

  await env.DB.prepare(
    `INSERT INTO lounge_poll_votes (day, tg_id, profile_id, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?4)
     ON CONFLICT (day, tg_id) DO UPDATE SET profile_id = excluded.profile_id,
                                            updated_at = excluded.updated_at`,
  )
    .bind(day, user.tg_id, profileId, now)
    .run();

  const res = await env.DB.prepare(POLL_OPTIONS_SQL).bind(day).all<PollOptionRow>();
  return json({ poll: pollDto(day, res.results ?? [], profileId) });
}
