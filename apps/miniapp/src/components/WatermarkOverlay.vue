<script setup lang="ts">
/**
 * Side-alternating brand watermark (D39). Pure UI overlay drawn over the video
 * frame (never burned into the file): AV-LIVE logo + app host, visible on the
 * left side, fades out, then the right side, repeating. The height is random
 * inside a middle band on every appearance so the spot is not predictable.
 *
 * Opacity, logo size and URL size come from the admin dashboard (resolved by
 * the worker as video override ?? saved default). The overlay ignores pointer
 * events and is hidden from assistive tech. It moves only while fully faded
 * out, so the eye never follows motion; only opacity animates.
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { Rect } from "../logoGeometry";
import {
  computeWatermarkLayout,
  otherSide,
  pickHeightUnit,
  WM_FADE_MS,
  WM_VISIBLE_MS,
  type WatermarkSide,
} from "../watermarkGeometry";
import BrandLogo from "./BrandLogo.vue";

const props = defineProps<{
  /** Rendered video frame inside the stage, stage px. */
  frame: Rect;
  opacity: number;
  logoPct: number;
  urlPct: number;
  urlText: string;
}>();

const side = ref<WatermarkSide>("left");
const heightUnit = ref(0.5);
const shown = ref(false);

let timer: number | null = null;
let raf = 0;
let disposed = false;

function clearTimers(): void {
  if (timer !== null) window.clearTimeout(timer);
  timer = null;
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
}

/** Place while hidden, then fade in on the next frames so the opacity transition runs. */
function showOn(target: WatermarkSide): void {
  if (disposed) return;
  side.value = target;
  heightUnit.value = pickHeightUnit();
  shown.value = false;
  raf = requestAnimationFrame(() => {
    raf = requestAnimationFrame(() => {
      if (disposed) return;
      shown.value = true;
      timer = window.setTimeout(() => {
        shown.value = false;
        // The next spot is chosen only after the fade-out has finished.
        timer = window.setTimeout(() => showOn(otherSide(target)), WM_FADE_MS + 100);
      }, WM_VISIBLE_MS);
    });
  });
}

onMounted(() => showOn("left"));
onBeforeUnmount(() => {
  disposed = true;
  clearTimers();
});

const layout = computed(() =>
  computeWatermarkLayout(props.frame, side.value, heightUnit.value, {
    logoPct: props.logoPct,
    urlPct: props.urlPct,
    urlText: props.urlText,
  }),
);

const boxStyle = computed(() => ({
  left: `${layout.value.centerX}px`,
  top: `${layout.value.centerY}px`,
  fontSize: `${layout.value.fontPx}px`,
  opacity: shown.value ? props.opacity : 0,
  transitionDuration: `${WM_FADE_MS}ms`,
}));
</script>

<template>
  <div class="wm" aria-hidden="true" :style="boxStyle">
    <div class="wm-logo" :style="{ width: `${layout.logoWidthPx}px` }">
      <BrandLogo />
    </div>
    <span v-if="urlText" class="wm-url">{{ urlText }}</span>
  </div>
</template>

<style scoped>
.wm {
  position: absolute;
  z-index: 3;
  transform: translate(-50%, -50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.3em;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
  /* Only opacity animates; left/top change while the mark is fully hidden. */
  transition-property: opacity;
  transition-timing-function: ease-out;
  will-change: opacity;
}

.wm-url {
  color: #ffffff;
  font-weight: 500;
  line-height: 1.25;
  letter-spacing: 0.02em;
  white-space: nowrap;
  /* Keeps the host readable on bright frames without a GPU filter over live video. */
  text-shadow: 0 0 3px rgba(0, 0, 0, 0.55);
}
</style>
