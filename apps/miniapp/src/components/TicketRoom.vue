<script setup lang="ts">
/**
 * Locked Ticket Show (D106, option C Pink Spotlight): blurred loop behind a
 * pink-glow avatar ring, invite line, the show caption as her quote, a
 * watching stack with a slowly climbing count, an on-air timer, and one pink
 * Get Ticket button. No preview, no duration, no balance line (owner call).
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { absUrl, fetchPlay, type CatalogVideo } from "../api";

const props = defineProps<{
  video: CatalogVideo;
  name: string;
  picUrl: string | null;
  loading: boolean;
  error: string | null;
}>();
defineEmits<{ back: []; buy: [] }>();

const blurUrl = ref("");
let alive = true;

/** Same social-proof rhythm as the live-room wall (D92): random-low start,
 *  climbs slowly toward a cap while the wall is up. */
const watchingNow = ref(15 + Math.floor(Math.random() * 11));
const watchingCap = 32 + Math.floor(Math.random() * 9);
/** On-air clock: the show is already running when the wall opens. */
const onAirSec = ref(90 + Math.floor(Math.random() * 150));
const onAir = computed(() => {
  const m = Math.floor(onAirSec.value / 60);
  return `${String(m).padStart(2, "0")}:${String(onAirSec.value % 60).padStart(2, "0")}`;
});
let watchingTimer: number | undefined;
let clockTimer: number | undefined;

onMounted(async () => {
  watchingTimer = window.setInterval(() => {
    if (watchingNow.value < watchingCap && Math.random() < 0.7) watchingNow.value += 1;
  }, 2600);
  clockTimer = window.setInterval(() => {
    onAirSec.value += 1;
  }, 1000);
  try {
    const info = await fetchPlay(props.video.id);
    if (alive) blurUrl.value = absUrl(info.blurUrl);
  } catch {
    // The blurred poster stays; buying does not depend on the loop.
  }
});
onBeforeUnmount(() => {
  alive = false;
  window.clearInterval(watchingTimer);
  window.clearInterval(clockTimer);
});
</script>

<template>
  <div class="room">
    <video
      class="bg"
      :src="blurUrl || undefined"
      :poster="video.posterUrl ? absUrl(video.posterUrl) : undefined"
      autoplay
      muted
      loop
      playsinline
      disablepictureinpicture
    />
    <div class="shade" aria-hidden="true" />
    <button type="button" class="back" @click="$emit('back')">‹ Back</button>
    <div class="wall">
      <div class="ring">
        <img v-if="picUrl" class="avatar" :src="absUrl(picUrl)" :alt="name" />
        <span v-else class="avatar avatar-fallback" aria-hidden="true">{{ name.slice(0, 1) }}</span>
      </div>
      <p class="invite"><b>{{ name }}</b> invites you to Ticket Show</p>
      <p v-if="video.title" class="caption">“{{ video.title }}”</p>
      <div class="watching">
        <span class="faces" aria-hidden="true">
          <span class="face f1" /><span class="face f2" /><span class="face f3" /><span class="face f4" />
        </span>
        <span>{{ watchingNow }} people already watching</span>
      </div>
      <p class="timer">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
          <circle cx="12" cy="13" r="8" /><path d="M12 9v4l2.5 2.5M9 2.5h6" />
        </svg>
        The show is on: <b>{{ onAir }}</b>
      </p>
      <button type="button" class="get" :disabled="loading" @click="$emit('buy')">
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M3 9V7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a2.5 2.5 0 0 0 0 5v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2.5 2.5 0 0 0 0-5zm11-2v2h2V7h-2zm0 4v2h2v-2h-2zm0 4v2h2v-2h-2z" />
        </svg>
        {{ loading ? "Opening…" : `Get Ticket ${video.ticketTokens} tk` }}
      </button>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
    </div>
  </div>
</template>

<style scoped>
.room {
  position: fixed;
  inset: 0;
  overflow: hidden;
  background: #000;
  color: #fff;
}
.bg {
  width: 100%;
  height: 100%;
  object-fit: cover;
  pointer-events: none;
  filter: brightness(0.72) saturate(1.05);
}
.shade {
  position: absolute;
  inset: 0;
  background:
    radial-gradient(90% 55% at 50% 38%, rgba(255, 46, 126, 0.16), transparent 70%),
    linear-gradient(to bottom, rgba(0, 0, 0, 0.35), transparent 30%, transparent 62%, rgba(0, 0, 0, 0.55));
  pointer-events: none;
}
.back {
  position: absolute;
  top: calc(12px + env(safe-area-inset-top, 0px));
  left: 12px;
  z-index: 3;
  min-height: 48px;
  padding: 0 18px;
  border: 0;
  border-radius: 99px;
  background: rgba(24, 26, 31, 0.72);
  color: #fff;
  font: inherit;
  font-weight: 700;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
}
.wall {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 13px;
  padding: 24px;
  text-align: center;
  pointer-events: none;
}
.wall > * {
  pointer-events: auto;
}
.ring {
  padding: 4px;
  border-radius: 50%;
  background: conic-gradient(from 210deg, #ff2e7e, #ffb3cd, #ff2e7e);
  box-shadow: 0 0 38px rgba(255, 46, 126, 0.55);
  animation: ring-in 480ms var(--ease-out) both;
}
.avatar {
  display: block;
  width: 92px;
  height: 92px;
  border-radius: 50%;
  object-fit: cover;
  border: 3px solid #1c0f16;
}
.avatar-fallback {
  display: grid;
  place-items: center;
  background: linear-gradient(140deg, #ffb3cd, #ff2e7e 60%, #8f1446);
  font-size: 38px;
  font-weight: 900;
}
.invite {
  margin: 2px 0 0;
  font-size: 17px;
  font-weight: 700;
  text-shadow: 0 2px 14px rgba(0, 0, 0, 0.7);
}
.invite b {
  color: #ff5c93;
}
.caption {
  margin: 0;
  max-width: 330px;
  font-size: 19px;
  font-weight: 900;
  line-height: 1.42;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  text-shadow: 0 2px 16px rgba(0, 0, 0, 0.75);
}
.watching {
  display: flex;
  align-items: center;
  gap: 9px;
  font-size: 13.5px;
  font-weight: 700;
  color: #f3dbe4;
  text-shadow: 0 1px 10px rgba(0, 0, 0, 0.7);
}
.faces {
  display: flex;
}
.face {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  border: 2px solid rgba(20, 10, 16, 0.9);
  margin-left: -8px;
}
.face:first-child {
  margin-left: 0;
}
.f1 { background: linear-gradient(140deg, #e5b7c9, #c98aa5); }
.f2 { background: linear-gradient(140deg, #b98fa3, #8f6b7d); }
.f3 { background: linear-gradient(140deg, #f2d3df, #d9a3ba); }
.f4 { background: linear-gradient(140deg, #9a7d8c, #6e5563); }
.timer {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13.5px;
  font-weight: 700;
  color: #e8ccd6;
  text-shadow: 0 1px 10px rgba(0, 0, 0, 0.7);
}
.timer svg {
  width: 16px;
  height: 16px;
  color: #ff5c93;
}
.timer b {
  color: #fff;
  font-variant-numeric: tabular-nums;
}
.get {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  width: min(100%, 330px);
  min-height: 56px;
  margin-top: 4px;
  border: 0;
  border-radius: 99px;
  background: linear-gradient(135deg, #ff2e7e, #c2183a);
  color: #fff;
  font: inherit;
  font-size: 17px;
  font-weight: 900;
  box-shadow: 0 10px 28px rgba(255, 46, 126, 0.48);
  cursor: pointer;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
}
.get svg {
  width: 24px;
  height: 24px;
}
.get:active {
  transform: scale(0.97);
}
.get:disabled {
  opacity: 0.6;
}
.error {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: #ff8a8a;
}
@keyframes ring-in {
  from {
    opacity: 0;
    transform: scale(0.82);
  }
}
@media (prefers-reduced-motion: reduce) {
  .ring {
    animation: none;
  }
}
</style>
