import type { Env } from "../env";
import { requireUser } from "../lib/guard";
import { HttpError, json, readJson } from "../lib/http";
import {
  SUPPORT_ESCALATION_REPLY,
  SUPPORT_FALLBACK_REPLY,
  SUPPORT_MODEL,
  SUPPORT_SYSTEM_PROMPT,
  needsEscalation,
  parseSupportInput,
  supportRateLimited,
  supportReplyText,
} from "../lib/support";

/**
 * D143 POST /api/support/chat — Workers AI (Gemma) support, FAQ-grounded.
 * Degrades to a canned FAQ reply when the AI binding is missing, the model
 * errors, or the daily free neurons are exhausted — never a 500 to the user.
 * Chat content is not stored.
 */
export async function handleSupportChat(req: Request, env: Env, now: number): Promise<Response> {
  const { user } = await requireUser(req, env, now);
  const input = parseSupportInput(await readJson(req, 16 * 1024));
  if (!input) throw new HttpError(400, "bad_support_message");
  if (supportRateLimited(user.tg_id, now)) {
    return json({ error: "support_rate_limited", reply: SUPPORT_FALLBACK_REPLY }, 429);
  }
  if (needsEscalation(input.message)) {
    return json({ reply: SUPPORT_ESCALATION_REPLY, escalate: true });
  }
  if (!env.AI) return json({ reply: SUPPORT_FALLBACK_REPLY, fallback: true });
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
    if (!reply) return json({ reply: SUPPORT_FALLBACK_REPLY, fallback: true });
    return json({ reply: reply.slice(0, 1500) });
  } catch {
    return json({ reply: SUPPORT_FALLBACK_REPLY, fallback: true });
  }
}
