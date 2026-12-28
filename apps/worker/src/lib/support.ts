/**
 * D143 Support chat (Workers AI / Gemma). Answers ONLY from the app FAQ
 * facts below; payment disputes and anything unsure escalate to the bot's
 * /paysupport.
 *
 * D145: every served turn is recorded in support_messages so the admin can
 * review history in the dashboard Support tab (Terms copy discloses this).
 * Recording is best-effort — a storage failure never breaks the reply.
 */

export const SUPPORT_MODEL = "@cf/google/gemma-4-26b-a4b-it";
export const SUPPORT_MAX_MESSAGE = 500;
export const SUPPORT_MAX_HISTORY = 6;
/** Per-user burst guard (isolate-local; neurons are the real budget). */
export const SUPPORT_RATE_LIMIT = 12;
export const SUPPORT_RATE_WINDOW_SEC = 300;

export interface SupportTurn {
  role: "user" | "assistant";
  content: string;
}

const hits = new Map<number, number[]>();

/** Test seam. */
export function resetSupportRateLimit(): void {
  hits.clear();
}

export function supportRateLimited(tgId: number, now: number): boolean {
  const recent = (hits.get(tgId) ?? []).filter((t) => t > now - SUPPORT_RATE_WINDOW_SEC);
  if (recent.length >= SUPPORT_RATE_LIMIT) {
    hits.set(tgId, recent);
    return true;
  }
  recent.push(now);
  hits.set(tgId, recent);
  return false;
}

/** Validates the client payload; null = reject 400. History is capped, never trusted as system. */
export function parseSupportInput(body: Record<string, unknown>): { message: string; history: SupportTurn[] } | null {
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message || message.length > SUPPORT_MAX_MESSAGE) return null;
  const history: SupportTurn[] = [];
  if (body.history !== undefined) {
    if (!Array.isArray(body.history)) return null;
    for (const turn of body.history.slice(-SUPPORT_MAX_HISTORY)) {
      if (!turn || typeof turn !== "object") return null;
      const { role, content } = turn as Record<string, unknown>;
      if ((role !== "user" && role !== "assistant") || typeof content !== "string") return null;
      const text = content.trim();
      if (!text || text.length > SUPPORT_MAX_MESSAGE) return null;
      history.push({ role, content: text });
    }
  }
  return { message, history };
}

const ESCALATE_RE =
  /refund|chargeback|dispute|scam|stolen|banned|payment.*(not|never).*(received|arrived|credited)|top.?up.*(not|never).*(received|arrived|credited)|ပြန်အမ်း|ပိုက်ဆံ.*မရောက်|ငွေ.*မရောက်|အကောင့်.*ပိတ်/i;

/** Deterministic escalation: money/account trouble goes to a human, not the model. */
export function needsEscalation(message: string): boolean {
  return ESCALATE_RE.test(message);
}

export const SUPPORT_ESCALATION_REPLY =
  "This needs an admin to check your account. Please send /paysupport in the bot chat with your transaction ID — the admin will check and reply there. Never share your password or OTP with anyone.";

export const SUPPORT_FALLBACK_REPLY =
  "Support chat is busy right now. Quick answers: top-up by USDT (BEP20 only), BTC, Wave Pay or Stars is confirmed by admin within 10 minutes (it auto-cancels after that — just submit again with the same TxID). Tokens unlock shows instantly once you have balance. The daily lineup broadcast is at 19:00. For payment or account problems, send /paysupport in the bot chat.";

export const SUPPORT_SYSTEM_PROMPT = `You are the in-app support assistant for Private-School, a Telegram mini app selling token-unlocked private video shows. Reply in the user's language (Burmese or English), short and friendly, at most 3 sentences.

Facts you may use (never invent prices, policies or features beyond these):
- Top-up methods: USDT on BEP20 network only (1 USDT = 15 tokens), BTC (live-rate quote locked 15 minutes), Wave Pay, and Telegram Stars. Send, then submit the TxID in the app. Wrong network (e.g. TRC20/ERC20 USDT) means lost funds — warn users.
- Manual top-ups are confirmed by an admin, usually within 10 minutes. If not confirmed in 10 minutes the request auto-cancels and the user can submit again.
- Tokens unlock shows: tap Watch For in a room; with enough balance it unlocks instantly for its viewing window. Not enough tokens opens Top Up first.
- All-Access Pass unlocks paid-show rooms for 24 hours. Ticket Shows and extras are separate.
- Daily lineup: 6 rooms rotate daily; the bot broadcasts tonight's lineup at 19:00 Asia/Yangon.
- Lounge: Tonight board, Daily Poll (vote free, Super Vote boosts your pick), Daily Check-in streak.
- More tab: third-party live room previews; fullscreen and sound are free; Boost (tokens) pins a model to the top of the grid for 1 hour. Boost does not pay the model.
- The app is 18+ only.
- Refunds: unlocks are final except failed delivery; Stars payments are handled via /paysupport in the bot.

Rules: never ask for a password, OTP, full card number or seed phrase. For payment disputes, refunds, banned accounts, or anything you are unsure about, tell the user to send /paysupport in the bot chat. Do not promise outcomes an admin must decide.`;

/** Extracts reply text from either Workers AI response shape. */
export function supportReplyText(result: unknown): string | null {
  if (!result || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  if (typeof r.response === "string" && r.response.trim()) return r.response.trim();
  const choices = r.choices;
  if (Array.isArray(choices) && choices.length > 0) {
    const msg = (choices[0] as Record<string, unknown>)?.message as Record<string, unknown> | undefined;
    if (msg && typeof msg.content === "string" && msg.content.trim()) return msg.content.trim();
  }
  return null;
}

export type SupportReplyKind = "ai" | "fallback" | "escalation" | "auto";

/**
 * D153: quick-chip auto-replies (owner). Chips never reach the AI; the
 * mini app shows these canned answers instantly and POSTs the chip here
 * only so the exchange is recorded for the admin Support tab. Keep in
 * sync with SUPPORT_CHIP_REPLIES in the mini app.
 */
export const SUPPORT_AUTO_REPLIES: Record<string, string> = {
  "My top-up is pending":
    "An admin confirms manual top-ups (USDT BEP20, BTC, Wave) usually within 10 minutes. Please double-check the TxID/txn id you submitted is correct. If it is not confirmed within 10 minutes the request auto-cancels — submit again with the same TxID. Still stuck? Send /paysupport in the bot chat with your TxID.",
  "How do I unlock a show?":
    "Open a room and tap Watch For. If your balance covers the price, tokens are deducted once and the show unlocks instantly. You can rewatch it from My Shows during its viewing window. Want everything? The All-Access Pass unlocks paid-show rooms for 24 hours.",
  "Refund policy":
    "Unlocks are final once a show plays. If a paid show fails to deliver, send /paysupport in the bot chat and we will make it right. Stars payment problems are also handled through /paysupport. A manual top-up that is not confirmed within 10 minutes auto-cancels, so you can submit it again with the same TxID.",
};

/**
 * D145: records one exchange (user message + assistant reply) for the admin
 * Support tab. Content is capped again here so storage stays bounded even if
 * a caller forgets. Throws on DB failure — callers catch (best-effort).
 */
export async function recordSupportExchange(
  db: D1Database,
  input: {
    tgId: number;
    username: string | null;
    displayName: string | null;
    message: string;
    reply: string;
    kind: SupportReplyKind;
    now: number;
  },
): Promise<void> {
  const insert =
    "INSERT INTO support_messages (tg_id, username, display_name, role, kind, content, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)";
  await db.batch([
    db
      .prepare(insert)
      .bind(input.tgId, input.username, input.displayName, "user", "user", input.message.slice(0, SUPPORT_MAX_MESSAGE), input.now),
    db
      .prepare(insert)
      .bind(input.tgId, input.username, input.displayName, "assistant", input.kind, input.reply.slice(0, 1500), input.now),
  ]);
}
