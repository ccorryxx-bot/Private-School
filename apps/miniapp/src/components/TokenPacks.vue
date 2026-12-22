<script setup lang="ts">
import TokenCoin from "./TokenCoin.vue";
import { PACKS } from "../lib/tokens";
import { hapticSelection } from "../telegram";

const amount = defineModel<string>({ required: true });
if (!PACKS.some((p) => String(p.mmk) === amount.value)) amount.value = "54000";

function pick(mmk: number): void {
  hapticSelection();
  amount.value = String(mmk);
}
</script>

<template>
  <div class="packs" role="group" aria-label="Token packs">
    <button
      v-for="p in PACKS"
      :key="p.tokens"
      type="button"
      class="pack"
      :class="{ on: amount === String(p.mmk) }"
      :aria-pressed="amount === String(p.mmk)"
      @click="pick(p.mmk)"
    >
      <TokenCoin :size="28" :beat="amount === String(p.mmk)" />
      <b>{{ p.tokens.toLocaleString("en-US") }} Token</b>
      <span v-if="p.save" class="save">Save {{ p.save }}%</span>
      <span class="price">{{ p.mmk.toLocaleString("en-US") }} MMK</span>
    </button>
  </div>
</template>

<style scoped>
.packs { display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; }
.pack {
  display: flex; align-items: center; gap: 10px; min-height: 48px; padding: 0 14px;
  border: 2px solid transparent; border-radius: 16px; background: var(--surface);
  color: var(--text); font-family: inherit; font-size: 15px;
}
.pack.on { border-color: #ff2d78; }
.save { padding: 1px 8px; border-radius: 99px; background: var(--lime); color: #000; font-size: 11px; font-weight: 700; }
.price { margin-left: auto; font-weight: 700; }
</style>
