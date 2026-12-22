<script setup lang="ts">
import { computed, ref } from "vue";
import { priceTokens } from "../lib/tokens";
import AppButton from "./AppButton.vue";
import { createStarOrder, fetchStarOrder, type PaidState } from "../api";
import { hapticError, hapticSuccess, openInvoice } from "../telegram";

const RATE = 80; // display only; the Worker computes the real amount
const props = defineProps<{ videoId: string | null; price: number | null }>();
const emit = defineEmits<{ paid: [state: PaidState] }>();
const busy = ref(false);
const note = ref("");
const stars = computed(() => {
  const value = props.price ?? 0;
  return Number.isInteger(value) && value > 0 ? Math.ceil(value / RATE) : 0;
});

async function pay(): Promise<void> {
  if (busy.value) return;
  if (!stars.value) return;
  busy.value = true;
  note.value = "";
  try {
    const order = await createStarOrder(props.videoId ? { videoId: props.videoId } : { stars: stars.value });
    const status = await openInvoice(order.invoiceUrl);
    if (status === "unsupported") note.value = "Please update Telegram";
    if (status === "failed") note.value = "Payment failed. Try again";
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
    note.value = "Payment failed. Try again";
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <form class="stars" @submit.prevent="pay">
    <p v-if="note" class="note">{{ note }}</p>
    <AppButton variant="primary" type="submit" block :loading="busy">
      {{ stars || "" }} ⭐ · {{ price ? priceTokens(price) : "" }} Token
    </AppButton>
  </form>
</template>

<style scoped>
.stars { display: flex; flex-direction: column; gap: 16px; }
.note { margin: 0; text-align: center; font-weight: 600; }
</style>
