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

Commands are added here as the scaffold lands:

```
# dev / deploy / migrate / seed  -> fill in during Phase 0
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
10. Every state change on `entitlements` goes through one module with explicit transitions.
11. Prefer boring and testable over clever. Add tests for token logic, Range clamping, and the state machine.
12. Keep migrations forward-only and numbered in `db/`.

## UI direction

Kyaw Gyi adopts Claude's UI ideas. Claude leads every UI decision and builds the best
version, not the safest one.

### Principles

- **Minimal and clean.** Few elements per screen, generous space, one clear action.
- **Not plain.** Minimal does not mean default. Buttons and icons carry the personality.
- **Thumb-first.** Primary actions anchored at the bottom, reachable with one hand, 48px+ targets.
- **Low cognitive load.** One decision per screen, price always visible next to the action.
- **Theme-aware.** Follow Telegram `themeParams` (light/dark) through CSS variables. Respect safe-area insets.
- **Copy tone: meeting tone.** Short, direct, no explanations, no hand-holding.
  Example: "Payment received. Checking." not "Please wait while we verify your payment".
- **Burmese text must render well.** Ship a Myanmar-capable font (Noto Sans Myanmar or Padauk),
  set generous line-height, test long strings.

### Buttons (must not look like default tools)

- A small system, not one-offs: Primary, Secondary, Ghost, Destructive. Each has default,
  pressed, loading, disabled, success states.
- Primary: layered surface (subtle gradient, inner highlight, soft shadow), tuned radius,
  tactile press (scale ~0.97, shadow collapse, Telegram `HapticFeedback` on tap).
- Loading state lives inside the button (spinner morphs in, width is stable, label never jumps).
- Payment button shows the price as part of the shape, not as an afterthought.
- No browser-default focus rings or flat rectangles anywhere.

### SVG and icons

- Custom icon set in one sprite file, one consistent grid (24px), stroke weight, and corner style.
- Icons get personality: slightly rounded terminals, one signature detail (for example a
  small notch or offset accent) repeated across the set. No stock icon-library look.
- Brand mark and a few illustrative SVGs for empty, locked, waiting, and expired states.
- SVGs use `currentColor` and CSS variables so they follow the theme. Animated SVG (blur-to-clear
  reveal, waiting pulse) only where it carries meaning.

### Motion

- Short, purposeful, ease-out. 150-250ms for UI, up to 400ms for the unlock moment.
- The unlock moment (payment confirmed, blur clears, playback resumes) is the signature
  interaction. It gets the most polish.
- Respect `prefers-reduced-motion`.

### Screens

Catalog, Player, Payment sheet, Payment page (txn id), Waiting for admin, Unlock/resume,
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
