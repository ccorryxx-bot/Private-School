<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import Icon from "./Icon.vue";
import TokenCoin from "./TokenCoin.vue";
import {
  ApiError,
  buyMoreBoost,
  buyMorePass,
  buyMoreSound,
  fetchMoreLive,
  type MoreLiveModel,
  type MorePassTier,
  type MorePrices,
  type MoreViewer,
} from "../api";
import { formatCountdown, morePassActive, morePassUntil, moreRequestId, moreSoundActive } from "../lib/moreToken";
import { balanceTokens } from "../lib/tokens";
import { MORE_PLAYER_ORIGIN, fallbackGradient, formatViewers, initialOf, morePlayerUrl } from "../lib/moreLive";
import { MORE_FS_STAGE_SCALE, attemptMoreFullscreen, shouldRotateMoreStage } from "../lib/moreFullscreen";
import {
  enterTelegramFullscreen,
  exitTelegramFullscreen,
  hapticError,
  hapticSelection,
  hapticSuccess,
  isTelegramFullscreen,
  lockTelegramOrientation,
  unlockTelegramOrientation,
} from "../telegram";

/**
 * D135 More tab (owner mockup A Live Grid): ~20 third-party live rooms —
 * real preview, username, viewers, LIVE badge — refreshed every minute
 * while open so the faces rotate. Non-commercial alive-feel only: no tip
 * box, no chat, no commission. D136: a tap opens the room IN-APP (owner
 * call — external browser broke the flow) via the platform's official
 * Player widget iframe, strict to the tapped model. D139 (owner): the
 * video is not clickable at all — a transparent shield covers the whole
 * player so no tap reaches the widget (its own controls included), and
 * there is no external-open button; Back is the way out. A failed refresh keeps the last good grid; a failed first load
 * shows an honest retry, never fake models. D137: fullscreen expand on
 * the room (owner ask) — layered Telegram/element/widget attempts, see
 * lib/moreFullscreen.ts; which layer wins is verify-on-device. D138:
 * portrait fullscreen rotated the UI but not the video (cross-origin
 * widget letterboxes 16:9 in a portrait box; orientation lock did not
 * take), so the stage itself rotates 90° in portrait fullscreen and
 * the video fills the physical screen; un-rotates live on resize. D140
 * (owner screenshot): the fullscreen exit button sat under Telegram's
 * own top buttons and was unclickable — it now lives bottom-right in
 * the thumb zone above the safe-area inset; and the fullscreen stage
 * shrinks to MORE_FS_STAGE_SCALE of the viewport, centered on black,
 * because at 100% its edges cropped off-screen.
 */
const props = defineProps<{ balanceMmk: number }>();
const emit = defineEmits<{ topup: []; authExpired: []; room: [open: boolean]; balance: [mmk: number] }>();

const REFRESH_MS = 60_000;

const models = ref<MoreLiveModel[]>([]);
// D141 token state (server entitlements + admin prices; defaults until load).
const viewer = ref<MoreViewer>({ morePassUntil: 0, allAccessUntil: 0, sound: {} });
const prices = ref<MorePrices>({ pass10m: 5, pass1h: 15, passTonight: 30, sound: 3, boost: 5 });
const nowSec = ref(Math.floor(Date.now() / 1000));
let tickTimer: number | null = null;
const loading = ref(true);
const error = ref<string | null>(null);
/** Preview URLs that failed to load — those cards show the gradient fallback. */
const brokenPreviews = ref<Set<string>>(new Set());
let timer: number | null = null;
let loadingNow = false;

async function load(): Promise<void> {
  if (loadingNow) return;
  loadingNow = true;
  try {
    const res = await fetchMoreLive();
    models.value = res.models;
    if (res.viewer) viewer.value = res.viewer;
    if (res.prices) prices.value = res.prices;
    if (pendingRestore.value?.sheet) {
      const pending = pendingRestore.value;
      pendingRestore.value = null;
      const model = pending.username
        ? (models.value.find((m) => m.username.toLowerCase() === pending.username!.toLowerCase()) ?? null)
        : null;
      if (pending.inRoom && model && !selected.value) openRoom(model);
      openSheet(pending.sheet!, pending.sheet === "boost" ? model : null);
    }
    error.value = null;
  } catch (err) {
    if ((err as { code?: string })?.code === "auth_expired") {
      emit("authExpired");
      return;
    }
    // Keep the last good grid on a refresh hiccup; only a cold failure
    // (nothing to show) becomes the error state.
    if (models.value.length === 0) error.value = "Live rooms could not load.";
  } finally {
    loading.value = false;
    loadingNow = false;
  }
}

function retry(): void {
  loading.value = true;
  error.value = null;
  void load();
}

function onVisibility(): void {
  if (document.visibilityState === "visible") void load();
}

onMounted(() => {
  restorePending();
  void load();
  tickTimer = window.setInterval(() => {
    nowSec.value = Math.floor(Date.now() / 1000);
    syncSound();
    if (isFullscreen.value && !passActive.value) exitMoreFullscreen();
  }, 1000);
  timer = window.setInterval(() => void load(), REFRESH_MS);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("message", onPlayerMessage);
  document.addEventListener("fullscreenchange", syncFullscreen);
  document.addEventListener("webkitfullscreenchange", syncFullscreen);
  window.addEventListener("resize", updateViewport);
  window.addEventListener("orientationchange", updateViewport);
});
onBeforeUnmount(() => {
  if (timer !== null) window.clearInterval(timer);
  if (tickTimer !== null) window.clearInterval(tickTimer);
  clearStuckTimer();
  document.removeEventListener("visibilitychange", onVisibility);
  window.removeEventListener("message", onPlayerMessage);
  document.removeEventListener("fullscreenchange", syncFullscreen);
  document.removeEventListener("webkitfullscreenchange", syncFullscreen);
  window.removeEventListener("resize", updateViewport);
  window.removeEventListener("orientationchange", updateViewport);
  exitMoreFullscreen();
  if (selected.value) emit("room", false);
});

// --- D136 in-app room -----------------------------------------------------
// The room lives inside this component so the grid (models, broken-preview
// set, scroll) survives the trip; App hides the bottom nav while it is open.
const selected = ref<MoreLiveModel | null>(null);
const playerUrl = computed(() => (selected.value ? morePlayerUrl(selected.value.username) : null));
/** Widget proved itself via postMessage ready/play — not just iframe load. */
const playerReady = ref(false);
/** No ready/play within the window: show the trouble note + fallback. */
const playerStuck = ref(false);
let stuckTimer: number | null = null;
let gridScrollY = 0;

function clearStuckTimer(): void {
  if (stuckTimer !== null) window.clearTimeout(stuckTimer);
  stuckTimer = null;
}

function openRoom(model: MoreLiveModel): void {
  hapticSelection();
  if (!morePlayerUrl(model.username)) {
    // Username outside the validated charset — never build a player URL
    // from it, and never leave the app for it (D139). Worker validation
    // makes this unreachable in practice; the card simply does nothing.
    return;
  }
  gridScrollY = window.scrollY;
  selected.value = model;
  soundApplied = false;
  firstPlayAt = 0;
  playerReady.value = false;
  playerStuck.value = false;
  emit("room", true);
  void nextTick(() => window.scrollTo(0, 0));
  clearStuckTimer();
  stuckTimer = window.setTimeout(() => {
    if (!playerReady.value) playerStuck.value = true;
  }, 12_000);
}

function closeRoom(): void {
  hapticSelection();
  exitMoreFullscreen();
  selected.value = null;
  playerReady.value = false;
  playerStuck.value = false;
  clearStuckTimer();
  emit("room", false);
  void nextTick(() => window.scrollTo(0, gridScrollY));
}



// --- D141 token features ----------------------------------------------------
// Watch Pass (fullscreen+sound, all models), Sound Unlock (per model 1h),
// Boost (pin grid top 1h). Confirm-first; insufficient -> Top Up page and
// back to the same confirm (pending state survives the unmount via
// sessionStorage; never auto-debit). Tokens unlock OUR features only.
const passActive = computed(() => morePassActive(viewer.value, nowSec.value));
const passUntil = computed(() => morePassUntil(viewer.value));
const soundActive = computed(
  () => !!selected.value && moreSoundActive(viewer.value, selected.value.username, nowSec.value),
);

type SheetKind = "pass" | "sound" | "boost" | "boost-picker";
const sheet = ref<SheetKind | null>(null);
const passTier = ref<MorePassTier>("1h");
const boostTarget = ref<MoreLiveModel | null>(null);
const buying = ref(false);
const buyError = ref<string | null>(null);
let pendingRequestId = "";

const PASS_TIERS: { tier: MorePassTier; label: string; priceKey: keyof MorePrices }[] = [
  { tier: "10m", label: "10 minutes", priceKey: "pass10m" },
  { tier: "1h", label: "1 hour", priceKey: "pass1h" },
  { tier: "tonight", label: "Tonight (till 6 AM)", priceKey: "passTonight" },
];
const sheetPrice = computed(() => {
  if (sheet.value === "pass") return prices.value[PASS_TIERS.find((t) => t.tier === passTier.value)!.priceKey];
  if (sheet.value === "sound") return prices.value.sound;
  return prices.value.boost;
});
const canAfford = computed(() => props.balanceMmk >= sheetPrice.value * 300);

function openSheet(kind: SheetKind, target: MoreLiveModel | null = null): void {
  hapticSelection();
  sheet.value = kind;
  boostTarget.value = target;
  buyError.value = null;
  pendingRequestId = moreRequestId();
}
function closeSheet(): void {
  if (buying.value) return;
  sheet.value = null;
  boostTarget.value = null;
}

const PENDING_KEY = "more-pending-v1";
function goTopup(): void {
  // Survive the Top Up unmount: restore room + confirm on return.
  try {
    sessionStorage.setItem(
      PENDING_KEY,
      JSON.stringify({
        sheet: sheet.value,
        passTier: passTier.value,
        username: (boostTarget.value ?? selected.value)?.username ?? null,
        inRoom: !!selected.value,
      }),
    );
  } catch {
    // storage unavailable: return lands on the grid, still no auto-debit
  }
  sheet.value = null;
  emit("topup");
}
function restorePending(): void {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(PENDING_KEY);
    if (raw) sessionStorage.removeItem(PENDING_KEY);
  } catch {
    return;
  }
  if (!raw) return;
  try {
    const pending = JSON.parse(raw) as {
      sheet: SheetKind | null;
      passTier: MorePassTier;
      username: string | null;
      inRoom: boolean;
    };
    if (!pending.sheet) return;
    passTier.value = pending.passTier ?? "1h";
    // Room/grid data reloads async; reopen the confirm once models land.
    pendingRestore.value = pending;
  } catch {
    // ignore malformed pending state
  }
}
const pendingRestore = ref<{ sheet: SheetKind | null; username: string | null; inRoom: boolean } | null>(null);

async function confirmBuy(): Promise<void> {
  if (!sheet.value || buying.value) return;
  if (!canAfford.value) {
    goTopup();
    return;
  }
  buying.value = true;
  buyError.value = null;
  try {
    if (sheet.value === "pass") {
      const res = await buyMorePass(pendingRequestId, passTier.value);
      viewer.value = { ...viewer.value, morePassUntil: Math.max(viewer.value.morePassUntil, res.activeUntil) };
      emit("balance", res.balanceMmk);
      sheet.value = null;
      hapticSuccess();
      syncSound(true);
    } else if (sheet.value === "sound" && selected.value) {
      const res = await buyMoreSound(pendingRequestId, selected.value.username);
      viewer.value = {
        ...viewer.value,
        sound: { ...viewer.value.sound, [selected.value.username.toLowerCase()]: res.activeUntil },
      };
      emit("balance", res.balanceMmk);
      sheet.value = null;
      hapticSuccess();
      syncSound(true);
    } else if (sheet.value === "boost" && boostTarget.value) {
      const res = await buyMoreBoost(pendingRequestId, boostTarget.value.username);
      emit("balance", res.balanceMmk);
      sheet.value = null;
      boostTarget.value = null;
      hapticSuccess();
      void load();
    }
  } catch (err) {
    if (err instanceof ApiError && err.code === "auth_expired") {
      emit("authExpired");
      return;
    }
    if (err instanceof ApiError && err.code === "insufficient_balance") {
      if (typeof err.balanceMmk === "number") emit("balance", err.balanceMmk);
      goTopup();
      return;
    }
    buyError.value = "That did not go through. Try again.";
    hapticError();
  } finally {
    buying.value = false;
  }
}

// Sound: default muted. Mute on ready; unmute only when entitled, ~1s
// after the first play event (earlier unmute freezes mobile players).
let soundApplied = false;
let firstPlayAt = 0;
function postPlayer(action: string): void {
  playerFrame.value?.contentWindow?.postMessage(
    { type: "stripchat-player", playerId: "more-room", action },
    MORE_PLAYER_ORIGIN,
  );
}
function syncSound(force = false): void {
  if (!selected.value || !playerReady.value) return;
  const want = soundActive.value;
  if (want === soundApplied && !force) return;
  if (want && firstPlayAt && Date.now() - firstPlayAt < 1000) return; // tick retries
  postPlayer(want ? "unmute" : "mute");
  soundApplied = want;
}

// --- D137 fullscreen expand -------------------------------------------------
// Layered because no single API is reliable in Telegram's WebView:
// Telegram full-screen (header off) + element fullscreen on the player
// wrap, else the widget's own postMessage fullscreen action. Landscape
// lock is best-effort after any layer wins. All guarded; if every layer
// fails the button shows a hint instead of doing nothing.
const playerWrap = ref<HTMLElement | null>(null);
const playerFrame = ref<HTMLIFrameElement | null>(null);
const isFullscreen = ref(false);
const fsHint = ref(false);
/** Live viewport size — drives D138 stage rotation in portrait fullscreen. */
const viewport = ref({ w: window.innerWidth, h: window.innerHeight });
const stageRotated = computed(() =>
  shouldRotateMoreStage(isFullscreen.value, viewport.value.w, viewport.value.h),
);

function updateViewport(): void {
  viewport.value = { w: window.innerWidth, h: window.innerHeight };
}
let tgFullscreenEntered = false;
let fsHintTimer: number | null = null;

type FsElement = HTMLElement & { webkitRequestFullscreen?: () => void };
type FsDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => void;
};

function syncFullscreen(): void {
  updateViewport();
  const d = document as FsDocument;
  const active = d.fullscreenElement ?? d.webkitFullscreenElement ?? null;
  if (active) {
    isFullscreen.value = true;
  } else if (isFullscreen.value && !isTelegramFullscreen()) {
    isFullscreen.value = false;
    unlockOrientation();
  }
}

function unlockOrientation(): void {
  unlockTelegramOrientation();
  try {
    screen.orientation?.unlock?.();
  } catch {
    // ignore
  }
}

function showFsHint(): void {
  fsHint.value = true;
  if (fsHintTimer !== null) window.clearTimeout(fsHintTimer);
  fsHintTimer = window.setTimeout(() => {
    fsHint.value = false;
    fsHintTimer = null;
  }, 4000);
}

async function toggleFullscreen(): Promise<void> {
  hapticSelection();
  if (!isFullscreen.value && !passActive.value) {
    // D141: fullscreen is a Watch Pass feature.
    openSheet("pass");
    return;
  }
  if (isFullscreen.value) {
    exitMoreFullscreen();
    return;
  }
  const result = await attemptMoreFullscreen({
    enterTelegram: enterTelegramFullscreen,
    enterElement: async () => {
      const wrap = playerWrap.value as FsElement | null;
      if (!wrap) return false;
      if (typeof wrap.requestFullscreen === "function") {
        await wrap.requestFullscreen();
        return true;
      }
      if (typeof wrap.webkitRequestFullscreen === "function") {
        wrap.webkitRequestFullscreen();
        return true;
      }
      return false;
    },
    enterWidget: () => {
      const frame = playerFrame.value;
      if (!frame?.contentWindow) return false;
      frame.contentWindow.postMessage(
        { type: "stripchat-player", playerId: "more-room", action: "fullscreen" },
        MORE_PLAYER_ORIGIN,
      );
      return true;
    },
    lockLandscape: () => {
      lockTelegramOrientation();
      try {
        // ScreenOrientation.lock is missing from TS DOM lib; guarded cast.
        const orientation = screen.orientation as
          | (ScreenOrientation & { lock?: (mode: string) => Promise<void> })
          | undefined;
        if (orientation?.lock) {
          void Promise.resolve(orientation.lock("landscape")).catch(() => undefined);
        }
      } catch {
        // WebView may refuse; rotating the phone still works.
      }
    },
  });
  tgFullscreenEntered = result.telegramEntered;
  if (result.layer === "none") {
    showFsHint();
    return;
  }
  isFullscreen.value = true;
  fsHint.value = false;
  updateViewport();
  // Fullscreen transition may resize after this tick; resize listener
  // covers it, this covers WebViews that resize without firing resize.
  window.setTimeout(updateViewport, 350);
}

/** Leave every fullscreen layer we may have entered; safe to call anytime. */
function exitMoreFullscreen(): void {
  try {
    const d = document as FsDocument;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else d.webkitExitFullscreen?.();
  } catch {
    // ignore
  }
  if (tgFullscreenEntered) {
    tgFullscreenEntered = false;
    exitTelegramFullscreen();
  }
  unlockOrientation();
  isFullscreen.value = false;
}

function onPlayerMessage(event: MessageEvent): void {
  if (event.origin !== MORE_PLAYER_ORIGIN) return;
  const data = event.data as { type?: string; playerId?: string; event?: string } | null;
  if (!data || data.type !== "stripchat-player" || data.playerId !== "more-room") return;
  if (data.event === "ready" || data.event === "play") {
    playerReady.value = true;
    playerStuck.value = false;
    clearStuckTimer();
    if (data.event === "play" && !firstPlayAt) firstPlayAt = Date.now();
    if (!soundActive.value) postPlayer("mute");
    syncSound();
  } else if (data.event === "error" && !playerReady.value) {
    playerStuck.value = true;
  }
}

function onPreviewError(model: MoreLiveModel): void {
  if (model.previewUrl) brokenPreviews.value = new Set(brokenPreviews.value).add(model.previewUrl);
}

function showPreview(model: MoreLiveModel): boolean {
  return !!model.previewUrl && !brokenPreviews.value.has(model.previewUrl);
}
</script>

<template>
  <div class="screen more">
    <!-- D136 in-app room: official Player widget behind a D139 click shield. -->
    <template v-if="selected">
      <header class="room-head">
        <button type="button" class="back-btn" aria-label="Back to live grid" @click="closeRoom">
          <Icon name="back" :size="22" />
        </button>
        <div class="room-title">
          <span class="room-name">{{ selected.username }}</span>
          <span class="room-meta">
            <span class="live-badge room-live"><span class="live-dot" />LIVE</span>
            <span>◉ {{ formatViewers(selected.viewers) }} watching</span>
          </span>
        </div>
        <button
          type="button"
          class="fs-btn"
          :aria-label="isFullscreen ? 'Exit fullscreen' : 'Fullscreen'"
          @click="toggleFullscreen"
        >
          <svg v-if="!isFullscreen" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
            <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
          </svg>
          <svg v-else width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
            <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
          </svg>
        </button>
      </header>

      <div
        ref="playerWrap"
        class="player-wrap"
        :class="{ 'fs-active': isFullscreen }"
        :style="{ '--more-fs-scale': MORE_FS_STAGE_SCALE }"
      >
        <div class="player-stage" :class="{ rotated: stageRotated }">
        <iframe
          v-if="playerUrl"
          ref="playerFrame"
          :key="playerUrl"
          class="player-frame"
          :src="playerUrl"
          :title="`${selected.username} live`"
          allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
          allowfullscreen
          referrerpolicy="strict-origin-when-cross-origin"
        />
        <!-- D139 click shield: swallows every tap over the video so the
             widget can never navigate the user out. Our controls live
             outside the stage, above this. -->
        <div class="player-shield" aria-hidden="true" @click.stop.prevent @touchstart.stop.prevent />
        <div v-if="!playerReady && !playerStuck" class="player-loading" aria-busy="true">
          <span class="player-spinner" />
          <span>Loading live room…</span>
        </div>
        </div>
        <template v-if="isFullscreen">
          <span class="fs-live-chip">● LIVE · {{ selected.username }}</span>
          <span v-if="passActive" class="fs-pass-chip">Pass {{ formatCountdown(passUntil, nowSec) }} left</span>
          <span class="fs-sound-chip">{{ soundActive ? "Sound on" : "Sound off" }}</span>
          <button type="button" class="fs-boost-pill" @click="openSheet('boost', selected)">
            ⚡ Boost · {{ prices.boost }} tk
          </button>
        </template>
        <button
          v-if="isFullscreen"
          type="button"
          class="fs-exit"
          aria-label="Exit fullscreen"
          @click="toggleFullscreen"
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
            <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
          </svg>
        </button>
      </div>

      <div class="room-actions">
        <button
          v-if="!soundActive"
          type="button"
          class="sound-chip"
          @click="openSheet('sound')"
        >
          Sound · {{ prices.sound }} tk
        </button>
        <span v-else class="sound-chip sound-on">Sound on</span>
        <button type="button" class="room-boost" @click="openSheet('boost', selected)">
          ⚡ Boost {{ selected.username }} · {{ prices.boost }} tk
        </button>
      </div>
      <button v-if="!passActive" type="button" class="pass-cta" @click="openSheet('pass')">
        Watch Pass — Fullscreen + Sound
      </button>
      <p v-else class="pass-active-line">Watch Pass active · {{ formatCountdown(passUntil, nowSec) }} left</p>

      <p v-if="fsHint" class="player-stuck">
        Fullscreen could not start here — rotate your phone sideways and try again.
      </p>

      <p v-if="playerStuck" class="player-stuck">
        The live player is taking long to start. Go back and try another model.
      </p>

      <p class="more-foot">Back returns to the live grid.</p>
    </template>

    <template v-else>
    <header class="more-head">
      <div>
        <h1 class="more-title">More · Live Now</h1>
        <p class="more-sub">{{ models.length || 20 }} models live · updates every minute</p>
      </div>
      <button type="button" class="balance-chip" @click="emit('topup')">
        <TokenCoin :size="18" />
        <span>{{ balanceTokens(balanceMmk) }} tk</span>
      </button>
    </header>

    <div v-if="loading && models.length === 0" class="grid" aria-busy="true">
      <div v-for="n in 6" :key="n" class="card">
        <div class="thumb skeleton" />
        <div class="name skeleton-line" />
      </div>
    </div>

    <div v-else-if="error" class="center-col">
      <div class="state-icon-pill"><Icon name="alert" :size="40" /></div>
      <p class="state-title">{{ error }}</p>
      <button type="button" class="retry-btn" @click="retry">
        <Icon name="refresh" :size="18" /> Try again
      </button>
    </div>

    <div v-else-if="models.length === 0" class="center-col">
      <div class="state-icon-pill"><Icon name="eye" :size="40" /></div>
      <p class="state-title">No live rooms right now.</p>
      <p class="more-sub">Check back in a minute — faces change fast.</p>
      <button type="button" class="retry-btn" @click="retry">
        <Icon name="refresh" :size="18" /> Refresh
      </button>
    </div>

    <template v-else>
      <div class="grid">
        <button
          v-for="model in models"
          :key="model.username"
          type="button"
          class="card"
          :aria-label="`Watch ${model.username} live`"
          @click="openRoom(model)"
        >
          <span class="thumb" :style="{ background: fallbackGradient(model.username) }">
            <img
              v-if="showPreview(model)"
              :src="model.previewUrl ?? undefined"
              alt=""
              loading="lazy"
              draggable="false"
              @error="onPreviewError(model)"
            />
            <span v-else class="thumb-initial">{{ initialOf(model.username) }}</span>
            <span class="live-badge"><span class="live-dot" />LIVE</span>
            <span v-if="model.boosted" class="boosted-badge">⚡ BOOSTED</span>
            <span class="viewers-chip">◉ {{ formatViewers(model.viewers) }}</span>
          </span>
          <span class="name-row">
            <span class="name">{{ model.username }}</span>
          </span>
          <span v-if="model.boosted && model.topSupporter" class="supporter">
            Top supporter: {{ model.topSupporter }}
          </span>
        </button>
      </div>
      <button type="button" class="boost-cta" @click="openSheet('boost-picker')">
        ⚡ Boost a model · {{ prices.boost }} tk
      </button>
      <p class="more-foot">Boosted model pins to top for 1 hour</p>
    </template>
    </template>

    <!-- D141 confirm sheet: pass tiers / sound / boost / boost picker. -->
    <div v-if="sheet" class="sheet-backdrop" @click.self="closeSheet">
      <div class="sheet" role="dialog" aria-modal="true">
        <template v-if="sheet === 'pass'">
          <h2 class="sheet-title">Watch Pass</h2>
          <p class="sheet-sub">Fullscreen + Sound, all models</p>
          <button
            v-for="t in PASS_TIERS"
            :key="t.tier"
            type="button"
            class="tier-row"
            :class="{ selected: passTier === t.tier }"
            @click="passTier = t.tier"
          >
            <span>{{ t.label }}</span>
            <span class="tier-price">{{ prices[t.priceKey] }} tk</span>
          </button>
          <button type="button" class="sheet-cta" :disabled="buying" @click="confirmBuy">
            {{ buying ? "Unlocking…" : canAfford ? `Unlock · ${sheetPrice} tk` : "Top Up to Unlock" }}
          </button>
          <p class="sheet-note">Balance {{ balanceTokens(balanceMmk) }} tk · All-Access Pass = free</p>
        </template>
        <template v-else-if="sheet === 'sound'">
          <h2 class="sheet-title">Sound Unlock</h2>
          <p class="sheet-sub">Sound in {{ selected?.username }}'s room for 1 hour</p>
          <button type="button" class="sheet-cta" :disabled="buying" @click="confirmBuy">
            {{ buying ? "Unlocking…" : canAfford ? `Unlock · ${sheetPrice} tk` : "Top Up to Unlock" }}
          </button>
          <p class="sheet-note">Balance {{ balanceTokens(balanceMmk) }} tk · Watch Pass includes sound</p>
        </template>
        <template v-else-if="sheet === 'boost-picker'">
          <h2 class="sheet-title">Boost a model</h2>
          <p class="sheet-sub">Pins to the top of the grid for 1 hour · {{ prices.boost }} tk</p>
          <div class="picker-list">
            <button
              v-for="model in models"
              :key="model.username"
              type="button"
              class="picker-row"
              @click="openSheet('boost', model)"
            >
              <span>{{ model.username }}</span>
              <span class="tier-price">◉ {{ formatViewers(model.viewers) }}</span>
            </button>
          </div>
        </template>
        <template v-else>
          <h2 class="sheet-title">Boost {{ boostTarget?.username }}</h2>
          <p class="sheet-sub">Pins to the top of the grid for 1 hour. Top supporter gets the badge.</p>
          <button type="button" class="sheet-cta" :disabled="buying" @click="confirmBuy">
            {{ buying ? "Boosting…" : canAfford ? `Boost · ${sheetPrice} tk` : "Top Up to Boost" }}
          </button>
          <p class="sheet-note">Balance {{ balanceTokens(balanceMmk) }} tk</p>
        </template>
        <p v-if="buyError" class="sheet-error">{{ buyError }}</p>
        <button type="button" class="sheet-cancel" @click="closeSheet">Cancel</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.more {
  background: #0d0d14;
}

.more-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 18px;
}

.more-title {
  font-size: 26px;
  font-weight: 800;
  line-height: 1.2;
  margin: 4px 0 4px;
  color: #fff;
}

.more-sub {
  font-size: 14px;
  color: rgba(255, 255, 255, 0.62);
  margin: 0;
}

.balance-chip {
  flex: none;
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 40px;
  padding: 6px 14px;
  border-radius: var(--radius-pill);
  background: rgba(28, 28, 40, 0.92);
  border: 2px solid rgba(255, 255, 255, 0.14);
  color: #fff;
  font-family: inherit;
  font-size: 15px;
  font-weight: 800;
  cursor: pointer;
  touch-action: manipulation;
}

.balance-chip:active {
  transform: scale(0.97);
}

.grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 22px 14px;
}

.card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 0;
  border: none;
  background: transparent;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  touch-action: manipulation;
  transition: transform 150ms var(--ease-out);
}

.card:active {
  transform: scale(0.97);
}

.thumb {
  position: relative;
  display: block;
  aspect-ratio: 332 / 300;
  border-radius: 18px;
  overflow: hidden;
}

.thumb img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.thumb-initial {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 56px;
  font-weight: 800;
  color: rgba(255, 255, 255, 0.92);
}

.live-badge {
  position: absolute;
  top: 10px;
  left: 10px;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 8px;
  background: #ff283c;
  color: #fff;
  font-size: 13px;
  font-weight: 800;
  letter-spacing: 0.04em;
}

.live-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #fff;
  animation: live-pulse 1.8s ease-in-out infinite;
}

.viewers-chip {
  position: absolute;
  left: 10px;
  bottom: 10px;
  padding: 4px 10px;
  border-radius: 8px;
  background: rgba(0, 0, 0, 0.82);
  color: #fff;
  font-size: 13px;
  font-weight: 700;
}

.name-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 2px;
}

.name {
  font-size: 16px;
  font-weight: 700;
  color: #fff;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.more-foot {
  text-align: center;
  font-size: 14px;
  color: rgba(255, 255, 255, 0.55);
  margin: 26px 0 6px;
}

.skeleton {
  background: rgba(255, 255, 255, 0.08);
  animation: skeleton-pulse 1.4s ease-in-out infinite;
}

.skeleton-line {
  height: 18px;
  width: 65%;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.08);
  animation: skeleton-pulse 1.4s ease-in-out infinite;
}

.retry-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 48px;
  padding: 10px 22px;
  margin-top: 18px;
  border-radius: var(--radius-pill);
  background: rgba(28, 28, 40, 0.92);
  border: 2px solid rgba(255, 255, 255, 0.16);
  color: #fff;
  font-family: inherit;
  font-size: 15px;
  font-weight: 800;
  cursor: pointer;
  touch-action: manipulation;
}

.room-head {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 16px;
}

.back-btn {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  border-radius: 50%;
  background: rgba(28, 28, 40, 0.92);
  border: 2px solid rgba(255, 255, 255, 0.14);
  color: #fff;
  cursor: pointer;
  touch-action: manipulation;
}

.back-btn:active {
  transform: scale(0.96);
}

.room-title {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.room-name {
  font-size: 22px;
  font-weight: 800;
  color: #fff;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.room-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 14px;
  font-weight: 700;
  color: rgba(255, 255, 255, 0.72);
}

.room-live {
  position: static;
}

.room-title {
  flex: 1;
}

.fs-btn {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  border-radius: 50%;
  background: rgba(28, 28, 40, 0.92);
  border: 2px solid rgba(255, 255, 255, 0.14);
  color: #fff;
  cursor: pointer;
  touch-action: manipulation;
}

.fs-btn:active {
  transform: scale(0.96);
}

.player-wrap {
  position: relative;
  aspect-ratio: 16 / 10;
  border-radius: 18px;
  overflow: hidden;
  background: #000;
}

.player-frame {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  border: none;
  /* D139: belt and braces with the shield — the widget gets no taps. */
  pointer-events: none;
}

/* D139 transparent shield over the whole player (inside the stage, so
   it covers normal, fullscreen and rotated states alike). */
.player-shield {
  position: absolute;
  inset: 0;
  z-index: 2;
  background: transparent;
  touch-action: none;
  -webkit-tap-highlight-color: transparent;
}

/* D137: element fullscreen target is the wrap, so the widget fills the
   whole screen on black (aspect-ratio box no longer applies). */
.player-wrap:fullscreen,
.player-wrap:-webkit-full-screen {
  aspect-ratio: auto;
  width: 100%;
  height: 100%;
  border-radius: 0;
  background: #000;
}

/* D138: whichever layer won (Telegram-only included), the wrap becomes a
   fixed full-viewport black stage host — no aspect cap anywhere. The
   cross-origin widget letterboxes its 16:9 video inside the iframe box,
   so the box itself must be landscape-shaped for the video to fill. */
.player-wrap.fs-active {
  position: fixed;
  inset: 0;
  z-index: 60;
  aspect-ratio: auto;
  width: 100vw;
  width: 100dvw;
  height: 100vh;
  height: 100dvh;
  border-radius: 0;
  background: #000;
}

.player-stage {
  position: absolute;
  inset: 0;
}

/* D140: fullscreen stage is MORE_FS_STAGE_SCALE of the viewport, centered
   on the black host — at 100% the edges cropped off-screen (owner
   screenshot). Applies to landscape fullscreen here and to the rotated
   portrait stage below; the small black margin is the price of no crop. */
.player-wrap.fs-active .player-stage:not(.rotated) {
  inset: auto;
  left: 50%;
  top: 50%;
  width: calc(100vw * var(--more-fs-scale, 0.94));
  width: calc(100dvw * var(--more-fs-scale, 0.94));
  height: calc(100vh * var(--more-fs-scale, 0.94));
  height: calc(100dvh * var(--more-fs-scale, 0.94));
  transform: translate(-50%, -50%);
}

/* Portrait fullscreen (orientation lock did not take): rotate the stage
   90° so it is viewport-height wide / viewport-width tall; the widget
   then lays its video out landscape and it fills the physical screen
   sideways. Exit button stays outside the stage, unrotated, reachable. */
.player-stage.rotated {
  inset: auto;
  left: 50%;
  top: 50%;
  width: calc(100vh * var(--more-fs-scale, 0.94));
  width: calc(100dvh * var(--more-fs-scale, 0.94));
  height: calc(100vw * var(--more-fs-scale, 0.94));
  height: calc(100dvw * var(--more-fs-scale, 0.94));
  transform: translate(-50%, -50%) rotate(90deg);
}

/* D140: bottom-right thumb zone, clear of Telegram's own top buttons
   (Close / chevron / menu), which covered the old top-right spot and
   made exit unclickable (owner screenshot). Outside the stage, so it
   stays unrotated in the D138 rotated state and above the D139 shield. */
.fs-exit {
  position: absolute;
  right: calc(16px + env(safe-area-inset-right, 0px));
  bottom: calc(16px + env(safe-area-inset-bottom, 0px));
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 52px;
  height: 52px;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.68);
  border: 2px solid rgba(255, 255, 255, 0.45);
  color: #fff;
  cursor: pointer;
  touch-action: manipulation;
}

.player-loading {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  background: rgba(0, 0, 0, 0.72);
  color: #fff;
  font-size: 15px;
  font-weight: 700;
  pointer-events: none;
}

.player-spinner {
  width: 38px;
  height: 38px;
  border-radius: 50%;
  border: 4px solid rgba(255, 255, 255, 0.22);
  border-top-color: #ff2d78;
  animation: player-spin 0.9s linear infinite;
}

.player-stuck {
  font-size: 15px;
  line-height: 1.5;
  color: rgba(255, 255, 255, 0.82);
  margin: 18px 2px 0;
}

@keyframes player-spin {
  to {
    transform: rotate(360deg);
  }
}

@keyframes live-pulse {
  50% {
    opacity: 0.35;
  }
}

@keyframes skeleton-pulse {
  50% {
    opacity: 0.45;
  }
}

@media (prefers-reduced-motion: reduce) {
  .live-dot,
  .skeleton,
  .skeleton-line,
  .player-spinner {
    animation: none;
  }
}

/* D141 token features */
.boosted-badge{position:absolute;top:10px;left:86px;padding:4px 10px;border-radius:8px;background:#ffbe3c;color:#1a1200;font-size:13px;font-weight:800;letter-spacing:.03em}
.supporter{font-size:13px;font-weight:700;color:#ffbe3c;padding:0 2px}
.boost-cta{display:block;width:100%;min-height:56px;margin-top:26px;border:none;border-radius:var(--radius-pill);background:#ff2d78;color:#fff;font-family:inherit;font-size:17px;font-weight:800;cursor:pointer;touch-action:manipulation}
.boost-cta:active{transform:scale(.98)}
.room-actions{display:flex;align-items:center;gap:12px;margin-top:16px;flex-wrap:wrap}
.sound-chip{min-height:48px;padding:10px 18px;border-radius:var(--radius-pill);background:rgba(0,0,0,.85);border:2px solid rgba(255,255,255,.2);color:#fff;font-family:inherit;font-size:15px;font-weight:800;cursor:pointer;touch-action:manipulation}
.sound-on{cursor:default;color:#3cdc8c}
.room-boost{min-height:48px;padding:10px 6px;border:none;background:transparent;color:#ffbe3c;font-family:inherit;font-size:16px;font-weight:800;cursor:pointer;touch-action:manipulation}
.pass-cta{display:block;width:100%;min-height:56px;margin-top:14px;border:none;border-radius:var(--radius-pill);background:#ff2d78;color:#fff;font-family:inherit;font-size:16px;font-weight:800;cursor:pointer;touch-action:manipulation}
.pass-active-line{margin:14px 2px 0;font-size:15px;font-weight:700;color:#3cdc8c}
.fs-live-chip{position:absolute;top:calc(16px + env(safe-area-inset-top,0px));left:16px;z-index:3;padding:6px 12px;border-radius:8px;background:#ff283c;color:#fff;font-size:14px;font-weight:800}
.fs-pass-chip{position:absolute;top:calc(58px + env(safe-area-inset-top,0px));left:16px;z-index:3;padding:6px 12px;border-radius:8px;background:#1fae6b;color:#fff;font-size:14px;font-weight:800}
.fs-sound-chip{position:absolute;left:16px;bottom:calc(16px + env(safe-area-inset-bottom,0px));z-index:3;padding:12px 20px;border-radius:var(--radius-pill);background:rgba(0,0,0,.82);color:#fff;font-size:15px;font-weight:800}
.fs-boost-pill{position:absolute;right:84px;bottom:calc(16px + env(safe-area-inset-bottom,0px));z-index:3;min-height:48px;padding:10px 20px;border:none;border-radius:var(--radius-pill);background:#ff2d78;color:#fff;font-family:inherit;font-size:15px;font-weight:800;cursor:pointer;touch-action:manipulation}
.sheet-backdrop{position:fixed;inset:0;z-index:80;background:rgba(0,0,0,.62);display:flex;align-items:flex-end;justify-content:center}
.sheet{width:100%;max-width:520px;max-height:88dvh;overflow-y:auto;background:#181222;border-radius:28px 28px 0 0;padding:26px 22px calc(22px + env(safe-area-inset-bottom,0px));box-sizing:border-box}
.sheet-title{margin:0;text-align:center;font-size:26px;font-weight:800;color:#fff}
.sheet-sub{margin:8px 0 20px;text-align:center;font-size:15px;color:rgba(255,255,255,.66)}
.tier-row{display:flex;justify-content:space-between;align-items:center;width:100%;min-height:64px;margin-bottom:12px;padding:14px 18px;border-radius:16px;background:rgba(28,28,40,.92);border:2px solid rgba(255,255,255,.14);color:#fff;font-family:inherit;font-size:17px;font-weight:700;cursor:pointer;touch-action:manipulation;box-sizing:border-box}
.tier-row.selected{border-color:#ff2d78}
.tier-price{color:#ffbe3c;font-weight:800}
.sheet-cta{display:block;width:100%;min-height:58px;margin-top:8px;border:none;border-radius:var(--radius-pill);background:#ff2d78;color:#fff;font-family:inherit;font-size:17px;font-weight:800;cursor:pointer;touch-action:manipulation}
.sheet-cta:disabled{opacity:.6}
.sheet-note{margin:16px 0 0;text-align:center;font-size:14px;color:rgba(255,255,255,.6)}
.sheet-error{margin:14px 0 0;text-align:center;font-size:15px;font-weight:700;color:#ff7a90}
.sheet-cancel{display:block;margin:14px auto 0;min-height:48px;padding:10px 24px;border:none;background:transparent;color:rgba(255,255,255,.78);font-family:inherit;font-size:16px;font-weight:700;cursor:pointer}
.picker-list{display:flex;flex-direction:column;gap:8px}
.picker-row{display:flex;justify-content:space-between;align-items:center;min-height:52px;padding:10px 16px;border-radius:14px;background:rgba(28,28,40,.92);border:2px solid rgba(255,255,255,.12);color:#fff;font-family:inherit;font-size:16px;font-weight:700;cursor:pointer;touch-action:manipulation}
</style>
