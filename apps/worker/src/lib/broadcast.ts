/**
 * D126 nightly lineup broadcast (main bot, 19:00 Asia/Yangon).
 *
 * Once per Yangon day: broadcast_log is the day claim, broadcast_sends is
 * claim-first per user, so the 10-minute cron can resume a capped run
 * without ever double-sending. Audience = non-banned users who came
 * through the main bot (first/last bot id); users who never started it
 * fail the send and are marked failed, never retried that day.
 * Copy is segmented: never-payers who are still first-bonus eligible get
 * the x2 line; payers do not.
 */

import type { TgApi } from "../bot/tg-api";
import { getFirstBonusPercent } from "./first-bonus";
import { roomScore } from "./lineup";
import { loungeDay, loungeYesterday } from "./lounge";
import { loadOnShowView } from "./onshow";
import { profilePicUrl } from "./profile-pic";

export const BROADCAST_CAP_PER_RUN = 100;
const CONCURRENCY = 5;

export interface BroadcastResult {
  status: "sent" | "resumed" | "already_done" | "skipped_disabled" | "skipped_empty";
  day: string;
  claimed: number;
  sent: number;
  failed: number;
  remaining: number;
}

/** Yangon wall-clock minutes after midnight for an epoch second. */
export function yangonMinutes(now: number): number {
  const d = new Date((now + 6.5 * 3600) * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/** Cron window: 19:00–21:00 Yangon (resume ticks included). */
export function inBroadcastWindow(now: number): boolean {
  const m = yangonMinutes(now);
  return m >= 19 * 60 && m < 21 * 60;
}

export function broadcastCaption(input: {
  day: string;
  names: string[];
  headliner: string;
  newNames: string[];
  count: number;
  bonusPercent: number; // 0 = no bonus line
}): string {
  const dayOfYear = Math.floor(
    (Date.parse(`${input.day}T00:00:00Z`) - Date.parse(`${input.day.slice(0, 4)}-01-01T00:00:00Z`)) /
      86400000,
  );
  const names = input.names.join(" · ");
  const templates = [
    `🔥 Tonight's Lineup is LIVE — ${names}\nDoors close at midnight.`,
    `👑 ${input.headliner} is back by demand${input.newNames.length ? ` — plus ${input.newNames.join(", ")} joins tonight ✨` : " ✨"}\n${names}`,
    `⏰ ${input.count} rooms. One night. ${input.headliner} opens the show…\n${names}`,
  ];
  let text = templates[dayOfYear % templates.length]!;
  if (input.bonusPercent > 0) {
    text += `\n🎁 First top-up bonus: +${input.bonusPercent}% tokens — one time only.`;
  }
  return text;
}

interface AudienceRow {
  tg_id: number;
  topped: number;
  bonus_eligible: number;
}

export interface BroadcastMessage {
  day: string;
  names: string[];
  headlinerName: string;
  newNames: string[];
  count: number;
  bonusPercent: number;
  photoUrl: string | null;
  buttons: { text: string; web_app: { url: string } }[][] | undefined;
}

/** Build today's broadcast message parts (shared by dispatch + admin test). */
export async function buildBroadcastMessage(
  db: D1Database,
  now: number,
  miniAppUrl?: string,
): Promise<BroadcastMessage | null> {
  const view = await loadOnShowView(db, 0, now);
  if (!view.enabled || view.ids.length === 0) return null;
  const placeholders = view.ids.map((_, i) => `?${i + 1}`).join(",");
  const [profilesRes, statsRes] = await db.batch([
    db.prepare(`SELECT id, name, pic_key FROM profiles WHERE id IN (${placeholders})`).bind(...view.ids),
    db.prepare("SELECT profile_id, taps, views, pays FROM room_stats WHERE day = ?1")
      .bind(loungeYesterday(now)),
  ]);
  const profiles = new Map(
    ((profilesRes?.results ?? []) as { id: string; name: string; pic_key: string | null }[]).map(
      (p) => [p.id, p],
    ),
  );
  const stats = new Map(
    ((statsRes?.results ?? []) as { profile_id: string; taps: number; views: number; pays: number }[]).map(
      (s) => [s.profile_id, s],
    ),
  );
  const names = view.ids.map((id) => profiles.get(id)?.name ?? id);
  const headlinerId = [...view.ids].sort(
    (a, b) => roomScore(stats.get(b)) - roomScore(stats.get(a)),
  )[0]!;
  const headliner = profiles.get(headlinerId);
  const picPath = headliner ? profilePicUrl(headliner.id, headliner.pic_key) : null;
  return {
    day: loungeDay(now),
    names,
    headlinerName: headliner?.name ?? names[0]!,
    newNames: view.newIds.map((id) => profiles.get(id)?.name ?? id),
    count: view.ids.length,
    bonusPercent: await getFirstBonusPercent(db),
    photoUrl: picPath && miniAppUrl ? new URL(picPath, miniAppUrl).toString() : null,
    buttons: miniAppUrl ? [[{ text: "🔥 Enter Show", web_app: { url: miniAppUrl } }]] : undefined,
  };
}

async function sendBroadcastTo(
  api: Pick<TgApi, "sendMessage" | "sendPhoto">,
  tgId: number,
  msg: BroadcastMessage,
  bonusPercent: number,
): Promise<void> {
  const caption = broadcastCaption({
    day: msg.day,
    names: msg.names,
    headliner: msg.headlinerName,
    newNames: msg.newNames,
    count: msg.count,
    bonusPercent,
  });
  if (msg.photoUrl) {
    try {
      await api.sendPhoto(tgId, msg.photoUrl, caption, { buttons: msg.buttons });
      return;
    } catch {
      // Photo fetch can fail (pic route/domain); text still lands.
    }
  }
  await api.sendMessage(tgId, caption, { buttons: msg.buttons });
}

/**
 * D127 admin test: same message (payer variant), admins only, and the
 * daily claim/sends tables are never touched.
 */
export async function sendTestBroadcast(
  db: D1Database,
  api: Pick<TgApi, "sendMessage" | "sendPhoto">,
  now: number,
  opts: { miniAppUrl?: string; adminIds: readonly number[] },
): Promise<{ sent: number; failed: number }> {
  const msg = await buildBroadcastMessage(db, now, opts.miniAppUrl);
  if (!msg) return { sent: 0, failed: opts.adminIds.length };
  let sent = 0;
  let failed = 0;
  await Promise.all(
    opts.adminIds.map(async (id) => {
      try {
        await sendBroadcastTo(api, id, msg, 0);
        sent++;
      } catch {
        failed++;
      }
    }),
  );
  return { sent, failed };
}

export async function dispatchBroadcast(
  db: D1Database,
  api: Pick<TgApi, "sendMessage" | "sendPhoto">,
  now: number,
  opts: { miniAppUrl?: string; mainBotId: number; force?: boolean; cap?: number },
): Promise<BroadcastResult> {
  const day = loungeDay(now);
  const view = await loadOnShowView(db, 0, now);
  if (!view.enabled) {
    return { status: "skipped_disabled", day, claimed: 0, sent: 0, failed: 0, remaining: 0 };
  }
  if (view.ids.length === 0) {
    return { status: "skipped_empty", day, claimed: 0, sent: 0, failed: 0, remaining: 0 };
  }

  if (opts.force) {
    await db.batch([
      db.prepare("DELETE FROM broadcast_sends WHERE day = ?1").bind(day),
      db.prepare("DELETE FROM broadcast_log WHERE day = ?1").bind(day),
    ]);
  }
  const claim = await db
    .prepare("INSERT OR IGNORE INTO broadcast_log (day, created_at) VALUES (?1, ?2)")
    .bind(day, now)
    .run();
  const resumed = (claim.meta?.changes ?? 0) === 0;
  if (resumed && !opts.force) {
    const log = await db
      .prepare("SELECT finished_at FROM broadcast_log WHERE day = ?1")
      .bind(day)
      .first<{ finished_at: number | null }>();
    if (log?.finished_at) {
      return { status: "already_done", day, claimed: 0, sent: 0, failed: 0, remaining: 0 };
    }
  }

  const msg = (await buildBroadcastMessage(db, now, opts.miniAppUrl))!;
  const cap = opts.cap ?? BROADCAST_CAP_PER_RUN;
  const audience = (
    await db
      .prepare(
        `SELECT u.tg_id,
                (EXISTS (SELECT 1 FROM topups t WHERE t.tg_id = u.tg_id AND t.status = 'confirmed')
                 OR EXISTS (SELECT 1 FROM star_orders so WHERE so.tg_id = u.tg_id AND so.status = 'paid')
                 OR EXISTS (SELECT 1 FROM wallet_entries w WHERE w.tg_id = u.tg_id AND w.kind = 'topup')
                ) AS topped,
                (u.first_bonus_at IS NULL) AS bonus_eligible
           FROM users u
          WHERE u.is_banned = 0
            AND (?1 = 0 OR u.first_bot_id = ?1 OR u.last_bot_id = ?1)
            AND NOT EXISTS (SELECT 1 FROM broadcast_sends bs WHERE bs.day = ?2 AND bs.tg_id = u.tg_id)
          ORDER BY u.tg_id
          LIMIT ?3`,
      )
      .bind(opts.mainBotId, day, cap)
      .all<AudienceRow>()
  ).results;

  let claimed = 0;
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < audience.length; i += CONCURRENCY) {
    await Promise.all(
      audience.slice(i, i + CONCURRENCY).map(async (u) => {
        const c = await db
          .prepare(
            "INSERT OR IGNORE INTO broadcast_sends (day, tg_id, created_at) VALUES (?1, ?2, ?3)",
          )
          .bind(day, u.tg_id, now)
          .run();
        if ((c.meta?.changes ?? 0) !== 1) return;
        claimed++;
        try {
          await sendBroadcastTo(
            api,
            u.tg_id,
            msg,
            u.topped === 0 && u.bonus_eligible === 1 ? msg.bonusPercent : 0,
          );
          sent++;
          await db
            .prepare("UPDATE broadcast_sends SET status = 'sent' WHERE day = ?1 AND tg_id = ?2")
            .bind(day, u.tg_id)
            .run();
        } catch {
          failed++;
          await db
            .prepare("UPDATE broadcast_sends SET status = 'failed' WHERE day = ?1 AND tg_id = ?2")
            .bind(day, u.tg_id)
            .run();
        }
      }),
    );
  }

  const remainingRow = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM users u
        WHERE u.is_banned = 0
          AND (?1 = 0 OR u.first_bot_id = ?1 OR u.last_bot_id = ?1)
          AND NOT EXISTS (SELECT 1 FROM broadcast_sends bs WHERE bs.day = ?2 AND bs.tg_id = u.tg_id)`,
    )
    .bind(opts.mainBotId, day)
    .first<{ n: number }>();
  const remaining = remainingRow?.n ?? 0;
  await db
    .prepare(
      `UPDATE broadcast_log
          SET sent_count = sent_count + ?2, failed_count = failed_count + ?3,
              finished_at = CASE WHEN ?4 = 0 THEN ?5 ELSE finished_at END
        WHERE day = ?1`,
    )
    .bind(day, sent, failed, remaining, now)
    .run();

  return {
    status: resumed ? "resumed" : "sent",
    day,
    claimed,
    sent,
    failed,
    remaining,
  };
}
