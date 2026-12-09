# Admin dashboard runbook (Phase 2 upload MVP)

The dashboard is the **control plane**; a local script on your PC is the
**data plane** (ffmpeg cannot run on Cloudflare Workers). You upload from the
browser, then run the processor once per batch on your PC.

- Per-video dashboard fields: **price** (integer, currency default MMK) and
  **preview_sec** (free preview seconds). The paid window stays locked at 24h
  (roadmap D7) — there is intentionally no per-video window field.
- Raw originals are kept at `raw/{video_id}/source.mp4` (unpublished prefix).
  `videos.is_published` is the publish gate and can only be turned on after
  processing is `ready`.
- **Dashboard auth is password-only.** `POST /admin/login` checks
  `ADMIN_DASHBOARD_PASSWORD` and returns a 12-hour HMAC session token (kept in
  `sessionStorage`, sent as `Authorization: Bearer …`). No email, no username,
  no Cloudflare Access. The local processor uses a separate
  `PROCESSOR_TOKEN` and a browser session token never authorizes job calls.

## Status pipeline

```mermaid
flowchart LR
  A["Upload<br/>PUT raw to Worker → R2 raw/"] --> B["queued"]
  B -->|"GET /admin/jobs/next<br/>(processor claims atomically)"| C["processing"]
  C -->|"local ffmpeg + rclone"| D["ready"]
  D -->|"PATCH publish (admin)"| E["published"]
  C -->|"POST /fail"| F["failed"]
  F -->|"POST /retry"| B
```

| Status | Meaning |
|---|---|
| `draft` | Video row exists, no file uploaded yet |
| `queued` | Raw file in R2, waiting for the local processor |
| `processing` | Processor claimed it and is working |
| `ready` | full/blur/poster in R2, metadata filled — publishable |
| `failed` | Processor reported an error (see `error_text` in dashboard) |
| `published` | `is_published = 1`, ready for Phase 3 streaming |

## One-time Cloudflare provisioning (owner — not done for you)

Nothing below has been created yet. The bucket, deployments, secrets, and
remote migration are yours to provision.

### 1. Create the R2 bucket

```powershell
cd apps\worker
npx wrangler r2 bucket create private-school-media
```

The Worker binding `MEDIA` in `wrangler.toml` already points at this name.

### 2. Apply migration 0005 remotely

```powershell
npm run db:migrate:remote
```

### 3. Deploy the API worker and the static dashboard (workers.dev)

Two separate deployments, cross-origin by design:

1. **API worker** (`apps/worker`) → e.g.
   `https://private-school-api.<subdomain>.workers.dev`
2. **Static admin app** (`apps/admin`, build output in `dist/`) deployed as
   its own static site, e.g.
   `https://private-school-admin.<subdomain>.workers.dev`
   (Workers Static Assets or Pages — coordinator provisions; the app is a
   plain static build).

Build the dashboard against the API origin (see `apps/admin/.env.example`):

```powershell
cd apps\admin
$env:VITE_API_BASE = "https://private-school-api.<subdomain>.workers.dev"
npm install
npm run build
# deploy apps\admin\dist to the static dashboard deployment
```

Then set the API worker's `ALLOWED_ORIGIN` var to the dashboard's exact
origin (`https://private-school-admin.<subdomain>.workers.dev`) and redeploy
the worker — CORS allows exactly that one origin. (Local dev needs none of
this: the Vite proxy forwards `/admin` to `wrangler dev`.)

### 4. Secrets and vars (names only — values never go in git)

```powershell
npx wrangler secret put PROCESSOR_TOKEN        # long random token, shared with the local script
npx wrangler secret put ADMIN_DASHBOARD_PASSWORD  # strong dashboard password (only browser credential)
npx wrangler secret put BOT_TOKEN              # existing Phase 1 secret
# optional: wrangler secret put ADMIN_SESSION_SECRET  # overrides the derived session signing key
```

Vars (in `wrangler.toml` `[vars]` or the dashboard → Settings → Variables):

| Name | Value |
|---|---|
| `ALLOWED_ORIGIN` | dashboard origin, e.g. `https://private-school-admin.<subdomain>.workers.dev` |
| `MAX_UPLOAD_BYTES` | optional upload cap (default 2 GiB) |
| `ENVIRONMENT` | `production` |

**Password rotation:** the session signing key derives from `BOT_TOKEN` plus
the SHA-256 digest of the stored password, so changing
`ADMIN_DASHBOARD_PASSWORD` immediately invalidates every outstanding
dashboard session (everyone logs in again). If `ADMIN_SESSION_SECRET` is set
it overrides the derived key — rotation then does **not** invalidate
sessions; unset it to restore rotation-invalidation. Never set
`ADMIN_DEV_MODE=true` in production — the Worker refuses the dev bypass when
`ENVIRONMENT=production` anyway. (There are no email/Access vars anymore.)

## Local development (blur test)

```powershell
# terminal 1 — Worker
cd apps\worker
copy .dev.vars.example .dev.vars   # set PROCESSOR_TOKEN + ADMIN_DASHBOARD_PASSWORD; dev mode is on
npm run dev                        # http://localhost:8787

# terminal 2 — dashboard (proxies /admin to :8787)
cd apps\admin
npm install
npm run dev                        # http://localhost:5174
```

With `ADMIN_DEV_MODE=true` locally the dashboard opens straight in (login
bypass); remove it from `.dev.vars` to test the real password login locally.

Upload a clip in the dashboard, then process it:

### rclone config for R2 (one time)

```powershell
rclone config
# n) New remote -> name it e.g. cf
# storage: s3 (Amazon S3 compatible), provider: Cloudflare
# access_key_id / secret_access_key: from R2 -> Manage API tokens
#   (create a token with Object Read & Write scoped to private-school-media)
# endpoint: https://<ACCOUNT_ID>.r2.cloudflarestorage.com
# region: auto (or leave default)
rclone lsd cf:
```

### Run the processor

```powershell
$env:API_BASE = "http://localhost:8787"
$env:PROCESSOR_TOKEN = "<same token as PROCESSOR_TOKEN>"
$env:RCLONE_REMOTE = "cf:private-school-media"

node scripts\process-pending.mjs --once --keep-outputs
```

`--keep-outputs` prints a temp folder path — open `blur.mp4` there and watch
it to judge blur strength. Blur parameters per roadmap §8 live in the script
(`scale=-2:160,boxblur=8:2`, crf 32); edit the script to try stronger/weaker
blur, then re-run. Without `--once` the script polls every 10s forever.

ffmpeg/ffprobe (`winget install Gyan.FFmpeg`) and rclone must be on PATH —
the script fails loudly listing anything missing.

## v2 hardening (not built)

Browser PUTs through the Worker today (Worker CPU/bandwidth limits apply;
default cap 2 GiB). v2: **presigned direct-to-R2 multipart upload** — the
Worker issues short-lived presigned URLs, the browser uploads straight to R2
with CORS, and a completion callback creates the `queued` job. Build it when
clip sizes or upload counts outgrow the proxy.

## NOT done (explicitly out of scope)

- Phase 3 streaming endpoints (`/stream/*`) — published videos are not
  playable yet; this phase is upload + processing only.
- Telegram mini app (Phase 5).
- Any actual provisioning/deployment: R2 bucket, worker/static deployments,
  secrets, domains, remote migration (steps above are yours to run).
- Presigned multipart upload (see v2 note).
- Per-video paid window (locked 24h by design).
- Automated payment verification (manual admin confirm stays).
