export interface Env {
  DB: D1Database;
  /** Telegram bot token (secret). */
  BOT_TOKEN: string;
  /** Optional override. When absent, the session key is derived from BOT_TOKEN. */
  SESSION_SECRET?: string;
  /** Hex Ed25519 public key used to verify initData signatures. Defaults to Telegram production. */
  TG_PUBKEY?: string;
  ALLOWED_ORIGIN?: string;
  INIT_DATA_MAX_AGE_SEC?: string;
  /** "true" enables GET /tg/setup (webhook + command registration). Switch off after setup. */
  SETUP_ENABLED?: string;
  /** HTTPS url of the mini app. Adds an Open button to /start when set. */
  MINI_APP_URL?: string;
}
