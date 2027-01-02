<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import AppButton from "./AppButton.vue";
import Icon from "./Icon.vue";
import { copyText, hapticError, hapticSelection, hapticSuccess, showAlert } from "../telegram";
import { ApiError, fetchBtcQuote, type BtcQuote, type PaidState, type PaymentInfo, type TopupProvider } from "../api";
import StarsPay from "./StarsPay.vue";
import FirstBonusBanner from "./FirstBonusBanner.vue";
import TokenPacks from "./TokenPacks.vue";
import TrustBadges from "./TrustBadges.vue";
import TokenCoin from "./TokenCoin.vue";
import { CRYPTO_PACKS, MEMBERSHIP, usdtForTokens } from "../lib/tokens";
import { track } from "../lib/track";
import starsLogo from "../assets/pay/stars.webp";
import btcLogo from "../assets/pay/btc.webp";
import usdtLogo from "../assets/pay/usdt.webp";
import waveLogo from "../assets/pay/wave.webp";

/**
 * Top Up page. D149 B Crypto Hero: USDT (BEP20) and BTC big, Wave/Stars
 * small. Crypto packages are token amounts; BTC amount comes from a
 * 15-minute server quote. Worker remains the only authority.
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
const emit = defineEmits<{ back: []; submit: [provider: TopupProvider, meta?: { tokens?: number; quoteId?: string }]; paid: [state: PaidState] }>();
const amount = defineModel<string>("amount", { required: true });
const txn = defineModel<string>("txn", { required: true });

const method = ref<Method | null>(props.manualPay ? "wave" : "stars"); // D158: Wave first for MMK users
const cryptoTokens = ref(150);
const quote = ref<BtcQuote | null>(null);
const quoteBusy = ref(false);
const quoteError = ref("");
const nowSec = ref(Math.floor(Date.now() / 1000));
let quoteTimer: number | null = null;
const copied = ref(false);
/** D76: top up is two pages, packs first. */
const step = ref<"packs" | "pay">("packs");

/** D104 Vault Reveal: 1s of anticipation (coin pulse), then packs stagger in. */
const entered = ref(false);
/** Entrance plays once per arrival; returning from the pay step is instant. */
const played = ref(false);
let enterTimer: number | null = null;
onMounted(() => {
  track("topup_view");
  enterTimer = window.setTimeout(() => {
    entered.value = true;
  }, 1000);
});

function onBack(): void {
  if (step.value === "pay") step.value = "packs";
  else emit("back");
}
let copiedTimer: number | null = null;

const isCrypto = computed(() => method.value === "usdt" || method.value === "btc");
const number = computed(() => {
  if (method.value === "usdt") return props.paymentInfo.usdtAddress;
  if (method.value === "btc") return quote.value?.address || props.paymentInfo.btcAddress;
  if (method.value === "wave") return props.paymentInfo.waveNumber;
  return "";
});
const sendAmount = computed(() => {
  if (method.value === "usdt")
    return `${usdtForTokens(cryptoTokens.value, props.paymentInfo.usdtRateMmk || 4500)} USDT`;
  if (method.value === "btc") return quote.value ? `${quote.value.amountBtc} BTC` : "— BTC";
  return `${Number(amount.value).toLocaleString("en-US")} MMK`;
});
const quoteLeft = computed(() => (quote.value ? Math.max(0, quote.value.expiresAt - nowSec.value) : 0));
const quoteClock = computed(() => `${Math.floor(quoteLeft.value / 60)}:${String(quoteLeft.value % 60).padStart(2, "0")}`);

async function loadQuote(): Promise<void> {
  quoteBusy.value = true;
  quoteError.value = "";
  try {
    quote.value = await fetchBtcQuote(cryptoTokens.value);
  } catch (err) {
    quote.value = null;
    quoteError.value =
      err instanceof ApiError && err.code === "btc_unavailable"
        ? "BTC is temporarily unavailable — try USDT or Wave"
        : "Could not get a BTC quote. Try again";
  } finally {
    quoteBusy.value = false;
  }
}
function pickCryptoPack(tokens: number): void {
  hapticSelection();
  track("pack_select", `crypto:${tokens}`);
  cryptoTokens.value = tokens;
  amount.value = String(tokens * 300);
  if (method.value === "btc") void loadQuote();
}

/** Wave receipts are digits only; crypto TxIDs pass through trimmed. Worker enforces. */
const NUMBER_ONLY_MSG = "Numbers only";
const ALERT_GAP_MS = 1500;
let lastAlertAt = 0;

function onTxnInput(e: Event): void {
  if ((e as InputEvent).isComposing) return;
  const el = e.target as HTMLInputElement;
  if (isCrypto.value) {
    txn.value = el.value.replace(/\s+/g, "");
    if (el.value !== txn.value) el.value = txn.value;
    return;
  }
  const noSpace = el.value.replace(/\s+/g, "");
  const digits = noSpace.replace(/\D+/g, "").slice(0, 5); // D150: Wave txn id is exactly 5 digits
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
  if (!method.value || method.value === "stars") return;
  if (method.value === "btc") {
    if (!quote.value || quoteLeft.value <= 0) {
      void loadQuote();
      return;
    }
    emit("submit", "btc", { tokens: cryptoTokens.value, quoteId: quote.value.quoteId });
  } else if (method.value === "usdt") {
    emit("submit", "usdt", { tokens: cryptoTokens.value });
  } else {
    emit("submit", method.value);
  }
}

function pick(id: Method): void {
  if (method.value === id) return;
  hapticSelection();
  method.value = id;
  copied.value = false;
  txn.value = "";
  if (id === "usdt" || id === "btc") amount.value = String(cryptoTokens.value * 300);
  if (id === "btc" && (!quote.value || quote.value.tokens !== cryptoTokens.value || quoteLeft.value <= 0)) {
    void loadQuote();
  }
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

quoteTimer = window.setInterval(() => {
  nowSec.value = Math.floor(Date.now() / 1000);
}, 1000);
onBeforeUnmount(() => {
  if (enterTimer !== null) window.clearTimeout(enterTimer);
  if (copiedTimer !== null) window.clearTimeout(copiedTimer);
  if (quoteTimer !== null) window.clearInterval(quoteTimer);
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
        <p class="token-line"><b>1 token = 300 MMK</b><span>Show တစ်ခုကို token နဲ့ unlock ရတယ် — token ဝယ်ပြီးရင် ကြိုက်တဲ့ room မှာ သုံးလို့ရတယ်။</span></p>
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

    <template v-if="manualPay">
      <button type="button" class="hero hero-wave" :class="{ on: method === 'wave' }" :aria-pressed="method === 'wave'" @click="pick('wave')">
        <img :src="waveLogo" alt="" width="54" height="54" />
        <span class="hero-main"><b>Wave Money</b><small>MMK · 5-digit txn id</small></span>
      </button>
      <button type="button" class="hero hero-usdt" :class="{ on: method === 'usdt' }" :aria-pressed="method === 'usdt'" @click="pick('usdt')">
        <img :src="usdtLogo" alt="" width="54" height="54" />
        <span class="hero-main"><b>USDT · BEP20</b><small>1 USDT = {{ Math.floor((paymentInfo.usdtRateMmk || 4500) / 300) }} tokens · fastest</small></span>
      </button>
      <div class="small-row">
        <button type="button" class="small-method" :class="{ on: method === 'btc' }" :aria-pressed="method === 'btc'" @click="pick('btc')">
          <img :src="btcLogo" alt="" width="28" height="28" /><span>Bitcoin</span>
        </button>
        <button type="button" class="small-method" :class="{ on: method === 'stars' }" :aria-pressed="method === 'stars'" @click="pick('stars')">
          <img :src="starsLogo" alt="" width="28" height="28" /><span>Stars</span>
        </button>
      </div>
    </template>

    <p v-if="!method" class="topup-hint">Select a payment method to continue</p>

    <StarsPay
      v-else-if="method === 'stars'"
      :price="Number(amount)"
      @paid="emit('paid', $event)"
    />

    <form v-else :key="method" class="topup-steps" @submit.prevent="onFormSubmit">
      <div class="step">
        <div class="step-rail" aria-hidden="true">
          <span class="step-dot pop">1</span>
          <i class="step-line draw" />
        </div>
        <div class="step-body">
          <h3 class="step-title rise d1">{{ isCrypto ? `Send ${sendAmount}` : "Send payment to" }}</h3>
          <div v-if="isCrypto" class="crypto-packs rise d1">
            <button v-for="pk in CRYPTO_PACKS" :key="pk.tokens" type="button" class="crypto-pack" :class="{ on: cryptoTokens === pk.tokens }" @click="pickCryptoPack(pk.tokens)">
              <b>{{ pk.tokens }} tk</b><small>{{ method === 'usdt' ? `${pk.usdt} USDT` : 'BTC quote' }}</small>
            </button>
          </div>
          <p v-if="method === 'usdt'" class="network-warn">⚠ BEP20 network only — wrong network = lost funds</p>
          <p v-if="method === 'btc' && quoteBusy" class="topup-hint">Getting live BTC quote…</p>
          <p v-else-if="method === 'btc' && quoteError" class="error-text">{{ quoteError }}</p>
          <p v-else-if="method === 'btc' && quote" class="quote-line">
            {{ quote.amountBtc }} BTC · rate ${{ quote.rateUsd.toLocaleString("en-US") }} · expires in {{ quoteClock }}
            <button type="button" class="requote" @click="loadQuote">New quote</button>
          </p>
          <div class="number-card rise d2">
            <div class="number-main">
              <span class="field-label">{{ method === "usdt" ? "USDT address (BEP20)" : method === "btc" ? "BTC address" : "Wave Money number" }}</span>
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
              {{ isCrypto ? `${sendAmount} · ${cryptoTokens} tk` : `${Number(amount).toLocaleString("en-US")} MMK` }}
            </div>
          </div>
          <div class="rise d5">
            <label class="field-label" for="topup-txn">{{ isCrypto ? "TxID (transaction hash)" : "Payment Txn ID" }}</label>
            <input
              id="topup-txn"
              :value="txn"
              class="text-input"
              type="text"
              :inputmode="isCrypto ? 'text' : 'numeric'"
              :maxlength="isCrypto ? 66 : 5"
              autocomplete="off"
              spellcheck="false"
              :placeholder="method === 'usdt' ? '0x… BEP20 TxID' : method === 'btc' ? 'BTC TxID' : '5-digit Wave txn id'"
              @input="onTxnInput"
              @compositionend="onTxnInput"
            />
          </div>
        </div>
      </div>

      <p v-if="error" class="error-text">{{ error }}</p>

      <div class="topup-foot rise d6">
        <AppButton variant="primary" type="submit" block :loading="loading" :disabled="(method === 'btc' && (!quote || quoteLeft <= 0)) || (method === 'wave' && !/^\d{5}$/.test(txn))">
          {{ method === 'btc' && quoteLeft <= 0 ? "Get new BTC quote" : "Send Request" }}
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

/* D149 B Crypto Hero */
.hero { display:flex; align-items:center; gap:14px; width:100%; min-height:84px; margin-bottom:10px; padding:14px 18px; border-radius:22px; border:2px solid rgba(255,255,255,.14); background:var(--surface); color:var(--text); font-family:inherit; text-align:left; }
.hero img { border-radius:50%; object-fit:cover; }
.hero-usdt { background:rgba(38,161,123,.16); }
.hero-usdt.on { border-color:#26a17b; }
.hero-wave { background:rgba(255,197,61,.13); }
.hero-wave.on { border-color:#ffc53d; }
.hero-wave img { border-radius:14px; }
.hero-main { display:flex; flex-direction:column; gap:3px; }
.hero-main b { font-size:20px; }
.hero-main small { color:rgba(255,255,255,.78); font-size:14px; font-weight:600; }
.small-row { display:flex; gap:10px; margin-bottom:18px; }
.small-method { flex:1; display:flex; align-items:center; justify-content:center; gap:8px; min-height:54px; border-radius:18px; border:2px solid rgba(255,255,255,.14); background:var(--surface); color:var(--text); font-family:inherit; font-size:15px; font-weight:700; }
.small-method img { border-radius:8px; object-fit:cover; }
.small-method.on { border-color:var(--lime); }
.crypto-packs { display:flex; gap:8px; flex-wrap:wrap; }
.crypto-pack { flex:1 1 30%; display:flex; flex-direction:column; gap:2px; padding:10px 6px; border-radius:16px; border:2px solid rgba(255,255,255,.14); background:var(--surface); color:var(--text); font-family:inherit; }
.crypto-pack.on { border-color:#ff2d78; }
.crypto-pack small { color:#ffc53d; font-weight:700; }
.network-warn { margin:0; color:#ff8a8a; font-weight:700; font-size:14px; }
.quote-line { margin:0; font-weight:700; font-size:14px; }
.requote { margin-left:8px; background:none; border:none; color:#ff7aa8; font:inherit; font-weight:800; cursor:pointer; }
.token-line { display:flex; flex-direction:column; gap:2px; margin:0 0 14px; padding:12px 16px; border-radius:16px; background:rgba(255,197,61,.10); border:2px solid rgba(255,197,61,.35); }
.token-line b { color:#ffc53d; font-size:17px; }
.token-line span { color:rgba(255,255,255,.78); font-size:14px; line-height:1.55; }
</style>
