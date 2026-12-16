import { ADMIN_COMMANDS, ADMIN_IDS, PUBLIC_COMMANDS } from "../config";
import { createTgApi, TgApiError } from "../bot/tg-api";
import { handleUpdate, type TgUpdate } from "../bot/handlers";
import type { BotDeps } from "../bot/multi";
import type { Env } from "../env";
import { timingSafeEqual, utf8 } from "../lib/encoding";
import { HttpError, json, readJson } from "../lib/http";
import { webhookSecrets } from "../lib/secrets";

export type Deps = BotDeps;

export function defaultDeps(env: Env): Deps {
  return { api: createTgApi(env.BOT_TOKEN) };
}

const MAX_UPDATE_BYTES = 64 * 1024;

/** POST /tg/webhook/:secret. Wrong path secret or header secret looks like a missing route. */
export async function handleWebhook(
  req: Request,
  env: Env,
  now: number,
  deps: Deps,
  pathSecret: string,
): Promise<Response> {
  const secrets = await webhookSecrets(env);
  const pathOk = timingSafeEqual(utf8(pathSecret), utf8(secrets.path));
  const headerOk = timingSafeEqual(
    utf8(req.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? ""),
    utf8(secrets.header),
  );
  if (!pathOk || !headerOk) throw new HttpError(404, "not_found");

  const update = (await readJson(req, MAX_UPDATE_BYTES)) as unknown as TgUpdate;
  try {
    await handleUpdate(update, env, deps, now, new URL(req.url).origin);
  } catch (err) {
    // Always answer 200 so Telegram does not retry in a loop. Log only safe fields.
    console.error("bot_error", err instanceof TgApiError ? err.message : err instanceof Error ? err.name : "unknown");
    // A paid update must never be lost: non-200 makes Telegram redeliver it.
    if (update.message?.successful_payment) return json({ error: "retry" }, 500);
  }
  return json({ ok: true });
}

/**
 * GET /tg/setup registers the webhook and the command menus.
 * Enabled only while SETUP_ENABLED = "true". The response never contains the webhook secret.
 */
export async function handleSetup(
  req: Request,
  env: Env,
  _now: number,
  deps: Deps,
): Promise<Response> {
  if (env.SETUP_ENABLED !== "true") throw new HttpError(404, "not_found");

  const secrets = await webhookSecrets(env);
  const url = `${new URL(req.url).origin}/tg/webhook/${secrets.path}`;

  let webhook: "set" | "unchanged" = "unchanged";
  if ((await deps.api.getWebhookUrl()) !== url) {
    await deps.api.setWebhook(url, secrets.header);
    webhook = "set";
  }

  await deps.api.setMyCommands(PUBLIC_COMMANDS);
  const admins: Record<string, "ok" | "failed"> = {};
  for (const id of ADMIN_IDS) {
    try {
      await deps.api.setMyCommands([...PUBLIC_COMMANDS, ...ADMIN_COMMANDS], id);
      admins[String(id)] = "ok";
    } catch {
      admins[String(id)] = "failed";
    }
  }
  return json({ webhook, commands: "ok", admins });
}
