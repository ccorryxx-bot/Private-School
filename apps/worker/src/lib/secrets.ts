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

/** Signing key for stream URL tokens. Derived from BOT_TOKEN like the session
 *  and webhook keys: stream tokens are short-lived, so no extra secret to provision. */
export async function streamSecret(env: Env): Promise<string> {
  return derive(env.BOT_TOKEN, "stream");
}

/**
 * Signing key for dashboard admin session tokens. ADMIN_SESSION_SECRET wins
 * when set; otherwise the key derives from BOT_TOKEN and the SHA-256 digest
 * of the stored dashboard password, so rotating ADMIN_DASHBOARD_PASSWORD
 * invalidates every outstanding session. Null when neither is usable.
 */
export async function adminSessionSecret(env: Env): Promise<string | null> {
  if (env.ADMIN_SESSION_SECRET) return env.ADMIN_SESSION_SECRET;
  const password = env.ADMIN_DASHBOARD_PASSWORD ?? "";
  if (!env.BOT_TOKEN || !password) return null;
  const digest = await crypto.subtle.digest("SHA-256", utf8(password) as BufferSource);
  const passwordDigestHex = bytesToHex(new Uint8Array(digest));
  const mac = await hmacSha256(
    utf8(env.BOT_TOKEN),
    utf8(`private-school/admin-session/v1:${passwordDigestHex}`),
  );
  return bytesToHex(mac);
}

export async function webhookSecrets(env: Env): Promise<{ path: string; header: string }> {
  const [path, header] = await Promise.all([
    derive(env.BOT_TOKEN, "webhook-path"),
    derive(env.BOT_TOKEN, "webhook-header"),
  ]);
  return { path: path.slice(0, 40), header };
}
