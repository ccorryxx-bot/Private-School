<script setup lang="ts">
import { computed } from "vue";

/**
 * D128: MMK price must be a whole-token multiple of 300 (D114). When it
 * isn't, show an immediate alert with the nearest valid amounts as chips;
 * tapping a chip fills the input. Chips: lo-300, lo, hi, hi+300 (> 0).
 */
const props = defineProps<{ value: number | null }>();
const emit = defineEmits<{ pick: [amount: number] }>();

const invalid = computed(
  () => props.value !== null && props.value > 0 && props.value % 300 !== 0,
);

const chips = computed<number[]>(() => {
  if (!invalid.value || props.value === null) return [];
  const lo = Math.floor(props.value / 300) * 300;
  return [lo - 300, lo, lo + 300, lo + 600].filter((n) => n > 0);
});
</script>

<template>
  <div v-if="invalid" class="price-alert" role="alert">
    <p class="price-alert-text">⚠️ မရဘူး Bro — 300 multiple ဖြစ်ရမယ် (1 tk = 300 MMK)</p>
    <div class="price-chip-row">
      <button
        v-for="amount in chips"
        :key="amount"
        type="button"
        class="price-chip"
        @click="emit('pick', amount)"
      >
        {{ amount.toLocaleString() }} · {{ amount / 300 }} tk
      </button>
    </div>
  </div>
</template>

<style scoped>
.price-alert {
  margin-top: 10px;
  padding: 12px 14px;
  border: 2px solid var(--amber);
  border-radius: 14px;
  background: rgba(255, 194, 26, 0.1);
}

.price-alert-text {
  margin: 0 0 10px;
  color: var(--amber);
  font-size: 14px;
  font-weight: 700;
}

.price-chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.price-chip {
  min-height: 40px;
  padding: 8px 16px;
  border: 1.5px solid var(--amber);
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--text);
  font-family: inherit;
  font-size: 14px;
  font-weight: 700;
  cursor: pointer;
}

.price-chip:active {
  background: var(--amber);
  color: #201400;
}
</style>
