import type { Env } from "./env";
import { corsHeaders, HttpError, json } from "./lib/http";
import { handleAgeConfirm, handleAuth, handleMe, handleRefresh } from "./routes/auth";
import {
  defaultDeps,
  handleBotWebhook,
  handleSetup,
  handleWebhook,
  type Deps,
} from "./routes/telegram";

type Handler = (req: Request, env: Env, now: number, deps: Deps) => Promise<Response>;

const routes: Record<string, Handler> = {
  "POST /api/auth": handleAuth,
  "POST /api/session/refresh": handleRefresh,
  "GET /api/me": handleMe,
  "POST /api/age-confirm": handleAgeConfirm,
  "GET /tg/setup": handleSetup,
};

const WEBHOOK_PREFIX = "/tg/webhook/";
const BOT_WEBHOOK_PREFIX = "/tg/bot/";

function misconfigured(env: Env): boolean {
  if (!env.BOT_TOKEN) return true;
  // SESSION_SECRET is optional (derived from BOT_TOKEN). If given, it must be strong.
  const weak = (v: string | undefined) => Boolean(v) && (v as string).length < 32;
  return weak(env.SESSION_SECRET) || weak(env.TOKEN_ENC_KEY);
}

export async function handle(
  req: Request,
  env: Env,
  now: number,
  deps?: Deps,
): Promise<Response> {
  const cors = corsHeaders(req, env);

  try {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    if (misconfigured(env)) {
      console.error("misconfigured: BOT_TOKEN missing, or SESSION_SECRET / TOKEN_ENC_KEY shorter than 32 chars");
      throw new HttpError(500, "misconfigured");
    }

    const resolved = deps ?? defaultDeps(env);
    const { pathname } = new URL(req.url);

    let res: Response;
    if (req.method === "POST" && pathname.startsWith(WEBHOOK_PREFIX)) {
      res = await handleWebhook(req, env, now, resolved, pathname.slice(WEBHOOK_PREFIX.length));
    } else if (req.method === "POST" && pathname.startsWith(BOT_WEBHOOK_PREFIX)) {
      res = await handleBotWebhook(req, env, now, resolved, pathname.slice(BOT_WEBHOOK_PREFIX.length));
    } else {
      const handler = routes[`${req.method} ${pathname}`];
      if (!handler) throw new HttpError(404, "not_found");
      res = await handler(req, env, now, resolved);
    }

    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.code }, err.status, cors);
    console.error("unhandled", err instanceof Error ? err.name : "unknown");
    return json({ error: "internal" }, 500, cors);
  }
}

export default {
  fetch(req: Request, env: Env): Promise<Response> {
    return handle(req, env, Math.floor(Date.now() / 1000));
  },
} satisfies ExportedHandler<Env>;
