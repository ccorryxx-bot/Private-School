export interface Env {
  DB: D1Database;
  /** R2 media bucket (Phase 2). Absent until the bucket is bound in wrangler.toml. */
  MEDIA?: R2Bucket;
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
  /** Bearer token the local processor script presents to /admin/jobs/* (secret). */
  PROCESSOR_TOKEN?: string;
  /** Raw upload size cap in bytes for PUT /admin/videos/:id/raw. Defaults to 2 GiB. */
  MAX_UPLOAD_BYTES?: string;
  /** Comma-separated admin emails allowed through Cloudflare Access (lowercase-compared). */
  ADMIN_EMAILS?: string;
  /** Cloudflare Access application audience (AUD) tag checked on dashboard JWTs. */
  ACCESS_AUD?: string;
  /** Zero Trust team domain, e.g. "your-team.cloudflareaccess.com". Builds the JWKS URL + iss check. */
  ACCESS_TEAM_DOMAIN?: string;
  /** Explicit JWKS URL override. Defaults to https://<team>/cdn-cgi/access/certs. */
  ACCESS_JWKS_URL?: string;
  /** Literal JWKS JSON override for tests/offline dev only. Never set in production. */
  ACCESS_JWKS_JSON?: string;
  /** "true" lets local dev skip Access. Honored only outside production (see lib/access.ts). */
  ADMIN_DEV_MODE?: string;
  /** Identity reported by the dev bypass. Defaults to dev@localhost. */
  ADMIN_DEV_EMAIL?: string;
  /** Deployment environment name. The exact value "production" hard-disables the dev bypass. */
  ENVIRONMENT?: string;
}
