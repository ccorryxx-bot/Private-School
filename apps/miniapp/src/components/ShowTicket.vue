<script setup lang="ts">
import TokenCoin from "./TokenCoin.vue";
/** Paid Show reminder (D68, "Live Island"). Full card under the player, one-line pill in full screen. */
defineProps<{
  name: string;
  /** Share of the reminder window still left, 0-100. */
  pct: number;
  price: string;
  compact: boolean;
  disabled: boolean;
}>();
defineEmits<{ buy: [] }>();
</script>

<template>
  <div class="island" :class="{ compact }" role="status">
    <p class="line">
      <span class="dot" aria-hidden="true" />
      <!-- D85: no countdown numbers; the bar still shows the window closing. -->
      <span v-if="compact">Paid Show starts soon</span>
      <span v-else><b>{{ name }}</b>'s Paid Show starts soon</span>
    </p>
    <div v-if="!compact" class="track" aria-hidden="true">
      <div class="fill" :style="{ transform: `scaleX(${Math.min(100, Math.max(0, pct)) / 100})` }" />
    </div>
    <button type="button" class="buy" :disabled="disabled" @click="$emit('buy')">
      <TokenCoin :size="18" /> {{ compact ? "Buy" : "Buy Ticket ·" }} {{ price }}
    </button>
  </div>
</template>

<style scoped>
.island {
  margin-top: 16px;
  padding: 14px 16px;
  border-radius: 28px;
  border: 2px solid rgba(255, 46, 126, 0.45);
  background: rgba(32, 34, 40, 0.94);
  color: #fff;
  font-size: 15px;
  font-weight: 600;
  animation: island 1.1s cubic-bezier(0.22, 1, 0.36, 1);
}
.line {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-variant-numeric: tabular-nums;
}
.dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--pink);
  animation: beat 1s ease-in-out infinite;
}
.track {
  height: 4px;
  margin: 10px 0 12px;
  border-radius: 99px;
  background: rgba(255, 255, 255, 0.18);
}
.fill {
  width: 100%;
  height: 100%;
  border-radius: 99px;
  background: linear-gradient(90deg, #ff2e7e, #ff6aa0);
  transform-origin: left center;
  transition: transform 320ms linear;
}
.buy {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  min-height: 48px;
  padding: 0 14px;
  border: 0;
  border-radius: 99px;
  background: var(--pink);
  color: #000;
  font: inherit;
  font-weight: 800;
  white-space: nowrap;
}
.buy:disabled {
  opacity: 0.6;
}
/* Full screen: two short rows, narrow enough to stay clear of the AV-LIVE logo. */
.compact {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  margin: 0;
  padding: 8px 10px 10px;
  border-radius: 18px;
  font-size: 13px;
  white-space: nowrap;
}
.compact .buy {
  position: relative;
  min-height: 32px;
}
/* Bigger touch area without a bigger button. */
.compact .buy::after {
  content: "";
  position: absolute;
  inset: -6px;
}
@keyframes island {
  0% { transform: translateY(-100vh) scale(0.4, 0.7); }
  55% { transform: translateY(0) scale(0.4, 0.7); }
}
@keyframes beat {
  50% { transform: scale(1.6); opacity: 0.5; }
}
@media (prefers-reduced-motion: reduce) {
  .island, .dot { animation: none; }
  .fill { transition: none; }
}
</style>
