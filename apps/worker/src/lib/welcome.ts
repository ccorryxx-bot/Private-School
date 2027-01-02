/**
 * D155 /start Rich Welcome (owner pick A Full Welcome).
 *
 * Reuses the D131/D134 broadcast infrastructure: sendRichMessage HTML with
 * the fixed Secret Eye image (never a real profile image), tg-button
 * web_app rows, protect_content via tg-api. Fallback rules mirror the
 * broadcast: only a definitive Telegram rejection (TgApiError) may fall
 * back to plain text; an unknown/network error rethrows so a possibly
 * delivered welcome is never duplicated.
 *
 * Tonight's lineup names are dynamic (headliner first); an empty or
 * unavailable lineup omits the section instead of failing /start. The
 * first-top-up bonus line shows only while the user is still eligible.
 * The mini app has no hash/param deep-link routing, so every button
 * opens the same MINI_APP_URL.
 */

import { TgApiError, type InlineButton, type TgApi } from "../bot/tg-api";
import { buildBroadcastMessage, escAttr, escText } from "./broadcast";
import { getFirstBonusInfo } from "./first-bonus";

export interface WelcomeData {
  /** Headliner first, then the rest of tonight's lineup. Empty = omit. */
  lineupNames: string[];
  /** 0 = no bonus line (ineligible or bonus disabled). */
  bonusPercent: number;
  eyeImageUrl: string | null;
  miniAppUrl: string | null;
}

function bonusLabel(percent: number): string {
  return percent === 100 ? "x2" : `+${percent}%`;
}

export function welcomeButtons(data: WelcomeData): InlineButton[][] | undefined {
  if (!data.miniAppUrl) return undefined;
  const url = data.miniAppUrl;
  const topUp =
    data.bonusPercent > 0 ? `🎁 Top Up ${bonusLabel(data.bonusPercent)}` : "🪙 Top Up";
  return [
    [{ text: "🔥 Enter Show", web_app: { url } }],
    [{ text: topUp, web_app: { url } }],
    [{ text: "💬 Support", web_app: { url } }],
  ];
}

export function welcomeRichHtml(data: WelcomeData): string {
  const parts: string[] = [];
  if (data.eyeImageUrl) {
    parts.push(`<img src="${escAttr(data.eyeImageUrl)}"/>`);
  }
  parts.push("<h2>🔥 AV-LIVE — Private School</h2>");
  parts.push("<p><i>Private rooms. One night only.</i></p>");
  if (data.lineupNames.length) {
    const [headliner, ...rest] = data.lineupNames;
    const namesLine = [`👑 ${escText(headliner!)}`, ...rest.map(escText)].join(" · ");
    parts.push("<p><b>👑 TONIGHT'S LINEUP</b></p>");
    parts.push(`<p><b>${namesLine}</b></p>`);
  }
  if (data.bonusPercent > 0) {
    parts.push(
      `<p><b>🎁 First top-up ${bonusLabel(data.bonusPercent)} — double tokens, one time only!</b></p>`,
    );
  }
  parts.push("<p>① Enter&nbsp;&nbsp;② Top up&nbsp;&nbsp;③ Watch For</p>");
  parts.push("<p><i>18+ · Recording is prohibited.</i></p>");
  for (const row of welcomeButtons(data) ?? []) {
    for (const button of row) {
      const style = button.text.startsWith("🔥") ? ' style="primary"' : "";
      parts.push(
        `<tg-button-row align="center"><tg-button type="web_app"${style} url="${escAttr(button.web_app!.url)}">${escText(button.text)}</tg-button></tg-button-row>`,
      );
    }
  }
  return parts.join("");
}

export function welcomeFallbackText(data: WelcomeData): string {
  const lines = ["🔥 AV-LIVE — Private School", "Private rooms. One night only."];
  if (data.lineupNames.length) {
    const [headliner, ...rest] = data.lineupNames;
    lines.push("", "👑 TONIGHT'S LINEUP", [`👑 ${headliner}`, ...rest].join(" · "));
  }
  if (data.bonusPercent > 0) {
    lines.push("", `🎁 First top-up ${bonusLabel(data.bonusPercent)} — double tokens, one time only!`);
  }
  lines.push("", "① Enter  ② Top up  ③ Watch For", "18+ · Recording is prohibited.");
  return lines.join("\n");
}

/** Assemble the welcome parts; lineup/bonus failures degrade, never throw. */
export async function buildWelcomeData(
  db: D1Database,
  tgId: number,
  now: number,
  miniAppUrl?: string,
): Promise<WelcomeData> {
  let lineupNames: string[] = [];
  try {
    const msg = await buildBroadcastMessage(db, now, miniAppUrl);
    if (msg && msg.names.length) lineupNames = [msg.headlinerName, ...msg.otherNames];
  } catch {
    lineupNames = [];
  }
  let bonusPercent = 0;
  try {
    const info = await getFirstBonusInfo(db, tgId);
    // A brand-new /start user has no users row yet — still bonus-eligible.
    const known = await db
      .prepare("SELECT 1 AS one FROM users WHERE tg_id = ?1")
      .bind(tgId)
      .first<{ one: number }>();
    if (info.percent > 0 && (info.eligible || !known)) bonusPercent = info.percent;
  } catch {
    bonusPercent = 0;
  }
  return {
    lineupNames,
    bonusPercent,
    eyeImageUrl: miniAppUrl ? `${miniAppUrl.replace(/\/+$/, "")}/broadcast-eye.jpg` : null,
    miniAppUrl: miniAppUrl ?? null,
  };
}

export async function sendWelcome(
  api: Pick<TgApi, "sendMessage" | "sendRichMessage">,
  db: D1Database,
  chatId: number,
  tgId: number,
  now: number,
  miniAppUrl?: string,
): Promise<void> {
  const data = await buildWelcomeData(db, tgId, now, miniAppUrl);
  if (miniAppUrl) {
    try {
      await api.sendRichMessage(chatId, welcomeRichHtml(data));
      return;
    } catch (err) {
      if (!(err instanceof TgApiError)) throw err;
      // Definitive rejection: nothing was sent, plain fallback is safe.
    }
  }
  await api.sendMessage(chatId, welcomeFallbackText(data), { buttons: welcomeButtons(data) });
}
