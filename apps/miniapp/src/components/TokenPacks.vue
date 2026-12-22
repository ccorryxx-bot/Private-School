<script setup lang="ts">
import TokenCoin from "./TokenCoin.vue";
import { MEMBERSHIP, PACKS } from "../lib/tokens";
import { hapticSelection } from "../telegram";

const amount = defineModel<string>({ required: true });
if (amount.value !== String(MEMBERSHIP.mmk) && !PACKS.some((p) => String(p.mmk) === amount.value)) amount.value = "54000";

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

    <button
      type="button"
      class="vip"
      :class="{ on: amount === String(MEMBERSHIP.mmk) }"
      :aria-pressed="amount === String(MEMBERSHIP.mmk)"
      @click="pick(MEMBERSHIP.mmk)"
    >
      <span class="dot" aria-hidden="true" />
      <span class="vip-name">
        <b>Unlimited Membership</b>
        <small>All videos · {{ MEMBERSHIP.days }} days · no auto-renew</small>
      </span>
      <b class="price">${{ MEMBERSHIP.usd }}/mo</b>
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
.price { margin-left: auto; font-weight: 700; white-space: nowrap; }
.vip {
  display: flex; align-items: center; gap: 12px; min-height: 60px; padding: 8px 14px;
  border: 2px solid transparent; border-radius: 16px; background: linear-gradient(100deg, #c4161c, #c2500a);
  color: #fff; font-family: inherit; font-size: 15px; text-align: left;
}
.vip.on { border-color: #fff; }
.dot { flex: none; width: 16px; height: 16px; border: 2px solid #fff; border-radius: 50%; }
.vip.on .dot { background: #fff; box-shadow: inset 0 0 0 3px #c4161c; }
.vip-name { display: flex; flex-direction: column; min-width: 0; }
.vip-name small { font-size: 11.5px; }
</style>
