<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import AppButton from "./AppButton.vue";
import Icon from "./Icon.vue";
import { copyText, hapticError, hapticSelection, hapticSuccess } from "../telegram";
import type { PaymentInfo } from "../api";
import kbzLogo from "../assets/pay/kbz.webp";
import waveLogo from "../assets/pay/wave.webp";

/**
 * Top Up page (Option B, guided steps): pick KBZ Pay or Wave first, then the
 * number + copy (step 1) and the amount + Payment Txn ID (step 2) appear.
 * Account names are deliberately never shown. Pure presentation: validation
 * and the API call stay in App.vue (the Worker remains the only authority).
 */
type Method = "kbz" | "wave";

const props = defineProps<{
  balanceLabel: string;
  paymentInfo: PaymentInfo;
  loading: boolean;
  error: string | null;
}>();
const emit = defineEmits<{ back: []; submit: [] }>();
const amount = defineModel<string>("amount", { required: true });
const txn = defineModel<string>("txn", { required: true });

const METHODS = [
  { id: "kbz", name: "KBZ Pay", logo: kbzLogo },
  { id: "wave", name: "Wave Money", logo: waveLogo },
] as const;

const method = ref<Method | null>(null);
const copied = ref(false);
let copiedTimer: number | null = null;

const current = computed(() => METHODS.find((m) => m.id === method.value) ?? null);
const number = computed(() => {
  if (method.value === "kbz") return props.paymentInfo.kbzNumber;
  if (method.value === "wave") return props.paymentInfo.waveNumber;
  return "";
});

function pick(id: Method): void {
  if (method.value === id) return;
  hapticSelection();
  method.value = id;
  copied.value = false;
}

async function onCopy(): Promise<void> {
  if (!number.value) return;
  const ok = await copyText(number.value);
  if (!ok) {
    hapticError();
    return;
  }
  hapticSuccess();
  copied.value = true;
  if (copiedTimer !== null) window.clearTimeout(copiedTimer);
  copiedTimer = window.setTimeout(() => {
    copied.value = false;
    copiedTimer = null;
  }, 1600);
}

onBeforeUnmount(() => {
  if (copiedTimer !== null) window.clearTimeout(copiedTimer);
});
</script>

<template>
  <div class="screen topup">
    <button type="button" class="surface player-back overlay-back" @click="emit('back')">
      <Icon name="back" :size="20" />
      <span>နောက်သို့</span>
    </button>
    <h2 class="screen-title">Top Up</h2>
    <p class="topup-balance">{{ balanceLabel }}</p>

    <div class="method-switch" role="group" aria-label="Payment method">
      <button
        v-for="m in METHODS"
        :key="m.id"
        type="button"
        class="method-btn"
        :class="{ on: method === m.id }"
        :aria-pressed="method === m.id"
        @click="pick(m.id)"
      >
        <img :src="m.logo" alt="" width="28" height="28" />
        <span>{{ m.name }}</span>
      </button>
    </div>

    <p v-if="!current" class="topup-hint">Select a payment method to continue</p>

    <form v-else class="topup-steps" @submit.prevent="emit('submit')">
      <div class="step">
        <div class="step-rail" aria-hidden="true">
          <span class="step-dot">1</span>
          <i class="step-line" />
        </div>
        <div class="step-body">
          <h3 class="step-title">Send payment to</h3>
          <div class="number-card">
            <div class="number-main">
              <span class="field-label">{{ current.name }} number</span>
              <p class="number-text">{{ number || "အချက်အလက် မရှိသေးဘူး" }}</p>
            </div>
            <button
              type="button"
              class="copy-btn"
              :class="{ done: copied }"
              :disabled="!number"
              :aria-label="copied ? 'Number copied' : 'Copy number'"
              @click="onCopy"
            >
              <Icon :name="copied ? 'check' : 'copy'" :size="18" />
              <span>{{ copied ? "Copied" : "Copy" }}</span>
            </button>
          </div>
          <p v-if="paymentInfo.instructions" class="topup-instructions">
            {{ paymentInfo.instructions }}
          </p>
        </div>
      </div>

      <div class="step">
        <div class="step-rail" aria-hidden="true">
          <span class="step-dot">2</span>
        </div>
        <div class="step-body">
          <h3 class="step-title">Confirm your payment</h3>
          <div>
            <label class="field-label" for="topup-amount">ပမာဏ (MMK)</label>
            <input
              id="topup-amount"
              v-model="amount"
              class="text-input"
              type="text"
              inputmode="numeric"
              autocomplete="off"
              spellcheck="false"
              placeholder="5000"
            />
          </div>
          <div>
            <label class="field-label" for="topup-txn">Payment Txn ID</label>
            <input
              id="topup-txn"
              v-model="txn"
              class="text-input"
              type="text"
              inputmode="text"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck="false"
              placeholder="ပြေစာ ၅ လုံးထည့်ပါ"
            />
          </div>
        </div>
      </div>

      <p v-if="error" class="error-text">{{ error }}</p>

      <div class="topup-foot">
        <AppButton variant="primary" type="submit" block :loading="loading">
          Send Request
        </AppButton>
        <p class="trust-note">
          <Icon name="shield" :size="18" />
          <span>
            Balance is credited after admin confirmation. Every top up is recorded in your
            wallet history.
          </span>
        </p>
      </div>
    </form>
  </div>
</template>

<style scoped>
.topup-balance {
  margin: 0 0 18px;
  font-size: 16px;
  font-weight: 700;
}

.method-switch {
  display: flex;
  gap: 4px;
  padding: 4px;
  margin-bottom: 22px;
  border-radius: var(--radius-pill);
  background: var(--surface);
  border: 2px solid rgba(255, 255, 255, 0.14);
}

.method-btn {
  flex: 1;
  min-height: 48px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  border-radius: var(--radius-pill);
  border: 2px solid transparent;
  background: transparent;
  color: rgba(255, 255, 255, 0.78);
  font-family: inherit;
  font-size: 15px;
  font-weight: 600;
  transition:
    border-color 150ms var(--ease-out),
    background-color 150ms var(--ease-out),
    color 150ms var(--ease-out);
}

.method-btn img {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  object-fit: cover;
}

.method-btn.on {
  border-color: var(--lime);
  background: rgba(255, 255, 255, 0.08);
  color: var(--text);
}

.topup-hint {
  margin: 4px 0 0;
  text-align: center;
  color: rgba(255, 255, 255, 0.78);
  font-size: 15px;
}

.topup-steps {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.step {
  display: flex;
  gap: 14px;
}

.step-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}

.step-dot {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  flex: none;
  border-radius: 50%;
  border: 2px solid var(--lime);
  color: var(--lime);
  font-size: 14px;
  font-weight: 700;
}

.step-line {
  flex: 1;
  width: 2px;
  background: rgba(255, 255, 255, 0.18);
}

.step-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-bottom: 18px;
}

.step-title {
  margin: 0;
  font-size: 17px;
  font-weight: 700;
  line-height: 28px;
}

.number-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 12px 12px 18px;
  border-radius: 28px;
  background: var(--surface);
}

.number-main {
  min-width: 0;
}

.number-main .field-label {
  margin-bottom: 2px;
  color: rgba(255, 255, 255, 0.78);
}

.number-text {
  margin: 0;
  font-size: 22px;
  font-weight: 700;
  letter-spacing: 0.04em;
  word-break: break-all;
}

.copy-btn {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 44px;
  padding: 0 16px;
  border-radius: var(--radius-pill);
  border: 2px solid rgba(255, 255, 255, 0.28);
  background: rgba(255, 255, 255, 0.06);
  color: var(--text);
  font-family: inherit;
  font-size: 15px;
  font-weight: 600;
  transition:
    transform 150ms var(--ease-out),
    border-color 150ms var(--ease-out),
    color 150ms var(--ease-out);
}

.copy-btn:active:not(:disabled) {
  transform: scale(0.97);
}

.copy-btn:disabled {
  opacity: 0.4;
}

.copy-btn.done {
  border-color: var(--lime);
  color: var(--lime);
}

.topup-instructions {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  white-space: pre-line;
  word-break: break-word;
}

.error-text {
  margin: 0 0 8px;
  color: var(--danger);
  font-weight: 600;
  font-size: 15px;
  text-align: center;
}

.topup-foot {
  margin-top: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.trust-note {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0;
  color: rgba(255, 255, 255, 0.78);
  font-size: 13px;
  line-height: 1.45;
}

.trust-note svg {
  flex: none;
  color: var(--lime);
}
</style>
