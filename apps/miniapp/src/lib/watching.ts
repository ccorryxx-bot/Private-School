import { onBeforeUnmount, onMounted, ref, type Ref } from "vue";

/**
 * "x people already watching" that feels like a real room (D107, owner call):
 * no big jumps, no fast climbing. The count random-walks around an anchor —
 * most ticks it stays put, usually it moves by one, sometimes down, rarely by
 * two — and mean-reverts so it settles instead of marching to a cap.
 */
export function nextWatching(
  current: number,
  anchor: number,
  rnd: () => number = Math.random,
): number {
  const gap = Math.max(-12, Math.min(12, anchor - current));
  const bias = gap * 0.03; // below anchor: likelier up; above: likelier down
  const roll = rnd();
  const stay = 0.44;
  const up1 = stay + 0.27 + bias;
  const down1 = up1 + 0.21 - bias;
  const up2 = down1 + 0.05;
  const delta = roll < stay ? 0 : roll < up1 ? 1 : roll < down1 ? -1 : roll < up2 ? 2 : -2;
  return Math.max(11, Math.min(anchor + 16, current + delta));
}

/** Live watching count: starts 19–31, ticks every 5–11 s (irregular, like people). */
export function useWatchingCount(): Ref<number> {
  const anchor = 19 + Math.floor(Math.random() * 13);
  const count = ref(anchor);
  let timer: number | undefined;
  const tick = () => {
    count.value = nextWatching(count.value, anchor);
    timer = window.setTimeout(tick, 5000 + Math.random() * 6000);
  };
  onMounted(() => {
    timer = window.setTimeout(tick, 5000 + Math.random() * 6000);
  });
  onBeforeUnmount(() => window.clearTimeout(timer));
  return count;
}
