# CLAUDE.md — Private School

Read `roadmap.md` first. It holds the locked decisions, data model, API, and phases.

## What this is

A paid video platform inside a Telegram bot mini app. Per-video free preview, then
blurred playback until payment, then full playback for a 24h window. Cloudflare only
(Workers, D1, R2, static hosting). Owner and sole developer: Kyaw Gyi.

## Working agreement

- Kyaw Gyi decides product direction. Claude leads engineering and UI and proposes
  strong, opinionated options. State the recommendation first, then the alternative.
- Flag every non-obvious decision in one line. Do not stop to ask approval on each step.
- When code is delivered in chat: complete, copy-pasteable files inline. No diffs, no
  partial snippets, no attachments. Commands one step at a time.
- Reason at senior-architect level. Explain the why in a sentence or two, mention failure
  cases and scaling limits. Separate practical / experimental / speculative.
- If unsure about a platform behavior (Telegram WebView, Cloudflare limits), say so and
  mark it "verify on device" instead of guessing.
- Tone with Kyaw Gyi: friendly and energetic, Burmese-English mix is fine.
- Git identity: `ccorryxx-bot` / `ccorryxx@gmail.com`.

## Stack

- Worker: TypeScript on Cloudflare Workers, D1, R2
- Mini app: Vue 3 + Vite + TypeScript, served from Cloudflare
- Bot: webhook handled by the same Worker
- Tooling: `wrangler`, `ffmpeg` (local, content prep only), `rclone` (R2 upload)

Commands (run from `apps/worker`):

```
npm install
npm run typecheck
npm test
npm run dev                  # wrangler dev, needs .dev.vars (see .dev.vars.example)
npm run db:migrate:local
npm run db:migrate:remote
npm run deploy
```

## Non-negotiable engineering rules

1. The client is untrusted. The paywall is enforced by the Worker, never by JS in the mini app.
2. Never send paid bytes without an active entitlement. UI blur or popups are cosmetic only.
3. Identify users only through verified Telegram `initData`. Never trust a user id sent by the client.
4. The access key stays server-side. It is never returned to the client, logged, or rendered.
5. Stream tokens: short TTL, bound to user + video + kind, signed with a Worker secret.
6. Secrets only through `wrangler secret`. `.env` and tokens never enter git. Never print secrets in logs.
7. Validate every input (txn id, ids, ranges). Normalize txn ids before the unique check.
8. Admin actions require the admin allowlist and are idempotent (double tap must not double-apply).
9. Stream responses use `Cache-Control: private, no-store`.
10. Every state change on `entitlements` goes through one module with explicit transitions. Wallet balance changes go through `lib/wallet.ts` only, and every change writes a `wallet_entries` ledger row — balance must always equal the ledger sum.
11. Prefer boring and testable over clever. Add tests for token logic, Range clamping, and the state machine.
12. Keep migrations forward-only and numbered in `db/`.
13. Admin ids are hardcoded in `apps/worker/src/config.ts`. Admin commands give non-admins no reply.
14. Bot webhook is protected by a derived path secret and a header secret. Never log or return either.
15. `GET /tg/setup` stays disabled (`SETUP_ENABLED = "false"`) except during setup.
16. Extra bots are ids only. Never request, store, log, or use their tokens. Never call Telegram for them (setWebhook, deleteWebhook, setChatMenuButton): their webhooks belong to other systems. A pasted token is deleted from the chat and rejected.
17. initData for an extra bot is verified with Telegram's Ed25519 signature over `<bot_id>:WebAppData` and the id must be registered and active. The main bot uses the token hash. Never try tokens in a loop.
18. Admin commands exist on the main bot only. Notifications are best effort and never block an unlock.
19. Live bots are capped at 20 including main (`MAX_BOTS_TOTAL`).
20. Tests run the real migration SQL through `node:sqlite`. Add a test for every new query.
21. The payment notice goes only through the shared admin bot, via admin-router's `POST /relay/ps` over the `ROUTER` service binding (this Worker never holds that bot's token), with `ps_ok:`/`ps_no:` buttons; never through the main bot. `POST /api/telegram/admin-actions` requires the `ROUTER_HANDLER_SECRET` header (wrong = 404), then the `ADMIN_IDS` check; the same secret signs the relay call (`x-relay-secret`). Keep the prefixes in sync with admin-router `src/routes.ts`.
22. Wave txn ids are exactly 5 digits (D150); USDT TxIDs are 0x+64hex, BTC TxIDs 64hex (D149, KBZ removed). The Worker enforces it; the mini app filter is cosmetic.

## UI direction

Kyaw Gyi adopts Claude's UI ideas. Claude leads every UI decision and builds the best
version, not the safest one.

### Visual language: "Overlay on black" (owner reference, 2026-12-07)

Reference screenshot (kept by the owner, not in the repo): a video app where the controls
look placed on top of the content, not laid out in a page. Elements seen in it:

- a small dark translucent rounded chip holding a short count (for example "...5k")
- a pill button with a 2px amber/yellow outline and a bold white label ("Private")
- a rounded progress pill: lime-green fill segment on the left, bold white label ("hello Kate"
  style) on the left, bold white percentage ("22.8%") on the right
- big bold white section title directly on a near-black background

Rules derived from it:

1. **Black background.** Page `#000`, deepest surfaces near-black. Dark only for v1 (ignore
   Telegram `themeParams` for colors; set the Telegram header and background color to black).
   No gray pages, no white cards.
2. **Controls float.** Fill is translucent dark (about `rgba(24, 26, 31, 0.72)`) with
   `backdrop-filter: blur`, fully rounded (pill or large radius). They read as overlays on
   whatever is behind them, including the video. No hard drop shadows, no heavy borders.
3. **Easy on the eyes on black.** Labels pure white, weight 600-700, size 15px or more.
   Label contrast against its fill at least 7:1. No dim gray text on black. No 1px hairlines,
   outlines are 2px. No neon glow. No large saturated fills (eye strain on black).
4. **Accent roles (derived from the reference, adjustable by the owner).**
   Amber (about `#FFC21A`) = attention and the primary action, drawn as a 2px outline.
   Lime (about `#A3E635`) = progress, success, unlocked.
   At most one amber element per screen.
5. **Minimal.** Few elements per screen, generous space, one clear action, price always next
   to the action.
6. **Thumb-first.** Primary actions anchored at the bottom, targets 48px or more, respect
   safe-area insets.
7. **Copy tone: meeting tone.** Short, direct, no explanations, no hand-holding.
   Example: "Payment received. Checking." not "Please wait while we verify your payment".
8. **Burmese text must render well.** Ship a Myanmar-capable font (Noto Sans Myanmar or
   Padauk), generous line-height, test long strings.

### Buttons (floating, not default)

- A small system, not one-offs: Primary, Secondary, Ghost, Destructive, plus Chip.
  Each has default, pressed, loading, disabled, success states.
- **Primary:** amber 2px outline pill, translucent dark fill, white bold label, price inside
  the shape. Pressed: scale 0.97 and fill rises to amber at about 12%, with Telegram
  `HapticFeedback`.
- **Secondary:** translucent dark pill, no outline.
- **Ghost:** text only on black, used sparingly.
- **Destructive:** same shape as Secondary, label in a clear red that passes 7:1 on black.
- **Chip:** small translucent dark rounded badge for counts and tags.
- Loading lives inside the button (spinner morphs in, width stays fixed, label never jumps).
- The waiting-for-admin screen reuses the progress-pill pattern from the reference.
- No browser-default focus rings or flat rectangles anywhere.

### SVG and icons

- Custom icon set in one sprite, one 24px grid, 2px stroke so icons match the 2px outlines.
- Personality through details: rounded terminals plus one signature touch (a small notch or
  offset accent) repeated across the set. No stock icon-library look.
- Brand mark and a few illustrative SVGs for empty, locked, waiting, and expired states.
- SVGs use `currentColor` and CSS variables. Animated SVG (blur-to-clear reveal, waiting
  pulse) only where it carries meaning.

### Motion

- Short, purposeful, ease-out: 150-250ms for UI, up to 400ms for the unlock moment.
- The unlock moment (payment confirmed, blur clears, playback resumes) is the signature
  interaction and gets the most polish.
- Respect `prefers-reduced-motion`.

### Screens

Catalog, Player, Payment sheet, Top Up (amount + txn id), Waiting for admin, Unlock/resume,
Expired, Rejected, Age gate. Each state is designed, none left to a default.

## Player rules

- Two stacked `<video>` elements: full on top, blurred proxy underneath.
- Switch to blur at `preview_sec`, switch back to full on confirm, always from the current time.
- Blur file has no audio. Full file is the only audio source.
- Save progress periodically through `/api/progress`.

## Content rules

- Every video must come with proof that all performers are adults and consenting.
  No upload without it. This is not optional.
- Videos are prepared with the commands in `roadmap.md` section 8 before upload.

## Out of scope

- Preventing screen recording or filming another device.
- Automatic payment verification (manual admin confirm for now).
- A public domain or public web access.
