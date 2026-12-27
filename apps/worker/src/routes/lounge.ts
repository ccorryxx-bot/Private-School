import type { Env } from "../env";
import { requireUser, requireUserBatch } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import { ensurePollWinner, loungeDay } from "../lib/lounge";
import { onShowStatements, onShowViewFromResults, persistOnShowView } from "../lib/onshow";
import { profilePicUrl } from "../lib/profile-pic";
import { nextShowOccurrence, yangonDay } from "../lib/showtime";
import { debitTokens } from "../lib/wallet";
import { recordRoomStat } from "../lib/lineup";
import { parsePassPrice, passDto, passPriceStatement } from "../lib/all-access";
import { leaderboardDto, leaderboardStatement, type TipperRow } from "../lib/leaderboard";
import {
  checkinRewardsStatement,
  checkinRowsStatement,
  checkinState,
  claimCheckin,
  hasToppedUpStatement,
  parseCheckinRewards,
  type CheckinRow,
} from "../lib/checkin";

export { loungeDay } from "../lib/lounge";

/**
 * D115 Lounge: the non-video destination behind the bottom nav.
 * Three real-data cards, no invented numbers:
 *  - Tonight: this viewer's On Show rooms (server decision, D62) plus
 *    Ticket Show profiles, with admin-set showtimes when they exist (D119).
 *  - Activity: anonymized events from the last 7 days (unlocks, tickets,
 *    tips, new extras). Never a username, tg id or amount, and never the
 *    viewer's own actions — it exists to feel other people, not yourself.
 *  - Daily Poll: one Asia/Yangon day, options snapshotted on first load,
 *    one changeable vote per user. Percentages are real votes only;
 *    a quiet day honestly shows 0%.
 * D116 Super Vote (owner picked B Boost My Pick): 5 tk buys +5 votes for
 * the viewer's pick, max 4/day. Yesterday's winner is pinned into every
 * viewer's On Show set today ("Tonight's Pick") — see lib/lounge.ts.
 * D119 Showtime: admin-set daily showtimes ride the Tonight board (time
 * chip + nextShow Countdown Hero) and users can arm a bot reminder for
 * the next occurrence. No schedule set = no times shown, board unchanged.
 * D121 Daily Check-in: 7-day streak card above the poll; Day 4+ rewards
 * are gated for users who have never topped up (see lib/checkin.ts).
 * D122 Leaderboard: global Top Tippers this Yangon week (real tips,
 * masked names) + the viewer's rank; empty week = empty board.
 */

export const LOUNGE_ACTIVITY_LIMIT = 8;
export const LOUNGE_ACTIVITY_WINDOW_SEC = 7 * 24 * 60 * 60;
export const LOUNGE_POLL_OPTIONS_MAX = 4;
export const LOUNGE_POLL_GOAL = 100;
export const LOUNGE_POLL_QUESTION = "Who should open first tonight?";
export const SUPER_VOTE_TOKENS = 5;
export const SUPER_VOTE_VOTES = 5;
export const SUPER_VOTE_MAX_PER_DAY = 4;

interface ProfileRow {
  id: string;
  name: string;
  pic_key: string | null;
  ticket_tokens: number | null;
  showtime_min: number | null;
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
  SELECT p.id, p.name, p.pic_key, p.showtime_min,
         MIN(CASE WHEN v.kind = 'room' THEN v.ticket_tokens END) AS ticket_tokens
    FROM profiles p
    JOIN videos v ON v.profile_id = p.id AND v.is_published = 1 AND v.kind = 'room'
   WHERE p.is_pre = 0
   GROUP BY p.id
   ORDER BY p.sort_order, p.created_at, p.id`;

/**
 * Activity sources as separate statements merged in JS. D1 caps compound
 * SELECT terms far below SQLite's default (the 6-branch UNION ALL shipped
 * in D116 failed in production with "too many terms in compound SELECT"
 * while local SQLite tests passed) — never grow a UNION here again.
 * Each source returns its newest LOUNGE_ACTIVITY_LIMIT rows; the merge
 * sorts and cuts, which is exact for a top-N across sources.
 */
const ACTIVITY_SQLS: readonly string[] = [
  `SELECT CASE WHEN v.ticket_tokens IS NOT NULL THEN 'ticket' ELSE 'unlock' END AS kind,
          p.id AS profile_id, p.name AS profile_name, e.confirmed_at AS created_at
     FROM entitlements e
     JOIN videos v ON v.id = e.video_id AND v.kind = 'room'
     JOIN profiles p ON p.id = v.profile_id
    WHERE e.status = 'active' AND e.confirmed_at > ?2 AND e.tg_id != ?1
    ORDER BY e.confirmed_at DESC LIMIT ?3`,
  `SELECT 'tip' AS kind, p.id AS profile_id, p.name AS profile_name, t.created_at AS created_at
     FROM tips t JOIN profiles p ON p.id = t.profile_id
    WHERE t.created_at > ?2 AND t.tg_id != ?1
    ORDER BY t.created_at DESC LIMIT ?3`,
  `SELECT 'extra-unlock' AS kind, p.id AS profile_id, p.name AS profile_name, u.created_at AS created_at
     FROM extra_photo_unlocks u
     JOIN extra_photos ph ON ph.id = u.photo_id
     JOIN profiles p ON p.id = ph.profile_id
    WHERE u.created_at > ?2 AND u.tg_id != ?1 AND u.tokens > 0
    ORDER BY u.created_at DESC LIMIT ?3`,
  `SELECT 'boost' AS kind, p.id AS profile_id, p.name AS profile_name, b.created_at AS created_at
     FROM lounge_poll_boosts b JOIN profiles p ON p.id = b.profile_id
    WHERE b.created_at > ?2 AND b.tg_id != ?1
    ORDER BY b.created_at DESC LIMIT ?3`,
  `SELECT 'new-extra' AS kind, p.id AS profile_id, p.name AS profile_name, MAX(ph.created_at) AS created_at
     FROM extra_photos ph JOIN profiles p ON p.id = ph.profile_id
    WHERE ph.is_published = 1 AND ph.created_at > ?2
    GROUP BY p.id
    ORDER BY created_at DESC LIMIT ?3`,
  // D120: pass purchases are anonymized like everything else (no profile).
  `SELECT 'pass' AS kind, '' AS profile_id, '' AS profile_name, purchased_at AS created_at
     FROM all_access_passes
    WHERE expires_at IS NOT NULL AND purchased_at > ?2 AND tg_id != ?1
    ORDER BY purchased_at DESC LIMIT ?3`,
  `SELECT 'new-extra' AS kind, p.id AS profile_id, p.name AS profile_name, MAX(v.created_at) AS created_at
     FROM videos v JOIN profiles p ON p.id = v.profile_id
    WHERE v.kind = 'extra' AND v.is_published = 1 AND v.created_at > ?2
    GROUP BY p.id
    ORDER BY created_at DESC LIMIT ?3`,
];

const POLL_OPTIONS_SQL = `
  SELECT o.profile_id AS id, p.name, p.pic_key, o.position,
         NULL AS ticket_tokens, NULL AS showtime_min,
         (SELECT COUNT(*) FROM lounge_poll_votes vv
           WHERE vv.day = o.day AND vv.profile_id = o.profile_id)
         + COALESCE((SELECT SUM(b.votes) FROM lounge_poll_boosts b
                      WHERE b.day = o.day AND b.profile_id = o.profile_id), 0) AS votes
    FROM lounge_poll_options o
    JOIN profiles p ON p.id = o.profile_id
   WHERE o.day = ?1
   ORDER BY o.position`;

function pollDto(day: string, rows: PollOptionRow[], myVote: string | null, myBoosts = 0) {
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
    superVote: {
      tokens: SUPER_VOTE_TOKENS,
      votes: SUPER_VOTE_VOTES,
      maxPerDay: SUPER_VOTE_MAX_PER_DAY,
      myBoosts,
    },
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
  // Settle yesterday's poll so Tonight can show the pinned winner even for
  // a viewer whose session predates Yangon midnight.
  await ensurePollWinner(env.DB, now);
  const { user, results } = await requireUserBatch(req, env, now, (tgId) => [
    env.DB.prepare(PROFILES_SQL),
    ...ACTIVITY_SQLS.map((sql) =>
      env.DB.prepare(sql).bind(tgId, now - LOUNGE_ACTIVITY_WINDOW_SEC, LOUNGE_ACTIVITY_LIMIT),
    ),
    env.DB.prepare(POLL_OPTIONS_SQL).bind(day),
    env.DB.prepare("SELECT profile_id FROM lounge_poll_votes WHERE day = ?1 AND tg_id = ?2").bind(day, tgId),
    env.DB.prepare("SELECT COUNT(*) AS n FROM lounge_poll_boosts WHERE day = ?1 AND tg_id = ?2").bind(day, tgId),
    env.DB.prepare(
      "SELECT profile_id, day FROM show_reminders WHERE tg_id = ?1 AND day IN (?2, ?3)",
    ).bind(tgId, day, yangonDay(now + 24 * 3600)),
    passPriceStatement(env.DB),
    checkinRowsStatement(env.DB, tgId, now),
    checkinRewardsStatement(env.DB),
    hasToppedUpStatement(env.DB, tgId),
    ...onShowStatements(env.DB, tgId, now),
    leaderboardStatement(env.DB, now),
  ]);

  const profiles = (results[0]?.results as ProfileRow[] | undefined) ?? [];
  const activity = ACTIVITY_SQLS.flatMap(
    (_, i) => (results[1 + i]?.results as ActivityRow[] | undefined) ?? [],
  )
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, LOUNGE_ACTIVITY_LIMIT);
  const base = 1 + ACTIVITY_SQLS.length;
  let pollRows = (results[base]?.results as PollOptionRow[] | undefined) ?? [];
  const myVote =
    ((results[base + 1]?.results as { profile_id: string }[] | undefined)?.[0]?.profile_id) ?? null;
  const myBoosts = ((results[base + 2]?.results as { n: number }[] | undefined)?.[0]?.n) ?? 0;
  const myReminders = new Set(
    ((results[base + 3]?.results as { profile_id: string; day: string }[] | undefined) ?? []).map(
      (r) => `${r.day}:${r.profile_id}`,
    ),
  );
  const passPrice = parsePassPrice(
    (results[base + 4]?.results as { key: string; value: string }[] | undefined) ?? [],
  );
  const checkin = checkinState(
    (results[base + 5]?.results as CheckinRow[] | undefined) ?? [],
    parseCheckinRewards(
      (results[base + 6]?.results as { key: string; value: string }[] | undefined) ?? [],
    ),
    (((results[base + 7]?.results as { topped: number }[] | undefined)?.[0]?.topped) ?? 0) === 1,
    now,
  );
  const onShow = onShowViewFromResults(results, base + 8, now);
  await persistOnShowView(env.DB, user.tg_id, onShow, now);
  // D122/D126: appended after the On Show statements so their offsets hold.
  const leaderboard = leaderboardDto(
    (results[base + 8 + 7]?.results as TipperRow[] | undefined) ?? [],
    user.tg_id,
  );

  // Poll options are On Show pool rooms only: the winner must be pinnable
  // into tomorrow's set, which a Ticket-Show-only profile never is.
  if (pollRows.length === 0) {
    pollRows = await ensurePollOptions(
      env,
      day,
      profiles.filter((p) => onShow.pool.includes(p.id)),
    );
  }

  const byId = new Map(profiles.map((p) => [p.id, p]));
  // D119: showtime fields for one profile; all null/false when unscheduled.
  const showtimeOf = (p: ProfileRow) => {
    if (p.showtime_min === null) return { showtimeMin: null, startsAt: null, remindSet: false };
    const occ = nextShowOccurrence(p.showtime_min, now);
    return {
      showtimeMin: p.showtime_min,
      startsAt: occ.startsAt,
      remindSet: myReminders.has(`${occ.day}:${p.id}`),
    };
  };
  const tonight: Record<string, unknown>[] = [];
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
          kind: p.id === onShow.pinnedId ? "pick" : "on-show",
          isNew: onShow.newIds.includes(p.id),
          ticketTokens: null,
          ...showtimeOf(p),
        });
      }
    }
  }
  // A pinned winner outside today's set (e.g. snapshotted before the pool
  // filter, or On Show switched off) still shows as Tonight's Pick.
  if (onShow.pinnedId && !tonight.some((t) => (t as { profileId: string }).profileId === onShow.pinnedId)) {
    const p = byId.get(onShow.pinnedId);
    if (p) {
      tonight.unshift({
        profileId: p.id,
        name: p.name,
        picUrl: profilePicUrl(p.id, p.pic_key),
        kind: "pick",
        ticketTokens: p.ticket_tokens,
        ...showtimeOf(p),
      });
    }
  }
  for (const p of profiles) {
    if (p.ticket_tokens !== null && p.id !== onShow.pinnedId) {
      tonight.push({
        profileId: p.id,
        name: p.name,
        picUrl: profilePicUrl(p.id, p.pic_key),
        kind: "ticket",
        ticketTokens: p.ticket_tokens,
        ...showtimeOf(p),
      });
    }
  }

  // D119 Countdown Hero: soonest upcoming scheduled profile (any room,
  // not only tonight's set); ties keep board order. Null = no schedule.
  let nextShow: Record<string, unknown> | null = null;
  for (const p of profiles) {
    if (p.showtime_min === null) continue;
    const fields = showtimeOf(p);
    if (nextShow === null || (fields.startsAt as number) < (nextShow.startsAt as number)) {
      nextShow = {
        profileId: p.id,
        name: p.name,
        picUrl: profilePicUrl(p.id, p.pic_key),
        kind: p.ticket_tokens !== null ? "ticket" : "on-show",
        ticketTokens: p.ticket_tokens,
        ...fields,
      };
    }
  }

  return json({
    tonight,
    nextShow,
    pass: passDto(passPrice, user.pass_until, now),
    checkin,
    leaderboard,
    activity: activity.map((a) => ({
      kind: a.kind,
      profileId: a.profile_id,
      profileName: a.profile_name,
      createdAt: a.created_at,
    })),
    poll: pollDto(day, pollRows, myVote, myBoosts),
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

  const [res, boosts] = await env.DB.batch([
    env.DB.prepare(POLL_OPTIONS_SQL).bind(day),
    env.DB.prepare("SELECT COUNT(*) AS n FROM lounge_poll_boosts WHERE day = ?1 AND tg_id = ?2").bind(day, user.tg_id),
  ]);
  const myBoosts = ((boosts?.results as { n: number }[] | undefined)?.[0]?.n) ?? 0;
  return json({ poll: pollDto(day, (res?.results as PollOptionRow[] | undefined) ?? [], profileId, myBoosts) });
}

/**
 * POST /api/lounge/poll/super-vote { profileId } — 5 tk for +5 votes.
 * Claim-first like First Access: the boost row is inserted under the daily
 * cap before the debit, and released again if the balance cannot cover it,
 * so a double tap or a race can neither over-charge nor break the cap.
 */
export async function handleLoungeSuperVote(req: Request, env: Env, now: number): Promise<Response> {
  const body = await readJson(req, 1024);
  const profileId = typeof body.profileId === "string" ? body.profileId : "";
  if (!profileId || profileId.length > 64) throw new HttpError(400, "bad_profile");

  const { user } = await requireUser(req, env, now);
  const day = loungeDay(now);

  const option = await env.DB.prepare(
    "SELECT profile_id FROM lounge_poll_options WHERE day = ?1 AND profile_id = ?2",
  )
    .bind(day, profileId)
    .first<{ profile_id: string }>();
  if (!option) throw new HttpError(400, "bad_option");

  const claim = await env.DB.prepare(
    `INSERT INTO lounge_poll_boosts (day, tg_id, profile_id, votes, tokens, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6
      WHERE (SELECT COUNT(*) FROM lounge_poll_boosts WHERE day = ?1 AND tg_id = ?2) < ?7
     RETURNING id`,
  )
    .bind(day, user.tg_id, profileId, SUPER_VOTE_VOTES, SUPER_VOTE_TOKENS, now, SUPER_VOTE_MAX_PER_DAY)
    .first<{ id: number }>();
  if (!claim) throw new HttpError(409, "boost_limit");

  const result = await debitTokens(env.DB, {
    tgId: user.tg_id,
    tokens: SUPER_VOTE_TOKENS,
    now,
    kind: "super_vote",
    record: async () => claim.id,
  });
  if (!result.ok) {
    await env.DB.prepare("DELETE FROM lounge_poll_boosts WHERE id = ?1").bind(claim.id).run();
    return json({ error: result.reason, balanceMmk: result.balanceMmk }, 409);
  }

  const [res, mine] = await env.DB.batch([
    env.DB.prepare(POLL_OPTIONS_SQL).bind(day),
    env.DB.prepare(
      `SELECT (SELECT profile_id FROM lounge_poll_votes WHERE day = ?1 AND tg_id = ?2) AS my_vote,
              (SELECT COUNT(*) FROM lounge_poll_boosts WHERE day = ?1 AND tg_id = ?2) AS my_boosts`,
    ).bind(day, user.tg_id),
  ]);
  const mineRow = ((mine?.results as { my_vote: string | null; my_boosts: number }[] | undefined)?.[0]) ?? null;
  return json({
    balanceMmk: result.balanceMmk,
    poll: pollDto(
      day,
      (res?.results as PollOptionRow[] | undefined) ?? [],
      mineRow?.my_vote ?? null,
      mineRow?.my_boosts ?? 0,
    ),
  });
}

/**
 * POST /api/lounge/remind { profileId } — toggle the bot reminder for the
 * profile's next showtime occurrence. An already-sent reminder cannot be
 * unset (it already arrived); it reports remindSet true until the next
 * occurrence day rolls over.
 */
export async function handleLoungeRemind(req: Request, env: Env, now: number): Promise<Response> {
  const body = await readJson(req, 1024);
  const profileId = typeof body.profileId === "string" ? body.profileId : "";
  if (!profileId || profileId.length > 64) throw new HttpError(400, "bad_profile");

  const { user } = await requireUser(req, env, now);
  const profile = await env.DB.prepare(
    "SELECT id, showtime_min FROM profiles WHERE id = ?1 AND is_pre = 0",
  )
    .bind(profileId)
    .first<{ id: string; showtime_min: number | null }>();
  if (!profile) throw new HttpError(404, "not_found");
  if (profile.showtime_min === null) throw new HttpError(400, "no_showtime");

  const occ = nextShowOccurrence(profile.showtime_min, now);
  const existing = await env.DB.prepare(
    "SELECT sent_at FROM show_reminders WHERE day = ?1 AND tg_id = ?2 AND profile_id = ?3",
  )
    .bind(occ.day, user.tg_id, profileId)
    .first<{ sent_at: number | null }>();

  if (existing && existing.sent_at === null) {
    await env.DB.prepare(
      "DELETE FROM show_reminders WHERE day = ?1 AND tg_id = ?2 AND profile_id = ?3 AND sent_at IS NULL",
    )
      .bind(occ.day, user.tg_id, profileId)
      .run();
    return json({ remindSet: false, startsAt: occ.startsAt });
  }
  if (!existing) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO show_reminders (day, tg_id, profile_id, created_at, sent_at)
       VALUES (?1, ?2, ?3, ?4, NULL)`,
    )
      .bind(occ.day, user.tg_id, profileId, now)
      .run();
  }
  return json({ remindSet: true, startsAt: occ.startsAt });
}

/**
 * POST /api/lounge/checkin — claim today's streak reward (D121).
 * Idempotent per Yangon day; a gated Day 4+ claim credits nothing until
 * the user tops up and claims again the same day. See lib/checkin.ts.
 */
export async function handleLoungeCheckin(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const result = await claimCheckin(env.DB, user.tg_id, now);
  return json({
    checkin: result.checkin,
    creditedTokens: result.creditedTokens,
    balanceMmk: result.balanceMmk,
  });
}

/**
 * POST /api/rooms/stat {profileId, kind: "tap"|"view"} — D126 room stats.
 * Authenticated (the public /track beacon's tg id is untrusted), deduped
 * per user/day/room/kind server-side, admins never count. Best effort:
 * always 204 for well-formed input so the client never retries.
 */
export async function handleRoomStat(req: Request, env: Env, now: number): Promise<Response> {
  const body = await readJson(req, 1024);
  const profileId = typeof body.profileId === "string" ? body.profileId : "";
  const kind = body.kind === "tap" || body.kind === "view" ? body.kind : null;
  if (!profileId || profileId.length > 64 || !kind) throw new HttpError(400, "bad_request");
  const { user } = await requireUser(req, env, now);
  try {
    const profile = await env.DB.prepare("SELECT id FROM profiles WHERE id = ?1 AND is_pre = 0")
      .bind(profileId)
      .first<{ id: string }>();
    if (profile) await recordRoomStat(env.DB, user.tg_id, profileId, kind, now);
  } catch (err) {
    console.warn("room_stat_failed", err instanceof Error ? err.message : String(err));
  }
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
