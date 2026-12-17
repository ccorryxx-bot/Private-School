<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { SOCIAL_PROOF_CONFIG } from "../socialSeed";

// MOCK (social-proof seed). Swap point for production: replace pickCount()
// with the real count from the Worker. Switch off with
// SOCIAL_PROOF_CONFIG.showActiveViewers = false in socialSeed.ts.

const cfg = SOCIAL_PROOF_CONFIG;

function pickCount(): number {
  const min = cfg.activeViewersMin;
  const max = cfg.activeViewersMax;
  return Math.floor(min + Math.random() * (max - min + 1));
}

const shown = ref(pickCount());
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

onMounted(() => {
  timer = window.setInterval(() => tweenTo(pickCount()), cfg.activeViewersIntervalMs);
});

onBeforeUnmount(() => {
  if (timer !== undefined) window.clearInterval(timer);
  cancelAnimationFrame(raf);
});
</script>

<template>
  <span class="chip active-viewers">
    <span class="eq" aria-hidden="true"><i /><i /><i /></span>
    <span>active {{ shown.toLocaleString("en-US") }}</span>
  </span>
</template>

<style scoped>
.active-viewers {
  padding: 2px 8px;
  border: 2px solid var(--lime);
  font-variant-numeric: tabular-nums;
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
