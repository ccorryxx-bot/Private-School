<script lang="ts">
// Last value per video, so re-opening a video continues instead of jumping.
const lastCount = new Map<string, number>();
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { SOCIAL_PROOF_CONFIG } from "../socialSeed";
import { pickFitTier, type FitTier } from "../activeViewersFit";

// MOCK (social-proof seed). Swap point for production: replace nextCount()
// with the real count from the Worker. Switch off with
// SOCIAL_PROOF_CONFIG.showActiveViewers = false in socialSeed.ts.

const cfg = SOCIAL_PROOF_CONFIG;

const props = defineProps<{ videoId: string }>();

function randomInt(min: number, max: number): number {
  return Math.floor(min + Math.random() * (max - min + 1));
}

/** D70: walk up or down by 20-80, turning around at the configured limits. */
function nextCount(prev: number): number {
  const step = randomInt(cfg.activeViewersStepMin, cfg.activeViewersStepMax);
  const up =
    prev - step < cfg.activeViewersMin ||
    (prev + step <= cfg.activeViewersMax && Math.random() < 0.5);
  return up ? prev + step : prev - step;
}

let count =
  lastCount.get(props.videoId) ?? randomInt(cfg.activeViewersMin, cfg.activeViewersMax);
lastCount.set(props.videoId, count);
const shown = ref(count);
let timer: number | undefined;
let raf = 0;

function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function tweenTo(target: number): void {
  cancelAnimationFrame(raf);
  if (reducedMotion()) {
    shown.value = target;
    return;
  }
  const from = shown.value;
  const start = performance.now();
  const dur = 600;
  const step = (now: number): void => {
    const t = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - t, 3);
    shown.value = Math.round(from + (target - from) * eased);
    if (t < 1) raf = requestAnimationFrame(step);
  };
  raf = requestAnimationFrame(step);
}

// ---- one-row fit -----------------------------------------------------
// Stays on the same row as its sibling chips. If the full label does not fit
// it becomes "Atv", then drops the bars, then hides. It never wraps.
const root = ref<HTMLElement | null>(null);
const ghostFull = ref<HTMLElement | null>(null);
const ghostShort = ref<HTMLElement | null>(null);
// Hidden until the first measurement so it can never flash on a second line.
const tier = ref<FitTier | null>(null);

const worstCase = computed(() => cfg.activeViewersMax.toLocaleString("en-US"));
const label = computed(() => (tier.value === null || tier.value === 0 ? "active" : "Atv"));
const showBars = computed(() => tier.value === null || tier.value <= 1);
const hidden = computed(() => tier.value === null || tier.value === 3);

function px(v: string): number {
  return parseFloat(v) || 0;
}

function measure(): void {
  const el = root.value;
  const row = el?.parentElement;
  const full = ghostFull.value;
  const short = ghostShort.value;
  if (!el || !row || !full || !short) return;

  const gap = px(getComputedStyle(row).columnGap);
  let used = 0;
  let siblings = 0;
  for (const child of Array.from(row.children)) {
    if (child === el) continue;
    used += child.getBoundingClientRect().width;
    siblings += 1;
  }
  const available = row.clientWidth - used - gap * siblings;

  const bars = short.querySelector(".eq");
  const barsWidth = bars ? bars.getBoundingClientRect().width + px(getComputedStyle(short).columnGap) : 0;

  tier.value = pickFitTier(
    available,
    full.getBoundingClientRect().width,
    short.getBoundingClientRect().width,
    barsWidth,
  );
}

let ro: ResizeObserver | undefined;

onMounted(() => {
  timer = window.setInterval(() => {
    count = nextCount(count);
    lastCount.set(props.videoId, count);
    tweenTo(count);
  }, cfg.activeViewersIntervalMs);

  measure();
  const row = root.value?.parentElement;
  if (row && typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => measure());
    ro.observe(row);
    for (const child of Array.from(row.children)) {
      if (child !== root.value) ro.observe(child);
    }
  }
  // Fonts (Myanmar) can land after first paint and change the chip widths.
  void document.fonts?.ready.then(() => nextTick(measure));
});

onBeforeUnmount(() => {
  if (timer !== undefined) window.clearInterval(timer);
  cancelAnimationFrame(raf);
  ro?.disconnect();
});
</script>

<template>
  <span ref="root" class="chip active-viewers" :class="{ 'is-hidden': hidden }">
    <span v-if="showBars" class="eq" aria-hidden="true"><i /><i /><i /></span>
    <span>{{ label }} {{ shown.toLocaleString("en-US") }}</span>

    <!-- Invisible worst-case copies, measured to pick the tier. -->
    <span ref="ghostFull" class="chip active-viewers ghost" aria-hidden="true">
      <span class="eq"><i /><i /><i /></span>
      <span>active {{ worstCase }}</span>
    </span>
    <span ref="ghostShort" class="chip active-viewers ghost" aria-hidden="true">
      <span class="eq"><i /><i /><i /></span>
      <span>Atv {{ worstCase }}</span>
    </span>
  </span>
</template>

<style scoped>
.active-viewers {
  position: relative;
  flex: none;
  padding: 2px 8px;
  border: 2px solid var(--lime);
  font-variant-numeric: tabular-nums;
}

/* Takes no space in the row and cannot wrap: used before the first
   measurement and when even the short form does not fit. */
.active-viewers.is-hidden {
  position: absolute;
  visibility: hidden;
  pointer-events: none;
}

.ghost {
  position: absolute;
  left: 0;
  top: 0;
  visibility: hidden;
  pointer-events: none;
}

.eq {
  display: inline-flex;
  align-items: flex-end;
  gap: 2px;
  height: 12px;
}

.eq i {
  width: 3px;
  border-radius: 2px;
  background: var(--lime);
  transform-origin: bottom;
  animation: eq-bounce 1s ease-in-out infinite;
}

.eq i:nth-child(1) { height: 6px; }
.eq i:nth-child(2) { height: 12px; animation-delay: 0.2s; }
.eq i:nth-child(3) { height: 8px; animation-delay: 0.4s; }

@keyframes eq-bounce {
  0%, 100% { transform: scaleY(1); }
  50% { transform: scaleY(0.45); }
}

@media (prefers-reduced-motion: reduce) {
  .eq i { animation: none; }
}
</style>
