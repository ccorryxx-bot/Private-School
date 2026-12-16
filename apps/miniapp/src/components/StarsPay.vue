<script setup lang="ts">
import { computed, ref } from "vue";
import AppButton from "./AppButton.vue";
import { createStarOrder, fetchStarOrder, type PaidState } from "../api";
import { hapticError, hapticSuccess, openInvoice } from "../telegram";

const RATE = 80; // display only; the Worker computes the real amount
const props = defineProps<{ videoId: string | null; price: number | null }>();
const emit = defineEmits<{ paid: [state: PaidState] }>();
const amount = ref("");
const mmk = computed(() => Number(amount.value.replace(/[,\s]/g, "")));
const busy = ref(false);
const note = ref("");
const stars = computed(() => {
  const value = props.videoId ? props.price ?? 0 : mmk.value;
  return Number.isInteger(value) && value > 0 ? Math.ceil(value / RATE) : 0;
});

async function pay(): Promise<void> {
  if (busy.value) return;
  if (!props.videoId && !(Number.isInteger(mmk.value) && mmk.value >= 1000 && mmk.value <= 800_000)) {
    hapticError();
    note.value = "1,000 မှ 800,000 MMK ကြား ထည့်ပါ";
    return;
  }
  busy.value = true;
  note.value = "";
  try {
    const order = await createStarOrder(props.videoId ? { videoId: props.videoId } : { stars: stars.value });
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
  <form class="stars" @submit.prevent="pay">
    <div v-if="!videoId">
      <label class="field-label" for="stars-amount">ပမာဏ (MMK)</label>
      <input
        id="stars-amount"
        v-model="amount"
        class="text-input"
        type="text"
        inputmode="numeric"
        autocomplete="off"
        placeholder="4000"
      />
    </div>
    <p v-if="note" class="note">{{ note }}</p>
    <AppButton variant="primary" type="submit" block :loading="busy">
      {{ stars || "" }} ⭐ ပေးမယ်
    </AppButton>
  </form>
</template>

<style scoped>
.stars { display: flex; flex-direction: column; gap: 16px; }
.note { margin: 0; text-align: center; font-weight: 600; }
</style>
