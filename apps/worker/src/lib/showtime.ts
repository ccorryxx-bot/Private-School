import type { TgApi } from "../bot/tg-api";

/**
 * D119 Showtime schedule + bot reminder.
 * A profile's showtime is daily-recurring, stored as minutes after
 * midnight Asia/Yangon (UTC+6:30, no DST — same fixed offset as the
 * Lounge poll day). Only admin-set times exist; a NULL showtime means
 * no schedule anywhere (no hero, no countdown, no reminder).
 */

export const YANGON_OFFSET_SEC = 6.5 * 3600;
const DAY_SEC = 24 * 3600;

/** Cron period; a reminder is due when its occurrence falls in the next window. */
export const REMINDER_WINDOW_SEC = 600;
/** Late-cron grace: an occurrence up to one period past still gets its message. */
export const REMINDER_GRACE_SEC = 600;
/** Per-run cap so one cron tick never becomes a broadcast storm. */
export const REMINDER_BATCH_MAX = 50;

export function isValidShowtimeMin(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1439;
}

/** Asia/Yangon calendar day (YYYY-MM-DD) for an epoch-second instant. */
export function yangonDay(now: number): string {
  return new Date((now + YANGON_OFFSET_SEC) * 1000).toISOString().slice(0, 10);
}

/** Epoch second of Yangon midnight at the start of the day containing `now`. */
export function yangonDayStart(now: number): number {
  return Math.floor((now + YANGON_OFFSET_SEC) / DAY_SEC) * DAY_SEC - YANGON_OFFSET_SEC;
}

export interface ShowOccurrence {
  /** Epoch second the show starts. */
  startsAt: number;
  /** Yangon day (YYYY-MM-DD) of that occurrence — the reminder row key. */
  day: string;
}

/**
 * Next occurrence of a daily showtime strictly after `now`: today's if it
 * has not started yet, otherwise tomorrow's.
 */
export function nextShowOccurrence(showtimeMin: number, now: number): ShowOccurrence {
  const todayStart = yangonDayStart(now) + showtimeMin * 60;
  const startsAt = todayStart > now ? todayStart : todayStart + DAY_SEC;
  return { startsAt, day: yangonDay(startsAt) };
}

/** Occurrence epoch for a stored reminder day + the profile's current showtime. */
export function occurrenceForDay(day: string, showtimeMin: number): number {
  const [y, m, d] = day.split("-").map(Number);
  // Yangon midnight of that calendar day, as an epoch second.
  return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1) / 1000 - YANGON_OFFSET_SEC + showtimeMin * 60;
}

/** "9:00 PM" / "12:30 AM" label for a showtime minute. */
export function formatShowtime(showtimeMin: number): string {
  const h24 = Math.floor(showtimeMin / 60);
  const minute = showtimeMin % 60;
  const suffix = h24 < 12 ? "AM" : "PM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(minute).padStart(2, "0")} ${suffix}`;
}

/** Pure due check: occurrence in (now - grace, now + window]. */
export function reminderDue(startsAt: number, now: number): boolean {
  return startsAt > now - REMINDER_GRACE_SEC && startsAt <= now + REMINDER_WINDOW_SEC;
}

interface ReminderRow {
  day: string;
  tg_id: number;
  profile_id: string;
  profile_name: string;
  showtime_min: number;
}

export interface ReminderDispatchResult {
  claimed: number;
  sent: number;
  failed: number;
}

/**
 * Cron dispatch: claim-first, then send. The claim UPDATE stamps sent_at
 * only while it is still NULL, so overlapping/retried cron runs can never
 * send twice; a send failure leaves the row claimed (logged, no retry —
 * a late duplicate is worse than a missed reminder). Never throws.
 */
export async function dispatchShowReminders(
  db: D1Database,
  api: Pick<TgApi, "sendMessage">,
  now: number,
  miniAppUrl?: string,
): Promise<ReminderDispatchResult> {
  const result: ReminderDispatchResult = { claimed: 0, sent: 0, failed: 0 };
  try {
    // Housekeeping: yesterday-and-older rows can never become due again.
    await db
      .prepare("DELETE FROM show_reminders WHERE day < ?1")
      .bind(yangonDay(now - DAY_SEC))
      .run();

    // Only today/tomorrow Yangon can hold a due occurrence (window is
    // minutes wide); the exact due check happens in JS per row.
    const { results } = await db
      .prepare(
        `SELECT r.day, r.tg_id, r.profile_id, p.name AS profile_name, p.showtime_min
           FROM show_reminders r
           JOIN profiles p ON p.id = r.profile_id
          WHERE r.sent_at IS NULL AND p.showtime_min IS NOT NULL
            AND r.day IN (?1, ?2)
          ORDER BY r.day, r.created_at
          LIMIT ?3`,
      )
      .bind(yangonDay(now), yangonDay(now + DAY_SEC), REMINDER_BATCH_MAX * 4)
      .all<ReminderRow>();

    const due = (results ?? [])
      .map((r) => ({ row: r, startsAt: occurrenceForDay(r.day, r.showtime_min) }))
      .filter((d) => reminderDue(d.startsAt, now))
      .slice(0, REMINDER_BATCH_MAX);

    for (const { row } of due) {
      const claim = await db
        .prepare(
          `UPDATE show_reminders SET sent_at = ?1
            WHERE day = ?2 AND tg_id = ?3 AND profile_id = ?4 AND sent_at IS NULL`,
        )
        .bind(now, row.day, row.tg_id, row.profile_id)
        .run();
      if ((claim.meta?.changes ?? 0) !== 1) continue; // another run claimed it
      result.claimed++;
      try {
        await api.sendMessage(
          row.tg_id,
          `🔥 ${row.profile_name} is ON SHOW soon — starts at ${formatShowtime(row.showtime_min)}`,
          miniAppUrl
            ? { buttons: [[{ text: "Enter Show", web_app: { url: miniAppUrl } }]] }
            : undefined,
        );
        result.sent++;
      } catch (err) {
        result.failed++;
        console.error(
          "show_reminder_send_error",
          JSON.stringify({
            profileId: row.profile_id,
            message: err instanceof Error ? err.message.slice(0, 200) : "unknown",
          }),
        );
      }
    }
  } catch (err) {
    console.error(
      "show_reminder_dispatch_error",
      err instanceof Error ? err.message.slice(0, 200) : "unknown",
    );
  }
  return result;
}
