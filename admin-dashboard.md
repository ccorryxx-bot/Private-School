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

## Tabs (D58)

The dashboard has four tabs. The pending-payments queue sits above them and is always visible.

| Tab | What it shows |
|---|---|
| Content | Profiles, video upload and the video list. Stays mounted, so an upload keeps running while you look at another tab. |
| Payment | The Top Up details the mini app shows (KBZPay / WavePay name and number, instructions). Moved out of Content in D59. |
| Users | Totals (all, new 24 h / 7 d, buyers, banned, pending top-ups, wallet total) and a searchable list: id, @username or name; filter all / buyers / banned; newest first, 25 per page. Read-only. |
| Tracking | Visits, how many got in (%), median and p90 load time, per day and per domain, why people could not enter, and the newest events. Window 1 h to 7 days. Refreshes every 30 s while open. See `docs/tracking.md`. |

The open tab is kept in the URL (`#payment`, `#users`, `#tracking`), so a refresh stays on it.

## Status pipeline

```mermaid
flowchart LR
  A["Upload<br/>presigned multipart browser → R2 raw/"] --> B["queued"]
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
npx wrangler r2 bucket create private-school-media-apac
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
# Presigned multipart upload (browser -> R2 direct). Owner creates a NEW dedicated
# R2 API token (Object Read & Write, scoped to bucket private-school-media-apac) in
# Cloudflare dashboard -> R2 -> Manage API tokens, then:
npx wrangler secret put R2_S3_ACCESS_KEY_ID     # that token's access key id
npx wrangler secret put R2_S3_SECRET_ACCESS_KEY # that token's secret (never commit/log)
# optional: wrangler secret put ADMIN_SESSION_SECRET  # overrides the derived session signing key
```

Until the two `R2_S3_*` secrets exist, the upload endpoints answer
`500 upload_not_configured` and everything else (login, list, processor)
keeps working — safe to deploy code first, token second.

Vars (in `wrangler.toml` `[vars]` or the dashboard → Settings → Variables):

| Name | Value |
|---|---|
| `ALLOWED_ORIGIN` | dashboard origin, e.g. `https://private-school-admin.<subdomain>.workers.dev` |
| `MAX_UPLOAD_BYTES` | upload cap: 10 GiB via this var in `wrangler.toml` (`10737418240`, owner decision 2026-12-10; roadmap D17). Code fallback stays 2 GiB when unset/invalid |
| `ENVIRONMENT` | `production` |
| `R2_S3_ENDPOINT` | `https://<account>.r2.cloudflarestorage.com` (already set in `wrangler.toml`) |

**Password rotation:** the session signing key derives from `BOT_TOKEN` plus
the SHA-256 digest of the stored password, so changing
`ADMIN_DASHBOARD_PASSWORD` immediately invalidates every outstanding
dashboard session (everyone logs in again). If `ADMIN_SESSION_SECRET` is set
it overrides the derived key — rotation then does **not** invalidate
sessions; unset it to restore rotation-invalidation. Never set
`ADMIN_DEV_MODE=true` in production — the Worker refuses the dev bypass when
`ENVIRONMENT=production` anyway. (There are no email/Access vars anymore.)

### 5. R2 bucket CORS for presigned uploads (one time)

The browser PUTs parts straight to R2, so the bucket must allow the dashboard
origin and expose `ETag` (the browser needs each part's ETag). Run once with
the dedicated token's env (same values as the `R2_S3_*` secrets):

```powershell
$env:R2_S3_ENDPOINT = "https://<account>.r2.cloudflarestorage.com"
$env:R2_S3_ACCESS_KEY_ID = "…"        # dedicated token access key
$env:R2_S3_SECRET_ACCESS_KEY = "…"    # dedicated token secret
$env:ALLOWED_ORIGIN = "https://private-school-admin.<subdomain>.workers.dev"  # optional; this is the default
node scripts\configure-r2-cors.mjs
```

### Observability

`wrangler.toml` now enables Workers Logs (`[observability] enabled = true`,
`head_sampling_rate = 1.0`) — before this the worker had zero telemetry, which
is why the upload 413s were invisible. Tail with `npx wrangler tail` from
`apps/worker` or the dashboard → Workers → Logs.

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
#   (create a token with Object Read & Write scoped to private-school-media-apac)
# endpoint: https://<ACCOUNT_ID>.r2.cloudflarestorage.com
# region: auto (or leave default)
rclone lsd cf:
```

### Run the processor

```powershell
$env:API_BASE = "http://localhost:8787"
$env:PROCESSOR_TOKEN = "<same token as PROCESSOR_TOKEN>"
$env:RCLONE_REMOTE = "cf:private-school-media-apac"

node scripts\process-pending.mjs --once --keep-outputs
```

`--keep-outputs` prints a temp folder path — open `blur.mp4` there and watch
it to judge blur strength. Blur parameters per roadmap §8 live in the script
(`buildBlurArgs`: 80px crush → ≤480px, `gblur=sigma=18`, darkened/desaturated,
crf 30); edit the script to try stronger/weaker blur, then re-run. Without
`--once` the script polls every 10s forever.

ffmpeg/ffprobe (`winget install Gyan.FFmpeg`) and rclone must be on PATH —
the script fails loudly listing anything missing.

## Presigned multipart upload (built)

The old `PUT /admin/videos/:id/raw` proxy is **removed**. It could never work
for large files: workers.dev caps Worker request bodies at 100 MB, Cloudflare
answered the 413.5 MB upload with 413 and closed the connection, and the
browser surfaced it as a misleading "Network error". The first real video
(`hello-baby-bd2c8285`) was unblocked by uploading its raw file to R2 with
rclone directly and queueing the job manually — the processor contract
(`raw/{id}/source.mp4` + queued `upload_jobs` row) is unchanged.

Current flow — bytes never pass through the Worker:

```mermaid
flowchart LR
  D["Dashboard (browser)"] -->|"POST uploads/init {size}"| W["Worker<br/>CreateMultipartUpload (signed)"]
  W -->|"presigned PUT URL per 10 MiB part (2h)"| D
  D -->|"PUT part bytes + ETag"| R["R2 private-school-media-apac<br/>raw/{id}/source.mp4"]
  D -->|"POST uploads/complete {uploadId, parts, size}"| W
  W -->|"HEAD object size check"| R
  W -->|"insert queued job (idempotent)"| DB[("D1 upload_jobs")]
```

- `Worker` — `apps/worker/src/lib/s3.ts` is a minimal SigV4 signer (WebCrypto
  HMAC, no new dependency): presigned UploadPart PUTs + signed
  Create/Complete/Abort/ListParts against `R2_S3_ENDPOINT` with the
  `R2_S3_ACCESS_KEY_ID` / `R2_S3_SECRET_ACCESS_KEY` secrets.
- `Dashboard` — slices the file into 10 MiB parts, PUTs them with concurrency
  3 and up to 3 attempts per part, aggregates progress, and persists
  `{uploadId, etags}` in `sessionStorage` keyed by draft video id so a refresh
  resumes the same R2 upload. A part that still fails aborts the upload and
  the error names the part + HTTP status.
- `Complete` — verifies the object exists with the expected size via the
  `MEDIA` binding (422 otherwise), then inserts exactly one queued job;
  retrying complete returns the existing active job instead of duplicating.
- Local dev: `.dev.vars` needs the `R2_S3_*` values for dashboard uploads to
  work; without them init/complete/abort answer `500 upload_not_configured`.

## NOT done (explicitly out of scope)

- Phase 3 streaming endpoints (`/stream/*`) — published videos are not
  playable yet; this phase is upload + processing only.
- Telegram mini app (Phase 5).
- Any actual provisioning/deployment: R2 bucket, worker/static deployments,
  secrets, domains, remote migration (steps above are yours to run).
- Per-video paid window (locked 24h by design).
- Automated payment verification (manual admin confirm stays).
