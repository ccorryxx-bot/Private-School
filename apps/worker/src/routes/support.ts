import type { Env } from "../env";
import { requireUser, type UserRow } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import {
  SUPPORT_AUTO_REPLIES,
  SUPPORT_ESCALATION_REPLY,
  SUPPORT_FALLBACK_REPLY,
  SUPPORT_MODEL,
  SUPPORT_SYSTEM_PROMPT,
  needsEscalation,
  parseSupportInput,
  recordSupportExchange,
  supportRateLimited,
  supportReplyText,
  type SupportReplyKind,
} from "../lib/support";

/**
 * D143 POST /api/support/chat — Workers AI (Gemma) support, FAQ-grounded.
 * Degrades to a canned FAQ reply when the AI binding is missing, the model
 * errors, or the daily free neurons are exhausted — never a 500 to the user.
 *
 * D145: every served exchange (ai / fallback / escalation) is recorded in
 * support_messages for the admin Support tab. Recording is best-effort and
 * never blocks or breaks the reply. Rate-limited bursts are not recorded
 * (storage-spam guard; the served replies before them already are).
 */
export async function handleSupportChat(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const input = parseSupportInput(await readJson(req, 16 * 1024));
  if (!input) throw new HttpError(400, "bad_support_message");
  if (supportRateLimited(user.tg_id, now)) {
    return json({ error: "support_rate_limited", reply: SUPPORT_FALLBACK_REPLY }, 429);
  }

  const serve = async (
    reply: string,
    kind: SupportReplyKind,
    extra: Record<string, unknown> = {},
  ): Promise<Response> => {
    await record(env, user, input.message, reply, kind, now);
    return json({ reply, ...extra });
  };

  if (needsEscalation(input.message)) {
    return serve(SUPPORT_ESCALATION_REPLY, "escalation", { escalate: true });
  }
  if (!env.AI) return serve(SUPPORT_FALLBACK_REPLY, "fallback", { fallback: true });
  try {
    const result: unknown = await env.AI.run(SUPPORT_MODEL, {
      messages: [
        { role: "system", content: SUPPORT_SYSTEM_PROMPT },
        ...input.history,
        { role: "user", content: input.message },
      ],
      max_tokens: 300,
    });
    const reply = supportReplyText(result);
    if (!reply) return serve(SUPPORT_FALLBACK_REPLY, "fallback", { fallback: true });
    return serve(reply.slice(0, 1500), "ai");
  } catch {
    return serve(SUPPORT_FALLBACK_REPLY, "fallback", { fallback: true });
  }
}

/**
 * D153 POST /api/support/chip — records a quick-chip auto-reply exchange.
 * The reply itself is canned client-side; this never calls the AI. Only
 * the three known chips are accepted, so clients cannot forge history.
 */
export async function handleSupportChip(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const body = await readJson(req, 4 * 1024);
  const chip = typeof body.chip === "string" ? body.chip : "";
  const reply = SUPPORT_AUTO_REPLIES[chip];
  if (!reply) throw new HttpError(400, "bad_support_chip");
  if (supportRateLimited(user.tg_id, now)) {
    return json({ error: "support_rate_limited" }, 429);
  }
  await record(env, user, chip, reply, "auto", now);
  return json({ ok: true, kind: "auto" });
}

async function record(
  env: Env,
  user: UserRow,
  message: string,
  reply: string,
  kind: SupportReplyKind,
  now: number,
): Promise<void> {
  try {
    await recordSupportExchange(env.DB, {
      tgId: user.tg_id,
      username: user.username,
      displayName: user.first_name ?? null,
      message,
      reply,
      kind,
      now,
    });
  } catch (err) {
    console.warn("support_record_failed", err instanceof Error ? err.message : String(err));
  }
}
