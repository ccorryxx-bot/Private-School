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
 * pauses/hides and the (silent) blurred layer continues under the gold
 * ticket wall (paywall state itself lives in App.vue; this component only
 * renders it and emits buy/dismiss intents). On confirm the full layer
 * seeks to the blurred position and the
 * blur-to-clear unlock transition plays. The paywall itself is server-side
 * (byte-limited tokens) — this layering is presentation only.
 */
const props = defineProps<{
  video: CatalogVideo;
  /** Profile display name for the gold ticket wall (App resolves the
   * synthetic "__all__" group name for unassigned videos). */
  profileName: string;
  /** Profile pic path (relative worker URL) or null -> letter avatar. */
  profilePicUrl: string | null;
  balanceMmk: number;
  canAfford: boolean;
  payLoading: boolean;
  payError: string | null;
  /** Selected entitlement is pending admin review -> wall shows the
   * waiting branch instead of the buy ticket. */
  isPending: boolean;
  /** App-owned paywall visibility (sheetOpen in App.vue). */
  showWall: boolean;
  /** Tester-only seek (D19): server-verified via /api/me. False/absent means
   * the seek bar does not render at all (D15/D18 behaviour unchanged). */
  canSeek?: boolean;
}>();
const emit = defineEmits<{
  back: [];
  "need-payment": [];
  expired: [];
  unlocked: [];
  "stream-in-use": [];
  /** Gold ticket button: App runs the existing buy-or-top-up flow. */
  buy: [];
  "check-status": [];
  dismiss: [];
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
const rootEl = ref<HTMLDivElement | null>(null);
const fsMode = ref<"none" | "full" | "theatre">("none");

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

/** Fake-but-stable watcher count for the gold ticket wall: same video id
 * always hashes to the same number in 12..48. Display copy only. */
function fakeWatchingCount(videoId: string): number {
  let h = 0;
  for (let i = 0; i < videoId.length; i++) {
    h = (h * 31 + videoId.charCodeAt(i)) >>> 0;
  }
  return 12 + (h % 37);
}
const watchingCount = fakeWatchingCount(props.video.id);
const profileInitial = computed(() => [...props.profileName][0] ?? "?");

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

/**
 * Tester-only seek (D19). Within the free preview it seeks the full layer;
 * past the preview while unentitled it lands on the blurred layer under the
 * gold wall (never seeks the byte-limited full stream into a 416 — the
 * server clamps lim to the preview bytes). Seeking back inside the preview
 * restores full-layer playback. Entitled testers seek anywhere on full.
 * Grants nothing: server byte limits are unchanged for every user.
 */
function seekTo(target: number): void {
  if (!props.canSeek) return;
  const t = Math.min(
    Math.max(0, target),
    durationSec.value > 0 ? durationSec.value : Math.max(0, target),
  );
  const wasPlaying = isPlayingNow();
  currentTime.value = t;
  if (!entitled.value && previewSec.value > 0 && t >= previewSec.value) {
    const b = blurEl.value;
    fullEl.value?.pause();
    if (mode.value !== "blur") {
      mode.value = "blur";
      emit("need-payment");
    }
    if (b) {
      b.muted = true;
      void seekWhenReady(b, t).then(() => {
        if (wasPlaying) void b.play().catch(() => undefined);
      });
    }
    return;
  }
  if (mode.value === "blur") {
    const f = fullEl.value;
    blurEl.value?.pause();
    mode.value = "full";
    if (props.showWall) emit("dismiss");
    if (f) {
      void seekWhenReady(f, t).then(() => {
        if (wasPlaying) {
          void f.play().catch(() => {
            needsTap.value = true;
          });
        }
      });
    }
    return;
  }
  const el = activeEl();
  if (el) void seekWhenReady(el, t);
  // Keep the hidden blurred layer roughly in sync for a seamless switch.
  if (blurEl.value) void seekWhenReady(blurEl.value, t);
}

let seekDragging = false;

function seekRatio(event: PointerEvent): number | null {
  const target = event.currentTarget as HTMLElement | null;
  if (!target) return null;
  const rect = target.getBoundingClientRect();
  if (rect.width <= 0 || !durationSec.value) return null;
  return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
}

function onSeekPointerDown(event: PointerEvent): void {
  if (!props.canSeek) return;
  seekDragging = true;
  try {
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  } catch {
    // Capture is best-effort; a plain tap still seeks on pointerdown.
  }
  const ratio = seekRatio(event);
  if (ratio !== null) seekTo(ratio * durationSec.value);
}

function onSeekPointerMove(event: PointerEvent): void {
  if (!seekDragging || !props.canSeek) return;
  const ratio = seekRatio(event);
  if (ratio !== null) seekTo(ratio * durationSec.value);
}

function onSeekPointerUp(): void {
  seekDragging = false;
}

type FsDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => void;
};

function syncFs(): void {
  const d = document as FsDocument;
  const active = d.fullscreenElement ?? d.webkitFullscreenElement ?? null;
  if (active) {
    fsMode.value = "full";
  } else if (fsMode.value === "full") {
    fsMode.value = "none";
  }
}

/**
 * Fullscreen: player root requestFullscreen first (the root contains the
 * below-video bar, so the bar and this toggle stay visible in fullscreen);
 * where the API is missing or rejects (iOS Safari, some Telegram WebViews)
 * fall back to an in-page theatre fill. Deliberately no
 * webkitEnterFullscreen on the video: the native player brings back
 * scrubbing and bypasses the two-layer setup.
 */
async function toggleFullscreen(): Promise<void> {
  if (fsMode.value === "theatre") {
    fsMode.value = "none";
    return;
  }
  if (fsMode.value === "full") {
    try {
      const d = document as FsDocument;
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (d.webkitExitFullscreen) {
        d.webkitExitFullscreen();
      } else {
        fsMode.value = "none";
      }
    } catch {
      fsMode.value = "none";
    }
    return;
  }
  const root = rootEl.value;
  if (root && typeof root.requestFullscreen === "function") {
    try {
      await root.requestFullscreen();
      return; // fullscreenchange sets fsMode
    } catch {
      // fall through to theatre fill
    }
  }
  fsMode.value = "theatre";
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
  document.addEventListener("fullscreenchange", syncFs);
  document.addEventListener("webkitfullscreenchange", syncFs);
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
  document.removeEventListener("fullscreenchange", syncFs);
  document.removeEventListener("webkitfullscreenchange", syncFs);
  saveNow(true);
  releaseStreamSession(props.video.id, sessionId);
  fullEl.value?.pause();
  blurEl.value?.pause();
});
</script>

<template>
  <div ref="rootEl" class="screen player-screen" :class="{ theatre: fsMode === 'theatre' }">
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

    <div class="player-bar">
      <div
        v-if="canSeek"
        class="player-progress"
        role="slider"
        aria-label="Seek"
        :aria-valuenow="Math.round(progressPct)"
        aria-valuemin="0"
        aria-valuemax="100"
        @pointerdown="onSeekPointerDown"
        @pointermove="onSeekPointerMove"
        @pointerup="onSeekPointerUp"
        @pointercancel="onSeekPointerUp"
      >
        <div class="player-progress-track">
          <div
            class="player-progress-fill"
            :style="{ transform: `scaleX(${progressPct / 100})` }"
          />
        </div>
      </div>
      <div class="player-controls-row">
        <button type="button" class="surface player-back" @click="emit('back')">
          <Icon name="back" :size="20" />
          <span>နောက်</span>
        </button>
        <button
          type="button"
          class="surface player-ctl"
          :aria-label="playing ? 'Pause' : 'Play'"
          @click="togglePlay"
        >
          <Icon :name="playing ? 'pause' : 'play'" :size="24" />
        </button>
        <span class="player-time">{{ fmt(currentTime) }} / {{ fmt(durationShown || durationSec) }}</span>
        <span class="player-spacer" />
        <button
          v-if="mode !== 'loading' && mode !== 'error'"
          type="button"
          class="surface player-ctl"
          :aria-label="fsMode === 'none' ? 'Fullscreen' : 'Exit fullscreen'"
          @click="toggleFullscreen"
        >
          <Icon :name="fsMode === 'none' ? 'expand' : 'compress'" :size="22" />
        </button>
      </div>
      <div v-if="!entitled || mode === 'blur'" class="player-chips-row">
        <span v-if="!entitled" class="chip">
          <Icon name="lock" :size="14" />
          {{ video.price.toLocaleString("en-US") }} {{ video.currency }}
        </span>
        <span v-if="!entitled && mode === 'full'" class="chip chip-amber">
          အခမဲ့ {{ remainingPreview }} စက္ကန့်
        </span>
        <span v-else-if="mode === 'blur'" class="chip">
          <Icon name="muted" :size="14" /> အသံမရှိ
        </span>
      </div>
    </div>

    <!-- Gold ticket blur wall (B1): full overlay over the blurred layer;
         buy state and handlers stay in App.vue (props/emits only here). -->
    <div v-if="showWall" class="wall-backdrop" @click.self="emit('dismiss')">
      <div class="wall-col">
        <template v-if="isPending">
          <div class="state-icon-pill wall-icon"><Icon name="lock" :size="36" /></div>
          <h2 class="state-title">ငွေပေးချေမှု စစ်ဆေးနေသည်</h2>
          <p class="state-text">admin အတည်ပြုပြီးရင် အလိုအလျောက် ဆက်ကြည့်နိုင်မည်</p>
          <div class="stack">
            <AppButton variant="primary" block @click="emit('check-status')">အခြေအနေ ကြည့်ရန်</AppButton>
            <AppButton variant="ghost" block @click="emit('dismiss')">နောက်မှ ကြည့်မည်</AppButton>
          </div>
        </template>
        <template v-else>
          <p class="wall-invite">
            <span class="wall-profile-name">{{ profileName }}</span>
            တင်ထားတဲ့ video ကို ဆက်ကြည့်မလား?
          </p>
          <div class="wall-card-wrap">
            <div class="wall-avatar">
              <img
                v-if="profilePicUrl"
                :src="absUrl(profilePicUrl)"
                :alt="profileName"
                class="wall-avatar-img"
              />
              <span v-else class="wall-avatar-letter" aria-hidden="true">{{ profileInitial }}</span>
            </div>
            <span class="wall-locked-badge">
              <Icon name="lock" :size="12" /> LOCKED
            </span>
            <div class="wall-card">
              <p class="wall-title">“{{ video.title }}”</p>
              <p class="wall-sub">အခမဲ့ {{ previewSec }} စက္ကန့် ကြည့်ပြီးပြီ — ဆက်ကြည့်ရန် ဖွင့်ပါ</p>
            </div>
          </div>
          <button
            type="button"
            class="wall-get-btn"
            :disabled="payLoading"
            @click="emit('buy')"
          >
            <span v-if="payLoading" class="wall-spinner" aria-hidden="true" />
            <Icon v-else name="ticket" :size="20" />
            <span>Get {{ video.price.toLocaleString("en-US") }} {{ video.currency }}</span>
          </button>
          <p v-if="payError" class="wall-error">{{ payError }}</p>
          <p class="wall-balance">
            လက်ကျန် · {{ balanceMmk.toLocaleString("en-US") }} MMK
          </p>
          <p class="wall-watching">
            <Icon name="eye" :size="18" />
            <span>{{ watchingCount }} people already watching</span>
          </p>
          <AppButton variant="ghost" block @click="emit('dismiss')">နောက်မှ ကြည့်မည်</AppButton>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.player-screen {
  padding: 0 0 calc(16px + env(safe-area-inset-bottom, 0px));
}

.player-back {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 48px;
  padding: 0 16px 0 10px;
  border: none;
  color: var(--text);
  font-family: inherit;
  font-size: 15px;
  font-weight: 700;
  cursor: pointer;
  transition: transform 150ms var(--ease-out);
}

.player-back:active {
  transform: scale(0.94);
}

.player-stage {
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 9;
  overflow: hidden;
  background: #050506;
}

/* Fullscreen target is the player root, so the below-video bar (with the
   fullscreen toggle) stays visible in desktop/Android fullscreen. */
.player-screen:fullscreen,
.player-screen:-webkit-full-screen {
  width: 100%;
  height: 100%;
  padding: 0;
  background: #000;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.player-screen:fullscreen .player-stage,
.player-screen:-webkit-full-screen .player-stage {
  flex: 1;
  min-height: 0;
  aspect-ratio: auto;
}

.player-screen.theatre {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: #000;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.player-screen.theatre .player-stage {
  flex: 1;
  min-height: 0;
  aspect-ratio: auto;
  border-radius: 0;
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

.player-bar {
  padding: 12px 16px 0;
}
.player-progress {
  padding: 10px 0;
  cursor: pointer;
  touch-action: none; /* scrub does not scroll the page on touch */
}
.player-progress-track {
  height: 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.22);
  overflow: hidden;
}
.player-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--lime);
  transform-origin: left center;
}

.player-controls-row {
  display: flex;
  align-items: center;
  gap: 12px;
}

.player-spacer {
  flex: 1;
}

.player-chips-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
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

/* ---------- gold ticket blur wall ---------- */
.wall-backdrop {
  position: fixed;
  inset: 0;
  z-index: 30;
  background: rgba(0, 0, 0, 0.62);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px 16px calc(20px + env(safe-area-inset-bottom, 0px));
  overflow-y: auto;
}

.wall-col {
  width: 100%;
  max-width: 400px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  text-align: center;
}

.wall-icon {
  margin: 0;
}

.wall-col .state-text {
  margin-bottom: 0;
}

.wall-invite {
  margin: 0;
  font-size: 19px;
  font-weight: 700;
  line-height: 1.5;
  color: var(--text);
}

.wall-profile-name {
  color: var(--amber);
}

.wall-card-wrap {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
}

.wall-avatar {
  position: relative;
  z-index: 2;
  flex: none;
  width: 76px;
  height: 76px;
  border-radius: 50%;
  border: 2px solid var(--amber);
  background: linear-gradient(135deg, var(--amber), #ff8a00);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}

.wall-avatar-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.wall-avatar-letter {
  font-size: 32px;
  font-weight: 700;
  line-height: 1;
  color: #201400;
}

.wall-locked-badge {
  position: relative;
  z-index: 3;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-top: -14px;
  padding: 3px 12px;
  border-radius: var(--radius-pill);
  border: 2px solid var(--amber);
  background: var(--surface-deep);
  color: var(--text);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.14em;
}

.wall-card {
  width: 100%;
  margin-top: -16px;
  padding: 32px 20px 20px;
  border: 2px solid rgba(255, 194, 26, 0.6);
  border-radius: var(--radius-card);
  background: rgba(13, 14, 17, 0.85);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
}

.wall-title {
  margin: 0 0 8px;
  font-size: 18px;
  font-weight: 700;
  line-height: 1.45;
  color: var(--text);
  overflow-wrap: break-word;
}

.wall-sub {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.55;
  color: var(--text);
}

.wall-get-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: 100%;
  min-height: 56px;
  padding: 12px 24px;
  border-radius: var(--radius-pill);
  border: 2px solid var(--amber);
  background: var(--amber);
  color: #201400;
  font-family: inherit;
  font-size: 17px;
  font-weight: 700;
  cursor: pointer;
  box-shadow: 0 0 28px rgba(255, 194, 26, 0.45);
  transition:
    transform 150ms var(--ease-out),
    opacity 150ms var(--ease-out);
}

.wall-get-btn:active:not(:disabled) {
  transform: scale(0.97);
}

.wall-get-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.wall-spinner {
  flex: none;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: 2px solid rgba(32, 20, 0, 0.3);
  border-top-color: #201400;
  animation: btn-spin 0.7s linear infinite;
}

.wall-error {
  margin: 0;
  color: var(--danger);
  font-weight: 600;
  font-size: 15px;
}

.wall-balance {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
}

.wall-watching {
  margin: 0;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  color: var(--text);
  font-size: 15px;
  font-weight: 700;
}

.wall-watching svg {
  color: var(--amber);
}
</style>
