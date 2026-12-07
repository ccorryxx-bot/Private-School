import type { Env } from "../env";
import { bytesToHex, hmacSha256, utf8 } from "./encoding";

/**
 * Domain-separated keys derived from BOT_TOKEN, so no extra secret has to be provisioned.
 * Telegram initData is already keyed by BOT_TOKEN, so deriving from it adds no new trust boundary.
 */
async function derive(botToken: string, label: string): Promise<string> {
  const mac = await hmacSha256(utf8(botToken), utf8(`private-school/${label}/v1`));
  return bytesToHex(mac);
}

export async function sessionSecret(env: Env): Promise<string> {
  return env.SESSION_SECRET ? env.SESSION_SECRET : derive(env.BOT_TOKEN, "session");
}

export async function webhookSecrets(env: Env): Promise<{ path: string; header: string }> {
  const [path, header] = await Promise.all([
    derive(env.BOT_TOKEN, "webhook-path"),
    derive(env.BOT_TOKEN, "webhook-header"),
  ]);
  return { path: path.slice(0, 40), header };
}

/** Per-bot webhook secrets, derived from the main token and the bot id (nothing stored). */
export async function botWebhookSecrets(
  env: Env,
  botId: number,
): Promise<{ path: string; header: string }> {
  const [path, header] = await Promise.all([
    derive(env.BOT_TOKEN, `bot-webhook-path/${botId}`),
    derive(env.BOT_TOKEN, `bot-webhook-header/${botId}`),
  ]);
  return { path: path.slice(0, 40), header };
}
