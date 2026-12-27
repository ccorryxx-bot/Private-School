<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import AppButton from "./AppButton.vue";
import Icon from "./Icon.vue";
import { copyText, hapticError, hapticSelection, hapticSuccess, showAlert } from "../telegram";
import type { PaidState, PaymentInfo, TopupProvider } from "../api";
import StarsPay from "./StarsPay.vue";
import FirstBonusBanner from "./FirstBonusBanner.vue";
import TokenPacks from "./TokenPacks.vue";
import TrustBadges from "./TrustBadges.vue";
import TokenCoin from "./TokenCoin.vue";
import { MEMBERSHIP } from "../lib/tokens";
import starsLogo from "../assets/pay/stars.webp";
import kbzLogo from "../assets/pay/kbz.webp";
import waveLogo from "../assets/pay/wave.webp";

/**
 * Top Up page (Option B, guided steps): pick KBZ Pay or Wave first, then the
 * number + copy (step 1) and the amount + Payment Txn ID (step 2) appear.
 * Account names are deliberately never shown. Pure presentation: validation
 * and the API call stay in App.vue (the Worker remains the only authority).
 */
type Method = TopupProvider | "stars";

const props = defineProps<{
  balanceText: string;
  paymentInfo: PaymentInfo;
  loading: boolean;
  error: string | null;
  /** D86: wallet only — MMK (and Stars) buy tokens; tokens buy videos. */
  manualPay: boolean;
  /** D123: >0 while the first top-up bonus is available to this user. */
  firstBonusPercent?: number;
}>();
const emit = defineEmits<{ back: []; submit: [provider: TopupProvider]; paid: [state: PaidState] }>();
const amount = defineModel<string>("amount", { required: true });
const txn = defineModel<string>("txn", { required: true });

const METHODS = [
  { id: "kbz", name: "KBZ Pay", logo: kbzLogo },
  { id: "wave", name: "Wave Money", logo: waveLogo },
] as const;

const method = ref<Method | null>(props.manualPay ? null : "stars");
const copied = ref(false);
/** D76: top up is two pages, packs first. */
const step = ref<"packs" | "pay">("packs");

/** D104 Vault Reveal: 1s of anticipation (coin pulse), then packs stagger in. */
const entered = ref(false);
/** Entrance plays once per arrival; returning from the pay step is instant. */
const played = ref(false);
let enterTimer: number | null = null;
onMounted(() => {
  enterTimer = window.setTimeout(() => {
    entered.value = true;
  }, 1000);
});

function onBack(): void {
  if (step.value === "pay") step.value = "packs";
  else emit("back");
}
let copiedTimer: number | null = null;

const current = computed(() => METHODS.find((m) => m.id === method.value) ?? null);
const number = computed(() => {
  if (method.value === "kbz") return props.paymentInfo.kbzNumber;
  if (method.value === "wave") return props.paymentInfo.waveNumber;
  return "";
});

/**
 * KBZ Pay and Wave receipts are plain numbers. The box keeps digits only and warns the moment
 * anything else is typed or pasted. Cosmetic only: the Worker enforces it again (txn_digits_only).
 * Whitespace is dropped silently (a pasted receipt often carries a trailing space).
 */
const NUMBER_ONLY_MSG = "Numbers only";
const ALERT_GAP_MS = 1500;
let lastAlertAt = 0;

function onTxnInput(e: Event): void {
  // Do not rewrite the field while an IME is composing; compositionend runs this again.
  if ((e as InputEvent).isComposing) return;
  const el = e.target as HTMLInputElement;
  const noSpace = el.value.replace(/\s+/g, "");
  const digits = noSpace.replace(/\D+/g, "");
  if (el.value !== digits) el.value = digits;
  txn.value = digits;
  if (digits !== noSpace) {
    hapticError();
    // A second native popup while one is open throws and would fall back to window.alert.
    const now = Date.now();
    if (now - lastAlertAt > ALERT_GAP_MS) {
      lastAlertAt = now;
      showAlert(NUMBER_ONLY_MSG);
    }
  }
}

function onFormSubmit(): void {
  if (method.value && method.value !== "stars") emit("submit", method.value);
}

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
  if (enterTimer !== null) window.clearTimeout(enterTimer);
  if (copiedTimer !== null) window.clearTimeout(copiedTimer);
});
</script>

<template>
  <div class="screen topup">
    <header class="topup-head">
      <button type="button" class="back-circle" aria-label="Back" @click="onBack">
        <Icon name="back" :size="26" />
      </button>
      <h2 class="topup-title">Top Up</h2>
      <span class="balance-chip" :aria-label="`Balance ${balanceText}`"><TokenCoin :size="18" />&nbsp;{{ balanceText }}</span>
    </header>

    <template v-if="step === 'packs'">
      <div v-if="!entered" class="vault" aria-hidden="true">
        <span class="vault-coin"><TokenCoin :size="74" beat /></span>
        <p>Opening your vault…</p>
      </div>
      <div class="packs-wrap" :class="{ entered, settled: played }">
        <FirstBonusBanner v-if="(firstBonusPercent ?? 0) > 0" :percent="firstBonusPercent ?? 0" />
        <TokenPacks v-model="amount" :first-bonus-percent="firstBonusPercent ?? 0" />
        <TrustBadges />
      </div>
      <div class="packs-foot" :class="{ entered: entered && !played, settled: played }">
        <AppButton variant="primary" block @click="played = true; step = 'pay'">
          Continue · {{ amount === String(MEMBERSHIP.mmk) ? `$${MEMBERSHIP.usd}` : `${Number(amount).toLocaleString("en-US")} MMK` }}
        </AppButton>
      </div>
    </template>

    <template v-else>

    <div v-if="manualPay" class="method-switch" role="group" aria-label="Payment method">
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

    <button
      type="button"
      class="stars-field"
      :class="{ on: method === 'stars' }"
      :aria-pressed="method === 'stars'"
      @click="pick('stars')"
    >
      <img :src="starsLogo" alt="" width="36" height="36" />
      <span class="stars-name">Telegram Stars</span>
      <small>1 ⭐ = 80 MMK</small>
    </button>

    <p v-if="!method" class="topup-hint">Select a payment method to continue</p>

    <StarsPay
      v-else-if="method === 'stars'"
      :price="Number(amount)"
      @paid="emit('paid', $event)"
    />

    <form v-else-if="current" :key="method" class="topup-steps" @submit.prevent="onFormSubmit">
      <div class="step">
        <div class="step-rail" aria-hidden="true">
          <span class="step-dot pop">1</span>
          <i class="step-line draw" />
        </div>
        <div class="step-body">
          <h3 class="step-title rise d1">Send payment to</h3>
          <div class="number-card rise d2">
            <div class="number-main">
              <span class="field-label">{{ current.name }} number</span>
              <p class="number-text">{{ number || "Not available yet" }}</p>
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
          <span class="step-dot pop">2</span>
        </div>
        <div class="step-body">
          <h3 class="step-title rise d3">Confirm your payment</h3>
          <div class="rise d4">
            <span class="field-label">You pay</span>
            <div class="fixed-amount">
              {{ Number(amount).toLocaleString("en-US") }} MMK
            </div>
          </div>
          <div class="rise d5">
            <label class="field-label" for="topup-txn">Payment Txn ID</label>
            <input
              id="topup-txn"
              :value="txn"
              class="text-input"
              type="text"
              inputmode="numeric"
              maxlength="64"
              autocomplete="off"
              spellcheck="false"
              placeholder="Last 5 digits of receipt"
              @input="onTxnInput"
              @compositionend="onTxnInput"
            />
          </div>
        </div>
      </div>

      <p v-if="error" class="error-text">{{ error }}</p>

      <div class="topup-foot rise d6">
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
    </template>
  </div>
</template>

<style scoped>
.packs-foot {
  margin-top: auto;
  padding-bottom: 8px;
  opacity: 0;
}
.packs-foot.entered {
  animation: vault-rise 0.55s cubic-bezier(0.2, 0.9, 0.25, 1.15) 1.05s forwards;
}
.packs-foot.settled {
  opacity: 1;
}
.packs-wrap.settled :deep(.pack),
.packs-wrap.settled :deep(.vip),
.packs-wrap.settled :deep(.trust),
.packs-wrap.settled :deep(.pays) {
  opacity: 1;
  animation: none;
}

/* D104 Vault Reveal entrance */
.vault {
  display: grid;
  place-items: center;
  align-content: center;
  gap: 14px;
  padding: 72px 0 40px;
}
.vault-coin {
  display: grid;
  place-items: center;
  animation: vault-pulse 1s ease;
  filter: drop-shadow(0 0 34px rgba(255, 45, 120, 0.55));
}
.vault p {
  margin: 0;
  color: #b9a8b2;
  font-weight: 700;
  font-size: 13px;
  animation: vault-fade 0.5s ease 0.25s backwards;
}
.packs-wrap :deep(.pack),
.packs-wrap :deep(.vip),
.packs-wrap :deep(.trust),
.packs-wrap :deep(.pays) {
  opacity: 0;
}
.packs-wrap.entered :deep(.pack) {
  animation: vault-rise 0.55s cubic-bezier(0.2, 0.9, 0.25, 1.15) forwards;
}
.packs-wrap.entered :deep(.pack:nth-child(1)) { animation-delay: 0.02s; }
.packs-wrap.entered :deep(.pack:nth-child(2)) { animation-delay: 0.14s; }
.packs-wrap.entered :deep(.pack:nth-child(3)) { animation-delay: 0.26s; }
.packs-wrap.entered :deep(.pack:nth-child(4)) { animation-delay: 0.38s; }
.packs-wrap.entered :deep(.pack:nth-child(5)) { animation-delay: 0.5s; }
.packs-wrap.entered :deep(.vip) {
  animation: vault-rise 0.6s cubic-bezier(0.2, 0.9, 0.25, 1.15) 0.72s forwards;
}
.packs-wrap.entered :deep(.trust),
.packs-wrap.entered :deep(.pays) {
  animation: vault-fade 0.5s ease 0.95s forwards;
}
@keyframes vault-pulse {
  0% { transform: scale(0.4); opacity: 0; }
  35% { transform: scale(1.12); opacity: 1; }
  60% { transform: scale(0.96); }
  100% { transform: scale(1.05); }
}
@keyframes vault-rise {
  from { opacity: 0; transform: translateY(34px) scale(0.97); }
  to { opacity: 1; transform: none; }
}
@keyframes vault-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .vault-coin, .vault p,
  .packs-wrap.entered :deep(.pack),
  .packs-wrap.entered :deep(.vip),
  .packs-wrap.entered :deep(.trust),
  .packs-wrap.entered :deep(.pays),
  .packs-foot.entered {
    animation-duration: 0.01ms;
    animation-delay: 0ms;
  }
}

.topup {
  padding-top: 12px;
}

.topup-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 16px;
}

.back-circle {
  flex: none;
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  padding: 0;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.18);
  background: var(--surface);
  color: var(--text);
  transition: transform 150ms var(--ease-out);
}

.back-circle:active {
  transform: scale(0.95);
}

.topup-title {
  flex: 1;
  margin: 0;
  font-size: 22px;
  font-weight: 700;
  line-height: 1.2;
}

.balance-chip {
  flex: none;
  display: flex;
  align-items: center;
  height: 36px;
  padding: 0 14px;
  border-radius: var(--radius-pill);
  border: 2px solid rgba(255, 255, 255, 0.18);
  background: var(--surface);
  font-size: 14px;
  font-weight: 600;
}

.order-card {
  display: flex;
  align-items: center;
  gap: 14px;
  margin: 0 0 14px;
  padding: 10px;
  border-radius: 20px;
  background: #15161a;
}
/* Fixed box: the image can never move or widen the layout. */
.order-thumb {
  position: relative;
  flex: none;
  display: grid;
  place-items: center;
  width: 56px;
  height: 72px;
  overflow: hidden;
  border-radius: 12px;
  background: #26282e;
}
.order-thumb img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.order-info {
  min-width: 0;
}
.order-title {
  display: -webkit-box;
  margin: 0;
  overflow: hidden;
  overflow-wrap: anywhere;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.5;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.order-price {
  margin: 4px 0 0;
  color: #ff5c99;
  font-size: 18px;
  font-weight: 800;
}

.fixed-amount {
  display: flex;
  align-items: center;
  min-height: 52px;
  padding: 0 20px;
  border-radius: var(--radius-pill);
  border: 2px solid rgba(255, 255, 255, 0.18);
  background: var(--surface);
  font-size: 17px;
  font-weight: 700;
}

.method-switch {
  display: flex;
  gap: 4px;
  padding: 4px;
  margin-bottom: 10px;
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

.method-btn span {
  white-space: nowrap;
}

.stars-field {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 60px;
  margin-bottom: 22px;
  padding: 0 20px 0 14px;
  border-radius: var(--radius-pill);
  border: 2px solid rgba(255, 255, 255, 0.14);
  background: var(--surface);
  color: var(--text);
  font-family: inherit;
  text-align: left;
  transition: border-color 150ms var(--ease-out);
}

.stars-field.on {
  border-color: var(--lime);
}

.stars-name {
  flex: 1;
  font-size: 16px;
  font-weight: 700;
}

.stars-field small {
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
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

/* provider switch "Rise & assemble": replays because the form is keyed by method */
.rise,
.step-dot.pop,
.step-line.draw {
  animation-duration: 0.45s;
  animation-timing-function: var(--ease-out);
  animation-fill-mode: both;
}

.rise {
  animation-name: rise-in;
}

.step-dot.pop {
  animation-name: dot-pop;
  animation-duration: 0.35s;
  animation-timing-function: cubic-bezier(0.34, 1.56, 0.64, 1);
}

.step-line.draw {
  transform-origin: top;
  animation-name: line-draw;
  animation-duration: 0.55s;
  animation-delay: 0.1s;
}

.d1 { animation-delay: 0s; }
.d2 { animation-delay: 0.07s; }
.d3 { animation-delay: 0.14s; }
.d4 { animation-delay: 0.21s; }
.d5 { animation-delay: 0.28s; }
.d6 { animation-delay: 0.35s; }

@keyframes rise-in {
  from {
    opacity: 0;
    transform: translateY(26px) scale(0.96);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes dot-pop {
  from { transform: scale(0); }
  to { transform: none; }
}

@keyframes line-draw {
  from { transform: scaleY(0); }
  to { transform: none; }
}

@media (prefers-reduced-motion: reduce) {
  .rise,
  .step-dot.pop,
  .step-line.draw {
    animation: none;
  }
}
</style>
