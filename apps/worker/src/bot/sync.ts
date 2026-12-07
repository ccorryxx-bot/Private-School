import { ADMIN_COMMANDS, ADMIN_IDS, PUBLIC_COMMANDS } from "../config";
import type { Env } from "../env";
import { webhookSecrets } from "../lib/secrets";
import type { BotDeps } from "./multi";

/**
 * /sync_menu: re-registers everything Telegram stores about the main bot, so a deploy that adds
 * commands shows up in the menus. Extra bots are never touched (their owners manage them).
 */
export async function syncMenus(env: Env, deps: BotDeps, origin: string): Promise<string[]> {
  const out: string[] = [];

  try {
    await deps.api.setMyCommands(PUBLIC_COMMANDS);
    out.push("Commands: ok");
  } catch {
    out.push("Commands: failed");
  }

  const admins: string[] = [];
  for (const id of ADMIN_IDS) {
    try {
      await deps.api.setMyCommands([...PUBLIC_COMMANDS, ...ADMIN_COMMANDS], id);
      admins.push(`${id} ok`);
    } catch {
      admins.push(`${id} failed`);
    }
  }
  out.push(`Admin menus: ${admins.join(", ")}`);

  try {
    const secrets = await webhookSecrets(env);
    const expected = `${origin}/tg/webhook/${secrets.path}`;
    if ((await deps.api.getWebhookUrl()) !== expected) {
      await deps.api.setWebhook(expected, secrets.header);
      out.push("Webhook: set");
    } else {
      out.push("Webhook: ok");
    }
  } catch {
    out.push("Webhook: failed");
  }
  return out;
}
