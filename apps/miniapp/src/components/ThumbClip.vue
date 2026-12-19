<script lang="ts">
// Slots are shared by every clip on the page, so they live at module level.
const MAX_PLAYING = 2;
const playing = new Set<symbol>();
const waiters = new Set<() => void>();

function acquire(id: symbol): boolean {
  if (playing.has(id)) return true;
  if (playing.size >= MAX_PLAYING) return false;
  playing.add(id);
  return true;
}

function release(id: symbol): void {
  if (playing.delete(id)) waiters.forEach((wake) => wake());
}
</script>

<script setup lang="ts">
// Silent 3-6 s loop shown on top of a poster inside "On Show" rooms (D60).
// - Phones: plays while the card is on screen. Desktop (hover + fine pointer): plays on hover.
// - Light on data: the file is only attached when the card is near the viewport, and at
//   most MAX_PLAYING clips run at once. Save-Data and reduced-motion users keep the poster.
// - The poster stays underneath and the clip fades in once it is really playing, so a slow
//   network or a decode problem never shows a black box. It is decoration only: the whole
//   card (the element marked data-clip-host) stays the tap target.
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

const props = defineProps<{ src: string }>();

const video = ref<HTMLVideoElement | null>(null);
const live = ref(false);
const failed = ref(false);
const near = ref(false);

const id = Symbol("thumb-clip");
let visible = false;
let hovering = false;
let host: HTMLElement | null = null;
let nearObserver: IntersectionObserver | null = null;
let visibleObserver: IntersectionObserver | null = null;

const fine = window.matchMedia("(hover: hover) and (pointer: fine)").matches;
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const saveData =
  (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData === true;
const blocked = reducedMotion || saveData;

function wants(): boolean {
  return !blocked && !document.hidden && near.value && (fine ? hovering : visible);
}

function sync(): void {
  const el = video.value;
  if (!el || failed.value) return;
  if (wants()) {
    if (acquire(id)) {
      void el.play().catch(() => {
        /* autoplay refused: the poster just stays */
      });
    } else {
      el.pause(); // all slots busy: wait for release() to wake us
    }
    return;
  }
  el.pause();
  release(id);
  live.value = false;
  try {
    el.currentTime = 0;
  } catch {
    /* not loaded yet */
  }
}

function onEnter(): void {
  hovering = true;
  sync();
}

function onLeave(): void {
  hovering = false;
  sync();
}

watch(near, async () => {
  await nextTick();
  const el = video.value;
  // Scrolled far away: drop the file instead of keeping it buffered.
  if (el && !near.value) {
    el.pause();
    el.load();
    live.value = false;
  }
  sync();
});

onMounted(() => {
  const el = video.value;
  if (el) {
    el.muted = true; // iOS only autoplays a video whose muted PROPERTY is set
    el.defaultMuted = true;
  }
  host = el?.closest<HTMLElement>("[data-clip-host]") ?? null;
  waiters.add(sync);
  document.addEventListener("visibilitychange", sync);

  if (fine && host) {
    host.addEventListener("mouseenter", onEnter);
    host.addEventListener("mouseleave", onLeave);
    host.addEventListener("focusin", onEnter);
    host.addEventListener("focusout", onLeave);
  }

  if (typeof IntersectionObserver === "undefined" || !el) {
    near.value = true;
    visible = true;
    return;
  }
  nearObserver = new IntersectionObserver(
    (entries) => {
      near.value = entries.some((e) => e.isIntersecting);
    },
    { rootMargin: "300px 0px" },
  );
  visibleObserver = new IntersectionObserver(
    (entries) => {
      visible = entries.some((e) => e.intersectionRatio >= 0.5);
      sync();
    },
    { threshold: [0, 0.5] },
  );
  nearObserver.observe(el);
  visibleObserver.observe(el);
});

onBeforeUnmount(() => {
  nearObserver?.disconnect();
  visibleObserver?.disconnect();
  waiters.delete(sync);
  document.removeEventListener("visibilitychange", sync);
  if (host) {
    host.removeEventListener("mouseenter", onEnter);
    host.removeEventListener("mouseleave", onLeave);
    host.removeEventListener("focusin", onEnter);
    host.removeEventListener("focusout", onLeave);
  }
  release(id);
});
</script>

<template>
  <video
    v-if="!failed && !blocked"
    ref="video"
    class="thumb-clip"
    :class="{ 'is-live': live }"
    :src="near ? props.src : undefined"
    muted
    loop
    playsinline
    preload="auto"
    disablepictureinpicture
    disableremoteplayback
    tabindex="-1"
    aria-hidden="true"
    @playing="live = true"
    @error="failed = true"
  ></video>
</template>

<style scoped>
.thumb-clip {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  opacity: 0;
  transition: opacity 300ms ease;
  pointer-events: none;
}

.thumb-clip.is-live {
  opacity: 1;
}
</style>
