export interface Env {
  DB: D1Database;
  BOT_TOKEN: string;
  SESSION_SECRET: string;
  ALLOWED_ORIGIN?: string;
  INIT_DATA_MAX_AGE_SEC?: string;
}
