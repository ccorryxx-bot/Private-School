# Private School — Roadmap

Paid video platform running as a Telegram bot mini app. Cloudflare only.
Each video has its own free preview length and its own price. After the free
seconds the video keeps playing blurred; payment removes the blur and playback
continues from the same position.

Status: Phases 1-5 built and deployed. Mini app live at private-school-app.ccorryxx.workers.dev; in-Telegram E2E is owner-verify. Last updated: 2026-12-16.

---

## 1. Locked decisions

| # | Decision | Notes |
|---|----------|-------|
| D1 | Cloudflare only: Workers, D1, R2, static hosting | Workers paid plan already active |
| D2 | One MP4 per video (`faststart`) + one blurred proxy MP4 | No clip splitting, no HLS |
| D3 | Free preview = first `preview_sec` of the full file | Enforced by the Worker, never by client JS |
| D4 | After preview, player switches to the blurred proxy | Motion stays visible behind the blur (live feel) |
| D5 | Payment: wallet balance + manual top-up (owner decision, 2026-12-09) | User tops up via KBZPay/WavePay txn id, admin confirms in bot; buying deducts from balance instantly. Supersedes the original per-video txn decision. Payment method info is DB-backed and editable from the admin dashboard |
| D6 | Access key is server-side only | Never shown to the user, no input box anywhere |
| D7 | Paid access = 24h window | Window starts at first full playback (see 6.3) |
| D8 | Screenshot/recording block through Telegram settings | Recording leaks outside our control. Accepted |
| D9 | Content volume: 15-20 videos at launch | Manual upload, scripted preparation |
| D10 | Domain not public | Obscurity is not security. All checks stay server-side |
| D11 | Dark-only UI, black background, floating overlay controls | See `CLAUDE.md` visual language |
| D12 | Multi-bot: one main bot plus extra bots that only open the mini app. One account per Telegram id | Max 20 live bots including main. Both admins may add or remove bots |
| D13 | Extra bots are registered by id only. No tokens stored, no Telegram calls for them | Their webhooks belong to other systems. Login verified by Telegram's Ed25519 signature |
| D14 | Mini app login has no time expiry (owner decision, 2026-12-10) | No `auth_date` age limit at `/api/auth` and no absolute session max age: the initData signature (HMAC / Ed25519) is verified on every login, session tokens are 1h and refreshable indefinitely. Accepted risk: a leaked initData/session string stays replayable until bot-token/session-secret rotation — owner chose "enter whenever, stay indefinitely" over a freshness window. Banned users are still blocked per request. Stream tokens, 24h entitlement window, stream-session slots, and the admin password session keep their own TTLs |
| D15 | Profile-first mini app entry (owner decision, 2026-12-10) | Mini app opens on a profiles grid (Option 1 mockup); tap profile → its videos → player. Videos group under `profiles` (`videos.profile_id`, migration `0008`); unassigned published videos appear in a synthetic "All Videos" group — never hidden. Player has **no user seek bar** (users cannot skip; internal resume/blur-sync seeks only) and **no user-id watermark** (removed, supersedes the Phase 6 watermark item). Fullscreen toggle on the player with iOS/theatre fallbacks. Admin upload flow is profile-first: pic/profile → video → free-preview seconds (slider + presets + number). Profile pics served public like posters (`/profile-pic/:id`); pic upload capped 5MB server-side |
| D16 | Video processing runs on GitHub Actions; local processor is fallback (owner decision, 2026-12-10) | `.github/workflows/process-videos.yml` (Ubuntu runner, `workflow_dispatch` + 2h schedule cron safety net) is the primary processor because the owner PC router DNS flakily fails `r2.cloudflarestorage.com` lookups. Local `scripts/process-pending.mjs` stays as fallback, unchanged. Repo Secrets only (`PROCESSOR_TOKEN`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` — names only in docs) |
| D17 | Admin upload limit raised 2 GiB → 10 GiB via `MAX_UPLOAD_BYTES` var (owner decision, 2026-12-10) | `wrangler.toml` `[vars]` sets `MAX_UPLOAD_BYTES = "10737418240"`; the 2 GiB code fallback stays when the var is unset/invalid. R2 multipart (10 MiB parts, 10000 parts max ≈ 100 GiB) is not the constraint — 10 GiB = 1024 parts. Processor peak disk halved: `source.mp4` is deleted right after the faststart remux and `probe.json` right after parsing (blur/poster encode from `full`, never `source`), easing the GitHub Actions runner's ~14 GB free disk |
| D18 | Player bar + gold blur wall (owner decision, 2026-12-11) | Video takes the whole top, full-bleed; every control sits below it in one bar — Row 1: back pill, play/pause, time, fullscreen; Row 2: price pill + free-seconds pill (same show/hide rules as before). No seek bar (D15 unchanged). At preview end the blurred layer gets a full-overlay gold ticket: profile pic + name, LOCKED badge, title card with real `preview_sec`, glowing "Get {price} MMK" button that runs the existing balance-buy/top-up flow (pending state keeps its waiting branch), and a deterministic fake watcher count (12–48, hashed from the video id). Fullscreen targets the player root so the bar stays visible in fullscreen |
| D19 | Tester-only seek for owner QA (owner decision, 2026-12-11) | Only owner-configured tester Telegram ids (`SEEK_TESTER_USER_IDS` var: 7699538187, 5887478855) get a seek bar in the player; the Worker exposes `canSeek` on `GET /api/me` (server-verified user, never the client or `initDataUnsafe`) and the miniapp renders the bar only when that flag is true — every other user renders no seek node at all (D15/D18 unchanged). Seeking past the free preview while unpaid lands on the blurred layer under the gold wall (the full stream is never sought past the server-side preview byte limit, so no 416); scrubbing back inside the preview restores full-layer playback, and an entitled tester seeks anywhere. Seek only: no entitlement, token, or `lim` bypass for anyone — server Range enforcement is identical for tester and non-tester ids |
| D20 | Video loading UX + per-kind stream token TTLs (owner decision, 2026-12-11) | Poster skeleton behind the player until the first frame actually presents (loading gated on canplay/playing, 8s fallback to the existing error/retry); buffering is its own state (spinner over the last frame, slow-network Burmese copy after 5s, existing refresh recovery after 10s, a stalled player never shows the pause icon). Token TTLs are per kind: entitled full and blur 900s, preview-limited full stays 180s, entitled tokens still capped at the window expiry, blur never entitlement-capped (it leaks nothing beyond the locked-watchable blur) — the client refreshes only near the active layer's real expiry (30s margin) instead of swapping src every 150s and wiping the buffer. The hidden blur layer downloads lazily (~20s before preview end, at switch-to-blur, or on a locked resume). Console-only perf events (time-to-first-frame, stall start/duration, buffered-ahead, connection type); no new endpoints, no HLS. D19 seek unchanged |
| D21 | Brand logo replaces profiles heading (owner decision, 2026-12-11) | Variant 2 "Flat Inline" one-line lockup (`PRIVATE` white + orange `SCHOOL` pill, viewBox `0 0 560 110`, `textLength` so width is stable without Arial Black) ships as a pure inline SVG component (`BrandLogo.vue`, no image files, flat colors only — no glow/gradients). It replaces the `ပရိုဖိုင်များ` heading text in the profiles header row entirely (logo stays inside the screen's `h1`, `role="img"` + `aria-label="Private School"`); the balance pill on the right is unchanged. Compact sizing rule: `width: clamp(132px, 52vw, 206px)` with flex shrink (`min-width: 0`) so at ~390px the logo renders ≈200px wide and the row never overflows at narrow widths |
| D22 | Mini app auto-deploy via GitHub Actions (owner decision, 2026-12-11) | `private-school-api` (apps/worker) already auto-deploys through Cloudflare Workers Builds (Git-connected, root `apps/worker`), but `private-school-app` is an assets-only worker with no wrangler config and no Git build — so D20/D21 merged to main never reached users until a manual deploy. `.github/workflows/deploy-app.yml` now closes that gap: triggers on push to main with `apps/miniapp/**` (or the workflow file itself) plus `workflow_dispatch`, builds with node 20 (`npm ci`, lockfile present) and `VITE_API_BASE=https://private-school-api.ccorryxx.workers.dev` inlined (no committed `.env`; `api.ts` falls back to `""` without it, which would ship a broken same-origin prod bundle), then deploys assets-only via `cloudflare/wrangler-action@v3` (`deploy --name private-school-app --assets dist --compatibility-date 2025-09-01`, `workingDirectory: apps/miniapp`). Requires repo secrets `CLOUDFLARE_API_TOKEN` (Workers Scripts Edit) + `CLOUDFLARE_ACCOUNT_ID`; until both exist the run fails its secrets check by design, and the manual wrangler command in `docs/runbook.md` stays the fallback |
| D23 | Brand changed PRIVATE SCHOOL → AV-LIVE (owner decision, 2026-12-12) | Variant 2 "Pink Badge": `AV` white bold Georgia serif inside a bright pink rounded badge (`#ff2e7e`, rect 108×68 rx14), `-LIVE` bold white serif outside — pure inline SVG (`viewBox` `0 0 276 100`, `textLength` stable widths, no image files). Compact header sizing: `width: clamp(120px, 44vw, 172px)` for the taller aspect; balance pill unchanged |
| D24 | Delivery encode: stop serving raw sources (owner decision, 2026-12-13) | The processor used to `-c copy` the upload, so 2 GB+ sources were streamed as-is and low networks could not keep up (bytes/sec needed > bandwidth; no preload/lazy tweak fixes that). Now the processor probes the source and re-encodes to a delivery profile unless it already fits: H.264 high / yuv420p, **short side capped at 720** (portrait stays portrait, never upscaled), **capped CRF 23 with `maxrate 1800k` / `bufsize 3600k`** (≈ 0.8 GB/h worst case), fps capped at 30, AAC stereo 96k, fixed **2 s GOP with no scene-cut keyframes plus a keyframe forced exactly at `preview_sec`** (preview/blur boundary and `preview_bytes` are exact; resume and blur-sync seeks are cheap), `+faststart`. Sources that are already h264/yuv420p/aac, short side ≤ 720, ≤ 30 fps and ≤ 2250 kbps are remuxed untouched (no second-generation loss). Safety: encoded duration must match the source within max(2 s, 1 %) or the job fails; raw original stays in R2 so any video can be re-processed with new settings. Knobs (env, fail-fast validation): `ENCODE_MODE=auto\|always\|never`, `ENCODE_PRESET` (default `medium`; Actions uses `veryfast`), `ENCODE_CRF`, `ENCODE_MAXRATE_KBPS`, `ENCODE_MAX_SHORT_SIDE`. No Worker, schema, API or mini app change: same keys (`full/{id}.mp4`), same `complete` payload. Repo made public the same day, so GitHub Actions minutes are no longer a constraint; a short-lived VPS is an optional fallback only |
| D25 | Paid-show paywall wall at preview end (owner decision, 2026-12-15, mockup Option A) | When the free preview ends the blurred proxy keeps playing under a popup: `AV-LIVE` (amber) invites you to a paid show, profile pic with an amber `PAID` badge, a random neutral English teaser line (pool of 4, never the same twice in a row), `The show is on: mm:ss` (the real play position of the video behind the blur, not a fake clock), and an amber pill `Watch for {price} {currency}`. Balance line, pay error and the ghost dismiss stay under the button. The fake watcher count is removed. Fix: a locked viewer whose byte-capped preview stream ends, stalls or errors at the preview end now goes to blur + wall; the Expired screen is only for a viewer who WAS entitled and lost the 24h window mid-playback. Presentation only, the paywall stays server-side. Verify on device (Telegram WebView) |
| D26 | No device lock, always-enter session, playback never self-pauses (owner decision, 2026-12-15) | (1) The concurrent stream limit is removed: `/play` no longer claims a session (no 409 `stream_in_use`), the mini app has no stream-in-use screen and no heartbeat. The heartbeat/release routes stay as authenticated no-ops for older cached clients, and the `stream_sessions` table (0006) is now dead (drop it in a later migration). Trade-off: one paid window can be watched on several devices at once; the user-id watermark stays. (2) Session: `/api/auth` retries transient failures (network, 5xx, 429) with backoff and only a definitive rejection becomes `auth_expired` (the reopen screen); concurrent 401s share one recovery (refresh, then re-auth from initData); the session refreshes 45 min after the last token on a relative timer and on `visibilitychange`, so a wrong phone clock or a suspended page cannot expire it; boot retries twice quietly before the retry screen. (3) Playback: stream TTLs raised (entitled full and blur 2h, preview-limited 900s; an entitled token is still capped at the 24h window; trade-off: a banned or revoked viewer keeps an already issued token for up to 2h) so the src is not swapped mid-viewing; `/play` returns the server clock `now` and the player schedules refreshes from it (a skewed phone clock used to fire a refresh every 5s); the toggle follows the user's intent (`userPaused`) and the buffering spinner shows instead of a Play icon; an unexpected pause (system, audio focus, Telegram minimise) auto-resumes (max 3 per 10s, then the big Play tap); media errors recover again after each successful play (was one-shot) and the blur layer recovers too. Verify on device. |
| D27 | Paid-show wall polish: compact, centred, video fills the stage, stronger blur (owner feedback, 2026-12-15) | The wall now lives INSIDE the player stage so it centres on the video, and is compact (title 15px, 56px avatar, 13px teaser, 44px auto-width pill, small balance and dismiss lines); a short inline stage (under 300px high) gets the tight variant with only title, avatar, teaser, clock and button. The video fills the stage with `object-fit: cover` when that crops at most 25% of it (a 3:4 video on a tall phone no longer has black bars), otherwise it stays `contain`; in cover mode the AV-LIVE logo is placed against the visible stage so it is never cropped off. Blur: the blur layer gets an extra client-side CSS blur (3.5% of sqrt(stage area), clamped 8-24px, scaled 1.1 to hide the edge halo) so every existing proxy looks much softer at once. This extra blur is cosmetic only (CLAUDE.md rule 2): the real strength is baked into the proxy by the processor (80px crush + gblur, Option A) and existing proxies made by an older processor only get it after re-processing (runbook 6b). Verify the CSS filter cost on low-end Android. |
| D28 | Preview gate rebuilt: instant free -> paid swap, no clear frame past the gate, tap-to-pause removed (owner report, 2026-12-15) | Root causes (code + measured): (1) `switchToBlur` re-assigned the blur element `src` even when it was already prefetched, which reloaded it, wiped its buffer and re-showed its `poster`, and the poster is the CLEAR frame at `preview_sec` (processor `-ss previewSec`), so the viewer saw the free picture for ~0.5s before the blur; (2) the lazy blur prefetch downloaded from 0:00 (useless bytes that also competed with the last seconds of the full stream on slow links); (3) the preview end depended on `timeupdate >= previewSec`, but the byte-capped stream ends ~0.05s early (measured with the real encode args + `previewBytesFromPackets`, so `preview_bytes` itself is accurate), so the switch only happened after the pipeline starved, via waiting/ended/error, and `onFullError` awaited a `/play` round trip first; the spinner (`beginStall`) also leaked into blur mode. Fix: one idempotent `endPreview()` exit (per-frame rAF watch + timeupdate + waiting/ended/error within 1s of the gate, no network); the blur layer is WARMED ON THE GATE ~10s ahead (`preload=metadata` + seek to `preview_sec`, `ensureBlurLoaded` is idempotent per URL); at the gate the full layer freezes and is CSS-blurred (`holding`) until the blur layer can present a frame, normally zero frames; blur element has no `poster`; wall opens at the gate in parallel. Video elements are `pointer-events: none`: only the pause toggle pauses (D26 intent made structural). Auto-resume/toggle are inert while `holding`. Perf events: `[player-perf] gate {warm}` and `gate-hold-end {heldMs}`. Verify on device (Telegram Android + iOS): `warm:true` on a normal network; iOS WKWebView may ignore the metadata seek -> `warm:false` + short hold, still no clear frame |
| D29 | Free preview plays once; the wall's "later" leaves the video (owner decision, 2026-12-15) | (1) "နောက်မှ ကြည့်မည်" (both wall branches) emits `later` and App runs `onPlayerBack`: the wall is never merely hidden, so blur is never watchable without the wall. Backdrop taps do nothing. The `dismiss` emit stays only for a tester seeking back into the preview. (2) The spent preview is persisted AT THE GATE (`saveProgress(previewSec)` with keepalive, not the 10s tick) plus a device flag `ps:previewUsed:<videoId>` as backup for a save that never reached the server. `loadInitial` treats a locked viewer with progress >= `preview_sec - 1s` or the device flag as "preview used" and lands on the blur at `max(resume, preview_sec)` with the wall; entitled viewers ignore both. Known limit: a hand-made client can still POST a low position and replay the same free bytes (no paid bytes leak, byte-capped token unchanged); a server-side monotonic rule for unentitled users is the optional hardening and needs a worker deploy |
| D30 | Age gate redesigned and shown on every load (owner decision, 2026-12-15) | (1) The gate shows on every mini app open/reload, not only until `age_confirmed_at` is set; the server flag is still written once (COALESCE) and a returning viewer's repeat confirmation skips the write. Still UI-only: the server does not block on it (locked decision unchanged). (2) New `AgeGate.vue`: hold-to-enter pill (800ms, release decays 2.5x faster, keyboard Space/Enter works), AV-LIVE logo inside the card, decorative blurred backdrop (never real catalog data), "မပြည့်သေးဘူး" closes the mini app via `WebApp.close()`. (3) Unlock moment: on confirm the catalog loads, profiles mount UNDER the gate, then the card fades, the logo flies to the profiles header, the dim blur clears and profile cards rise in. `prefers-reduced-motion` skips the flight. (4) Owner-requested pink (`#ff2e7e`, the logo pink) is mixed into the primary pill (amber to pink gradient) and the secondary pill, an exception to "one amber element per screen". Verify on device: `backdrop-filter` and `WebApp.close()` in Telegram Android + iOS WebView |
| D31 | Bot messages are protected; boot failures show a diagnostic line (owner request, 2026-12-15) | (1) Every `sendMessage` from the main bot sends `protect_content: true` (`PROTECT_CONTENT` in `bot/tg-api.ts`), so recipients cannot forward or save bot messages. Main bot only: extra bots are never called (rule 16), so their owners set it in their own systems. It does not touch the mini app page (runbook: `protect_content` is native-message only). Needs a worker deploy. (2) Extra bots need no code change: the allowlist is `/add_bots <bot_id> [@username]` (max 20 live including main, rules 17/19), each bot menu button URL is `<MINI_APP_URL>/?b=<bot_id>`, set by that bot's owner in BotFather. (3) The boot-error screen prints `origin · bot · error kind`. Launch via a menu button failed while the inline Open button worked, and boot-error (not "reopen") means a network/CORS/5xx class failure; the API only answers origins in `ALLOWED_ORIGIN`, so the first suspect is a menu button URL on another origin. Verify on device |
| D32 | Custom domain support and worker auto deploy (owner request, 2026-12-15) | (1) `*.workers.dev` does not load on Myanmar networks, and the mini app calls the API at an absolute `VITE_API_BASE`, so a mini app opened from the custom domain still failed at `/api/auth` (boot-error) and was also outside the CORS allowlist. Fix: the API gets its own custom domain and the mini app build reads repo variable `API_BASE` (fallback: the workers.dev URL). (2) A Worker cannot list its zone's custom domains at runtime (that needs a Cloudflare API token held in the Worker); it does know `MINI_APP_URL`, so `corsHeaders` now allows `ALLOWED_ORIGIN` plus the origin of `MINI_APP_URL`. (3) New `deploy-worker.yml`: on push to main touching `apps/worker/**` or `db/migrations/**` it runs typecheck + tests, applies D1 migrations, then `wrangler deploy`; a red test blocks the deploy. Needs `D1: Edit` on the Cloudflare token. Verify on device from a Myanmar network without VPN |
| D33 | Top Up redesign, direct video pay and admin payment queue (owner request, 2026-12-16) | (1) Top Up page redesigned (guided steps): KBZ Pay / Wave Money logo switch, account names hidden, number + Copy, Payment Txn ID, \"Send Request\", empty Txn ID shows the native alert \"ပြေစာ iD ထည့်သွင်းပါ\", header = back circle + title + balance chip, \"Rise & assemble\" animation replays on every provider switch (form keyed by provider; reduced-motion safe). (2) Two layers on the same `topups` table: **Top Up** (balance button, editable amount, confirm credits the wallet) and **Pay** (yellow wall button when balance < price: fixed server-read price, `video_id` set; confirm credits the amount and buys the video in the same decision, so the net balance change is 0 and nothing is left on the account; the mini app returns to that video, blur clears, playback continues). A balance that covers the price still buys instantly (D26 unchanged). If the buy step cannot complete the credit stays as balance, never lost. (3) Migration 0013: `topups.provider` (kbz|wave), `topups.video_id`, status `cancelled`, `users.first_name`; `txn_ref` UNIQUE narrowed to a partial unique index over LIVE rows (pending/confirmed) so a rejected/cancelled request's txn id can be re-submitted (table rebuilt, rows copied). Supersedes the runbook line that rejected txn ids were burned. (4) Admin dashboard: new pending queue (`GET /admin/topups`, `POST /admin/topups/:id/decision`) showing account name, provider, txn id, video, tier, profile photo, amount and a countdown; Confirm/Reject share the bot's exactly-once `decideTopup` (`decided_by = 0` = dashboard). The bot message now carries the same details. (5) A request nobody decides within 10 minutes is auto-cancelled (lazy sweep on user poll, admin list and decide; no cron). Admin reject and auto-cancel both show the same mini app alert (\"Declined Your Request\" + the Burmese notice) for 5 s, then it hides itself and the user is back on the form. Owner wrote \"Decilied\"; shipped as \"Declined\" (typo). Open: Txn ID is NOT limited to 5 digits (KBZ/Wave ids can be longer and the Worker normalizes/uniques them); `provider` is required, so a cached pre-D33 mini app gets `bad_provider` until it reloads. Verify on device: native `showAlert`, Copy, toast, and the Pay flow end to end |
| D34 | Stream latency Phase 0/1: memo + Server-Timing + sampled logs (owner approved, 2026-12-15) | Measured with MCP: the bucket `private-school-media` and the D1 database are both in ENAM, so a Range request from Myanmar paid D1 -> R2 head -> R2 get (three long round trips) before the first byte. `handleStream` now memoizes the `videos` row and the R2 size per isolate for 30s (WeakMap keyed by the binding object; only a PUBLISHED row is memoized; the byte limit still comes from the signed token, so the paywall is unchanged; an unpublish or re-process lands within 30s, documented and tested). Every stream response carries `Server-Timing` (db/head/get ms, memo or d1/r2, no ids, no tokens) with `Timing-Allow-Origin: *`; ~5% of requests and every one over 1.5s write one JSON log line `{ev:"stream", colo, country, dbHit, headHit, dbMs, headMs, getMs, totalMs}` readable in Workers Logs, so the real path (which edge colo serves Myanmar) is measured instead of guessed. Next in Phase 1: APAC bucket (copy, then binding switch). D1 relocation is NOT done blind: it holds wallets and payments, so it needs a write-freeze cutover or D1 read replication, owner to choose |
| D35 | Media bucket moved to APAC (owner approved, 2026-12-15) | Bucket `private-school-media` was created in ENAM (location hints apply only at creation and cannot be changed), so every Myanmar request crossed the Pacific to R2. New bucket `private-school-media-apac` (location APAC, CORS copied). Bulk copy by the manual `migrate-r2.yml` workflow (rclone, additive, never deletes): 24 objects, 7.333 GiB, `rclone check` 0 differences; the destination probe also proved the processor's R2 token reaches the new bucket. Switched in ONE commit: `wrangler.toml` binding `MEDIA`, `R2_BUCKET` in `lib/s3.ts` (presigned raw uploads), `RCLONE_REMOTE` in process-videos.yml, the CORS script default and the docs. D1 keys store only object keys, so no row changed. The OLD bucket is left intact as the rollback (revert this commit, redeploy ~1 min) and is deleted only on the owner's word after a week. Unverified at write time: the Worker's own S3 secret (`R2_S3_ACCESS_KEY_ID`) may be scoped to the old bucket only; if an admin upload answers 403, extend that token to the new bucket (token secret unchanged) or revert. Queue delay finding (same session): the Worker's `GITHUB_DISPATCH_TOKEN` gets HTTP 403 from GitHub (diagnosed then as the token lacking Actions write; **wrong, see D48: the cause was a missing User-Agent header**), so uploads fell back to the 2h cron, which GitHub ran only every 8-17h; a 5h12m wait was observed and cleared by a manual dispatch |
| D36 | Processor queue: Worker cron retries a lost dispatch (owner report, 2026-12-16) | Evidence: Workers Logs showed `github_dispatch_failed 403` on every upload-complete (twice, with the old and the new `GITHUB_DISPATCH_TOKEN`; the token was never the cause, see D48), and GitHub's own `17 */2 * * *` schedule ran only every 8-17h, so one job waited 5h12m. The upload itself works against the APAC bucket (a 155 MB raw landed in `private-school-media-apac` through the Worker's presigned S3, so the Worker's R2 token needs no change). Fix: `lib/queue-retry.ts` + a Cloudflare cron `*/10 * * * *` (`[triggers]` in wrangler.toml, `scheduled()` in index.ts): if a job has been `queued` for 3+ min and no `processing` job updated in the last 3h exists, it re-fires the dispatch (never doubles a live run; never throws; logs `queue_retry <result>`). The dispatch failure log now carries GitHub's `message` and `x-accepted-github-permissions` (what the token lacked), never the token. A bad token therefore stays visible in logs but no longer stalls the queue for hours once it works |
| D38 | Adaptive HLS ladder for weak 4G, shipped DARK (owner approved Phase 2, 2026-12-16) | The progressive MP4 cannot adapt: on a weak link it just stalls. New: a 2s-segment fMP4 HLS ladder (240/360/480/720 by SHORT side, no upscaling, one shared keyframe grid so rungs switch cleanly) built from the delivery `full.mp4` in the same processor job (`scripts/hls-ladder.mjs`; dashboard upload unchanged, no second file). The ladder step is non-fatal and time-budgeted (`HLS_ENABLED`, `HLS_MAX_MINUTES`, default 120): a failure only means no ladder, never a failed job. `backfill-hls.yml` (manual) builds ladders for older videos from `full/<id>.mp4`, no raw and no re-upload. DB `0015_hls.sql`: `hls_prefix`, `hls_seg_sec`, `hls_preview_segs`, `hls_renditions`, `hls_rollout` ('off' default | 'testers' | 'on'). Paywall at segment level: token kind `hls` carries the number of preview segments; a locked viewer's media playlist lists only those and ends with ENDLIST, and a segment request at or past the limit is 403, so a paid segment cannot be fetched by guessing a name; entitled tokens are unlimited; rung names come from the stored list and segment names from a strict pattern (no path from free input); HLS tokens live 2h because the limit is inside the token. The preview is cut on the segment grid, so it can play up to one segment (2s) shorter than `preview_sec` (the Worker returns the effective `hls.previewSec`). `/play` returns an `hls` block only when a ladder exists AND the rollout reaches the viewer (testers = `SEEK_TESTER_USER_IDS`); progressive urls stay in the response as the fallback; rollout is changed per video (`PATCH /admin/videos/:id/hls-rollout`, admin only). No Cache API yet: the bucket is in APAC now and `Server-Timing` (D34) will show whether segment reads need it. Blur layer stays a progressive MP4. Player side (`hlsPlayer.ts`, lazy-loaded hls.js LIGHT build 1.7.4, ~119 KB gzip, only fetched when a viewer is offered HLS): Android WebView uses hls.js over MSE, Apple WebViews use native HLS; start assumes ~1 Mbps (360p first) and climbs carefully (0.6 up-factor), buffer capped at 20s. Every request is re-keyed with the newest token (`xhrSetup`), so `refreshTokens` just hands hls.js the new token (no src swap, no rebuffer, no re-seek); a purchase reloads the playlist from the current time. Any failure (library chunk, 401/403, fatal network/media error after bounded retries, element error, first frame not within 15s) calls `fallbackToMp4`, which continues from the same position on the progressive MP4 and disables HLS for the session. `previewSec` in the player is the effective segment-grid gate while HLS is offered. A locked viewer re-entering past the gate stays on the MP4 path (no paid-layer stream needed). Verified: real ffmpeg ladders (landscape, portrait, silent) in scripts tests; real ffprobe reads the ladder THROUGH the Worker handler (locked = preview length, entitled = full) in `hls.e2e.test.ts`. NOT verified (needs a phone): hls.js on Telegram Android WebView and native HLS in Telegram iOS; ABR behaviour on a real weak link |
| D39 | Side-alternating brand watermark, admin-tunable with a saved default (owner request, 2026-12-16) | Supersedes the D15 "no drifting watermark" rule for a BRAND mark (it is not per-user and does not drift). (1) Mini app `WatermarkOverlay.vue`: the real `BrandLogo` (pink AV-LIVE) with the brand URL under it (`https://avlive.fans`, fixed by D42), UI overlay on the rendered video FRAME, never burned into the file. Shows on the LEFT side for 20s, fades out (1.2s), then on the RIGHT side for 20s, and so on; the height is random in a 30-70% band on every appearance (mockup option C). It moves only while fully faded out, so only opacity animates. Placement and sizes are frame-relative (`watermarkGeometry.ts`, the lockup is clamped inside the frame). (2) Three knobs from the admin dashboard (`Watermark` panel per video, live preview on the poster): opacity 0.06-0.4 (default 0.18), logo size 12-36% of frame width (22), URL text size 2-6% (3). (3) Default model: migration 0016 adds nullable `videos.wm_opacity/wm_logo_pct/wm_url_pct` (NULL = follow the default); the default lives in `settings` (`wm_opacity`, `wm_logo_pct`, `wm_url_pct`; a missing or out-of-range row reads as the built-in value). `PATCH /admin/videos/:id/watermark {opacity, logoPct, urlPct, saveAsDefault?}`: without the flag the values become THIS video's override; with it they become the default for every video that follows it (all future uploads need no tuning) and this video's override is cleared, in one batch. Custom videos keep their own values when the default changes. The catalog (`GET /api/videos`) carries the resolved values per video; an older worker that omits them gets the built-in look in the player. (4) Honest limits: a DOM overlay shows in screen recordings but not in a raw stream fetched outside the app, and a recording can still be cropped or inpainted; only burn-in (ffmpeg `drawtext`/overlay per video) is unremovable and it is NOT built. iOS native video fullscreen (`webkitEnterFullscreen`) hides every DOM overlay including this one: verify on device. The URL line is plain text (fixed in code by D42), there is no dashboard field for it |
| D41 | Admin dashboard auto-deploy via GitHub Actions (owner request, 2026-12-17) | `private-school-admin` is an assets-only worker (no wrangler config, no bindings, no Git build) that was deployed by hand, so admin changes merged to main never went live (the D39 watermark panel sat undeployed). `.github/workflows/deploy-admin.yml` mirrors D22: push to main touching `apps/admin/**` (or the workflow file) plus `workflow_dispatch`, node 20, `npm ci` + `npm run build` with `VITE_API_BASE` = repo secret `API_BASE` or variable `API_BASE` or the workers.dev API URL (the same value the mini app build uses), then `wrangler deploy --name private-school-admin --assets dist --compatibility-date 2025-09-01` from `apps/admin`. Reuses the existing `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` secrets (the D22 secrets check runs first). Rollback: the previous Worker version stays in the deployments list; the manual command in `docs/runbook.md` remains the fallback |
| D42 | Watermark URL fixed to `https://avlive.fans`; watermark hidden only on the blur paywall, shown on the free preview seconds and the full video (owner request, 2026-12-17) | (1) The URL under the logo is the constant `WATERMARK_URL` in `apps/worker/src/lib/watermark.ts` (admin list and catalog both use it); it no longer follows the `MINI_APP_URL` host. (2) The overlay renders only when `mode === 'full' && !holding` in `PlayerView.vue`: on the clear free preview seconds and on the full video after payment, but NOT on the blur teaser with the yellow "Watch for" wall (nor during the preview-gate hold, when the full layer is frozen and blurred), where a UI-layer mark over a blurred frame looked cluttered and made it obvious the mark is an app overlay. It unmounts when the gate flips the player to blur and mounts fresh when the unlock flips it back to full. The admin dashboard preview still shows both sides on the poster |
| D43 | Preview gate loop fix (owner report, 2026-12-17) | Reproduced in headless Chromium with the real mini app and `resolveRange`: the byte-capped preview stops playing ~0.12s before `preview_sec`, but `video.buffered` (estimated from bytes for a progressive src) reports data past the gate, so `maybeEndPreview` treated the dead end as a network stall. Retry then reloaded `src` from 0:00 and hit the same dead end. Error recovery had no bound either, because `playing` re-armed it. Fix (mini app only, server byte limit unchanged): a stall within 1s of the gate is the gate (no `buffered` check); frozen clock watchdog; in the last 5s a 4s stall or a retry tap goes to the wall; one error reload per position. Verify on device |
| D44 | Active-viewers chip and animated price-chip lock (owner request, 2026-12-17) | (1) `ActiveViewers.vue` sits right of the "Preview x စက္ကန့်" chip, only while a locked viewer is on the clear free preview (`!entitled && mode === 'full'`): lime 2px outline pill, equalizer bars, `active 1,234` in full digits. It is MOCK data: a uniform random 150-3,000 every 10s (600ms count tween, instant under reduced motion), all knobs in `SOCIAL_PROOF_CONFIG` (`showActiveViewers`, `activeViewersMin/Max/IntervalMs`) in `socialSeed.ts`, client-side only. The swap point for the real count is `pickCount()`. It is a made-up number shown to paying users, so before real launch it needs a real Worker count or `showActiveViewers: false`. (2) `AnimatedLock.vue` replaces the `lock` icon in the price chip only (not the wall icon): the shackle lifts and snaps shut every 3.6s (about 0.9s of motion), pivot in viewBox units, off under `prefers-reduced-motion`. Verify on device: Telegram Android/iOS WebView rendering of both (3) One-row fit (owner report, 2026-12-17: on a ~390dp phone the chip wrapped to a second line): the chip measures its siblings (`ResizeObserver`) against hidden worst-case copies of itself (max digits, so it does not flip with the count) and picks a tier via `pickFitTier` in `activeViewersFit.ts`: `active 3,000` with bars, else `Atv 3,000` with bars, else `Atv 3,000` without bars, else hidden. It never wraps (hidden = absolute + invisible, also before the first measurement). Widths are measured in the WebView, so verify on device |
| D45 | Wording, price CTA and carousel jump (owner request, 2026-12-17) | (1) The Burmese word "အခမဲ့" became "Preview" everywhere in the mini app (player chip `Preview 291 စက္ကန့်`, catalog line). (2) The catalog's sticky CTA for a locked video reads `Unlock — 5,999 MMK` instead of "ဖွင့်ရန်" (first drafted as "Paid", dropped the same day: it read as already paid): the word is brand pink `--pink` (#ff2e7e, AV-LIVE; about 4.9:1 on the dark chip, under the 7:1 target, a lighter pink is the fix if it reads too dim) and the lock is the animated `AnimatedLock`. (3) Fix for the sticky CTA jumping while the "More Videos" promo rotates: `PromoSpotlight.vue` used a `Transition mode="out-in"`, which removed the card for a moment, so the page got shorter and the sticky button moved. All slides now sit in ONE grid cell (box height = tallest slide, `inert` on hidden ones). `ActivityTicker.vue` had the same out-in problem with 1-line vs 2-line items and got the same stacking. (4) The stats line label "ကြည့်ပြီး" became "Views" (`StatsStrip.vue`). (5) Recent-activity lines are short English (owner request): `A***t · bought 5,999 MMK · 2 min ago`, `unlocked after Preview`, `reacted ❤️`; the video title was dropped from the line (it made lines wrap to 2 rows). Verify on device |
| D46 | API latency: one D1 round trip per hot request (owner approved option 1, 2026-12-16) | Measured on the previous code with the new round-trip counter: `/api/videos` (catalog) made 7 D1 calls, `/api/videos/:id/play` 4 and `/api/videos/:id/state` (polled while a payment confirms) 4, in sequence (guard, then the video, then entitlements closed, then open). From Myanmar every D1 call crosses to ENAM, so that chain is what a viewer waits on before the app or a video starts. Now each of the three is exactly ONE trip: `requireUserBatch` checks the token (no database), then runs the user lookup plus the route's own READ statements in a single `env.DB.batch`; the statement builders (`activeEntitlementStatement`, `entitlementStateStatements`, `userVideoStateStatements`, `paymentInfoStatement`, `watermarkDefaultStatement`) have pure parsers beside them, and the old function names still exist and now cost one trip instead of two. Behaviour is unchanged and tested: 401 first (bad token, whatever the video id), then 404 for an unknown or unpublished video, 403 for a banned viewer (the extra reads are discarded), 401 when the user row is gone; writes (start the 24h window, expire a row) stay separate and only happen when needed, so a first play after a purchase is 2 trips. Measurement: every `/api/*` response now carries `Server-Timing: db;desc="N trips";dur=ms, total;dur=ms` (+ `Timing-Allow-Origin`), and ~5% of requests plus every one over 1.5s write one log line `{ev:"api", route (ids removed), status, colo, country, dbTrips, dbMs, totalMs}`; media routes keep their own timing. NOT done on purpose: moving D1 itself (this gets most of the same saving with no data move, and D1 holds wallets and payments); once `ev:api` shows real `dbMs` per trip from Myanmar, a relocation can be judged on numbers |
| D47 | Preview reload loop, real root cause (owner report, 2026-12-17; D43 was not enough) | Workers Logs on the published videos showed, every ~4s: `bytes=<preview_bytes>-` -> 416, then `bytes=0-` (player reload), seek, 416 again, with the position creeping forward. A capped stream named the real object size in `Content-Range`, so the browser asked past the cap. Fix: a capped stream is presented as a complete file of `preview_bytes` (`Content-Range .../preview_bytes`); no byte past the limit is served, same as before. Player: at most 2 error reloads per minute (D43 counted per position, which a creeping loop evaded); `ended` while locked opens the wall. Desktop Chromium does not raise the phone's media error, so the device check is the real acceptance test |
| D48 | Queued jobs never started: the dispatch lacked a User-Agent (owner report, 2026-12-17; corrects D35/D36) | Symptom: `bbtest` stayed `queued` with the processor never starting. Workers Logs showed `github_dispatch_failed 403 {"message":"","needs":""}` on upload-complete. Root cause: GitHub's REST API answers any request WITHOUT a `User-Agent` header with `403 text/html` ("Request forbidden by administrative rules..."), and Workers' `fetch` sends none. The refusal body is plain text, so `failureDetail` (which assumed JSON) logged an empty message and a blank `needs`; that is why D35/D36 read it as a token-permission problem and rotated the token twice for nothing. A real permission failure is JSON (`Resource not accessible by personal access token`) with `x-accepted-github-permissions` filled in. Because the D36 cron backstop reuses the same `dispatchProcessPendingWorkflow`, it failed identically, so jobs only ran on GitHub's own unreliable schedule (waits of 10 min to 3 days in `upload_jobs`). Fix (`lib/github-dispatch.ts`): send `User-Agent: private-school-worker`, `X-GitHub-Api-Version` and `Content-Type`; read the error body as text and parse it defensively (JSON message or raw text, truncated); log `github_dispatch_ok` on success. Tests: `test/github-dispatch.test.ts` (User-Agent present, endpoint, plain-text and JSON refusals logged, no token in logs, no fetch without a token). Verified live after deploy: the next Worker cron (20:50 UTC) logged `github_dispatch_ok` and a `workflow_dispatch` run of process-videos started within 1s, so the existing `GITHUB_DISPATCH_TOKEN` secret was fine all along. Still worth a look on the next upload: the primary path (`POST /admin/videos/:id/uploads/complete`) should log `github_dispatch_ok` and start a run in seconds; the cron path is proven, the primary path shares the same function. Retention note (owner question, same day): raw uploads in `raw/{id}/source.mp4` are never deleted by the Worker, the processor (it only removes its local runner copy) or any workflow; the only bucket lifecycle rule is the default 7-day abort of INCOMPLETE multipart uploads. R2 holds the single copy, with no versioning, so delete the local original only after the job is `queued`/`ready` and the R2 object size equals the local size; a second copy of valuable raws is advised, and the old ENAM bucket should not be deleted before checking it holds raws the APAC bucket lacks |
| D49 | Payment notice through the shared admin bot (admin-router) and numbers-only txn id (owner request, 2026-12-18) | (1) The "Payment Request Received!" notice (video payment and top-up) is no longer sent by the main bot. The Worker sends it through the shared admin bot WITHOUT holding that bot's token: the service binding `ROUTER` calls admin-router `POST /relay/ps` (header `x-relay-secret`), and the router, which owns the token, calls Telegram (relay allowlist: sendMessage, editMessageText, answerCallbackQuery; wrong secret = 404). It goes to every id in `ADMIN_IDS`, with buttons `ps_ok:<id>` / `ps_no:<id>`. That bot's webhook is the admin-router Worker, which matches the `ps_` prefixes and forwards the tap to `POST /api/telegram/admin-actions` with `SECRET_PS` (= this Worker's `ROUTER_HANDLER_SECRET`; one secret covers both directions). The Worker checks the header secret (wrong or missing = 404), checks `ADMIN_IDS`, applies `decideTopup` (idempotent), answers the tap and edits the notice through the SAME shared bot (it owns the message), and tells the paying user through the main bot. With no `ROUTER` binding or no `ROUTER_HANDLER_SECRET` nothing is sent and it never falls back to the main bot; admins still have the dashboard queue and `/pending` (main bot, `tc:`/`tr:`). Why a relay and not a copied token: Cloudflare never returns a secret's value, so the token could only be re-typed into a second Worker; with the relay it exists in exactly one place. (2) New text: header line, then `Account: <first name> {@username} (<tg id>)` (name or username skipped when unknown). `/pending` keeps the list format without the header. (3) KBZ Pay / Wave txn id: digits only, 4-64 long. The Worker enforces it (`txn_digits_only` for non-digits, `bad_txn_id` for empty/length) because the client is untrusted; the mini app box uses a numeric keypad, strips anything else and shows the alert "Number သာ ထည့်ပါ" (whitespace is dropped silently; one alert per 1.5s). Old letter-style txn ids are no longer accepted for top-ups (the legacy `/api/pay` entitlement path is unchanged). Open items, not scheduled: the legacy entitlement notice (`cf:`/`rj:`) still uses the main bot; Burmese digits (၀-၉) are rejected rather than converted; verify the native alert on device (Telegram WebView). |
| D51 | Client tracking: visits, slow and failed boots, network failures (owner request, 2026-12-19) | Nothing on the phone side was measured before, and the Worker cannot see requests that never arrive. New: an inline beacon script first in `index.html` (it runs even if the bundle, the font CSS or telegram.org never load) sends `boot`, `ready` (with boot->ready ms), `slow_boot` after 10 s (says which of font CSS / font file / telegram.js / app bundle finished), `res_fail`, `js_error`, `boot_error`, `api_fail` to a new public `POST /track` (text/plain body so no CORS preflight; max 10 events and 4 KB; strict whitelist; query strings stripped so stream tokens cannot leak; per-IP limiter; always 204). Failed or offline sends queue in localStorage (max 20) and go out on the `online` event or the next visit with their real age (`late = 1`). Stored in D1 `client_events` (0017) in one batch per request, purged after 30 days by the existing cron; no new binding, no secret. D1 chosen over Workers Analytics Engine because AE needs a dashboard opt-in that could fail the deploy and the owner already queries D1; revisit if volume grows. `docs/tracking.md` holds the event list, limits and ready-made SQL. Open items, not scheduled: (1) a page that never loads cannot report itself; (2) no admin dashboard card yet, queries only; (3) no backup-domain failover for the beacon; (4) verify offline queue and `slow_boot` on a real Telegram WebView; (5) ~6 KB (2.6 KB gzip) added to `index.html`. |
| D52 | GitHub cron backstop cut from every 2h to once a day (owner decision, 2026-12-19) | Run history showed idle `schedule` runs of about 2-3 min each, 12 per day (~900 min/month) with no video to process. Dispatch works since D48 and the Worker cron retries a lost dispatch (D36), so the GitHub `schedule` is a third safety net only. Now `17 3 * * *` (UTC). Upload never uses Actions minutes: the browser PUTs parts straight to R2 |
| D53 | Profile cards: name + star rating under the picture, pulsing red "On Show" pill beside the name (owner pick: option C, 2026-12-19) | `ProfilesHome.vue`: card = thumbnail + meta row. A profile that is On Show gets a thin red outline on the thumbnail and a pulsing "On Show" pill next to its name. Rating and On Show are UI-only seeds from `getProfileSocialStats` (`socialSeed.ts`, stable per profile id); real `rating`, `ratingCount`, `onShow` on `ProfileGroup` win once the server sends them. Before production: set `SOCIAL_PROOF_CONFIG.seedOnShow` to false or feed real data. Animation is off under `prefers-reduced-motion` |
| D54 | "On Show" rotates per visit: 2 profiles at a time, different ones next visit (owner request, 2026-12-19) | `pickOnShow` in `socialSeed.ts`: every profile gets one turn per cycle, and two back-to-back visits never share a profile when there are at least 4 profiles (with 2-3 profiles overlap is unavoidable). State lives in `localStorage` key `ps_on_show_v1` (per device); the pick is fixed for the whole page load. New profiles join the pool automatically. A server-sent `onShow` on any profile switches the rotation off. UI-only: set `SOCIAL_PROOF_CONFIG.seedOnShow` to false before production |
| D55 | Video titles editable from the dashboard at any time (owner request, 2026-12-19) | `PATCH /admin/videos/:id/title {title}` (admin session, trimmed 1-200 chars, same rule as create). Works for draft, processing, ready and published videos. Only the display title changes: the id/slug and all R2 keys stay, so shared links and processing are unaffected. Dashboard: "Title ပြင်ရန်" button on each video row opens an inline editor (Enter saves, Esc cancels). The mini app catalog is not edge-cached, so a new title shows on the next catalog load; Telegram notices already sent keep the title they had |
| D56 | On Show profiles: breathing glass play toggle on every video poster (owner pick: option C, 2026-12-19) | `CatalogView.vue` gets `onShow` (from `App.vue` `selectedOnShow`, same rule as the On Show pill: socialSeed rotation or server `onShow`). When true, each poster with an image shows the player's own 52px glass toggle (same `play` icon) in the centre, its surface slowly warming to red and back (2.6s). It is decoration only (`pointer-events: none`): the whole card is the tap target and opens the video, so nothing new to maintain. `prefers-reduced-motion` gets a static red tint. The "Resume ဆက်ကြည့်" text in `PromoSpotlight.vue` is only a benefit bullet, not a button, and is unchanged |
| D57 | Dashboard: profile picture from the clipboard (owner request, 2026-12-19) | `apps/admin/src/clipboardImage.ts`. New profile: "Clipboard ကနေ ထည့်မယ်" button (Clipboard API, one browser permission prompt) or plain Ctrl+V anywhere in the profile panel; the image shows as a preview before the profile is created. Existing profile: a "Clipboard" button next to "ပုံပြောင်း" replaces the picture at once. Ctrl+V with text only keeps its normal behaviour (name field still pastes text). Every image (clipboard or file picker) goes through `fitProfilePic`: kept as is when it is jpeg/png/webp/gif under 5 MB (the worker rule), otherwise downscaled to a max side of 2000 px and re-encoded as JPEG (transparent areas flatten to white). No worker change |
| D58 | Dashboard Tracking and Users tabs (owner request, 2026-12-19) | The owner reads tracking data and user status in the dashboard, not in SQL. The page now has three tabs under the always-visible payments queue: Content (everything that was there), Users, Tracking. The queue stays above the tabs on purpose, because a pending payment times out in 10 minutes and must not be missed from another tab. Content stays mounted (`v-show`) so a running upload survives a tab switch; the other two mount on first open; the open tab is kept in the URL hash. New read-only endpoints `GET /admin/tracking?hours=1|6|24|72|168&tz=&ev=` (visits, boot success %, unique users, median/p90 load time, per-day and per-domain success, grouped failures, newest 60 events, filterable) and `GET /admin/users?q=&filter=all|buyers|banned&limit=&offset=` (summary cards, search by id / @username / name with LIKE wildcards escaped, newest first, 25 per page, per-user balance, confirmed top-ups, active/pending videos, last watch). Each is ONE D1 batch (one round trip to the far database), admin-auth only, parameters whitelisted. Tracking refreshes every 30 s only while its tab is open. No ban/unban or balance buttons yet: the tab only shows status. Open items, not scheduled: (1) users are sorted by join date, not last activity; (2) no per-user drill-down page; (3) no export; (4) verify layout on the owner's phone. |
| D59 | Dashboard: payment info gets its own Payment tab (owner request, 2026-12-19) | The "ငွေလွှဲ Top Up အချက်အလက်" form (KBZPay / WavePay name and number, instructions) was in the Content tab; the owner does not want it there. It now sits in a fourth tab, Payment, between Content and Users (`#payment` in the URL). Only the template block moved: its state, loading and the `PUT /admin/settings/payment` save stay in `App.vue` and behave as before, and the block stays mounted (`v-show`) like Content. The pending-payments queue (confirm / reject) is a different thing and stays above all tabs. Open item, not scheduled: the Payment tab could become its own component if more payment settings arrive. |
| D60 | Thumbnail preview clip for On Show rooms (owner request, 2026-12-20) | New videos only. Dashboard new-video form: "Thumbnail clip" start (seconds like `85` or player time like `1:25`; empty = no clip) + length 3-6 s (default 4); picked by the owner from an external player, no extra upload. Stored on the draft (`clip_start_sec`, `clip_len_sec`, migration 0018). The processor cuts it from `full` (`-ss` before `-i`, silent, short side 360, H.264 main, CRF 30, maxrate 900k, faststart, ~100-400 KB, hard cap 2 MB), clamps the window inside the real duration, uploads `clip/<id>.mp4` and reports `clip_key` on complete; any clip problem is logged and skipped, it never fails the job. Public `GET /clip/:id` (published only, like `/poster`) honours Range with 206 because iPhone WebViews will not play a video from a server that ignores it. Catalog adds `clipUrl` (null for older videos). Mini app `ThumbClip.vue`, only in On Show rooms: phones play while the card is at least half on screen, desktop plays on hover, the file attaches only when the card is within 300 px of the viewport, at most 2 clips play at once, Save-Data and reduced-motion keep the poster, the poster stays under the clip until it is really playing, and the whole card stays the tap target. Clips are cut for every new video that has a pick; whether one shows is decided only by On Show at view time, so the rotation (D54) needs nothing extra. Dashboard row shows `clip 1:25+4s ✓` (or ✗ if the cut failed) |
| D61 | Off Show rooms are closed (owner request, option C, 2026-12-20) | Inside a profile room that is not On Show, every video the user has not bought is closed: its poster is blurred under a grey "Off Show" tag and "The show is over now, but maybe you'll catch it next time.", and tapping it does nothing. Profile pictures on the grid are unchanged and the room can still be entered. Videos in state `active` or `pending` stay openable. All entry points in `CatalogView.vue` go through `openVideo()`; the promo, sticky Unlock button and "More Videos" upsells are hidden while the room is closed. `SOCIAL_PROOF_CONFIG.lockOffShowRooms` switches it off, and it only applies while On Show is known (seedOnShow on, or server `onShow`). UI-level only: On Show is still the per-device rotation (D54) and "All Videos" is not a room, so it can be bypassed until the server decides On Show and enforces it (next step) |
| D62 | On Show is decided by the server and enforced (owner request, option A, 2026-12-20) | Replaces the per-device random of D54 for real. Migration 0019: `settings.on_show_enabled` / `on_show_count` and table `user_on_show`. A login is a visit: `rotateOnShow` picks this user's rooms (profiles with a published video) with the D54 rule, each room once per cycle and no repeat back to back when enough rooms exist. `GET /api/videos` returns `onShowEnabled` and a per-profile `onShow` (read in the same D1 batch, a repair write only when the row is missing or stale, e.g. the owner changed the count or a room vanished). Closed rooms are enforced on the server: `POST /videos/:id/play` (even the preview), `POST /api/pay` and `POST /api/stars/orders` answer `403 show_over` unless the user already bought the video (`active`) or has a payment waiting (`pending`); videos with no room are never closed. Dashboard: "On Show rooms" card (switch + count 1-50, `GET/PUT /admin/settings/on-show`); off = every room open and no On Show UI. Mini app follows the server (`setServerOnShowEnabled`); the seeded rotation is only a fallback for an older server. Fixes a D61 bug: the "All Videos" group is not a room and is never closed. Known limit: a user can reopen the app to rotate their rooms (every login is a new visit, as specified) |
| D63 | Replaced profile pictures show at once (owner request, 2026-12-20) | `/profile-pic/:id` never changed its URL and is cached for an hour (browser, Telegram WebView, Cloudflare), so a new picture kept showing the old one. Every upload already gets a new object key; `profilePicUrl()` (`lib/profile-pic.ts`) now puts a short hash of the key in the URL (`/profile-pic/:id?v=...`) in the catalog, the admin profile list and the payments queue. The route ignores the query, so nothing else changes |
| D64 | Per-video landscape fullscreen (owner request, 2026-12-21) | Wide videos leave empty bars under the picture when a phone held upright goes fullscreen. Migration 0020: `videos.fs_orientation` `'auto'` (default, every existing video, behaviour unchanged) or `'landscape'`. Dashboard button "Landscape FS: ON/OFF" per video, any status, via idempotent `PATCH /admin/videos/:id/fs-orientation {fsOrientation}` (sends the wanted value, not a flip). Exposed to the mini app as `fsOrientation` in `GET /api/videos` and `POST /api/videos/:id/play`. **View-only: the video, blur proxy, HLS and processor are never touched.** Part 1 = flag + API + dashboard. Part 2 (mini app, next): in fullscreen lock landscape (Telegram `lockOrientation`, then `screen.orientation.lock`, else today's fullscreen), always unlock on exit/back/close; in landscape fullscreen the controls, preview seconds and pay UI overlay the video (tap shows, tap hides, auto-hide after 4 s, never while paused or dragging the seek bar, pay UI never auto-hides). Verify on device (Android + iOS WebView). **Part 2 revised (2026-12-21, after on-device test):** Telegram cannot rotate the phone from a mini app (`WebApp.lockOrientation` freezes the CURRENT mode only, there is no landscape parameter; the WebView `screen.orientation.lock` is unreliable and absent on iOS), so the orientation-lock attempt was removed. A flagged video now opens immersive with NO fullscreen tap and the fullscreen button is hidden: with the phone upright the whole player is laid out as a landscape box and turned 90 degrees by CSS (`PlayerView.vue`: `pseudoActive`, `pseudoStyle`), the viewer tilts the phone to match; when the viewport really is landscape the rotation switches off and the player fills the screen (class `theatre`). Direction button (remembered in localStorage, default 90 = picture top on the right edge). Telegram `requestFullscreen()` (Bot API 8.0+, only when WE switched it on) and `disableVerticalSwipes()` run while a flagged video is up and are always undone on leave. Safe-area insets are remapped to the turned sides; the seek bar reads the pointer along the screen Y axis while turned; stage size uses layout size, not the turned bounding box. A 3.5 s \"tilt your phone\" hint is drawn unrotated via Teleport. Controls: tap the picture shows/hides (never toggles playback, D28), 4 s auto-hide that never runs while paused or dragging the seek bar, the pay wall is never auto-hidden and the bar floats above it so Back stays reachable. Verify on device (Android + iOS): rotated layout, both directions, auto-rotate phones (rotation must switch itself off), Telegram header/notch insets, swipe-down no longer closes the app. |
| D65 | Profile pictures are always small WebP (owner request, 2026-12-21) | Old pictures were uploaded as-is when under 5 MB: 20 profile pics, about 13.8 MB in R2 (up to 1.96 MB each) for a tile shown at 56-170 px. `fitProfilePic()` (admin, `clipboardImage.ts`) now re-encodes every picture in the browser to WebP, long side at most 512 px, quality 0.85 (then 0.7, 0.5), keeping transparency; every entry point (file picker, Clipboard button, Ctrl+V, new profile, per-video buttons) goes through it, so there is no action and no setup. A small WebP is returned untouched (idempotent), a tiny JPEG/PNG that WebP would enlarge stays as is, an animated GIF becomes a still frame, and a browser without a WebP encoder falls back to the old downscaled JPEG. The worker is unchanged in what it accepts and still validates type and size itself. Every pic URL carries `?v=<hash of the object key>` (D63) and each upload makes a new key, so `GET /profile-pic/:id` is now `Cache-Control: public, max-age=31536000, immutable`. Pre-D65 pictures: one-time "ပုံဟောင်း N ခု WebP ပြောင်းမယ်" button in the dashboard Profile panel fetches each non-WebP pic, converts it with the same function and replaces it through `PUT /admin/profiles/:id/pic` (old object deleted); it lists only non-WebP pics, so it disappears when done. Typical result is 20-60 KB per picture (estimate, not measured). Verify on device: WebP encode in the owner browser (Edge/Chrome) |
| D66 | Admins skip Off Show and the content guard (owner request, 2026-12-21) | Admins could not open a closed (Off Show) room, so they could not check a video there, and the mini app's content guard got in the way of their own screenshots and copy. `isRoomClosedForUser` (`lib/onshow.ts`) never closes a room for an id in `ADMIN_IDS` (`config.ts`: 2 ids), so play, pay and Stars order all work for admins; the id comes from the verified session, never from the client. `POST /api/auth` and `GET /api/me` return an additive `isAdmin`; the mini app then passes `adminBypass` to the catalog (no Off Show cover, cards open) and calls `setContentGuardEnabled(false)` (selection, copy and long-press media work again; CSS class `guard-off`). Normal users are unchanged. **Screenshots:** the mini app never blocked them and Telegram's WebApp API has no such method (runbook §12). The block, when it happens, comes from Telegram's own chat-level protection (Android marks protected chats as secure windows, so the screenshot comes out black), not from our code. Bot messages to admins were already unprotected (D40). Verify on device. |
| D67 | Price chip opens the pay page (owner request, 2026-12-21) | The price under the player was a passive chip. It is now a pink button at the chip's original size (`price-btn`, invisible 44px touch area): it opens the pay page for this video; a pending payment opens the waiting screen; a wallet that already covers the price opens the paid-show wall instead, so nobody transfers money twice. Verify on device. |
| D68 | Paid Show reminder in the last 40s of the preview (owner pick: option C "Live Island", 2026-12-21) | `ShowTicket.vue`, English copy. Under the player: name, countdown, progress bar, Buy Ticket button. Full screen: a small two-row card (text, then Buy) just above the Back button, clear of the AV-LIVE logo, that stays when controls auto-hide. Countdown follows the video position; chime (`lib/chime.ts`) and haptic once per video; the amber Preview chip hides while it shows. Buy uses the D67 path. Verify on device, including sound on iOS. |
| D69 | Profile grid sometimes uneven and scrolling sideways (owner report, 2026-12-21) | Cause: `1fr 1fr` is `minmax(auto, 1fr)`, so a long nowrap name plus the On Show pill widened its column. It looked random because On Show rotates per login (D62). Fix: `repeat(2, minmax(0, 1fr))`; the name truncates with an ellipsis. Reproduced and verified in headless Chromium at 360/393/412px; verify on device. |
| D70 | Mock active-viewers chip moves in small steps (owner request, 2026-12-21) | Every 10s it walks 20-80 up or down inside 150-3,000 (was a new random number each time), and keeps its value per video while the app is open. Still MOCK data (D44). |
| D71 | Pay page shows an order card (owner pick: option B, 2026-12-21) | Replaces the one-line title with a 56x72 thumbnail (hover clip when the video has one, else the poster, else an icon), a two-line title and the price. Video mode only; Top Up is unchanged. Verify on device. |
| D72 | Truly Free videos, AI-Generation only (owner request, 2026-12-22) | No price, no blur gate. At 90% watched the video closes for that viewer (Off Show + countdown) for 24h from completion. Ignores room rotation. Admins never lock. AI uploads require a declaration (no real person's likeness, adults only). Completion is client-reported: accepted for free content. Verify on device. |
| D73 | Logo Horizontal slider goes to 100 (owner request, 2026-12-22) | Lets the glass logo sit on the left side. 0 = right edge; (100 - width) or more = left edge. Migration 0022 rebuilds the column's CHECK and keeps saved values. |
| D74 | FREE mark on profile cards (owner request, 2026-12-22) | Under the label chip. Shown while the profile has a free video the viewer can watch now; hidden during their 24h lock. |

---

## 2. Architecture

```
Telegram client
   |  opens mini app (menu button)
   v
Mini app (static, Cloudflare)  --->  Worker API  --->  D1 (users, videos, entitlements, progress)
   |                                    |  \
   |  <video> x2 (full + blur)          |   ---> R2 (full/{id}.mp4, blur/{id}.mp4, posters)
   |        Range requests              |
   +----------------------------------> Worker /stream/*  (signed token, byte-limit enforced)

Telegram Bot (webhook -> same Worker)
   - sends admin a "Confirm / Reject" message for each pending payment
   - notifies the user after confirm
```

Components

- `apps/web`: mini app (Vue 3 + Vite, TypeScript)
- `apps/worker`: API + streaming + bot webhook (TypeScript, Workers)
- `scripts/`: video preparation and seeding
- `db/`: D1 migrations

---

## 2b. Multi-bot (ids only, no tokens)

- Main bot = `BOT_TOKEN` (admin commands, payment alerts, `/sync_menu`). Extra bots exist only as an **allowlist of bot ids** in table `bots`. We never ask for, store, or use their tokens, and we never call Telegram for them: their webhooks and menus belong to the systems that already run them.
- `/add_bots <bot_id> [@username]` (both admins, main bot only, one bot per line, max 20 live bots including main). The reply gives that bot's mini app url: `<origin>/?b=<bot_id>`. The owning system points its menu button or inline `web_app` button at that url.
- `/bots` (ids, status, user counts, urls), `/remove_bot <bot_id>` (disables our side only, Telegram is not called).
- Login: the mini app reads `b` from its url and sends `{ initData, botId }` to `/api/auth`. For an extra bot the Worker verifies Telegram's **Ed25519 signature** over `"<bot_id>:WebAppData\n" + fields` with Telegram's public key (third-party validation), then checks the id is registered and active. The main bot still uses the token hash.
- Why ids are safe: Telegram signs the bot id into initData, so a stranger's own bot cannot borrow a registered id.
- Users stay one row per Telegram id; `first_bot_id` / `last_bot_id` record where they came from.
- Notifications (payment confirmed or rejected) are best effort through the main bot. The mini app also polls the payment state, so a missed message never blocks the unlock.
- Self-test: when an admin logs in through the main bot, `/api/auth` also returns `diag.signature` (`ok` or the reason). It proves Telegram's real signature passes before any extra bot relies on it. Verify on a real device before adding bots in production.
- `/sync_menu` re-registers the main bot's command menus (public and per admin) and checks its webhook.

---

## 3. Data model (D1)

```sql
CREATE TABLE users (
  tg_id            INTEGER PRIMARY KEY,
  username         TEXT,
  first_seen_at    INTEGER NOT NULL,
  age_confirmed_at INTEGER,
  is_banned        INTEGER NOT NULL DEFAULT 0,
  balance_mmk      INTEGER NOT NULL DEFAULT 0   -- migration 0007: wallet balance (MMK)
);

CREATE TABLE videos (
  id            TEXT PRIMARY KEY,          -- slug
  title         TEXT NOT NULL,
  price         INTEGER NOT NULL,
  currency      TEXT NOT NULL DEFAULT 'MMK',
  duration_sec  INTEGER NOT NULL,
  preview_sec   INTEGER NOT NULL,
  preview_bytes INTEGER NOT NULL,
  full_key      TEXT NOT NULL,
  blur_key      TEXT NOT NULL,
  poster_key    TEXT,
  profile_id    TEXT REFERENCES profiles(id),  -- migration 0008: NULL = unassigned ("All Videos")
  is_published  INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

-- migration 0008: profile-first grouping (pic served like posters, profiles/{id}-{rand}.{ext})
CREATE TABLE profiles (
  id         TEXT PRIMARY KEY,          -- slug + random suffix, same scheme as videos.id
  name       TEXT NOT NULL,
  pic_key    TEXT,                      -- R2 key, NULL until a pic is uploaded
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX videos_profile_published
  ON videos (profile_id, is_published, created_at DESC);

CREATE TABLE entitlements (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id        INTEGER NOT NULL REFERENCES users(tg_id),
  video_id     TEXT NOT NULL REFERENCES videos(id),
  status       TEXT NOT NULL CHECK (status IN ('pending','active','expired','rejected')),
  txn_id       TEXT NOT NULL UNIQUE,       -- normalized: trimmed, uppercased
  amount       INTEGER NOT NULL,
  created_at   INTEGER NOT NULL,
  confirmed_at INTEGER,
  confirmed_by INTEGER,
  started_at   INTEGER,                    -- first full playback
  expires_at   INTEGER                     -- started_at + 24h
);

-- one open (pending or active) entitlement per user per video
CREATE UNIQUE INDEX one_open_entitlement
  ON entitlements (tg_id, video_id)
  WHERE status IN ('pending','active');

-- migration 0007: wallet top-ups (manual KBZPay/WavePay txn, admin-confirmed)
CREATE TABLE topups (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id       INTEGER NOT NULL REFERENCES users(tg_id),
  bot_id      INTEGER,
  amount_mmk  INTEGER NOT NULL CHECK (amount_mmk > 0),
  txn_ref     TEXT NOT NULL UNIQUE,        -- normalized like entitlement txn_id
  status      TEXT NOT NULL CHECK (status IN ('pending','confirmed','rejected')),
  created_at  INTEGER NOT NULL,
  decided_at  INTEGER,
  decided_by  INTEGER
);

-- migration 0007: audit ledger. Every balance change writes one row here;
-- balance_mmk must always equal SUM(amount_mmk) for the user.
CREATE TABLE wallet_entries (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  tg_id             INTEGER NOT NULL REFERENCES users(tg_id),
  kind              TEXT NOT NULL CHECK (kind IN ('topup','purchase','refund','adjustment')),
  amount_mmk        INTEGER NOT NULL,       -- signed: topup/refund +, purchase -
  balance_after_mmk INTEGER NOT NULL,
  ref_type          TEXT NOT NULL,          -- 'topup' | 'entitlement' | 'buy_compensation' | 'manual'
  ref_id            INTEGER NOT NULL,
  created_at        INTEGER NOT NULL
);

-- migration 0007: payment method info shown on the mini app Top Up screen.
-- Owner edits these from the admin dashboard (Payment Settings). No wrangler var.
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,              -- kbz_label, kbz_number, wave_label, wave_number, payment_instructions
  value      TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE progress (
  tg_id        INTEGER NOT NULL,
  video_id     TEXT NOT NULL,
  position_sec REAL NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (tg_id, video_id)
);
```

---

## 4. Worker API

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/auth` | Verify Telegram `initData`, return short-lived session |
| GET | `/api/videos` | Catalog with per-user state (locked / pending / active / expired); additive `profiles[]` groups (D15) + synthetic `__all__` group for unassigned published videos; flat `videos[]` kept for back-compat |
| GET | `/profile-pic/:id` | Profile picture (public, poster-style; 404 when profile/pic missing) |
| GET/POST | `/admin/profiles` | List/create profiles (admin dashboard, password session) |
| PUT | `/admin/profiles/:id/pic` | Upload/replace profile pic (multipart, ≤5MB, image types only) |
| POST | `/api/videos/:id/play` | Return signed full + blur stream URLs, resume position, window info |
| GET | `/stream/:id/full?t=` | Range stream of the full file (byte-limited without entitlement) |
| GET | `/stream/:id/blur?t=` | Range stream of the blurred proxy (no audio) |
| POST | `/api/pay` | Buy from balance: deduct price atomically, create `active` entitlement (402 `insufficient_balance` carries `balanceMmk` + `priceMmk`) |
| POST | `/api/topups` | Create pending top-up (amountMmk 1,000–1,000,000 + txn id), notify admins |
| GET | `/api/topups/:id/state` | Poll top-up state (ownership-scoped) |
| GET | `/api/wallet` | Balance, `paymentInfo`, latest top-up |
| GET/PUT | `/admin/settings/payment` | Payment info read/write (admin dashboard; DB-backed) |
| GET | `/api/videos/:id/state` | Poll entitlement state (3-5 s while pending; legacy rows) |
| POST | `/api/progress` | Save playback position |
| POST | `/tg/webhook/:secret` | Bot webhook: admin Confirm / Reject callbacks |

---

## 5. Streaming design

### 5.1 Files per video

- `full/{id}.mp4`: original, remuxed with `+faststart` so `moov` sits at the start
- `blur/{id}.mp4`: smooth blur proxy (Option A) — crush to 80px short side, back out to ≤480px short side, `gblur=sigma=18`, slightly darkened/desaturated, **no audio**, same duration/fps/aspect as the full file (processor `buildBlurArgs`)

### 5.2 Token

`<video>` elements cannot send auth headers, so stream URLs carry a short-lived
signed token:

```
t = HMAC-signed { u: tg_id, v: video_id, k: 'full' | 'blur', lim: bytes | null, exp }
```

- TTL 2-5 minutes, the client refreshes through `/play` before expiry
- `lim = preview_bytes` for users without an active entitlement
- `lim = null` for active entitlements
- `exp` never exceeds the entitlement `expires_at`
- Entitlement is checked once when the token is issued, not on every Range request

### 5.3 Worker behavior

- Parse `Range`, clamp the end to `lim` when present, answer `206` with correct `Content-Range`
- Requests starting beyond `lim` get `416`
- `Cache-Control: private, no-store` on all stream responses
- Blur stream requires a valid token but no entitlement

### 5.4 Player behavior

- Two stacked `<video>` elements: blur (bottom), full (top)
- Before `preview_sec`: full plays, blur is idle
- At `preview_sec`: pause full, seek blur to `currentTime`, hide full, show blur, open the payment sheet
- Payment confirmed: seek full to the blur's `currentTime`, hide blur, resume
- Audio exists only in the full file, so the preview-to-blur switch is silent by design
- No user seek bar (D15): users cannot skip forward/back; only internal seeks (resume position, preview-boundary layer sync) move the playhead. No native controls
- No per-user watermark overlay (D15 — removed). A brand watermark (logo + host, not per-user) alternates left/right: D39
- Fullscreen toggle (top-right over the stage): element requestFullscreen, iOS `webkitEnterFullscreen` fallback, theatre-mode fallback where the API is unavailable (Telegram WebViews vary — verify on device)

### 5.5 `preview_bytes`

- Initial: `size * preview_sec / duration * 1.05` (5% margin for VBR)
- Hardening (phase 6): exact byte offset of the keyframe at `preview_sec` through `ffprobe`

---

## 6. Payment and entitlement lifecycle

### 6.1 User flow

> Wallet model (owner decision, 2026-12-09): users hold an MMK balance.
> Top-ups are manual (KBZPay/WavePay txn id + admin Confirm/Reject in the bot);
> buying a video deducts the price from the balance instantly. This supersedes
> the original per-video txn flow. Legacy pending entitlements from the old
> flow still derive and decide normally.

Top-up:

1. User opens Top Up (catalog balance chip or the buy sheet)
2. User sends money to the KBZPay/WavePay number shown (admin dashboard settings)
3. User enters amount (1,000–1,000,000 MMK) + txn id, submits
4. Mini app polls `/api/topups/:id/state` while the admin checks the wallet app
5. Admin taps Confirm (`tc:<id>`) or Reject (`tr:<id>`) in the bot; balance is
   credited exactly once on confirm, user is notified with the new balance

Buy:

1. Preview ends, blur continues, payment sheet opens (price vs balance shown)
2. Balance sufficient: tap buy → price deducted atomically, entitlement active
   immediately, blur removed, playback resumes (when the top-up was started
   from the player, confirm triggers an automatic buy)
3. Balance insufficient: the sheet routes to Top Up with the shortfall pre-filled

### 6.2 State machine

```
topup:   (none) --submit--> pending --admin confirm--> confirmed (balance += amount)
                             \--admin reject--> rejected

buy:     balance -= price --> active --first full play--> active(window running) --24h--> expired

legacy:  (none) --pay--> pending --admin confirm--> active ...   (pre-wallet rows only)
```

### 6.3 24h window rules

- `started_at` is set on the first full-stream token request after confirm
- `expires_at = started_at + 24h`
- An active entitlement that was never played does not expire (assumption A1, see section 10)
- After expiry the video returns to locked state. Progress is kept for a future purchase
- During the window the user can watch, pause, and resume freely

### 6.4 Abuse controls

- `txn_ref` is globally unique across topups and legacy entitlement txn ids, and normalized before the unique check
- The conditional debit (`UPDATE ... WHERE balance_mmk >= price`) is the overdraw gate — concurrent buys cannot drive the balance negative
- Every balance change writes one `wallet_entries` ledger row; balance must always equal the ledger sum
- Top-up confirm/reject flip is guarded: exactly one decision applies, the credit happens once, a double-tap is a no-op reply
- Admin buttons are restricted to the admin Telegram id allowlist; the admin message shows user, amount, txn id so they can be matched against wallet history before tapping Confirm
- Rate limit top-up creation per user (1/min); buys are not rate limited
- Banned users get 403 on every money path (buy, top-up, wallet)
- One open entitlement per user per video (partial unique index)

---

## 7. Security model

| Threat | Mitigation |
|--------|-----------|
| Fake user identity | `initData` signature check (HMAC with bot token / Telegram Ed25519 public key) on every login → verified user id only. No `auth_date` age limit since 2026-12-10 (decision D14): a valid signature cannot be forged, so age adds nothing; the accepted risk is replay of a leaked string until secret rotation |
| Removing blur or popup in DevTools | Worker never sends paid bytes without an active entitlement |
| Sharing stream URLs | Token bound to user + video, short TTL |
| Replaying a txn id | `UNIQUE` on normalized `txn_id` |
| Fake admin confirm | Webhook secret in path, header secret token, admin id allowlist |
| Secrets in repo | `wrangler secret`, `.env` ignored, no secrets in logs |
| Concurrent sharing of one account | Accepted risk since D26 (2026-12-15): no concurrent stream limit; the user-id watermark is the only deterrent |
| Leaks by recording | Not preventable. Mitigation: side-alternating brand watermark overlay (D39; per-user overlay was removed by D15) |

---

## 8. Content operations

Per video, `scripts/process-pending.mjs` does this automatically since D24
(probe, then delivery re-encode unless the source already fits). The manual
equivalent for one file:

```
# 1. delivery encode (D24): short side <= 720, capped CRF, 2 s GOP, keyframe at preview_sec N
ffmpeg -i source.mp4 -map 0:v:0 -map 0:a:0? \
  -vf "scale='if(gt(iw,ih),-2,min(720,iw))':'if(gt(iw,ih),min(720,ih),-2)':flags=lanczos" \
  -c:v libx264 -preset medium -crf 23 -maxrate 1800k -bufsize 3600k \
  -profile:v high -level 4.1 -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 \
  -force_key_frames N -c:a aac -b:a 96k -ac 2 -movflags +faststart full.mp4

# 2. smooth blur proxy (no audio) — dims computed from the probed full file
#    (crush short side 80px, output short side <=480px; shown for 1280x720)
ffmpeg -i full.mp4 -an -vf "scale=142:80:flags=lanczos,scale=852:480:flags=lanczos,gblur=sigma=18,eq=brightness=-0.10:saturation=0.75,format=yuv420p" \
  -c:v libx264 -crf 30 -preset veryfast -pix_fmt yuv420p -movflags +faststart blur.mp4
```

Then upload both to R2 with `rclone` (S3 API, multipart), compute `duration_sec`
and `preview_bytes`, and insert the row into `videos`.

Blur strength is a visual call: check on 2-3 real videos before bulk processing.
Motion must stay readable while detail must not.

`scripts/prepare.sh` automates both commands and prints the SQL insert.

---

## 9. Phases

### Phase 0 — Foundation
- [x] Repo, TypeScript (lint/format still open)
- [x] `wrangler` config for Worker and D1 (R2 and static hosting come with Phases 3 and 5)
- [ ] Telegram bot created, webhook secret set
- [ ] Secrets set through `wrangler secret`
- [ ] Cloudflare ToS check for adult content on R2 / Workers / hosting. Owner decision 2026-12-07: not checked, proceed anyway (accepted risk). Keep assets and DB exportable.
- [x] Decide mini app UI language(s) (assumption A2): Burmese-first

### Phase 1 — Auth and data
- [x] D1 migrations (section 3): `db/migrations/0001_init.sql`
- [x] `initData` verification: `apps/worker/src/lib/telegram.ts`
- [x] Session issue and refresh: `apps/worker/src/lib/session.ts` (1h token, refreshable indefinitely — no absolute ceiling and no initData age limit; owner decision D14, 2026-12-10, supersedes the former 1h-initData / 12h-session limits)
- [x] Age confirmation (18+) stored: `POST /api/age-confirm`
- [x] Tests: 67 passing on real SQL (SQLite running the migration files). Typecheck clean.
- [x] D1 `private-school` created, `0001_init.sql` applied (migration tracked, so wrangler will not re-run it)
- [x] Repo connected in Cloudflare dashboard (Workers Builds): root `apps/worker`, deploy command `npx wrangler deploy`
- [x] Secret `BOT_TOKEN` set. `SESSION_SECRET` is optional now: the session key and webhook secrets are derived from `BOT_TOKEN` (initData is already keyed by it, so no new trust boundary)
- [ ] Verify with a real Telegram initData (Phase 5)

### Phase 2 — Content pipeline
- [ ] `scripts/prepare.sh` (faststart + blur + SQL output)
- [ ] R2 upload via `rclone`
- [ ] Seed 2-3 test videos
- [ ] Blur strength review on real material

### Phase 3 — Streaming
- [x] Token sign/verify
- [x] `/stream/:id/full` with Range + byte limit
- [x] `/stream/:id/blur`
- [x] `/api/videos/:id/play`
- [x] Test: unpaid user cannot read past `preview_bytes` by any Range request

### Phase 4 — Payments and admin
- [x] `/api/pay` and `/state` (call `notifyAdminsPending` after insert; store the caller's `bot_id` on the entitlement)
- [x] Admin Telegram message with Confirm / Reject buttons (`cf:<id>` / `rj:<id>`)
- [x] Webhook with path secret + header secret, hardcoded admin ids (`src/config.ts`), atomic idempotent decisions
- [x] User notification after confirm / reject
- [x] Admin commands: `/admin /pending /confirm /reject /user /ban /unban /stats`; public: `/start /whoami`
- [x] Multi-bot by id: `/add_bots`, `/bots`, `/remove_bot`, `/sync_menu`, signature login (migrations `0002`, `0004` applied to production)
- [x] `GET /tg/setup` registers webhook and command menus (only while `SETUP_ENABLED = "true"`; switch off after setup)
- [x] 24h window logic and expiry (window starts at first play; pay/state/catalog derive state consistently with lazy expiry on read)
- [x] Wallet model (owner decision, 2026-12-09; migration `0007`): `users.balance_mmk` + `topups` + `wallet_entries` ledger + DB `settings`
- [x] Top-up flow: `POST /api/topups` (1,000–1,000,000 MMK, global txn dedupe, 1/min rate limit), bot `tc:`/`tr:` buttons + `/tconfirm` `/treject`, exactly-once credit, user notified with balance
- [x] Buy from balance: `/api/pay` deducts atomically and activates immediately (402 `insufficient_balance`; synthetic `BAL-` txn ids); legacy pending rows still decide via `cf:`/`rj:`
- [x] Payment info (`GET/PUT /admin/settings/payment`) edited from the admin dashboard; `PAYMENT_INFO` wrangler var retired

### Phase 5 — Mini app UI
- [x] Mini app reads `b` from its URL and sends `botId` to `/api/auth` (multi-bot)
- [x] Design tokens, button system, SVG icon set (see `CLAUDE.md`)
- [x] Catalog screen
- [x] Profiles home: grid-first entry (D15 — tap profile → its videos → player; balance chip → top-up)
- [x] Player with dual video switch
- [x] Payment sheet (balance-aware buy) and Top Up page (KBZ/Wave info from API, amount + txn id)
- [x] Loading / waiting-for-admin state (top-up poll; auto-buy on confirm when started from player)
- [x] Resume flow after confirm
- [x] Expired and rejected states

### Phase 6 — Hardening
- [ ] Real device matrix: Android (several vendors), iOS (checklist ready in `docs/runbook.md` §12 — owner runs it)
- [ ] Verify screenshot/recording block inside the mini app WebView (research in `docs/runbook.md` §12 — device verification pending)
- [x] Exact `preview_bytes` through `ffprobe` (implemented by the local processor since Phase 2; verified in `scripts/process-pending.mjs`)
- [x] ~~Concurrent stream limit~~ built in phase 6, removed by D26 (2026-12-15)
- [x] Optional per-user watermark (mini app player DOM overlay showing viewer user id) — **removed by D15; a brand watermark came back as D39** (owner decision: no drifting watermark over video)
- [x] Abuse test: tampered tokens, Range probing, txn id replay, double confirm (extended suites; worker 180 tests green)
- [x] Load test on Range traffic (`scripts/load-range.mjs`; local wrangler-dev baseline run — production run is the owner's command in `docs/runbook.md` §11)

### Phase 7 — Launch and ops
- [x] D1 backup/export routine (`scripts/export-d1.mjs` + restore steps in `docs/runbook.md` §7)
- [x] Error and abuse monitoring (Worker logs, alerts) (observability on; log audit done; dashboard alert steps in `docs/runbook.md` §9)
- [x] Admin runbook (confirm, reject, refund, ban, add video) (`docs/runbook.md`)
- [ ] Soft launch with a small group (owner executes; checklist in `docs/runbook.md` §11)

---

## 10. Assumptions (flagged, change on request)

- **A1** Unplayed active entitlements never expire. Consider a long cap (for example 30 days) before launch.
- **A2** UI copy is Burmese first. Confirm before Phase 5.
- **A3** Prices are stored as integers in one currency per video (default MMK).
- **A4** Refunds are manual: credit the balance back with a `wallet_entries` ledger row (kind `refund`) plus the entitlement status change — see `docs/runbook.md` §5.

---

## 11. Known limitations and risks

- Screen recording and filming a second device cannot be prevented. Accepted.
- Screenshot/recording block inside the mini app WebView is unverified. Needs real-device testing. iOS support is likely weaker. (Research + device checklist: `docs/runbook.md` §12.)
- `preview_bytes` is exact since Phase 2: the processor derives it with ffprobe packet positions (`scripts/process-pending.mjs`).
- Token TTL means revocation lags by up to the TTL.
- Manual payment confirmation is the throughput bottleneck.
- Provider policy: Cloudflare may restrict adult content. Account action would take the whole service down. Keep an exportable copy of all assets and the database.
- Legal and payment-channel risk in the operating region is the owner's decision. Keep records proving every performer is an adult and consenting.

**D37 (2026-12-16): Telegram Stars.** 1 star = 80 MMK, prices round up and the remainder stays as balance. Orders live in `star_orders`; only `successful_payment` credits. `MANUAL_PAY_ENABLED="false"` hides KBZ/Wave. After deploy send `/sync_menu` once so the webhook receives `pre_checkout_query`. Open: admin refund command, `/terms`, device test (main and extra bots).

**D40 (2026-12-17): Admins exempt from `protect_content`.** Applies to new messages only. The mini app cannot block screen recording: it is a web page, and Telegram Android's bot WebView does not handle protected media (DRM), per its master source.

**D50 (2026-12-18): Content guard in the mini app.** No text selection, copy or cut, no long-press menu, no drag, and no image/video download popup inside the WebView. Done by CSS on the roots (`user-select`, `-webkit-touch-callout`), `pointer-events: none` on `img`/`video`, `controlslist="nodownload noremoteplayback"` plus PiP/remote-playback off on both player videos, and capture-phase `contextmenu`/`selectstart`/`dragstart`/`copy`/`cut` blockers in `src/lib/contentGuard.ts`. Inputs (amount, txn id) are exempt. UX deterrent only, not security: the Worker paywall stays the real control. Verify on device (Telegram Android and iOS WebView).

**D75 (2026-12-22): Token display and packs.** 1 token = 300 MMK. Ledger stays MMK (no migration). Pack bonus is applied by the Worker (`creditFor`). Coin: Heart Play. Top Up copy is English.

**D76 (2026-12-22):** Top up is two pages (packs, then payment). Animated token coin in the header balance chip. Card label chip moved to bottom-left, FREE to top-left.

**D77 (2026-12-22): Unlimited membership.** $25 = 115,000 MMK (4,600), 30 days, no auto-renew, stacks on renewal. Recognised by amount (no video). Members open every video, also Off Show rooms. `users.member_until` (migration 0023). Trust badges state only true claims.

**D130 (2026-12-28): Extra video placement fix + Move to Extra (owner bug report).** DayaFox's 'UNEXPECTED MOMENTS' was intended as an Extra video but went through the main Room upload form, so as the newest `kind='room'` video it took the room main place and nothing showed under the Off Show buttons. Owner rule restated: an extra video appears only under the profile while Offline, below the 3 buttons; it never takes the main room video's place. Migration 0039 converts that one row to `kind='extra'`, `ticket_tokens=35` (10,500 MMK ÷ 300), `clip_len_sec=3` (idempotent guard; no entitlements existed). New `PATCH /admin/videos/:id/kind {kind:'extra', tokenPrice?}` converts any eligible room video in admin forever: admin-only, idempotent if already extra, 409 for ticket/free/profile-less, token price explicit (1–1000) or derived `price/300` for exact MMK multiples else 400. Admin room-video cards get a "🎞 Move to Extra" button (eligible cards only) with an inline Burmese confirm panel (derived "= X tk" or token input); the upload form now heads "🏠 Room Video (အဓိက Show) Upload" vs "🎟️ Ticket Show Video Upload" with a warning that this form takes the room main place and Extra belongs in the Extra panel ("+ Add extra videos", jump button included); Profiles tab "+ Video" relabelled "+ Room Video". Mini app untouched — catalog/extra/OffShow logic was already correct. On-device check pending (DayaFox Offline → Videos tab below the 3 buttons).

**D129 (2026-12-28): Admin 👤 Profiles tab, link-tree style (owner pick A).** Search + profile rows with room/extra-video/extra-photo counts and showtime; expanding a profile shows the tree (room videos published/total + tk range, extra videos + token range, extra photos, pic/background state, showtime, bio/last-seen) with +Video / +Extra / Edit actions reusing the existing Content upload, ExtraMediaPanel and profile panel. Counts + bio/lastSeenAt added to `GET /admin/profiles` DTO (subqueries, tested). Content tab unchanged. On-device check pending.

**D128 (2026-12-28): Admin price chips.** MMK price inputs (upload form + free→paid price editor, now inline instead of window.prompt) show an immediate ⚠️ "မရဘူး Bro — 300 multiple ဖြစ်ရမယ်" alert with nearby valid amount chips (lo-300/lo/hi/hi+300, e.g. 5000 → 4500/4800/5100/5400) when the value isn't a whole-token multiple; tapping a chip fills the input. Valid multiples keep the "= X tk" hint. Shared `TokenPriceAlert.vue`. On-device check pending.

**D127 (2026-12-28): Admin test broadcast.** `POST /admin/lineup/broadcast/test` sends today's exact broadcast message (headliner photo/caption/button, payer variant) only to ADMIN_IDS, never touching the daily claim/sends tables; 🧪 Test to Admin button in the Lineup tab. Message construction shared with dispatch via `buildBroadcastMessage`. On-device check pending.

**D126 (2026-12-28): Daily Lineup + Room Stats + Broadcast (owner-approved plan).** On Show is now ONE global lineup per Asia/Yangon day (X = existing on_show_count, owner set 6 of ~32 rooms), replacing the D62 per-user login rotation — a broadcast can only announce a lineup everyone shares. Generation is lazy + deterministic from batched reads and persisted claim-safe (`daily_lineup`, migration 0038; cron also pre-generates): carry yesterday, drop weakest 1 (X<=4) or 2 by score (pay×10 + view×3 + tap), force-rest after 3 consecutive days, fill longest-rested first (never-shown first), poll winner pinned first and rest-exempt, entrants get NEW badge (Rooms home + Lounge Tonight). Room stats: authenticated deduped tap/view beacons (`POST /api/rooms/stat`, per user/day/room/kind, admins excluded) + server-side pay attribution in the purchase batch and legacy confirm (pass not attributed). Broadcast: 19:00–21:00 Yangon cron window, once/day claim + claim-first per-user sends (cap 100/run, resumes, no duplicates), main-bot audience (first/last bot id, non-banned), headliner photo + rotating caption templates, Enter Show button, never-payers still bonus-eligible get the first top-up line, payers don't. Admin 🔥 Lineup tab: today's lineup + scores, rested pool, manual swap override, broadcast now / force re-send, last broadcast status. Ticket rooms, bought/pass/membership bypass unchanged; On Show off = everything open as before. On-device + first real broadcast pending.

**D125 (2026-12-28): Showtime gets its own admin tab.** Owner found the D119 showtime field buried in the Content tab's selected-profile panel messy; the dashboard now has a 🕘 Showtime tab listing every profile with avatar, current time, time input, Save/Clear per row. Field removed from Content; worker endpoint unchanged. Admin typecheck/build green; on-device check pending.

**D124 (2026-12-28): My Shows bottom-nav tab (owner mockup A).** Step G, completing the agreed A-G feature sequence (referral excluded by owner: fake accounts/bots). Bottom nav gains a fourth tab (Rooms / Lounge / My Shows / Tokens, same top-level-only visibility). The list derives client-side from the catalog payload App already holds — no new endpoint, no extra fetch — with the catalog DTO gaining `owned`/`ownedExpiresAt` per video (own entitlement, distinct from pass/membership coverage folded into state/expiresAt) and top-level `memberUntil`. Individually bought paid + Ticket shows list soonest-expiry first with avatar, name (· Ticket suffix), ticking time left (green >3h, amber ≤3h, red ≤1h; bought-but-unstarted shows "24h starts when you watch"), Watch opens that exact video through the normal room path and Back returns to My Shows; expired rows drop on tick/refresh. Pass/membership coverage is a header banner with countdown, never list rows; empty state explains coverage when active, else Browse Rooms. Verified worker 530/530 (1 new owned-flag test), miniapp 21/21 (4 new derivation/format tests) + typecheck/build; on-device check pending.

**D123 (2026-12-28): First Top-Up Bonus x2 (owner mockup A Double).** Step E of the agreed feature sequence. The first confirmed token top-up (manual KBZ/Wave confirm or Stars, both credit paths in lib/wallet.ts) earns an extra percent of the credited amount — default 100% (x2 total, pack bonus included in the base), admin-editable 0..500 in the dashboard (settings `first_bonus_percent`, 0 disables and still consumes the claim, no retro-grant). Once per user ever: migration 0037 `users.first_bonus_at` is the claim, won by a guarded UPDATE that also requires never-topped-up under the D121 check-in definition (confirmed top-up / paid Stars order / 'topup' ledger), so pre-D123 payers are ineligible and concurrent confirms grant it once (a rival decided after this payment was created does not block; the atomic claim picks the winner). Bonus credits in the same balance update with its own `first_bonus` ledger row. Membership and legacy direct video payments earn no bonus but consume the claim (they count as topped up, check-in parity). UI: gold 🎁 FIRST TOP-UP x2 banner + per-pack "→ 2x Token / +x Token FREE" lines on the Top Up page and in-room sheet, only while server-eligible (`firstBonus` on GET /api/wallet); bot confirm message and an in-app toast announce the granted bonus. Verified worker tests incl. 8 new first-bonus tests, miniapp typecheck/tests/build, admin build; on-device check pending.

**D122 (2026-12-28): Top Tipper Leaderboard (owner placement A+B).** Step D of the agreed feature sequence. Real tips only, Asia/Yangon calendar week (Monday 00:00 to Sunday end, `lib/leaderboard.ts`). A: per-profile Top Fans top 3 panel above the public comments in the room (paid + Ticket), riding the comments payload (`topFans` on GET /api/videos/:id/comments, profile resolved in SQL — no extra round trip), refreshed after a successful tip via TipSheet `tipped` → player `refreshTopFans`. B: Lounge Top Tippers card, global top 5 + viewer's own rank and tk to reach the rank above (footer copy for #1 / not-yet-tipped). Names masked server-side (first 3 code points + ***; first_name, else username, else Guest; own row labelled You with isMe) — tg ids and full names never leave the Worker. Ties go to the earliest first tip of the week. Empty week hides both surfaces, no fake rows. Verified worker tests incl. 9 new leaderboard tests, miniapp typecheck/tests/build; on-device check pending.

**D121 (2026-12-28): Daily Check-in Streak (owner mockup A Lounge Streak Card).** Step C of the agreed feature sequence. Claim once per Asia/Yangon day in the Lounge (card above the Daily Poll: 7 day cells, today gold, Day 7 🎁), rewards on a repeating 7-day cycle, default 1,1,2,2,3,3,7 tk, admin-editable in the dashboard (settings `checkin_rewards`, 7 ints 0..100). A missed day resets to Day 1, Day 7 wraps to Day 1. Anti-abuse gate: users who have never topped up (no confirmed manual top-up, paid Stars order, or 'topup' ledger credit) collect only Days 1-3; a Day 4+ claim writes a gated row (migration 0036 `checkins.gated`) that advances/preserves the streak at 0 tk, and topping up then claiming again the same day upgrades it and credits (ledger kind `checkin`, claim-first PK so a double tap credits once). No Activity-feed event (too noisy). Verified worker tests incl. 8 new checkin tests, miniapp typecheck/tests/build, admin build; on-device check pending.

**D120 (2026-12-28): All-Access Pass (owner placement A+C).** Step B of the agreed feature sequence. A 24h pass unlocks every paid-show room video — Ticket Shows and extras explicitly excluded, copy says so — at an admin-set token price (settings `all_access_price_tokens`, default 99 tk, dashboard field, 1..10000). Migration 0035: `users.pass_until` (the one expiry every access check reads, like `member_until`), `all_access_passes` purchase claims under UNIQUE(tg_id, request_id) so a double tap/retry replays the same result with one debit (ledger kind `all_access`), buying again stacks +24h atomically onto the current expiry, insufficient balance releases the claim and answers 402 like /api/pay. Access decision points all honour the pass for paid rooms only: catalog state, /play full-token issuance (token capped at pass expiry, so mid-watch expiry lands on the wall), /state, and /api/pay refusing to sell an already-open room. UI: Lounge gold card (active state ticks time left, button becomes Extend +24h) and a compact gold upsell under Watch For on the paid wall (never Ticket Show, hidden while active), both through one App confirm sheet — insufficient goes to Top Up and a paid return reopens the confirm, never auto-debit. Pass purchases appear anonymized in Lounge Activity. Verified worker tests incl. 7 new pass tests, miniapp typecheck/tests/build, admin build; on-device check pending.

**D119 (2026-12-28): Showtime schedule + bot reminder (owner mockup A Countdown Hero).** Step A of the agreed feature sequence (referral rejected: fake accounts/bots). A profile may carry a daily-recurring showtime (migration 0034 `profiles.showtime_min`, minutes after midnight Asia/Yangon, NULL = no schedule — no fake times, board unchanged when unset), set/cleared in the admin dashboard profile panel (`PATCH /admin/profiles/:id/showtime`; clearing drops unsent reminders). Lounge Tonight shows a time chip per scheduled room and a Countdown Hero for the soonest upcoming show (live 1s countdown, reloads once at start) with a Remind Me toggle (`POST /api/lounge/remind`, optimistic with rollback; an already-sent reminder cannot be unset that day). The existing 10-minute cron dispatches due reminders claim-first (`show_reminders.sent_at` stamped before send, max 50/run, failure stays claimed and logged — never a duplicate, never throws) via the main bot: "🔥 {name} is ON SHOW soon — starts at {time}" with an Enter Show web-app button when `MINI_APP_URL` is set. Verified worker tests incl. 14 new showtime tests, miniapp typecheck/tests/build, admin build; on-device check pending (hero countdown, reminder delivery).

**D118 (2026-12-28): Golden Premiere paywall entrance (owner pick I).** The paid-show wall no longer appears instantly: gold rings expand, 20 sparkles rain up, the wall rises with a 3D tilt and overshoot, the avatar's conic halo spins in, a light sweep crosses the card, and Watch For lands with a gold glow (~2s total, transform/opacity only, tappable throughout, reduced-motion disables it). Chosen from animated in-chat mockups after rejecting Curtain/Slide/Spotlight and a calm set as too simple — the entrance must impress and awaken excitement. Ticket Show wall untouched. Verified miniapp 17/17 + typecheck/build; on-device check pending.

**D114 (prepared 2026-12-25, shipped 2026-12-28 on owner approval): whole-token MMK prices.** A 5,000 MMK price displayed as 17 tk (ceil) while a 5,000 MMK balance displayed as 16 tk (floor), suggesting 1 tk short though the ledger would unlock. The worker now rejects MMK video prices that are not multiples of 300 (new videos and free-to-paid changes), and the admin dashboard shows an "= X tk" hint, blocks non-multiples, and suggests the nearest token prices (5,000 → 4,800/16 tk or 5,100/17 tk). Other currencies and existing videos are untouched — existing non-multiple prices keep the old display until repriced. Merged from prep/token-price-multiple; verified worker 483/483 + admin build.

**D117 (2026-12-28): Lounge activity compound-SELECT fix.** D116's 6-branch Activity UNION ALL exceeded D1's compound SELECT term cap in production (`D1_ERROR: too many terms in compound SELECT`, Lounge 500 on device) while local SQLite tests passed — D1 limits are stricter than SQLite defaults. Activity sources are now separate statements in the same batch, merged/sorted/cut in JS (exact top-N); no UNION remains in the worker. Verified lounge tests 8/8 + typecheck; production log re-check after deploy.

**D116 (2026-12-28): Super Vote, option B Boost My Pick (owner picked; amounts delegated to Claude).** The Daily Poll gains a paid boost and a real consequence. 5 tk buys +5 votes for the viewer's free-vote pick, max 4 boosts per user per Asia/Yangon day (20 tk cap against one whale owning the poll); bought votes are their own rows (migration 0033 `lounge_poll_boosts`) and stay on the profile they were bought for even if the free vote moves. Debit is claim-first under the cap then conditional wallet debit with ledger kind `super_vote`, released on insufficient balance — no overdraw, no double-charge, cap cannot be raced. Yesterday's winner (free + boost totals, ties to the earlier option, lazy idempotent settle on login/Lounge load, `lounge_poll_winners`) is pinned into every viewer's On Show set today as the first slot and shown as "★ Tonight's Pick" on the Tonight board; poll options are On Show pool rooms only so the winner is always pinnable. UI: one gradient "⚡ Boost {pick} · +5 votes · 5 tk" button under the poll (vote-first hint before a pick, limit state at 4/4), confirm sheet with price/balance/boosts-left, insufficient tokens go to the Top Up page and a paid return reopens the confirm (never auto-debit, D101/D105 pattern). Boosts also appear anonymized in Activity. Verified worker 482/482 (3 new Super Vote tests), miniapp 17/17 + typecheck/build. On-device check pending.

**D115 (2026-12-27): Lounge + bottom nav, option A (owner picked from mockups; English copy where suitable).** Instead of a public group chat (rejected: empty-room feel, spam/scam moderation, dilutes the private premium feel), the mini app gains a bottom nav — Rooms / Lounge / Tokens — on top-level screens only (hidden inside rooms and payment flows), and a Lounge destination with three real-data cards. Tonight: the viewer's server-decided On Show rooms (D62) plus Ticket Show profiles, tap to enter through the normal room path (Back returns to Lounge); no start-time countdown, because the schema has no schedule field and fake times stay out (D81). Activity: anonymized last-7-days events (unlocks, tickets, tips, extra unlocks, new extras) — never a username, tg id or amount, never the viewer's own actions; a quiet week shows an honest empty card. Daily Poll ("Who should open first tonight?", migration 0032): one Asia/Yangon day, up to 4 options snapshotted on the day's first load so mid-day profile adds never reshuffle it, one changeable vote per user, real percentages (0% on a quiet day), Collective Goal progress toward 100 votes. Tokens tab and the Lounge balance chip open the Top Up page and return to Lounge on Back/paid. D114 stays reserved for the unmerged token-price prep branch. Verified worker 479/479 (5 new lounge tests), miniapp typecheck/tests 17/17/build. On-device check pending.

**D113 (2026-12-25): No watching count on Ticket Show (owner call).** The "x people already watching" stack is removed from the Ticket Show wall; the paid-show wall keeps its realistic random-walk count (D107).

**D112 (2026-12-25): Ticket Show pre-purchase lockout (owner rule).** Before a Ticket Show ticket is bought: no fullscreen button, no tip button (rail tip and the balance pill that opens the tip sheet), and no landscape rotation even when the video's landscape flag is on. All three unlock once the ticket is bought (entitled). Enforced in PlayerView via `ticketLocked` (ticket video + not entitled), covering entitlement expiry mid-session too; the locked TicketRoom page already had none of the three. Paid-show rooms are unchanged.

**D109 (2026-12-25): Ticket Show stage size B (owner picked from mockups).** The whole wall scales down ~22%: stage 64dvh→50dvh, avatar 80→62, card 360→318, caption 18→15, Get Ticket 56→50 (thumb target kept ≥48), so more of the comment feed shows without scrolling.

**D108 (2026-12-25): Ticket Show layer card + smooth black stage (owner call).** The caption and profile now sit on a glass layer card with a pink border (reference style): invite line above, avatar overlapping the card's top edge with a small SHOW badge under it, caption inside the card. The blurred loop behind read too clear, so it is blurred and darkened further under a smooth black gradient layer.

**D107 (2026-12-25): Ticket Show room page + realistic watching count (owner call).** Clicking a Ticket Show profile no longer opens a fullscreen wall: like the paid-show room, the Pink Spotlight stage sits on top and the Live Lounge comment box (Public/Private feed, creator lines, quick chips, composer) sits under it, with real Worker comments on the ticket video. The "x people already watching" count (Ticket Show wall and paid-show wall) now random-walks around an anchor in `lib/watching.ts` — irregular 5–11s ticks, mostly stays or moves by one, sometimes down, rarely two, mean-reverting so it settles instead of climbing to a cap.

**D106 (2026-12-24): Ticket Show wall, option C Pink Spotlight (owner picked).** The locked Ticket Show screen drops the yellow/red for the pink theme: avatar in a pink glow ring, invite line with the name in pink, the show caption (video title) as her large quote, a watching stack with the D92 slowly-climbing count, an on-air timer, and one pink gradient Get Ticket button with a ticket icon. The Balance line is removed (owner call); error text stays. Ticket Show only — the paid-show wall is untouched.

**D105 (2026-12-24): Extra Videos & Photos (owner request, recommended defaults approved).** Off Show profile gains Videos/Photos tabs with counts under the three token actions, shown only while the room is Offline for that viewer (server-enforced: list, photo unlock and locked extra play answer 403 `extra_offline_only` while On Show; admins may preview). Extra videos are `videos.kind='extra'` rows reusing the whole upload/processing/publish/wallet/stream pipeline: admin-set token price (`ticket_tokens`, price = tokens x 300), fully paid (locked stream byte limit 0), only a fixed 3s hover clip teaser (admin-picked start, default 0:00, cut clear from full; poster stays blurred), catalog/On Show pool/comments filter `kind='room'`, no HLS, publish does not stamp last-seen or notify First Access. Extra photos (`extra_photos`, migration 0031) carry a per-photo token price (0 = free teaser); the admin browser uploads a re-encoded full JPEG plus a separate blurred thumb object (never CSS blur over paid bytes), full image serves only with a signed 2h photo token. Unlock is permanent for both (extra entitlement window never starts) and Unlimited Membership opens extras Fan-Club style; Ticket Show rooms stay member-excluded. Confirm sheet before every debit; insufficient tokens follow D101 to the Top Up page and the pending confirm reopens after a paid return (never auto-debit). Admin: Extra panel on the selected profile (Add extra videos / Add extra photo, bulk photo upload with one caption/token for the batch, caption/token edit, publish/hide, retry) plus the same two buttons on every video card jumping to that profile's panel. Empty tabs stay hidden, never shown as 0. Albums and like counts from the reference screenshots are out of scope.

**D104 (2026-12-24): Top Up entrance, option A Vault Reveal (owner picked).** Arrival no longer shows static content sitting waiting: 1s of coin-pulse anticipation ("Opening your vault…"), then token packs stagger slide-up, membership, trust badges, and Continue last. Plays once per arrival; returning from the pay step is instant; reduced-motion respected.

**D103 (2026-12-24): Root cause — D101's handler swap never landed.** The D102 toast proved the tap and emit worked; reading `openOffshowTopup` showed it still called `openTopupSheet(false)` (the D101 text replace had silently missed on a comment mismatch) while D101 had removed the sheet from the Off Show template — state flipped, nothing rendered. Fixed to `openTopup("offshow")` and removed the diagnostic toast; insufficient Off Show actions now redirect straight to the Top Up page. Lesson: verify every scripted replace actually matched before committing.

**D102 (2026-12-24): Off Show buttons always respond (owner bug report).** Owner tapped First Access with 0 balance and saw no response/pull to Top Up. Verified live: migration 0030 applied (tables exist, 0 rows), all user balances 0, no `/api/first-access` request in worker logs — so the insufficient path never visibly landed. Hardened: every Off Show action fires haptic immediately, already-on and insufficient states toast instead of silent returns, actions get explicit stacking + `touch-action: manipulation`, and TopupView renders on `screen === 'topup'` alone instead of inside the player else-if chain.

**D101 (2026-12-24): Top-up popup is live-room only (owner).** The in-room top-up sheet exists to protect the show's movement, so it stays inside live/ticket rooms only. Off Show token actions (Offline Tip, First Access, Love Note) with insufficient balance pull the user to the Top Up page instead of any popup — the tip sheet's buy step is disabled there (`allowBuyStep=false`, CTA becomes Go to Top Up) — and both Back and paid return to the Off Show profile (`topupReturn: "offshow"`).

**D100 (2026-12-24): Off Show profile, option A Reference Lounge (owner picked; three actions only).** The closed room is a full-bleed profile: OFFLINE chip with real last-seen (`profiles.last_seen_at`, stamped on publish, falling back to her newest published video — no fake times, D81), rating, and a long attraction line from a 24-line pool assigned duplicate-free across the catalog (admin `profiles.bio` wins when set). Exactly three token actions with animated SVGs: Offline Tip (yellow primary, existing tip sheet/ledger, now attributed via `tips.profile_id`), First Access 10 tk once per profile (`first_access` table, idempotent claim-then-debit, bot notice to buyers on fresh publish), Love Note 5 tk (`love_notes` table, admin reads via `GET /admin/love-notes` with attributed tips). Ledger kinds `first_access`/`love_note` (migration 0030, also restores wallet_entries indexes). No Videos tab or count — the paid-video option stays hidden until it exists, never shown as 0; the paid-video-ended card is unchanged for now.

**D99 (2026-12-24): Top-up sheet returns to where it was opened from (owner bug report).** D97 made closing the top-up sheet always restore the paywall, so Watch For on the thumbnail page (video not played yet) -> top-up sheet -> close summoned the paywall fresh. The sheet now records whether the wall was up and whether it was opened mid-unlock (Watch For / price chip / ticket vs the rail's plain top-up): closing unpaid restores exactly the prior state, and tokens landing returns to the wall for the one-tap unlock only on a buy-intent open (ticket shows return to the ticket room).

**D98 (2026-12-24): Comment area Live Lounge, option A (owner picked from A/B/C mockups).** The Public/Private/watching row becomes a segmented pill (Public/Private) plus a separate watching chip, with pink identity SVGs instead of emoji — globe pulses, lock wiggles on entry, eye blinks next to a pulsing live dot. The comment card box is gone: avatar + name-line + message rows at full size (the shrink/fade stack stays fullscreen-compact only), pinned line keeps a pink accent wash. The dock composer invites by name (`Say something nice to {profile}…`, own-initial avatar, heart in the field, gradient send) with one-tap quick chips that step aside once typing starts.

**D97 (2026-12-24): Rail fits the 16/9 stage, paywall survives the top-up sheet (owner).** Exiting fullscreen left the rail fabs floating over the balance pill because `bottom:128px` was sized for the portrait entry stage; the started stage now anchors the rail to the bottom with smaller fabs, fullscreen keeps the tall rail. Opening the top-up sheet no longer dismisses the paywall, and closing the sheet restores it — bare blur with no wall is unreachable from that path.

**D96 (2026-12-24): In-room top-up sheet, option A pack rows (owner picked from A/B/C mockups).** Watch For / price chip / ticket buy with insufficient tokens slides a top-up sheet up over the video (max 62dvh, video stays visible above) instead of pulling the user to the top-up page: pack rows 30/90/200 with Save badges + custom amount, Continue slides to provider (KPay/Wave logos + number + txn box, or Stars) in the same sheet; confirmed tokens close the sheet back to the wall for the one-tap unlock. The full top-up page remains for the profiles-home entry.

**D95 (2026-12-24): Fullscreen-exit overlap + rail above wall + pay logos (owner).** Caption/Watch For now render only on the thumbnail page (`!started`), so toggling fullscreen off after play cannot bring them back over the playing layout. Stage overlay z-index rises above the paid-show wall backdrop so back/balance/rail stay clickable while the wall is up. Tip sheet payment methods show the real KPay/Wave/Stars logo images with emoji fallback on load error.

**D94 (2026-12-24): Black-screen fix + vue-tsc (owner report).** D92 used `onUnmounted` without importing it — plain `tsc` never checked SFC scripts, so the room crashed to black on mount. Import fixed; miniapp typecheck now runs `vue-tsc`, which also caught a leftover `durationShown` reference from D85 (crash on timeupdate), a missing `ActivityItem` export, and a nullable `selected` in the template. All fixed, typecheck clean.

**D93 (2026-12-24): In-room tip bottom sheet, option A (owner picked from A/B/C mockups).** Rail token button gains a small pink `tip` label; tapping it (or the balance pill) opens a pink bottom sheet in the room — amount chips 20-500 + custom, `How much to tip?` when the balance covers it, `How much to buy & tip?` when it does not. Buying slides to a payment step inside the same sheet (KPay/Wave number + txn box, or Stars); confirmed tokens return to the amount step for the send. Tips debit through the wallet ledger (kind `tip`, migration 0029) via `POST /api/tip`; buying tokens in the room no longer pulls the user to the token page.

**D92 (2026-12-24): Ticket hugs the corner, wall shows watchers (owner).** Compact Paid Show ticket moves to the left corner and lifts clear of the black strip below the stage. The wall's `Balance · x Token` line becomes `{x} people already watching`, starting random 15-25 and climbing slowly to a 32-40 cap over ~30-60s (balance stays on the stage pill).

**D91 (2026-12-24): Landscape videos land on the room page first (owner).** `fsOrientation: landscape` no longer goes immersive on profile click; the intermediate room page shows thumbnail + hover, caption, Watch For and Public messages, and immersive landscape starts only when play is tapped. Portrait/auto videos unchanged.

**D90 (2026-12-24): Play opens fullscreen (owner).** Tapping play on the room thumbnail starts the video and enters fullscreen in the same tap; caption + Watch For belong to the thumbnail/hover page only. Fixes the paywall overlapping the caption when play was tapped without fullscreen first.

**D89 (2026-12-24): Fullscreen hides stage caption (owner).** In any fullscreen the name/title/Watch For bottom overlay hides (back, balance and rail stay); rail fabs shrink slightly and the heart is pink with a gentle pulse, popping on like.

**D88 (2026-12-24): Live Stage room layout, option B (owner picked from A/B/C mockups).** Portrait stage on room entry (thumbnail + hover cover), opening to 16/9 for the real video on click. Back and balance are glass overlays on the stage, a right rail carries like (local only) / fullscreen / token top-up, and name + title + `Watch For {x}/tk` sit at the stage bottom. The control/chip rows under the stage, the Go Premium promo card, the fake active-viewers chip and the sticky dock Unlock are gone; the dock is comment only, goal bar + Public/Private + MoreLikeThis stay below.

**D87 (2026-12-24): No catalog page; profile click enters the room (owner).** The intermediate catalog page is deleted (with its fake reactions/views/rating). Profile click opens the room (player) on the first openable video; a room with nothing openable shows the Last Show card. The room stage opens on the thumbnail + hover clip and the video opens on click (no autoplay on entry). The Go Premium promo carousel sits under the Public/Private card in the room, MoreLikeThis under it switches the room video, and Back returns to profiles home.

**D86 (2026-12-24): Tokens only; fake Recent activity removed (owner).** MMK and Stars buy tokens, tokens buy videos: the paywall is one `Watch For {x}/tk` button with the token coin, every video price shows in tk, and direct MMK/Stars video payment is rejected by the Worker (`tokens_only`) as well as gone from the mini app. Not enough tokens opens the token packs and returns to the wall. Legacy pending direct-pay rows still confirm so sent money is never stranded. The catalog fake Recent activity demo card is removed. Ledger stays MMK (1 tk = 300, display rounds up), so prices not divisible by 300 display one token above their exact ledger cost.

**D85 (2026-12-24): No clock numbers, no pause toggle (owner).** The mini app no longer shows preview seconds (catalog card, player chip, ticket countdown) or video length / time readout (catalog card, player controls), in fullscreen either, and the player controls have no pause/play toggle. Display only: the preview gate, duration and progress logic stay server- and player-internal. The big play button remains for autoplay-blocked recovery; the catalog On Show play toggle and the wall show clock stay.

**D84 (2026-12-24): Intro/outro skip, mini app only.** The 23 videos uploaded with a baked-in brand intro (7s) and outro (5s) are trimmed by the player (`apps/miniapp/src/lib/trim.ts`, closed id list). New uploads are untouched. Files and server data keep file time; the outro bytes are still delivered.

**D83 (2026-12-24): First Access button, UI only.** 10 tokens will buy a notice when the profile gets a new video. No charge and no record yet; the button says "Coming soon". Logic is still to be written. Video cards in the dashboard also get background buttons.

**D82 (2026-12-24): Last Show background.** `profiles.bg_key` (migration `0028`), `PUT /admin/profiles/:id/bg`, public `GET /profile-bg/:id`. The dashboard resizes to a long side of 1350 px WebP without cropping; the card fills with near-4:5 images and shows other shapes whole over a blurred copy. Falls back to the profile picture. Token buttons come with the token features.

**D81 (2026-12-24): Last Show card.** Off Show rooms show one card (profile picture, name, a random line) instead of the sentence on every poster; a paid video that plays to the end shows the same card with Watch again / Back. No fake "last seen" time or counts.

**D80 (2026-12-24): Pre Profile list and two image slots.** The tab lists only cards created there (`profiles.is_pre`, migration `0027`). The form takes an official profile picture (public) and a mark image (admin only), each with Paste and file pick; Ctrl+V fills the outlined slot. The mark image is required to create a card.

**D79 (2026-12-24): Pre Profile tab.** Profiles are created ahead with a private mark image (`profiles.mark_key`, migration `0026`, `PUT/GET /admin/profiles/:id/mark`, admin only, never in the catalog). "Video တင်" on a card opens the upload form with that profile selected and shows the mark above it. Profiles with no published video stay hidden in the mini app.

**D78 (2026-12-22):** Video prices show in MMK. The token button appears only when the balance covers the video; MMK pay stays available then too.
