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
 *
 * D131: sent as a Telegram Rich Message (sendRichMessage HTML, owner pick A
 * Collage Lineup): heading, profile-photo collage, headliner pullquote,
 * footer, primary web_app button inside the message. Media URLs are built on
 * the API origin (API_PUBLIC_URL) — /profile-pic lives on this worker and
 * 404s on the mini-app host, which is why the old sendPhoto always fell back
 * to text-only. D133 (owner correction): broadcast images are PROFILE
 * images only — never video thumbnails/posters/hover frames; a room with no
 * profile pic is absent from the collage (its name still lists). Fallback
 * chain on a definitive Telegram rejection
 * (TgApiError): rich -> photo+caption -> text. Unknown/network errors
 * rethrow so a possibly-sent message is never duplicated.
 *
 * D132: yesterday's broadcast auto-deletes 10 minutes before the next one
 * (owner rule): sends record their Telegram message_id, and from 18:50
 * Yangon the cron deletes every prior-day sent message still on record.
 * The admin test broadcast is never recorded, so it is never deleted.
 */

import { TgApiError, type TgApi } from "../bot/tg-api";
import { getFirstBonusPercent } from "./first-bonus";
import { roomScore } from "./lineup";
import { loungeDay, loungeYesterday } from "./lounge";
import { loadOnShowView } from "./onshow";
import { profilePicUrl } from "./profile-pic";

export const BROADCAST_CAP_PER_RUN = 100;
const CONCURRENCY = 5;
/** D132: prior-day messages deleted per cron tick; the sweep resumes next tick. */
export const BROADCAST_DELETE_CAP_PER_RUN = 300;
const DELETE_CONCURRENCY = 10;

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

/**
 * D132 delete window: from 18:50 Yangon (10 min before the 19:00 broadcast).
 * No upper bound — the day<today guard in deletePreviousBroadcasts means
 * running later in the evening only sweeps leftovers and can never touch
 * today's sends.
 */
export function inBroadcastDeleteWindow(now: number): boolean {
  return yangonMinutes(now) >= 18 * 60 + 50;
}

function dayOfYear(day: string): number {
  return Math.floor(
    (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${day.slice(0, 4)}-01-01T00:00:00Z`)) / 86400000,
  );
}

export function broadcastCaption(input: {
  day: string;
  names: string[];
  headliner: string;
  newNames: string[];
  count: number;
  bonusPercent: number; // 0 = no bonus line
}): string {
  const names = input.names.join(" · ");
  const templates = [
    `🔥 Tonight's Lineup is LIVE — ${names}\nDoors close at midnight.`,
    `👑 ${input.headliner} is back by demand${input.newNames.length ? ` — plus ${input.newNames.join(", ")} joins tonight ✨` : " ✨"}\n${names}`,
    `⏰ ${input.count} rooms. One night. ${input.headliner} opens the show…\n${names}`,
  ];
  let text = templates[dayOfYear(input.day) % templates.length]!;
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

export interface BroadcastRoom {
  id: string;
  name: string;
  isNew: boolean;
  /** API-origin PROFILE image URL only (D133), null when the profile has no pic. */
  photoUrl: string | null;
}

export interface BroadcastMessage {
  day: string;
  names: string[];
  headlinerName: string;
  headlinerId: string;
  newNames: string[];
  count: number;
  bonusPercent: number;
  /** Headliner profile image on the API origin, for the photo+caption fallback. */
  photoUrl: string | null;
  buttons: { text: string; web_app: { url: string } }[][] | undefined;
  /** D131 rich message parts. */
  rooms: BroadcastRoom[];
  headlinerHook: string | null;
  miniAppUrl: string | null;
}

/** Build today's broadcast message parts (shared by dispatch + admin test). */
export async function buildBroadcastMessage(
  db: D1Database,
  now: number,
  miniAppUrl?: string,
  apiBaseUrl?: string,
): Promise<BroadcastMessage | null> {
  const view = await loadOnShowView(db, 0, now);
  if (!view.enabled || view.ids.length === 0) return null;
  const placeholders = view.ids.map((_, i) => `?${i + 1}`).join(",");
  const [profilesRes, statsRes, videosRes] = await db.batch([
    db.prepare(`SELECT id, name, pic_key FROM profiles WHERE id IN (${placeholders})`).bind(...view.ids),
    db.prepare("SELECT profile_id, taps, views, pays FROM room_stats WHERE day = ?1")
      .bind(loungeYesterday(now)),
    // Newest room video TITLE per lineup profile — text hook for the
    // headliner pullquote only (D133: no video image ever enters the
    // broadcast). Separate statement merged in JS, never a compound
    // SELECT (D117).
    db.prepare(
      `SELECT profile_id, title FROM videos
        WHERE profile_id IN (${placeholders}) AND kind = 'room' AND is_published = 1
          AND ticket_tokens IS NULL
        ORDER BY created_at DESC, id DESC`,
    ).bind(...view.ids),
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
  const newestTitle = new Map<string, string>();
  for (const v of (videosRes?.results ?? []) as { profile_id: string; title: string }[]) {
    if (!newestTitle.has(v.profile_id)) newestTitle.set(v.profile_id, v.title);
  }
  // Media routes live on the API worker. Without an API origin there is no
  // media at all — never build media URLs on the mini-app host (it 404s).
  const mediaUrl = (path: string | null): string | null => {
    if (!path || !apiBaseUrl) return null;
    try {
      return new URL(path, apiBaseUrl.endsWith("/") ? apiBaseUrl : `${apiBaseUrl}/`).toString();
    } catch {
      return null;
    }
  };
  const newIdSet = new Set(view.newIds);
  const rooms: BroadcastRoom[] = view.ids.map((id) => {
    const profile = profiles.get(id);
    // D133: profile image only — no poster/thumbnail/hover fallback.
    const photoUrl = mediaUrl(profile ? profilePicUrl(profile.id, profile.pic_key) : null);
    return { id, name: profile?.name ?? id, isNew: newIdSet.has(id), photoUrl };
  });
  const names = rooms.map((r) => r.name);
  const headlinerId = [...view.ids].sort(
    (a, b) => roomScore(stats.get(b)) - roomScore(stats.get(a)),
  )[0]!;
  const headliner = profiles.get(headlinerId);
  return {
    day: loungeDay(now),
    names,
    headlinerName: headliner?.name ?? names[0]!,
    headlinerId,
    newNames: view.newIds.map((id) => profiles.get(id)?.name ?? id),
    count: view.ids.length,
    bonusPercent: await getFirstBonusPercent(db),
    photoUrl: rooms.find((r) => r.id === headlinerId)?.photoUrl ?? null,
    buttons: miniAppUrl ? [[{ text: "🔥 Enter Show", web_app: { url: miniAppUrl } }]] : undefined,
    rooms,
    headlinerHook: newestTitle.get(headlinerId) ?? null,
    miniAppUrl: miniAppUrl ?? null,
  };
}

const ZERO_WIDTH = /[\u200b\u200c\u200d\ufeff]/g;

/** Escape admin-entered text for Rich Message HTML (names/titles are untrusted markup). */
function escText(value: string): string {
  return value
    .replace(ZERO_WIDTH, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escAttr(value: string): string {
  return escText(value).replace(/"/g, "&quot;");
}

/**
 * D131 Rich Message HTML, owner pick A Collage Lineup. Collage images carry
 * no per-photo name labels in Telegram, so the figcaption carries the names
 * (headliner crowned first, then the rest in lineup order).
 */
export function broadcastRichHtml(msg: BroadcastMessage, bonusPercent: number): string {
  const photos = msg.rooms.filter((r) => r.photoUrl !== null);
  const parts: string[] = [
    "<h2>🔥 TONIGHT'S LINEUP</h2>",
    `<p><i>${msg.count} room${msg.count === 1 ? "" : "s"} · One night only · Doors close at midnight</i></p>`,
  ];
  if (photos.length >= 2) {
    const imgs = photos.map((r) => `<img src="${escAttr(r.photoUrl!)}"/>`).join("");
    const others = msg.rooms.filter((r) => r.id !== msg.headlinerId).map((r) => escText(r.name));
    const caption = [`👑 ${escText(msg.headlinerName)}`, ...others].join(" · ");
    parts.push(`<tg-collage>${imgs}<figcaption>${caption}</figcaption></tg-collage>`);
  } else if (photos.length === 1) {
    parts.push(`<img src="${escAttr(photos[0]!.photoUrl!)}"/>`);
  }
  const headlines = [
    `👑 ${escText(msg.headlinerName)} is back by demand`,
    "🔥 Tonight's Lineup is LIVE",
    `⏰ ${msg.count} rooms. One night. ${escText(msg.headlinerName)} opens the show…`,
  ];
  let headline = headlines[dayOfYear(msg.day) % headlines.length]!;
  if (msg.newNames.length) {
    headline += ` — ✨ ${msg.newNames.map(escText).join(", ")} joins tonight`;
  }
  const hook = msg.headlinerHook?.replace(ZERO_WIDTH, "").trim();
  const hookLine = hook
    ? `<br/><i>“${escText(hook.length > 90 ? `${hook.slice(0, 89)}…` : hook)}”</i>`
    : "";
  parts.push(`<aside><b>${headline}</b>${hookLine}</aside>`);
  parts.push("<hr/>");
  parts.push("<footer>⏰ Lineup rotates tomorrow — tonight's rooms won't wait.</footer>");
  if (bonusPercent > 0) {
    parts.push(`<p><b>🎁 First top-up: +${bonusPercent}% bonus tokens — one time only.</b></p>`);
  }
  if (msg.miniAppUrl) {
    parts.push(
      `<tg-button-row align="center"><tg-button type="web_app" style="primary" url="${escAttr(msg.miniAppUrl)}">🔥 Enter Show</tg-button></tg-button-row>`,
    );
  }
  return parts.join("");
}

async function sendBroadcastTo(
  api: Pick<TgApi, "sendMessage" | "sendPhoto" | "sendRichMessage">,
  tgId: number,
  msg: BroadcastMessage,
  bonusPercent: number,
): Promise<number | null> {
  try {
    return await api.sendRichMessage(tgId, broadcastRichHtml(msg, bonusPercent));
  } catch (err) {
    // Only a definitive Telegram rejection (nothing was sent) may fall back.
    // A network/unknown error might mean the rich message landed — rethrow
    // so the claim-first row is marked failed instead of double-sending.
    if (!(err instanceof TgApiError)) throw err;
  }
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
      return await api.sendPhoto(tgId, msg.photoUrl, caption, { buttons: msg.buttons });
    } catch {
      // Photo fetch can fail (pic route/domain); text still lands.
    }
  }
  return api.sendMessage(tgId, caption, { buttons: msg.buttons });
}

/**
 * D127 admin test: same message (payer variant), admins only, and the
 * daily claim/sends tables are never touched.
 */
export async function sendTestBroadcast(
  db: D1Database,
  api: Pick<TgApi, "sendMessage" | "sendPhoto" | "sendRichMessage">,
  now: number,
  opts: { miniAppUrl?: string; apiBaseUrl?: string; adminIds: readonly number[] },
): Promise<{ sent: number; failed: number }> {
  const msg = await buildBroadcastMessage(db, now, opts.miniAppUrl, opts.apiBaseUrl);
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

export interface BroadcastDeleteResult {
  deleted: number;
  /** Permanent failures marked done + transient failures left for retry. */
  failed: number;
  /** Prior-day rows still awaiting deletion after this run. */
  remaining: number;
}

// Telegram rejections that will never succeed on retry: the message or chat
// is gone, or the bot can no longer act there. Marked done with the error.
const PERMANENT_DELETE_ERRORS = [
  "message to delete not found",
  "chat not found",
  "bot was blocked",
  "message can't be deleted",
  "message cannot be deleted",
];

/**
 * D132: delete every prior-day broadcast message still on record (today's
 * sends are never touched). Bounded per run; cron ticks continue the sweep.
 * Permanent Telegram errors mark the row done; transient errors leave
 * deleted_at NULL for the next tick; a 429 stops the batch immediately so
 * we never hammer a rate limit.
 */
export async function deletePreviousBroadcasts(
  db: D1Database,
  api: Pick<TgApi, "deleteMessage">,
  today: string,
  now: number,
  cap: number = BROADCAST_DELETE_CAP_PER_RUN,
): Promise<BroadcastDeleteResult> {
  const rows = (
    await db
      .prepare(
        `SELECT day, tg_id, message_id FROM broadcast_sends
          WHERE day < ?1 AND status = 'sent' AND message_id IS NOT NULL AND deleted_at IS NULL
          ORDER BY day, tg_id
          LIMIT ?2`,
      )
      .bind(today, cap)
      .all<{ day: string; tg_id: number; message_id: number }>()
  ).results;

  let deleted = 0;
  let failed = 0;
  let rateLimited = false;
  for (let i = 0; i < rows.length && !rateLimited; i += DELETE_CONCURRENCY) {
    await Promise.all(
      rows.slice(i, i + DELETE_CONCURRENCY).map(async (row) => {
        try {
          await api.deleteMessage(row.tg_id, row.message_id);
          deleted++;
          await db
            .prepare(
              "UPDATE broadcast_sends SET deleted_at = ?3, delete_error = NULL WHERE day = ?1 AND tg_id = ?2",
            )
            .bind(row.day, row.tg_id, now)
            .run();
        } catch (err) {
          failed++;
          const description =
            err instanceof TgApiError ? err.description : err instanceof Error ? err.message : "unknown";
          if (err instanceof TgApiError && (err.code === 429 || /too many requests/i.test(description))) {
            rateLimited = true;
          }
          const permanent =
            err instanceof TgApiError &&
            PERMANENT_DELETE_ERRORS.some((p) => description.toLowerCase().includes(p));
          await db
            .prepare(
              permanent
                ? "UPDATE broadcast_sends SET deleted_at = ?3, delete_error = ?4 WHERE day = ?1 AND tg_id = ?2"
                : "UPDATE broadcast_sends SET delete_error = ?4 WHERE day = ?1 AND tg_id = ?2",
            )
            .bind(row.day, row.tg_id, now, description.slice(0, 200))
            .run();
        }
      }),
    );
  }

  const remainingRow = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM broadcast_sends
        WHERE day < ?1 AND status = 'sent' AND message_id IS NOT NULL AND deleted_at IS NULL`,
    )
    .bind(today)
    .first<{ n: number }>();
  return { deleted, failed, remaining: remainingRow?.n ?? 0 };
}

export async function dispatchBroadcast(
  db: D1Database,
  api: Pick<TgApi, "sendMessage" | "sendPhoto" | "sendRichMessage" | "deleteMessage">,
  now: number,
  opts: { miniAppUrl?: string; apiBaseUrl?: string; mainBotId: number; force?: boolean; cap?: number },
): Promise<BroadcastResult> {
  const day = loungeDay(now);
  const view = await loadOnShowView(db, 0, now);
  if (!view.enabled) {
    return { status: "skipped_disabled", day, claimed: 0, sent: 0, failed: 0, remaining: 0 };
  }
  if (view.ids.length === 0) {
    return { status: "skipped_empty", day, claimed: 0, sent: 0, failed: 0, remaining: 0 };
  }

  // D132 safety net: this dispatch IS the next broadcast (cron 19:00 or a
  // manual Broadcast Now), so yesterday's message goes right before it.
  // Same-day resume ticks no-op via the day<today guard. A deletion failure
  // must never block the broadcast itself.
  try {
    const del = await deletePreviousBroadcasts(db, api, day, now);
    if (del.deleted > 0 || del.failed > 0) {
      console.log("broadcast_delete", JSON.stringify(del));
    }
  } catch (err) {
    console.error(
      "broadcast_delete_error",
      err instanceof Error ? err.message.slice(0, 200) : "unknown",
    );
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

  const msg = (await buildBroadcastMessage(db, now, opts.miniAppUrl, opts.apiBaseUrl))!;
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
          const messageId = await sendBroadcastTo(
            api,
            u.tg_id,
            msg,
            u.topped === 0 && u.bonus_eligible === 1 ? msg.bonusPercent : 0,
          );
          sent++;
          await db
            .prepare(
              "UPDATE broadcast_sends SET status = 'sent', message_id = ?3 WHERE day = ?1 AND tg_id = ?2",
            )
            .bind(day, u.tg_id, messageId)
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
