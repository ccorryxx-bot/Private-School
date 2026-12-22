<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { ActivityItem } from "../socialSeed";

const props = withDefaults(
  defineProps<{ items: ActivityItem[]; intervalMs?: number }>(),
  { intervalMs: 3000 },
);

const index = ref(0);
const prevIndex = computed(() => (index.value - 1 + props.items.length) % Math.max(props.items.length, 1));
let timer: number | null = null;

watch(
  () => props.items.length,
  () => {
    index.value = 0;
  },
);

onMounted(() => {
  if (props.items.length < 2) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  timer = window.setInterval(() => {
    if (document.hidden) return;
    index.value = (index.value + 1) % props.items.length;
  }, props.intervalMs);
});

onBeforeUnmount(() => {
  if (timer !== null) window.clearInterval(timer);
});
</script>

<template>
  <div class="livebox" role="region" aria-label="Recent activity">
    <div class="live-head">
      <span class="live-dot" aria-hidden="true" />
      <b>Recent activity</b>
      <span class="demo-tag">Demo</span>
    </div>
    <span class="sr-only" aria-live="off">{{ items[0] ? `${items[0].maskedName} ${items[0].text}` : "" }}</span>
    <!-- Stacked in one grid cell: the box keeps the height of the longest line. -->
    <div class="ticker-stack" aria-hidden="true">
      <p
        v-for="(it, i) in items"
        :key="i"
        class="ticker-text"
        :class="{ 'is-active': i === index, 'is-prev': i === prevIndex }"
      >
        {{ it.maskedName }} · {{ it.text }}
      </p>
    </div>
  </div>
</template>

<style scoped>
.livebox {
  background: var(--surface-deep);
  border: 2px solid rgba(255, 255, 255, 0.12);
  border-radius: 16px;
  padding: 10px 12px;
  font-size: 14px;
  line-height: 1.5;
}

.live-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
}

.demo-tag {
  margin-left: auto;
  font-size: 11px;
  color: var(--muted);
}

.live-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--danger);
  animation: live-pulse 1.4s ease-in-out infinite;
}

@keyframes live-pulse {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.25;
  }
}

.ticker-stack {
  display: grid;
  margin-top: 4px;
}

.ticker-text {
  grid-area: 1 / 1;
  margin: 0;
  min-height: 21px;
  opacity: 0;
  transform: translateY(8px);
  transition:
    opacity 250ms var(--ease-out),
    transform 250ms var(--ease-out);
}

.ticker-text.is-prev {
  transform: translateY(-8px);
}

.ticker-text.is-active {
  opacity: 1;
  transform: none;
}

@media (prefers-reduced-motion: reduce) {
  .ticker-text {
    transition: none;
  }
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
</style>
