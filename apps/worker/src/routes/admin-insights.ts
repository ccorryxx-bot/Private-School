import type { Env } from "../env";
import { requireAdmin } from "../lib/admin-auth";
import { mainBotId } from "../lib/bots";
import { CLIENT_EVENT_NAMES } from "../lib/client-events";
import { HttpError, json } from "../lib/http";
import { yangonDayStart } from "../lib/showtime";
import { TOKEN_MMK } from "../lib/wallet";

/**
 * Read-only admin views (D58): GET /admin/tracking (client_events, D51) and GET /admin/users.
 * Each answers with ONE D1 batch (one round trip) so a far-away database does not multiply latency.
 */

const DAY = 86_400;
const WINDOW_HOURS = [1, 6, 24, 72, 168] as const;
const PROBLEM_EVENTS = ["slow_boot", "boot_error", "res_fail", "api_fail", "js_error"] as const;
const MAX_PERCENTILE_ROWS = 5000;
const RECENT_LIMIT = 60;

function intParam(url: URL, name: string, min: number, max: number, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `bad_${name}`);
  return n;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100));
  return sorted[idx] ?? null;
}

interface TotalsRow {
  visits: number;
  ready: number;
  users: number;
  problems: number;
  late: number;
}
interface DayRow {
  day: string;
  visits: number;
  ready: number;
}
interface DomainRow {
  host: string | null;
  visits: number;
  ready: number;
}
interface FailureRow {
  ev: string;
  host: string | null;
  net: string | null;
  online: number | null;
  detail: string | null;
  n: number;
  last_at: number;
}
interface RecentRow {
  id: number;
  at: number;
  ev: string;
  sid: string;
  host: string | null;
  tg_id: number | null;
  ms: number | null;
  net: string | null;
  online: number | null;
  late: number;
  colo: string | null;
  country: string | null;
  detail: string | null;
}

/** GET /admin/tracking?hours=24&tz=390&ev=slow_boot — visits, boot success, failures and the newest events. */
export async function handleAdminTracking(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const url = new URL(req.url);

  const hours = intParam(url, "hours", 1, 168, 24);
  if (!(WINDOW_HOURS as readonly number[]).includes(hours)) throw new HttpError(400, "bad_hours");
  const tzMin = intParam(url, "tz", -720, 840, 0);
  const evParam = url.searchParams.get("ev");
  if (evParam !== null && evParam !== "" && evParam !== "problems" && !(CLIENT_EVENT_NAMES as readonly string[]).includes(evParam)) {
    throw new HttpError(400, "bad_ev");
  }

  const since = now - hours * 3600;
  const daysSince = now - 14 * DAY;
  const problemList = PROBLEM_EVENTS.map((e) => `'${e}'`).join(",");

  let recentWhere = "at >= ?1";
  const recentBinds: unknown[] = [since];
  if (evParam === "problems") recentWhere += ` AND ev IN (${problemList})`;
  else if (evParam) {
    recentWhere += " AND ev = ?2";
    recentBinds.push(evParam);
  }

  const db = env.DB;
  const out = await db.batch([
    db
      .prepare(
        `SELECT
           (SELECT count(DISTINCT sid) FROM client_events WHERE ev = 'boot' AND at >= ?1) AS visits,
           (SELECT count(DISTINCT sid) FROM client_events WHERE ev = 'ready' AND at >= ?1) AS ready,
           (SELECT count(DISTINCT tg_id) FROM client_events WHERE ev = 'ready' AND tg_id IS NOT NULL AND at >= ?1) AS users,
           (SELECT count(*) FROM client_events WHERE ev IN (${problemList}) AND at >= ?1) AS problems,
           (SELECT count(*) FROM client_events WHERE late = 1 AND at >= ?1) AS late`,
      )
      .bind(since),
    db
      .prepare(
        `SELECT ms FROM client_events WHERE ev = 'ready' AND ms IS NOT NULL AND at >= ?1
         ORDER BY ms LIMIT ${MAX_PERCENTILE_ROWS}`,
      )
      .bind(since),
    db
      .prepare(
        `SELECT date(b.at + ?2, 'unixepoch') AS day, count(*) AS visits, sum(r.sid IS NOT NULL) AS ready
           FROM (SELECT sid, min(at) AS at FROM client_events WHERE ev = 'boot' AND at >= ?1 GROUP BY sid) b
           LEFT JOIN (SELECT DISTINCT sid FROM client_events WHERE ev = 'ready') r ON r.sid = b.sid
          GROUP BY day ORDER BY day DESC LIMIT 14`,
      )
      .bind(daysSince, tzMin * 60),
    db
      .prepare(
        `SELECT b.host AS host, count(*) AS visits, sum(r.sid IS NOT NULL) AS ready
           FROM (SELECT sid, host FROM client_events WHERE ev = 'boot' AND at >= ?1 GROUP BY sid) b
           LEFT JOIN (SELECT DISTINCT sid FROM client_events WHERE ev = 'ready') r ON r.sid = b.sid
          GROUP BY b.host ORDER BY visits DESC LIMIT 20`,
      )
      .bind(since),
    db
      .prepare(
        `SELECT ev, host, net, online, substr(detail, 1, 120) AS detail, count(*) AS n, max(at) AS last_at
           FROM client_events WHERE ev IN (${problemList}) AND at >= ?1
          GROUP BY ev, host, net, online, substr(detail, 1, 120)
          ORDER BY n DESC, last_at DESC LIMIT 30`,
      )
      .bind(since),
    db
      .prepare(
        `SELECT id, at, ev, sid, host, tg_id, ms, net, online, late, colo, country, detail
           FROM client_events WHERE ${recentWhere} ORDER BY id DESC LIMIT ${RECENT_LIMIT}`,
      )
      .bind(...recentBinds),
  ]);

  const totals = (out[0]?.results?.[0] ?? { visits: 0, ready: 0, users: 0, problems: 0, late: 0 }) as TotalsRow;
  const msSorted = ((out[1]?.results ?? []) as Array<{ ms: number }>).map((r) => r.ms);
  const days = (out[2]?.results ?? []) as DayRow[];
  const domains = (out[3]?.results ?? []) as DomainRow[];
  const failures = (out[4]?.results ?? []) as FailureRow[];
  const recent = (out[5]?.results ?? []) as RecentRow[];

  return json({
    windowHours: hours,
    serverNow: now,
    totals: {
      visits: totals.visits,
      ready: totals.ready,
      successPct: totals.visits > 0 ? Math.round((1000 * Math.min(totals.ready, totals.visits)) / totals.visits) / 10 : null,
      users: totals.users,
      problems: totals.problems,
      late: totals.late,
      p50Ms: percentile(msSorted, 50),
      p90Ms: percentile(msSorted, 90),
    },
    days: days.map((d) => ({ day: d.day, visits: d.visits, ready: d.ready ?? 0 })),
    domains: domains.map((d) => ({ host: d.host, visits: d.visits, ready: d.ready ?? 0 })),
    failures: failures.map((f) => ({
      ev: f.ev,
      host: f.host,
      net: f.net,
      online: f.online === null ? null : f.online === 1,
      detail: f.detail,
      n: f.n,
      lastAt: f.last_at,
    })),
    recent: recent.map((r) => ({
      id: r.id,
      at: r.at,
      ev: r.ev,
      sid: r.sid,
      host: r.host,
      tgId: r.tg_id,
      ms: r.ms,
      net: r.net,
      online: r.online === null ? null : r.online === 1,
      late: r.late === 1,
      colo: r.colo,
      country: r.country,
      detail: r.detail,
    })),
  });
}

// ---------------------------------------------------------------- users

interface UserSummaryRow {
  total: number;
  new_24h: number;
  new_7d: number;
  banned: number;
  age_confirmed: number;
  with_active: number;
  balance_total: number;
  pending_topups: number;
}
interface UserRow {
  tg_id: number;
  username: string | null;
  first_name: string | null;
  first_seen_at: number;
  age_confirmed_at: number | null;
  is_banned: number;
  balance_mmk: number;
  last_bot_id: number | null;
  active: number;
  pending: number;
  topped_up: number;
  last_watch_at: number | null;
}

const USER_FILTERS = new Set(["all", "banned", "buyers"]);

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** GET /admin/users?q=&filter=all|banned|buyers&limit=25&offset=0 — read-only user status list. */
export async function handleAdminUsers(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const url = new URL(req.url);

  const limit = intParam(url, "limit", 1, 50, 25);
  const offset = intParam(url, "offset", 0, 100_000, 0);
  const filter = url.searchParams.get("filter") ?? "all";
  if (!USER_FILTERS.has(filter)) throw new HttpError(400, "bad_filter");

  const qRaw = (url.searchParams.get("q") ?? "").trim().replace(/^@/, "");
  if (qRaw.length > 50) throw new HttpError(400, "bad_q");

  const where: string[] = [];
  const binds: unknown[] = [];
  if (qRaw !== "") {
    if (/^\d{1,15}$/.test(qRaw)) {
      binds.push(Number(qRaw));
      where.push(`u.tg_id = ?${binds.length}`);
    } else {
      binds.push(`%${escapeLike(qRaw)}%`);
      const p = `?${binds.length}`;
      where.push(`(u.username LIKE ${p} ESCAPE '\\' OR u.first_name LIKE ${p} ESCAPE '\\')`);
    }
  }
  if (filter === "banned") where.push("u.is_banned = 1");
  if (filter === "buyers") {
    where.push("EXISTS (SELECT 1 FROM entitlements e WHERE e.tg_id = u.tg_id AND e.status = 'active')");
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  const db = env.DB;
  const out = await db.batch([
    db
      .prepare(
        `SELECT
           (SELECT count(*) FROM users) AS total,
           (SELECT count(*) FROM users WHERE first_seen_at >= ?1) AS new_24h,
           (SELECT count(*) FROM users WHERE first_seen_at >= ?2) AS new_7d,
           (SELECT count(*) FROM users WHERE is_banned = 1) AS banned,
           (SELECT count(*) FROM users WHERE age_confirmed_at IS NOT NULL) AS age_confirmed,
           (SELECT count(DISTINCT tg_id) FROM entitlements WHERE status = 'active') AS with_active,
           (SELECT COALESCE(sum(balance_mmk), 0) FROM users) AS balance_total,
           (SELECT count(*) FROM topups WHERE status = 'pending') AS pending_topups`,
      )
      .bind(now - DAY, now - 7 * DAY),
    db.prepare(`SELECT count(*) AS n FROM users u ${whereSql}`).bind(...binds),
    db
      .prepare(
        `SELECT u.tg_id, u.username, u.first_name, u.first_seen_at, u.age_confirmed_at, u.is_banned,
                u.balance_mmk, u.last_bot_id,
                (SELECT count(*) FROM entitlements e WHERE e.tg_id = u.tg_id AND e.status = 'active') AS active,
                (SELECT count(*) FROM entitlements e WHERE e.tg_id = u.tg_id AND e.status = 'pending') AS pending,
                (SELECT COALESCE(sum(t.amount_mmk), 0) FROM topups t WHERE t.tg_id = u.tg_id AND t.status = 'confirmed') AS topped_up,
                (SELECT max(p.updated_at) FROM progress p WHERE p.tg_id = u.tg_id) AS last_watch_at
           FROM users u ${whereSql}
          ORDER BY u.first_seen_at DESC, u.tg_id DESC
          LIMIT ${limit} OFFSET ${offset}`,
      )
      .bind(...binds),
  ]);

  const s = (out[0]?.results?.[0] ?? {}) as Partial<UserSummaryRow>;
  const matching = ((out[1]?.results?.[0] ?? { n: 0 }) as { n: number }).n;
  const rows = (out[2]?.results ?? []) as UserRow[];

  return json({
    serverNow: now,
    summary: {
      total: s.total ?? 0,
      new24h: s.new_24h ?? 0,
      new7d: s.new_7d ?? 0,
      banned: s.banned ?? 0,
      ageConfirmed: s.age_confirmed ?? 0,
      withActive: s.with_active ?? 0,
      balanceTotalMmk: s.balance_total ?? 0,
      pendingTopups: s.pending_topups ?? 0,
    },
    matching,
    limit,
    offset,
    users: rows.map((u) => ({
      tgId: u.tg_id,
      username: u.username,
      firstName: u.first_name,
      firstSeenAt: u.first_seen_at,
      ageConfirmed: u.age_confirmed_at !== null,
      banned: u.is_banned === 1,
      balanceMmk: u.balance_mmk,
      botId: u.last_bot_id,
      activeVideos: u.active,
      pendingVideos: u.pending,
      toppedUpMmk: u.topped_up,
      lastWatchAt: u.last_watch_at,
    })),
  });
}

/** GET /admin/love-notes — D100 Off Show notes + attributed tips, newest first. */
export async function handleAdminLoveNotes(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const [notesRes, tipsRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT n.id, n.body, n.tokens, n.created_at, n.tg_id, u.username,
              p.id AS profile_id, p.name AS profile_name
         FROM love_notes n
         JOIN users u ON u.tg_id = n.tg_id
         JOIN profiles p ON p.id = n.profile_id
        ORDER BY n.id DESC LIMIT 100`,
    ),
    env.DB.prepare(
      `SELECT t.id, t.tokens, t.created_at, t.tg_id, u.username,
              p.id AS profile_id, p.name AS profile_name
         FROM tips t
         JOIN users u ON u.tg_id = t.tg_id
         LEFT JOIN profiles p ON p.id = t.profile_id
        ORDER BY t.id DESC LIMIT 100`,
    ),
  ]);
  return json({
    notes: notesRes?.results ?? [],
    tips: tipsRes?.results ?? [],
  });
}

/**
 * D145 admin Support tab: conversation list grouped by user (latest first)
 * + one user's full thread. Read-only review of support_messages.
 */
const SUPPORT_CONV_LIMIT = 100;
const SUPPORT_THREAD_LIMIT = 500;

interface SupportConvRow {
  tg_id: number;
  username: string | null;
  display_name: string | null;
  message_count: number;
  escalation_count: number;
  last_at: number;
  last_role: string;
  last_kind: string;
  last_content: string;
}

/** GET /admin/support/conversations?q= — grouped by user, newest activity first. */
export async function handleAdminSupportConversations(
  req: Request,
  env: Env,
  now: number,
): Promise<Response> {
  await requireAdmin(req, env, now);
  const url = new URL(req.url);
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
  const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
  const { results } = await env.DB.prepare(
    `SELECT m.tg_id,
            COALESCE(u.username, m.username) AS username,
            COALESCE(u.first_name, m.display_name) AS display_name,
            count(*) AS message_count,
            sum(m.kind = 'escalation') AS escalation_count,
            max(m.created_at) AS last_at,
            (SELECT role FROM support_messages WHERE tg_id = m.tg_id ORDER BY id DESC LIMIT 1) AS last_role,
            (SELECT kind FROM support_messages WHERE tg_id = m.tg_id ORDER BY id DESC LIMIT 1) AS last_kind,
            (SELECT content FROM support_messages WHERE tg_id = m.tg_id ORDER BY id DESC LIMIT 1) AS last_content
       FROM support_messages m
       LEFT JOIN users u ON u.tg_id = m.tg_id
      WHERE ?1 = ''
         OR CAST(m.tg_id AS TEXT) LIKE ?2 ESCAPE '\\'
         OR COALESCE(u.username, m.username, '') LIKE ?2 ESCAPE '\\'
         OR COALESCE(u.first_name, m.display_name, '') LIKE ?2 ESCAPE '\\'
         OR EXISTS (SELECT 1 FROM support_messages s WHERE s.tg_id = m.tg_id AND s.content LIKE ?2 ESCAPE '\\')
      GROUP BY m.tg_id
      ORDER BY last_at DESC, m.tg_id DESC
      LIMIT ${SUPPORT_CONV_LIMIT}`,
  )
    .bind(q, like)
    .all<SupportConvRow>();
  return json({
    serverNow: now,
    conversations: results.map((r) => ({
      tgId: r.tg_id,
      username: r.username,
      displayName: r.display_name,
      messageCount: r.message_count,
      escalationCount: r.escalation_count,
      lastAt: r.last_at,
      lastRole: r.last_role,
      lastKind: r.last_kind,
      lastContent: r.last_content,
    })),
  });
}

interface SupportMsgRow {
  id: number;
  role: string;
  kind: string;
  content: string;
  created_at: number;
}

/** GET /admin/support/conversations/:tgId — full thread, chronological (latest 500). */
export async function handleAdminSupportThread(
  req: Request,
  env: Env,
  now: number,
  tgIdRaw: string,
): Promise<Response> {
  await requireAdmin(req, env, now);
  if (!/^[0-9]{1,19}$/.test(tgIdRaw)) throw new HttpError(400, "bad_user_id");
  const tgId = Number(tgIdRaw);
  const [userRes, msgRes] = await env.DB.batch([
    env.DB.prepare("SELECT tg_id, username, first_name FROM users WHERE tg_id = ?1").bind(tgId),
    env.DB.prepare(
      `SELECT id, role, kind, content, created_at FROM support_messages
        WHERE tg_id = ?1 ORDER BY id DESC LIMIT ${SUPPORT_THREAD_LIMIT}`,
    ).bind(tgId),
  ]);
  const user = (userRes?.results as Array<{ tg_id: number; username: string | null; first_name: string | null }> | undefined)?.[0];
  const rows = ((msgRes?.results ?? []) as SupportMsgRow[]).slice().reverse();
  return json({
    serverNow: now,
    user: user
      ? { tgId: user.tg_id, username: user.username, displayName: user.first_name }
      : { tgId, username: null, displayName: null },
    messages: rows.map((r) => ({
      id: r.id,
      role: r.role,
      kind: r.kind,
      content: r.content,
      createdAt: r.created_at,
    })),
  });
}

// ---------------------------------------------------------------- bot stats

interface BotStatsSummaryRow {
  total: number;
  joined_today: number;
  joined_7d: number;
  joined_30d: number;
  payers: number;
  age_confirmed: number;
}
interface BotStatsUserRow {
  tg_id: number;
  username: string | null;
  first_name: string | null;
  first_seen_at: number;
  balance_mmk: number;
  age_confirmed: number;
  payer: number;
  first_bot_id: number | null;
  via_username: string | null;
}
interface BotAggRow {
  first_bot_id: number | null;
  total: number;
  joined_today: number;
  payers: number;
  last_join_at: number | null;
}
interface BotRegRow {
  bot_id: number;
  username: string;
  status: string;
}

const BOT_STATS_LIMIT = 100;

/** Payer = ever paid real money in (same trio as checkin hasToppedUp). */
const PAYER_EXISTS = `(
  EXISTS (SELECT 1 FROM topups t WHERE t.tg_id = u.tg_id AND t.status = 'confirmed')
  OR EXISTS (SELECT 1 FROM star_orders s WHERE s.tg_id = u.tg_id AND s.status = 'paid')
  OR EXISTS (SELECT 1 FROM wallet_entries w WHERE w.tg_id = u.tg_id AND w.kind = 'topup')
)`;

/**
 * GET /admin/bot-stats?q=&bot= — D156 Bot Stats tab + D157 per-bot split:
 * user counts (total, joined today Asia/Yangon, 7d, 30d, payers,
 * age-confirmed), latest 100 joined with join times, and bots[] attributing
 * each user to the bot they FIRST arrived through (users.first_bot_id):
 * main bot + every registered extra bot + an unknown bucket (NULL or an
 * unregistered id). Search/bot filter the recent list only, never counts.
 * Third-party bots' /start cannot be tracked (their webhook is not ours);
 * their users appear once they open the mini app (initData bot id).
 */
export async function handleAdminBotStats(req: Request, env: Env, now: number): Promise<Response> {
  await requireAdmin(req, env, now);
  const url = new URL(req.url);
  const qRaw = (url.searchParams.get("q") ?? "").trim().replace(/^@/, "");
  if (qRaw.length > 50) throw new HttpError(400, "bad_q");
  const botRaw = (url.searchParams.get("bot") ?? "").trim();
  if (botRaw !== "" && !/^\d{1,15}$/.test(botRaw)) throw new HttpError(400, "bad_bot");
  const botFilter = botRaw === "" ? null : Number(botRaw); // 0 = unknown bucket
  const mainId = mainBotId(env);

  const where: string[] = [];
  const binds: unknown[] = [];
  if (qRaw !== "") {
    if (/^\d{1,15}$/.test(qRaw)) {
      binds.push(Number(qRaw));
      where.push(`u.tg_id = ?${binds.length}`);
    } else {
      binds.push(`%${escapeLike(qRaw)}%`);
      const p = `?${binds.length}`;
      where.push(`(u.username LIKE ${p} ESCAPE '\\' OR u.first_name LIKE ${p} ESCAPE '\\')`);
    }
  }
  if (botFilter !== null && botFilter > 0) {
    binds.push(botFilter);
    where.push(`u.first_bot_id = ?${binds.length}`);
  } else if (botFilter === 0) {
    binds.push(mainId);
    where.push(
      `(u.first_bot_id IS NULL OR (u.first_bot_id != ?${binds.length} AND u.first_bot_id NOT IN (SELECT bot_id FROM bots)))`,
    );
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const todayStart = yangonDayStart(now);

  const db = env.DB;
  const out = await db.batch([
    db
      .prepare(
        `SELECT
           (SELECT count(*) FROM users) AS total,
           (SELECT count(*) FROM users WHERE first_seen_at >= ?1) AS joined_today,
           (SELECT count(*) FROM users WHERE first_seen_at >= ?2) AS joined_7d,
           (SELECT count(*) FROM users WHERE first_seen_at >= ?3) AS joined_30d,
           (SELECT count(*) FROM users u WHERE ${PAYER_EXISTS}) AS payers,
           (SELECT count(*) FROM users WHERE age_confirmed_at IS NOT NULL) AS age_confirmed`,
      )
      .bind(todayStart, now - 7 * DAY, now - 30 * DAY),
    db
      .prepare(
        `SELECT u.tg_id, u.username, u.first_name, u.first_seen_at, u.balance_mmk,
                (u.age_confirmed_at IS NOT NULL) AS age_confirmed,
                ${PAYER_EXISTS} AS payer,
                u.first_bot_id, b.username AS via_username
           FROM users u LEFT JOIN bots b ON b.bot_id = u.first_bot_id ${whereSql}
          ORDER BY u.first_seen_at DESC, u.tg_id DESC
          LIMIT ${BOT_STATS_LIMIT}`,
      )
      .bind(...binds),
    db
      .prepare(
        `SELECT u.first_bot_id, count(*) AS total,
                sum(CASE WHEN u.first_seen_at >= ?1 THEN 1 ELSE 0 END) AS joined_today,
                sum(CASE WHEN ${PAYER_EXISTS} THEN 1 ELSE 0 END) AS payers,
                max(u.first_seen_at) AS last_join_at
           FROM users u GROUP BY u.first_bot_id`,
      )
      .bind(todayStart),
    db.prepare("SELECT bot_id, username, status FROM bots ORDER BY created_at ASC, bot_id ASC"),
  ]);

  // Merge aggregates with the bot registry: main first, registered extras in
  // add order, unknown bucket last (only when it has users).
  const aggRows = (out[2]?.results ?? []) as BotAggRow[];
  const regRows = (out[3]?.results ?? []) as BotRegRow[];
  const aggById = new Map<number, BotAggRow>();
  const unknownAgg: BotAggRow = { first_bot_id: null, total: 0, joined_today: 0, payers: 0, last_join_at: null };
  const knownIds = new Set<number>([mainId, ...regRows.map((b) => b.bot_id)]);
  for (const a of aggRows) {
    if (a.first_bot_id !== null && knownIds.has(a.first_bot_id)) {
      aggById.set(a.first_bot_id, a);
    } else {
      unknownAgg.total += a.total;
      unknownAgg.joined_today += a.joined_today;
      unknownAgg.payers += a.payers;
      if (a.last_join_at !== null && (unknownAgg.last_join_at === null || a.last_join_at > unknownAgg.last_join_at)) {
        unknownAgg.last_join_at = a.last_join_at;
      }
    }
  }
  const botCard = (botId: number, username: string, status: string, isMain: boolean) => {
    const a = aggById.get(botId);
    return {
      botId,
      username,
      status,
      isMain,
      totalUsers: a?.total ?? 0,
      joinedToday: a?.joined_today ?? 0,
      payers: a?.payers ?? 0,
      lastJoinAt: a?.last_join_at ?? null,
    };
  };
  const bots = [
    botCard(mainId, "", "active", true),
    ...regRows.filter((b) => b.bot_id !== mainId).map((b) => botCard(b.bot_id, b.username, b.status, false)),
    ...(unknownAgg.total > 0
      ? [{
          botId: 0,
          username: "",
          status: "unknown",
          isMain: false,
          totalUsers: unknownAgg.total,
          joinedToday: unknownAgg.joined_today,
          payers: unknownAgg.payers,
          lastJoinAt: unknownAgg.last_join_at,
        }]
      : []),
  ];

  const s = (out[0]?.results?.[0] ?? {}) as Partial<BotStatsSummaryRow>;
  const rows = (out[1]?.results ?? []) as BotStatsUserRow[];
  return json({
    serverNow: now,
    summary: {
      total: s.total ?? 0,
      joinedToday: s.joined_today ?? 0,
      joined7d: s.joined_7d ?? 0,
      joined30d: s.joined_30d ?? 0,
      payers: s.payers ?? 0,
      ageConfirmed: s.age_confirmed ?? 0,
    },
    users: rows.map((u) => ({
      tgId: u.tg_id,
      username: u.username,
      firstName: u.first_name,
      firstSeenAt: u.first_seen_at,
      balanceTokens: Math.floor(u.balance_mmk / TOKEN_MMK),
      ageConfirmed: u.age_confirmed === 1,
      payer: u.payer === 1,
      viaBot:
        u.first_bot_id === null
          ? null
          : { id: u.first_bot_id, username: u.via_username ?? "", isMain: u.first_bot_id === mainId },
    })),
    bots,
  });
}
