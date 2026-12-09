import { base64UrlDecode, hexToBytes, hmacSha256, timingSafeEqual, utf8 } from "./encoding";

/** Telegram production public key for third-party initData validation (Ed25519, hex). */
export const TELEGRAM_PUBLIC_KEY_PROD = "e7bf03a2fa4602af4580703d88dda5bb59f32ed8b02a56c187fe7d34caed242d";

export interface TgUser {
  id: number;
  username?: string;
  first_name?: string;
  language_code?: string;
}

// No "expired" failure: initData has no age limit (owner decision, 2026-12-10).
// The signature (HMAC / Ed25519) is the gate, so a correctly signed payload
// verifies however old its auth_date is. Accepted risk: a leaked initData
// string stays replayable until the bot token / session secret rotates.
export type InitDataFailure =
  | "malformed"
  | "bad_hash"
  | "bad_signature"
  | "no_signature"
  | "future"
  | "no_user";

export type InitDataResult =
  | { ok: true; user: TgUser; authDate: number }
  | { ok: false; reason: InitDataFailure };

const MAX_INIT_DATA_LENGTH = 4096;
const CLOCK_SKEW_SEC = 60;

/**
 * Verifies Telegram Mini App initData.
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 *
 * data_check_string = all received fields except `hash`, sorted by key, "key=value" joined by "\n"
 * secret_key        = HMAC_SHA256(key = "WebAppData", message = bot_token)
 * hash              = hex(HMAC_SHA256(key = secret_key, message = data_check_string))
 */
export async function verifyInitData(
  initData: string,
  botToken: string,
  now: number,
): Promise<InitDataResult> {
  if (!initData || initData.length > MAX_INIT_DATA_LENGTH) {
    return { ok: false, reason: "malformed" };
  }

  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return { ok: false, reason: "malformed" };
  const given = hexToBytes(hash);
  if (!given || given.length !== 32) return { ok: false, reason: "malformed" };

  params.delete("hash");
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const secretKey = await hmacSha256(utf8("WebAppData"), utf8(botToken));
  const expected = await hmacSha256(secretKey, utf8(dataCheckString));
  if (!timingSafeEqual(given, expected)) return { ok: false, reason: "bad_hash" };

  return checkFields(params, now);
}

// Shared by the main-bot HMAC path and the extra-bot Ed25519 path, so both
// accept old-but-correctly-signed initData. Only the future-date guard stays.
function checkFields(params: URLSearchParams, now: number): InitDataResult {
  const authDate = Number(params.get("auth_date"));
  if (!Number.isInteger(authDate) || authDate <= 0) return { ok: false, reason: "malformed" };
  if (authDate > now + CLOCK_SKEW_SEC) return { ok: false, reason: "future" };

  const userRaw = params.get("user");
  if (!userRaw) return { ok: false, reason: "no_user" };
  let user: TgUser;
  try {
    const parsed = JSON.parse(userRaw) as Partial<TgUser>;
    if (typeof parsed.id !== "number" || !Number.isSafeInteger(parsed.id) || parsed.id <= 0) {
      return { ok: false, reason: "no_user" };
    }
    user = {
      id: parsed.id,
      username: typeof parsed.username === "string" ? parsed.username : undefined,
      first_name: typeof parsed.first_name === "string" ? parsed.first_name : undefined,
      language_code: typeof parsed.language_code === "string" ? parsed.language_code : undefined,
    };
  } catch {
    return { ok: false, reason: "no_user" };
  }

  return { ok: true, user, authDate };
}

/**
 * Verifies initData for ANY bot knowing only its id (no token needed).
 * https://core.telegram.org/bots/webapps#validating-data-for-third-party-use
 *
 * data_check_string = "<bot_id>:WebAppData\n" + fields (without hash and signature), sorted, "key=value" joined by "\n"
 * signature         = Ed25519 over data_check_string, verified with Telegram's public key.
 */
export async function verifyInitDataSignature(
  initData: string,
  botId: number,
  now: number,
  publicKeyHex: string = TELEGRAM_PUBLIC_KEY_PROD,
): Promise<InitDataResult> {
  if (!initData || initData.length > MAX_INIT_DATA_LENGTH) return { ok: false, reason: "malformed" };

  const params = new URLSearchParams(initData);
  const sigRaw = params.get("signature");
  if (!sigRaw) return { ok: false, reason: "no_signature" };
  const signature = base64UrlDecode(sigRaw.replace(/=+$/, ""));
  if (!signature || signature.length !== 64) return { ok: false, reason: "malformed" };

  params.delete("hash");
  params.delete("signature");
  const dataCheckString =
    `${botId}:WebAppData\n` +
    [...params.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");

  const keyBytes = hexToBytes(publicKeyHex);
  if (!keyBytes || keyBytes.length !== 32) return { ok: false, reason: "bad_signature" };
  let valid = false;
  try {
    const key = await crypto.subtle.importKey("raw", keyBytes as BufferSource, { name: "Ed25519" }, false, ["verify"]);
    valid = await crypto.subtle.verify({ name: "Ed25519" }, key, signature as BufferSource, utf8(dataCheckString) as BufferSource);
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "bad_signature" };

  return checkFields(params, now);
}
