<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import Icon from "./Icon.vue";
import AppButton from "./AppButton.vue";
import {
  absUrl,
  ApiError,
  fetchPlay,
  heartbeatStreamSession,
  releaseStreamSession,
  saveProgress,
  type CatalogVideo,
  type PlayInfo,
} from "../api";
import { hapticSuccess } from "../telegram";

/**
 * Roadmap 5.4 player: blurred proxy underneath, full video on top.
 * Locked viewers get clear playback until previewSec, then the full layer
 * pauses/hides and the (silent) blurred layer continues under the payment
 * sheet. On confirm the full layer seeks to the blurred position and the
 * blur-to-clear unlock transition plays. The paywall itself is server-side
 * (byte-limited tokens) — this layering is presentation only.
 */
const props = defineProps<{ video: CatalogVideo; userId?: number }>();
const emit = defineEmits<{
  back: [];
  "need-payment": [];
  expired: [];
  unlocked: [];
  "stream-in-use": [];
}>();

const fullEl = ref<HTMLVideoElement | null>(null);
const blurEl = ref<HTMLVideoElement | null>(null);
const mode = ref<"loading" | "full" | "blur" | "error">("loading");
const unlocking = ref(false);
const entitled = ref(props.video.state === "active");
const previewSec = ref(props.video.previewSec);
const durationSec = ref(props.video.durationSec);
const currentTime = ref(0);
const durationShown = ref(props.video.durationSec);
const playing = ref(false);
const needsTap = ref(false);

let tokenTimer: number | null = null;
let progressTimer: number | null = null;
let heartbeatTimer: number | null = null;
let lastSaved = -1;
let disposed = false;
let fullErrorRecoveryUsed = false;
let sessionLost = false;

/** One playback session per player mount (Phase 6 concurrent limit). In-memory only. */
function newSessionId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const rand = () =>
    Math.floor(Math.random() * 0x100000000)
      .toString(16)
      .padStart(8, "0");
  return `s-${rand()}-${rand()}-${Date.now().toString(36)}`;
}
const sessionId = newSessionId();

function isStreamInUse(err: unknown): boolean {
  return err instanceof ApiError && err.code === "stream_in_use";
}

function handOverStreamInUse(): void {
  if (sessionLost) return;
  sessionLost = true;
  clearTokenTimer();
  if (heartbeatTimer !== null) {
    window.clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  fullEl.value?.pause();
  blurEl.value?.pause();
  emit("stream-in-use");
}

const progressPct = computed(() => {
  const d = durationSec.value;
  if (!d) return 0;
  return Math.min(100, Math.max(0, (currentTime.value / d) * 100));
});

const remainingPreview = computed(() =>
  Math.max(0, Math.ceil(previewSec.value - currentTime.value)),
);

function fmt(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function activeEl(): HTMLVideoElement | null {
  return mode.value === "blur" ? blurEl.value : fullEl.value;
}

function visibleTime(): number {
  const el = activeEl();
  return el && Number.isFinite(el.currentTime) ? el.currentTime : currentTime.value;
}

function isPlayingNow(): boolean {
  const el = activeEl();
  return !!el && !el.paused && !el.ended;
}

function seekWhenReady(el: HTMLVideoElement, t: number): Promise<void> {
  return new Promise((resolve) => {
    const apply = (): void => {
      try {
        el.currentTime = t;
      } catch {
        // not seekable yet — loadedmetadata path below still tries
      }
      resolve();
    };
    if (el.readyState >= 1) {
      apply();
      return;
    }
    const done = (): void => {
      el.removeEventListener("loadedmetadata", done);
      apply();
    };
    el.addEventListener("loadedmetadata", done);
    window.setTimeout(() => {
      el.removeEventListener("loadedmetadata", done);
      resolve();
    }, 3000);
  });
}

function clearTokenTimer(): void {
  if (tokenTimer !== null) {
    window.clearTimeout(tokenTimer);
    tokenTimer = null;
  }
}

/**
 * Stream tokens live 180s (blur always; full while unentitled). The play
 * response only reports the full token's expiry, so the next refresh is
 * capped at fetch+150s — every refresh renews both tokens.
 */
function scheduleTokenRefresh(info: PlayInfo, fetchedAtSec: number): void {
  clearTokenTimer();
  const nowSec = Date.now() / 1000;
  let delaySec = Math.min(info.tokenExpiresAt - 30, fetchedAtSec + 150) - nowSec;
  if (!Number.isFinite(delaySec) || delaySec < 5) delaySec = 5;
  tokenTimer = window.setTimeout(() => {
    void refreshTokens();
  }, delaySec * 1000);
}

/** Fetch fresh play tokens and apply server truth about entitlement. */
async function loadPlay(): Promise<PlayInfo> {
  const fetchedAtSec = Date.now() / 1000;
  const info = await fetchPlay(props.video.id, sessionId);
  // window is non-null exactly when the server considers us entitled.
  entitled.value = info.window.expiresAt !== null;
  previewSec.value = info.previewSec;
  durationSec.value = info.durationSec;
  durationShown.value = info.durationSec;
  scheduleTokenRefresh(info, fetchedAtSec);
  return info;
}

function applySources(info: PlayInfo): void {
  const f = fullEl.value;
  const b = blurEl.value;
  if (f) f.src = absUrl(info.fullUrl);
  if (b) b.src = absUrl(info.blurUrl);
}

async function refreshTokens(): Promise<void> {
  if (disposed) return;
  const t = visibleTime();
  const wasPlaying = isPlayingNow();
  const wasMode = mode.value;
  try {
    const info = await loadPlay();
    const f = fullEl.value;
    const b = blurEl.value;
    if (!f || !b) return;
    applySources(info);
    currentTime.value = t;
    if (wasMode === "blur") {
      await seekWhenReady(b, t);
      void seekWhenReady(f, t);
      if (wasPlaying) void b.play().catch(() => undefined);
    } else {
      await seekWhenReady(f, t);
      void seekWhenReady(b, t);
      if (wasPlaying) {
        try {
          await f.play();
        } catch {
          needsTap.value = true;
        }
      }
    }
  } catch (err) {
    if (isStreamInUse(err)) {
      handOverStreamInUse();
      return;
    }
    // transient failure — retry shortly instead of stranding playback
    clearTokenTimer();
    tokenTimer = window.setTimeout(() => {
      void refreshTokens();
    }, 10000);
  }
}

async function beatSession(): Promise<void> {
  if (disposed || sessionLost) return;
  try {
    await heartbeatStreamSession(props.video.id, sessionId);
  } catch (err) {
    if (err instanceof ApiError && err.code === "session_expired") {
      // Slot went stale (e.g. background throttling): re-claim via /play.
      // If another device took the slot meanwhile, refreshTokens hands over.
      void refreshTokens();
    }
    // other errors (network, 401 handled by api retry): next beat retries
  }
}

function switchToBlur(emitPayment: boolean): void {
  if (mode.value === "blur") return;
  const f = fullEl.value;
  const b = blurEl.value;
  const t = f ? f.currentTime : currentTime.value;
  f?.pause();
  mode.value = "blur";
  currentTime.value = t;
  if (b) {
    b.muted = true;
    void seekWhenReady(b, t).then(() => {
      void b.play().catch(() => undefined);
    });
  }
  if (emitPayment) emit("need-payment");
}

async function loadInitial(): Promise<void> {
  mode.value = "loading";
  needsTap.value = false;
  fullErrorRecoveryUsed = false;
  try {
    const info = await loadPlay();
    const f = fullEl.value;
    const b = blurEl.value;
    if (!f || !b) throw new Error("player elements missing");
    applySources(info);
    const resume = info.resumePositionSec;
    currentTime.value = resume;
    lastSaved = resume;
    if (!entitled.value && info.previewSec > 0 && resume >= info.previewSec) {
      // Locked viewer resuming past the preview: start on the blurred layer.
      await seekWhenReady(b, resume);
      void seekWhenReady(f, resume);
      mode.value = "blur";
      b.muted = true;
      try {
        await b.play();
      } catch {
        needsTap.value = true;
      }
      emit("need-payment");
      return;
    }
    await seekWhenReady(f, resume);
    void seekWhenReady(b, resume);
    mode.value = "full";
    try {
      // Autoplay with sound after a catalog tap — verify on device.
      await f.play();
    } catch {
      needsTap.value = true;
    }
  } catch (err) {
    if (isStreamInUse(err)) {
      handOverStreamInUse();
      return;
    }
    mode.value = "error";
  }
}

/** Parent calls this when /state polling confirms the payment (unlock moment). */
async function unlock(): Promise<void> {
  const t = visibleTime();
  let info: PlayInfo;
  try {
    info = await loadPlay();
  } catch (err) {
    if (isStreamInUse(err)) handOverStreamInUse();
    return;
  }
  const f = fullEl.value;
  const b = blurEl.value;
  if (!f || !b) return;
  entitled.value = true; // parent verified via /state; play may race the window row
  applySources(info);
  await seekWhenReady(f, t);
  void seekWhenReady(b, t);
  b.pause();
  mode.value = "full";
  unlocking.value = true;
  currentTime.value = t;
  try {
    await f.play();
    needsTap.value = false;
  } catch {
    needsTap.value = true;
  }
  hapticSuccess();
  window.setTimeout(() => {
    unlocking.value = false;
  }, 450);
  emit("unlocked");
}

defineExpose({ unlock });

function saveNow(force = false): void {
  const t = visibleTime();
  if (!Number.isFinite(t)) return;
  if (!force && Math.abs(t - lastSaved) < 1) return;
  lastSaved = t;
  saveProgress(props.video.id, t);
}

async function togglePlay(): Promise<void> {
  const el = activeEl();
  if (!el) return;
  if (!el.paused && !el.ended) {
    el.pause();
    saveNow(true);
    return;
  }
  if (el.ended) {
    try {
      el.currentTime = 0;
    } catch {
      // ignore
    }
  }
  try {
    await el.play();
    needsTap.value = false;
  } catch {
    needsTap.value = true;
  }
}

function seekTo(target: number): void {
  const t = Math.min(Math.max(0, target), durationSec.value || target);
  currentTime.value = t;
  if (!entitled.value && previewSec.value > 0 && t >= previewSec.value) {
    const b = blurEl.value;
    if (b) void seekWhenReady(b, t);
    if (mode.value !== "blur") {
      fullEl.value?.pause();
      mode.value = "blur";
      if (b) void b.play().catch(() => undefined);
      emit("need-payment");
    }
    return;
  }
  const el = activeEl();
  if (el) void seekWhenReady(el, t);
  // keep the hidden layer roughly in sync for a seamless switch
  const hidden = mode.value === "blur" ? fullEl.value : blurEl.value;
  if (hidden) void seekWhenReady(hidden, t);
}

function onSeekClick(event: MouseEvent): void {
  const target = event.currentTarget as HTMLElement;
  const rect = target.getBoundingClientRect();
  if (rect.width <= 0 || !durationSec.value) return;
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  seekTo(ratio * durationSec.value);
}

function onFullTimeUpdate(): void {
  const f = fullEl.value;
  if (!f) return;
  if (mode.value === "full") currentTime.value = f.currentTime;
  if (Number.isFinite(f.duration) && f.duration > 0) durationShown.value = f.duration;
  if (!entitled.value && previewSec.value > 0 && f.currentTime >= previewSec.value) {
    switchToBlur(true);
  }
}

function onBlurTimeUpdate(): void {
  const b = blurEl.value;
  if (!b || mode.value !== "blur") return;
  currentTime.value = b.currentTime;
  if (Number.isFinite(b.duration) && b.duration > 0) durationShown.value = b.duration;
}

function onPlayEvent(): void {
  playing.value = true;
  needsTap.value = false;
}

function onPauseEvent(): void {
  playing.value = false;
  saveNow(true);
}

function onFullEnded(): void {
  playing.value = false;
  saveNow(true);
}

/**
 * Full-layer error while entitled usually means the token died at window
 * expiry. One recovery: refetch play; still entitled -> swap tokens and
 * continue; no longer entitled -> drop to blur and tell the app (expired).
 */
function onFullError(): void {
  if (mode.value !== "full" || fullErrorRecoveryUsed) return;
  fullErrorRecoveryUsed = true;
  void (async () => {
    const t = visibleTime();
    const wasPlaying = isPlayingNow();
    try {
      const info = await loadPlay();
      if (!entitled.value) {
        switchToBlur(false);
        emit("expired");
        return;
      }
      applySources(info);
      const f = fullEl.value;
      if (f) {
        await seekWhenReady(f, t);
        mode.value = "full";
        if (wasPlaying) {
          try {
            await f.play();
          } catch {
            needsTap.value = true;
          }
        }
      }
    } catch (err) {
      if (isStreamInUse(err)) {
        handOverStreamInUse();
        return;
      }
      mode.value = "error";
    }
  })();
}

onMounted(() => {
  void loadInitial();
  progressTimer = window.setInterval(() => saveNow(), 10_000);
  heartbeatTimer = window.setInterval(() => {
    void beatSession();
  }, 20_000);
});

onBeforeUnmount(() => {
  disposed = true;
  clearTokenTimer();
  if (progressTimer !== null) {
    window.clearInterval(progressTimer);
    progressTimer = null;
  }
  if (heartbeatTimer !== null) {
    window.clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  saveNow(true);
  releaseStreamSession(props.video.id, sessionId);
  fullEl.value?.pause();
  blurEl.value?.pause();
});
</script>

<template>
  <div class="screen player-screen">
    <header class="player-top">
      <button type="button" class="surface player-back" @click="emit('back')">
        <Icon name="back" :size="20" />
        <span>နောက်သို့</span>
      </button>
      <span v-if="!entitled && mode === 'full'" class="chip chip-amber">
        အခမဲ့ {{ remainingPreview }} စက္ကန့်
      </span>
      <span v-else-if="mode === 'blur'" class="chip">
        <Icon name="muted" :size="14" /> အသံမရှိ
      </span>
    </header>

    <div class="player-stage" :class="{ unlocking }">
      <video
        ref="blurEl"
        class="player-video"
        :class="{ 'is-hidden': mode === 'full' || mode === 'loading' }"
        muted
        playsinline
        preload="auto"
        @timeupdate="onBlurTimeUpdate"
        @play="onPlayEvent"
        @pause="onPauseEvent"
        @click="togglePlay"
      />
      <video
        ref="fullEl"
        class="player-video player-full"
        :class="{ 'is-hidden': mode === 'blur' || mode === 'loading' }"
        playsinline
        preload="auto"
        @timeupdate="onFullTimeUpdate"
        @play="onPlayEvent"
        @pause="onPauseEvent"
        @ended="onFullEnded"
        @error="onFullError"
        @click="togglePlay"
      />

      <!-- Per-user watermark (Phase 6): viewer id rides over both layers so a
           screen recording names its source. DOM overlay only, no re-encode. -->
      <div v-if="userId" class="player-watermark" aria-hidden="true">
        <span>ID {{ userId }}</span>
      </div>

      <div v-if="mode === 'loading'" class="player-overlay">
        <div class="progress-pill player-loading-pill">
          <div class="progress-pill-fill" />
          <div class="progress-pill-label">ဖွင့်နေသည်</div>
        </div>
      </div>

      <div v-else-if="mode === 'error'" class="player-overlay">
        <p class="state-text">ဖွင့်လို့မရဘူး</p>
        <AppButton variant="secondary" @click="loadInitial">
          <Icon name="refresh" :size="18" /> ပြန်ကြိုးစားပါ
        </AppButton>
      </div>

      <button
        v-else-if="needsTap"
        type="button"
        class="player-bigplay"
        aria-label="Play"
        @click="togglePlay"
      >
        <span class="surface player-bigplay-circle">
          <Icon name="play" :size="34" />
        </span>
      </button>
    </div>

    <div class="player-bottom">
      <div
        class="player-progress"
        role="slider"
        aria-label="Seek"
        :aria-valuenow="Math.round(progressPct)"
        aria-valuemin="0"
        aria-valuemax="100"
        @click="onSeekClick"
      >
        <div class="player-progress-track">
          <div class="player-progress-fill" :style="{ transform: `scaleX(${progressPct / 100})` }" />
        </div>
      </div>
      <div class="player-controls-row">
        <button
          type="button"
          class="surface player-ctl"
          :aria-label="playing ? 'Pause' : 'Play'"
          @click="togglePlay"
        >
          <Icon :name="playing ? 'pause' : 'play'" :size="24" />
        </button>
        <span class="player-time">{{ fmt(currentTime) }} / {{ fmt(durationShown || durationSec) }}</span>
        <span v-if="!entitled" class="chip">
          <Icon name="lock" :size="14" />
          {{ video.price.toLocaleString("en-US") }} {{ video.currency }}
        </span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.player-screen {
  padding-top: 12px;
}

.player-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 12px;
}

.player-back {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 48px;
  padding: 0 18px 0 12px;
  border: none;
  color: var(--text);
  font-size: 15px;
  font-weight: 700;
  cursor: pointer;
}

.player-stage {
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 9;
  border-radius: var(--radius-card);
  overflow: hidden;
  background: #050506;
}

.player-video {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
  transition: opacity 200ms var(--ease-out);
}

.player-video.is-hidden {
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
}

.player-full {
  z-index: 2;
}

/* Per-user watermark: drifts between corners so it cannot be cropped away,
   stays subtle under normal watching. Sits above both video layers. */
.player-watermark {
  position: absolute;
  z-index: 3;
  left: 4%;
  top: 8%;
  pointer-events: none;
  animation: watermark-drift 36s ease-in-out infinite;
}

.player-watermark span {
  display: inline-block;
  padding: 4px 10px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.45);
  color: #fff;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
}

@keyframes watermark-drift {
  0% {
    left: 4%;
    top: 8%;
  }
  25% {
    left: 62%;
    top: 8%;
  }
  50% {
    left: 62%;
    top: 74%;
  }
  75% {
    left: 4%;
    top: 74%;
  }
  100% {
    left: 4%;
    top: 8%;
  }
}

@media (prefers-reduced-motion: reduce) {
  .player-watermark {
    animation: none;
    left: 12px;
    top: 12px;
  }
}

/* The unlock moment: full layer blurs in, then clears (<=400ms). */
.player-stage.unlocking .player-full {
  animation: unlock-clear 400ms var(--ease-out) both;
}

@keyframes unlock-clear {
  from {
    opacity: 0;
    filter: blur(18px);
  }
  to {
    opacity: 1;
    filter: blur(0);
  }
}

.player-overlay {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  padding: 16px;
}

.player-loading-pill {
  width: 220px;
}

.player-bigplay {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: none;
  cursor: pointer;
}

.player-bigplay-circle {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 84px;
  height: 84px;
  color: var(--text);
}

.player-bottom {
  margin-top: 14px;
}

.player-progress {
  padding: 10px 0;
  cursor: pointer;
}

.player-progress-track {
  height: 6px;
  border-radius: var(--radius-pill);
  background: rgba(255, 255, 255, 0.16);
  overflow: hidden;
}

.player-progress-fill {
  height: 100%;
  width: 100%;
  background: var(--lime);
  border-radius: var(--radius-pill);
  transform-origin: left center;
  transition: transform 200ms linear;
}

.player-controls-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 4px;
}

.player-ctl {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 52px;
  height: 52px;
  border: none;
  border-radius: var(--radius-pill);
  color: var(--text);
  cursor: pointer;
  transition: transform 150ms var(--ease-out);
}

.player-ctl:active {
  transform: scale(0.94);
}

.player-time {
  font-size: 15px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
</style>
