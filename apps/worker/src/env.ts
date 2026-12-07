export interface Env {
  DB: D1Database;
  /** Telegram bot token (secret). */
  BOT_TOKEN: string;
  /** Optional override. When absent, the session key is derived from BOT_TOKEN. */
  SESSION_SECRET?: string;
  /** Optional key material for encrypting stored bot tokens. Defaults to BOT_TOKEN. */
  TOKEN_ENC_KEY?: string;
  ALLOWED_ORIGIN?: string;
  INIT_DATA_MAX_AGE_SEC?: string;
  /** "true" enables GET /tg/setup (webhook + command registration). Switch off after setup. */
  SETUP_ENABLED?: string;
  /** HTTPS url of the mini app. Adds an Open button to /start when set. */
  MINI_APP_URL?: string;
}
