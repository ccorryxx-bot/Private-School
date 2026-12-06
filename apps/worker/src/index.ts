import type { Env } from "./env";
import { corsHeaders, HttpError, json } from "./lib/http";
import { handleAgeConfirm, handleAuth, handleMe, handleRefresh } from "./routes/auth";

type Handler = (req: Request, env: Env, now: number) => Promise<Response>;

const routes: Record<string, Handler> = {
  "POST /api/auth": handleAuth,
  "POST /api/session/refresh": handleRefresh,
  "GET /api/me": handleMe,
  "POST /api/age-confirm": handleAgeConfirm,
};

function misconfigured(env: Env): boolean {
  return !env.BOT_TOKEN || !env.SESSION_SECRET || env.SESSION_SECRET.length < 32;
}

export async function handle(req: Request, env: Env, now: number): Promise<Response> {
  const cors = corsHeaders(req, env);

  try {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    if (misconfigured(env)) {
      console.error("misconfigured: BOT_TOKEN or SESSION_SECRET (min 32 chars) missing");
      throw new HttpError(500, "misconfigured");
    }

    const { pathname } = new URL(req.url);
    const handler = routes[`${req.method} ${pathname}`];
    if (!handler) throw new HttpError(404, "not_found");

    const res = await handler(req, env, now);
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
