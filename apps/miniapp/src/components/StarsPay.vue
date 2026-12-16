<script setup lang="ts">
import { computed, ref } from "vue";
import AppButton from "./AppButton.vue";
import { createStarOrder, fetchStarOrder, type PaidState } from "../api";
import { hapticError, hapticSelection, hapticSuccess, openInvoice } from "../telegram";

const RATE = 80; // display only; the Worker computes the real amount
const props = defineProps<{ videoId: string | null; price: number | null }>();
const emit = defineEmits<{ paid: [state: PaidState] }>();
const picked = ref(50);
const busy = ref(false);
const note = ref("");
const stars = computed(() => (props.videoId && props.price ? Math.ceil(props.price / RATE) : picked.value));

async function pay(): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  note.value = "";
  try {
    const order = await createStarOrder(props.videoId ? { videoId: props.videoId } : { stars: picked.value });
    const status = await openInvoice(order.invoiceUrl);
    if (status === "unsupported") note.value = "Telegram ကို update လုပ်ပါ";
    if (status === "failed") note.value = "မဖြစ်မြောက်ဘူး။ ပြန်ကြိုးစားပါ";
    if (status !== "paid" && status !== "pending") return;
    for (let i = 0; i < 15; i++) {
      const state = await fetchStarOrder(order.orderId);
      if (state.status === "paid") {
        hapticSuccess();
        return emit("paid", state);
      }
      await new Promise((r) => window.setTimeout(r, 1500));
    }
    note.value = "Payment received. Checking.";
  } catch {
    hapticError();
    note.value = "မဖြစ်မြောက်ဘူး။ ပြန်ကြိုးစားပါ";
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="stars">
    <div v-if="!videoId" class="grid">
      <button
        v-for="n in [25, 50, 125, 250]"
        :key="n"
        type="button"
        class="pack"
        :class="{ on: picked === n }"
        :aria-pressed="picked === n"
        @click="picked = n; hapticSelection()"
      >
        <b>{{ n }} ⭐</b>
        <span>{{ (n * RATE).toLocaleString("en-US") }} MMK</span>
      </button>
    </div>
    <p v-if="note" class="note">{{ note }}</p>
    <AppButton variant="primary" block :loading="busy" @click="pay">{{ stars }} ⭐ ပေးမယ်</AppButton>
  </div>
</template>

<style scoped>
.stars { display: flex; flex-direction: column; gap: 16px; }
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.pack {
  display: flex; flex-direction: column; gap: 4px; min-height: 72px; justify-content: center;
  border-radius: 24px; border: 2px solid transparent; background: var(--surface);
  color: var(--text); font: 700 18px/1.2 inherit; font-family: inherit;
}
.pack span { font-size: 15px; font-weight: 600; }
.pack.on { border-color: var(--lime); }
.note { margin: 0; text-align: center; font-weight: 600; }
</style>
