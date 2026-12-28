<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import Icon from "./Icon.vue";
import TokenCoin from "./TokenCoin.vue";
import { fetchMoreLive, type MoreLiveModel } from "../api";
import { balanceTokens } from "../lib/tokens";
import { MORE_PLAYER_ORIGIN, fallbackGradient, formatViewers, initialOf, morePlayerUrl } from "../lib/moreLive";
import { attemptMoreFullscreen, shouldRotateMoreStage } from "../lib/moreFullscreen";
import {
  enterTelegramFullscreen,
  exitTelegramFullscreen,
  hapticSelection,
  isTelegramFullscreen,
  lockTelegramOrientation,
  openExternal,
  unlockTelegramOrientation,
} from "../telegram";

/**
 * D135 More tab (owner mockup A Live Grid): ~20 third-party live rooms —
 * real preview, username, viewers, LIVE badge — refreshed every minute
 * while open so the faces rotate. Non-commercial alive-feel only: no tip
 * box, no chat, no commission. D136: a tap opens the room IN-APP (owner
 * call — external browser broke the flow) via the platform's official
 * Player widget iframe, strict to the tapped model, with a visible
 * "Open on Stripchat" external fallback so nobody is stuck on a blank
 * frame. A failed refresh keeps the last good grid; a failed first load
 * shows an honest retry, never fake models. D137: fullscreen expand on
 * the room (owner ask) — layered Telegram/element/widget attempts, see
 * lib/moreFullscreen.ts; which layer wins is verify-on-device. D138:
 * portrait fullscreen rotated the UI but not the video (cross-origin
 * widget letterboxes 16:9 in a portrait box; orientation lock did not
 * take), so the stage itself rotates 90° in portrait fullscreen and
 * the video fills the physical screen; un-rotates live on resize.
 */
defineProps<{ balanceMmk: number }>();
const emit = defineEmits<{ topup: []; authExpired: []; room: [open: boolean] }>();

const REFRESH_MS = 60_000;

const models = ref<MoreLiveModel[]>([]);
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
  void load();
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
    // from it; the external room page is the safe path.
    openExternal(model.url);
    return;
  }
  gridScrollY = window.scrollY;
  selected.value = model;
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

function openExternalRoom(): void {
  if (selected.value) openExternal(selected.value.url);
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
    <!-- D136 in-app room: official Player widget + external fallback. -->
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

      <div ref="playerWrap" class="player-wrap" :class="{ 'fs-active': isFullscreen }">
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
        <div v-if="!playerReady && !playerStuck" class="player-loading" aria-busy="true">
          <span class="player-spinner" />
          <span>Loading live room…</span>
        </div>
        </div>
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

      <p v-if="fsHint" class="player-stuck">
        Fullscreen could not start here — rotate your phone sideways, or open the room on
        Stripchat below.
      </p>

      <p v-if="playerStuck" class="player-stuck">
        The live player is taking long to start. It may be blocked here — open the room directly
        instead.
      </p>

      <button type="button" class="external-btn" @click="openExternalRoom">
        Open on Stripchat ↗
      </button>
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
            <span class="viewers-chip">◉ {{ formatViewers(model.viewers) }}</span>
          </span>
          <span class="name-row">
            <span class="name">{{ model.username }}</span>
            <span class="ext" aria-hidden="true">↗</span>
          </span>
        </button>
      </div>
      <p class="more-foot">Tap a model to watch live</p>
    </template>
    </template>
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

.ext {
  flex: none;
  color: rgba(255, 255, 255, 0.55);
  font-size: 16px;
  font-weight: 700;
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

/* Portrait fullscreen (orientation lock did not take): rotate the stage
   90° so it is viewport-height wide / viewport-width tall; the widget
   then lays its video out landscape and it fills the physical screen
   sideways. Exit button stays outside the stage, unrotated, reachable. */
.player-stage.rotated {
  inset: auto;
  left: 50%;
  top: 50%;
  width: 100vh;
  width: 100dvh;
  height: 100vw;
  height: 100dvw;
  transform: translate(-50%, -50%) rotate(90deg);
}

.fs-exit {
  position: absolute;
  top: 12px;
  right: 12px;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.55);
  border: 2px solid rgba(255, 255, 255, 0.35);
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

.external-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 54px;
  margin-top: 20px;
  padding: 12px 22px;
  border-radius: var(--radius-pill);
  background: rgba(28, 28, 40, 0.92);
  border: 2px solid rgba(255, 255, 255, 0.2);
  color: #fff;
  font-family: inherit;
  font-size: 16px;
  font-weight: 800;
  cursor: pointer;
  touch-action: manipulation;
}

.external-btn:active {
  transform: scale(0.98);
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
</style>
