<script setup lang="ts">
/**
 * D105 extra video player: a small full-screen overlay for an unlocked extra
 * clip. The server already enforced the paywall at /play (locked token byte
 * limit 0); this only plays the entitled stream. No comments, no tip rail,
 * no wall — those belong to the live room. Seek is allowed (it is paid for),
 * the brand mark stays on the frame like the room player.
 */
import { onBeforeUnmount, onMounted, ref } from "vue";
import { absUrl, fetchPlay, type ExtraVideo } from "../api";
import BrandLogo from "./BrandLogo.vue";
import { hapticSelection } from "../telegram";

const props = defineProps<{ video: ExtraVideo; profileName: string }>();
const emit = defineEmits<{ close: [] }>();

const root = ref<HTMLElement | null>(null);
const el = ref<HTMLVideoElement | null>(null);
const src = ref("");
const loading = ref(true);
const failed = ref(false);
const playing = ref(false);
const ended = ref(false);
const position = ref(0);
const duration = ref(props.video.durationSec || 0);
let retried = false;

async function load(): Promise<void> {
  loading.value = true;
  failed.value = false;
  try {
    const play = await fetchPlay(props.video.id);
    src.value = absUrl(play.fullUrl);
    if (play.durationSec > 0) duration.value = play.durationSec;
  } catch {
    failed.value = true;
    loading.value = false;
  }
}

async function tryPlay(): Promise<void> {
  const video = el.value;
  if (!video) return;
  try {
    await video.play();
  } catch {
    // Autoplay with sound refused: the big play button stays for one tap.
    playing.value = false;
  }
}

function onLoaded(): void {
  loading.value = false;
  void tryPlay();
}

function onError(): void {
  if (!retried && src.value) {
    retried = true;
    void load();
    return;
  }
  failed.value = true;
  loading.value = false;
}

function toggle(): void {
  const video = el.value;
  if (!video) return;
  hapticSelection();
  if (ended.value) {
    video.currentTime = 0;
    ended.value = false;
    void tryPlay();
    return;
  }
  if (video.paused) void tryPlay();
  else video.pause();
}

function seek(event: Event): void {
  const video = el.value;
  if (!video || duration.value <= 0) return;
  const ratio = Number((event.target as HTMLInputElement).value) / 1000;
  video.currentTime = ratio * duration.value;
  ended.value = false;
}

async function fullscreen(): Promise<void> {
  hapticSelection();
  try {
    await root.value?.requestFullscreen();
    const orientation = screen.orientation as ScreenOrientation & {
      lock?: (o: string) => Promise<void>;
    };
    const landscape = (el.value?.videoWidth ?? 0) >= (el.value?.videoHeight ?? 0);
    await orientation.lock?.(landscape ? "landscape" : "portrait").catch(() => undefined);
  } catch {
    // Telegram WebView may refuse; the overlay already fills the screen.
  }
}

function fmt(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  return `${m}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
}

onMounted(() => void load());
onBeforeUnmount(() => {
  el.value?.pause();
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
});
</script>

<template>
  <div ref="root" class="extra-player" role="dialog" aria-label="Extra video">
    <video
      v-if="src"
      ref="el"
      class="stage"
      :src="src"
      :poster="video.posterUrl ? absUrl(video.posterUrl) : undefined"
      playsinline
      preload="auto"
      disablepictureinpicture
      @loadeddata="onLoaded"
      @playing="playing = true; ended = false"
      @pause="playing = false"
      @ended="ended = true; playing = false"
      @timeupdate="position = el?.currentTime ?? 0"
      @durationchange="duration = el?.duration || duration"
      @error="onError"
      @click="toggle"
    />
    <div v-if="loading" class="center"><span class="spinner" aria-hidden="true" /></div>
    <div v-else-if="failed" class="center">
      <p>Couldn't load this video.</p>
      <button type="button" class="pill" @click="retried = false; load()">Try again</button>
    </div>
    <button
      v-else-if="!playing"
      type="button"
      class="big-play"
      :aria-label="ended ? 'Watch again' : 'Play'"
      @click="toggle"
    >
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path v-if="!ended" d="M8 5.5v13l11-6.5z" />
        <path v-else d="M12 5a7 7 0 1 1-6.32 4H4a8 8 0 1 0 2.34-5.66L4 5v6h6L7.9 8.9A7 7 0 0 1 12 5z" />
      </svg>
    </button>

    <div class="top">
      <button type="button" class="round" aria-label="Close" @click="emit('close')">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
      <div class="titles">
        <strong>{{ video.caption }}</strong>
        <span>{{ profileName }}</span>
      </div>
      <button type="button" class="round" aria-label="Fullscreen" @click="fullscreen">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
          <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
        </svg>
      </button>
    </div>

    <BrandLogo class="brand" aria-hidden="true" />

    <div class="controls">
      <span class="time">{{ fmt(position) }} / {{ fmt(duration) }}</span>
      <input
        class="seek"
        type="range"
        min="0"
        max="1000"
        :value="duration > 0 ? Math.round((position / duration) * 1000) : 0"
        aria-label="Seek"
        @input="seek"
      />
    </div>
  </div>
</template>

<style scoped>
.extra-player {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: #000;
  color: #fff;
  display: flex;
  flex-direction: column;
}
.stage {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
}
.center {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  align-content: center;
  gap: 14px;
  font-weight: 700;
}
.spinner {
  width: 38px;
  height: 38px;
  border-radius: 50%;
  border: 3px solid rgba(255, 255, 255, 0.25);
  border-top-color: #ff2e7e;
  animation: spin 0.8s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.pill {
  font: inherit;
  font-weight: 900;
  border: none;
  border-radius: var(--radius-pill);
  padding: 12px 22px;
  background: rgba(255, 255, 255, 0.14);
  color: #fff;
  cursor: pointer;
}
.big-play {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 76px;
  height: 76px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.35);
  background: rgba(10, 8, 10, 0.55);
  backdrop-filter: blur(6px);
  color: #fff;
  display: grid;
  place-items: center;
  cursor: pointer;
}
.big-play svg {
  width: 34px;
  height: 34px;
}
.top {
  position: relative;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: calc(14px + env(safe-area-inset-top, 0px)) 16px 10px;
  background: linear-gradient(to bottom, rgba(0, 0, 0, 0.65), transparent);
}
.round {
  flex: none;
  width: 42px;
  height: 42px;
  border-radius: 50%;
  border: none;
  background: rgba(10, 8, 10, 0.6);
  color: #fff;
  display: grid;
  place-items: center;
  cursor: pointer;
}
.round svg {
  width: 20px;
  height: 20px;
}
.titles {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.titles strong {
  font-size: 15px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.titles span {
  font-size: 12.5px;
  color: #d8c6ce;
  font-weight: 700;
}
.brand {
  position: absolute;
  left: 16px;
  bottom: 86px;
  width: 74px;
  opacity: 0.55;
  pointer-events: none;
  z-index: 2;
}
.controls {
  position: relative;
  z-index: 2;
  margin-top: auto;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 16px calc(16px + env(safe-area-inset-bottom, 0px));
  background: linear-gradient(to top, rgba(0, 0, 0, 0.7), transparent);
}
.time {
  font-size: 12.5px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  flex: none;
}
.seek {
  flex: 1;
  accent-color: #ff2e7e;
  height: 28px;
}
@media (prefers-reduced-motion: reduce) {
  .spinner {
    animation-duration: 2s;
  }
}
</style>
