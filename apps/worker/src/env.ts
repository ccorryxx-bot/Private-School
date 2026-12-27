export interface Env {
  DB: D1Database;
  /** R2 media bucket (Phase 2). Absent until the bucket is bound in wrangler.toml. */
  MEDIA?: R2Bucket;
  /** Telegram bot token (secret). */
  BOT_TOKEN: string;
  /** Service binding to the admin-router Worker (wrangler.toml [[services]]). The shared admin bot's token
   *  lives ONLY in the router; this Worker reaches Telegram through POST /relay/ps on it. */
  ROUTER?: Fetcher;
  /** Secret shared with admin-router (its SECRET_PS), used both ways: the router presents it in
   *  x-telegram-bot-api-secret-token when it forwards an admin tap to POST /api/telegram/admin-actions,
   *  and this Worker presents it in x-relay-secret when it sends the notice. Without the binding or
   *  this secret no admin notice is sent (it never falls back to the main bot). */
  ROUTER_HANDLER_SECRET?: string;
  /** Optional override. When absent, the session key is derived from BOT_TOKEN. */
  SESSION_SECRET?: string;
  /** Hex Ed25519 public key used to verify initData signatures. Defaults to Telegram production. */
  TG_PUBKEY?: string;
  ALLOWED_ORIGIN?: string;
  /** "true" enables GET /tg/setup (webhook + command registration). Switch off after setup. */
  MANUAL_PAY_ENABLED?: string;
  SETUP_ENABLED?: string;
  /** HTTPS url of the mini app. Adds an Open button to /start when set. */
  MINI_APP_URL?: string;
  /** Public origin of THIS API worker. Media routes (/poster, /profile-pic) live here;
   *  MINI_APP_URL is the app host and 404s them (D131 broadcast photo bug). */
  API_PUBLIC_URL?: string;
  /** Bearer token the local processor script presents to /admin/jobs/* (secret). */
  PROCESSOR_TOKEN?: string;
  /** Fine-grained PAT (secret) used to fire the process-videos workflow_dispatch
   *  after a queued job is created. Absent = dispatch silently skipped (the 2h
   *  cron backstop still picks the job up). Never logged or returned. */
  GITHUB_DISPATCH_TOKEN?: string;
  /** Raw upload size cap in bytes for the multipart flow. Defaults to 2 GiB. */
  MAX_UPLOAD_BYTES?: string;
  /** R2 S3 endpoint (var), e.g. https://<account>.r2.cloudflarestorage.com. */
  R2_S3_ENDPOINT?: string;
  /** R2 API token access key id (secret). Absent until the owner provisions it. */
  R2_S3_ACCESS_KEY_ID?: string;
  /** R2 API token secret access key (secret). Never logged or returned. */
  R2_S3_SECRET_ACCESS_KEY?: string;
  /** Dashboard password checked by POST /admin/login (secret, wrangler secret). */
  ADMIN_DASHBOARD_PASSWORD?: string;
  /** Optional override for the dashboard session signing key (secret). When
   *  absent the key derives from BOT_TOKEN + the password digest, so rotating
   *  the password invalidates sessions. */
  ADMIN_SESSION_SECRET?: string;
  /** "true" lets local dev skip the dashboard password. Honored only outside
   *  production (see lib/admin-auth.ts). Never enable in production. */
  ADMIN_DEV_MODE?: string;
  /** Deployment environment name. The exact value "production" hard-disables the dev bypass. */
  ENVIRONMENT?: string;
  /** Comma-separated Telegram user ids allowed tester-only player seek (D19),
   *  surfaced as `canSeek` on /api/me. Absent/empty = nobody. Seek only:
   *  never grants entitlement or a stream byte-limit bypass. */
  SEEK_TESTER_USER_IDS?: string;
}
