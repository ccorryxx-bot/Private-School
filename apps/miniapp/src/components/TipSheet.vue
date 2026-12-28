<script setup lang="ts">
/**
 * D93 in-room tip bottom sheet (option A). Amount first; if the balance
 * cannot cover it, the payment step slides in inside the same sheet —
 * USDT (BEP20) / Wave with address/number + txn box, or Telegram Stars — so
 * buying tokens never pulls the user out of the room to the token page.
 */
import { computed, onUnmounted, ref } from "vue";
import StarsPay from "./StarsPay.vue";
import TokenCoin from "./TokenCoin.vue";
import {
  ApiError,
  createTopup,
  fetchTopupState,
  submitTip,
  type PaidState,
  type PaymentInfo,
  type TopupProvider,
} from "../api";
import { balanceTokens, TOKEN_MMK } from "../lib/tokens";
import { hapticError, hapticSuccess } from "../telegram";
import usdtLogo from "../assets/pay/usdt.webp";
import waveLogo from "../assets/pay/wave.webp";
import starsLogo from "../assets/pay/stars.webp";

const logoErr = ref<Record<string, boolean>>({});

const props = defineProps<{
  profileName: string;
  /** D100: set on the Off Show profile so the tip is attributed to her. */
  profileId?: string | null;
  /** D101: the in-sheet buy step is live-room only. Outside it, insufficient
   * balance emits `topup` and the app pulls the user to the Top Up page. */
  allowBuyStep?: boolean;
  profilePicUrl: string | null;
  balanceMmk: number;
  paymentInfo: PaymentInfo;
  manualPay: boolean;
}>();
const emit = defineEmits<{
  close: [];
  balance: [balanceMmk: number];
  topup: [];
  /** D122: a tip landed; the room refreshes its Top Fans panel. */
  tipped: [];
}>();

const PRESETS = [20, 50, 100, 200, 300, 500];
const amount = ref(20);
const custom = ref("20");
const step = ref<1 | 2>(1);
const method = ref<TopupProvider | "stars">(props.manualPay ? "usdt" : "stars");
const txnId = ref("");
function onTxnInput(e: Event): void {
  if (method.value === "usdt") return;
  const el = e.target as HTMLInputElement;
  const digits = el.value.replace(/\D+/g, "").slice(0, 5); // D150: Wave txn id is exactly 5 digits
  if (el.value !== digits) el.value = digits;
  txnId.value = digits;
}
const busy = ref(false);
const note = ref("");
const sent = ref(false);
let pollTimer: number | undefined;

const balanceTk = computed(() => Math.floor(props.balanceMmk / TOKEN_MMK));
const canTip = computed(() => balanceTk.value >= amount.value);
const amountMmk = computed(() => amount.value * TOKEN_MMK);
const payNumber = computed(() =>
  method.value === "usdt" ? props.paymentInfo.usdtAddress : props.paymentInfo.waveNumber,
);
const payLabel = computed(() =>
  method.value === "usdt" ? "USDT · BEP20 only" : props.paymentInfo.waveLabel,
);

function pick(n: number): void {
  amount.value = n;
  custom.value = String(n);
  note.value = "";
}
function onCustom(): void {
  const v = Number.parseInt(custom.value, 10);
  if (Number.isInteger(v) && v >= 1 && v <= 5000) amount.value = v;
}

async function sendTip(): Promise<void> {
  if (busy.value || sent.value) return;
  if (!canTip.value) {
    if (props.allowBuyStep === false) emit("topup");
    else step.value = 2;
    return;
  }
  busy.value = true;
  note.value = "";
  try {
    const res = await submitTip(amount.value, props.profileId ?? null);
    emit("balance", res.balanceMmk);
    emit("tipped");
    sent.value = true;
    hapticSuccess();
    window.setTimeout(() => emit("close"), 900);
  } catch (err) {
    if (err instanceof ApiError && err.code === "insufficient_balance") {
      if (typeof err.balanceMmk === "number") emit("balance", err.balanceMmk);
      if (props.allowBuyStep === false) emit("topup");
      else step.value = 2;
    } else {
      note.value = "Something went wrong. Try again";
      hapticError();
    }
  } finally {
    busy.value = false;
  }
}

function onStarsPaid(state: PaidState): void {
  emit("balance", state.balanceMmk);
  step.value = 1;
  note.value = "Tokens received 💗";
}

async function submitBuy(): Promise<void> {
  if (busy.value || method.value === "stars") return;
  const txn = txnId.value.trim();
  const txnOk = method.value === "usdt" ? /^0x[0-9a-fA-F]{64}$/.test(txn) : /^\d{5}$/.test(txn); // D150 Wave = 5 digits
  if (!txnOk) {
    note.value = method.value === "usdt" ? "Enter the full BEP20 TxID (0x…)" : "Enter the 5-digit Wave txn id";
    hapticError();
    return;
  }
  busy.value = true;
  note.value = "";
  try {
    const res = await createTopup({ provider: method.value, txnId: txn, amountMmk: amountMmk.value, tokens: amount.value });
    note.value = "Payment received. Checking…";
    pollTimer = window.setInterval(async () => {
      try {
        const st = await fetchTopupState(res.topupId);
        if (st.status === "confirmed") {
          window.clearInterval(pollTimer);
          emit("balance", st.balanceMmk);
          step.value = 1;
          note.value = "Tokens received 💗";
          hapticSuccess();
        } else if (st.status === "rejected" || st.status === "cancelled") {
          window.clearInterval(pollTimer);
          note.value = "Payment was not confirmed. Try again";
          hapticError();
        }
      } catch {
        // keep polling; the sheet closing clears the timer
      }
    }, 3000);
  } catch (err) {
    note.value =
      err instanceof ApiError && err.code === "duplicate_txn"
        ? "This Txn ID was already used"
        : err instanceof ApiError && err.code === "already_pending"
          ? "Your request is still being checked"
          : "Something went wrong. Try again";
    hapticError();
  } finally {
    busy.value = false;
  }
}

onUnmounted(() => window.clearInterval(pollTimer));
</script>

<template>
  <div class="tip-backdrop" @click.self="emit('close')">
    <div class="tip-sheet" role="dialog" aria-label="Tip">
      <div class="tip-head">
        <img v-if="profilePicUrl" class="tip-ava" :src="profilePicUrl" alt="" />
        <span v-else class="tip-ava tip-ava-fallback">🎁</span>
        <div>
          <p class="tip-small">{{ canTip ? "Private Tip to" : allowBuyStep === false ? "Not enough tokens" : "Buy tokens to tip" }}</p>
          <p class="tip-name">{{ profileName }}</p>
        </div>
        <span class="tip-balance"><TokenCoin :size="18" /> {{ balanceTokens(balanceMmk) }} tk</span>
      </div>

      <template v-if="step === 1">
        <p class="tip-q">{{ canTip ? "How much to tip?" : allowBuyStep === false ? "Top up first, then tip" : "How much to buy & tip?" }}</p>
        <div class="tip-chips">
          <button
            v-for="n in PRESETS"
            :key="n"
            type="button"
            class="tip-chip"
            :class="{ on: amount === n }"
            @click="pick(n)"
          ><TokenCoin :size="19" />{{ n }}</button>
        </div>
        <label class="tip-custom">
          Custom:
          <TokenCoin :size="19" />
          <input v-model="custom" type="number" min="1" max="5000" inputmode="numeric" @input="onCustom" />
          tk
        </label>
        <p v-if="note" class="tip-note">{{ note }}</p>
        <button type="button" class="tip-cta" :disabled="busy" @click="sendTip">
          {{ sent ? `Sent ${amount} tk 💗` : canTip ? `Send ${amount} tk` : allowBuyStep === false ? "Go to Top Up" : `Buy & Send ${amount} tk` }}
        </button>
      </template>

      <template v-else>
        <div class="tip-step2">
          <p class="tip-q">Pay {{ amountMmk.toLocaleString("en-US") }} MMK · {{ amount }} tk</p>
          <div v-if="manualPay" class="tip-methods">
            <button type="button" class="tip-method" :class="{ on: method === 'usdt' }" @click="method = 'usdt'">
              <img v-if="!logoErr.usdt" :src="usdtLogo" alt="" @error="logoErr.usdt = true" /><span v-else>₮</span> USDT
            </button>
            <button type="button" class="tip-method" :class="{ on: method === 'wave' }" @click="method = 'wave'">
              <img v-if="!logoErr.wave" :src="waveLogo" alt="" @error="logoErr.wave = true" /><span v-else>💛</span> Wave
            </button>
            <button type="button" class="tip-method" :class="{ on: method === 'stars' }" @click="method = 'stars'">
              <img v-if="!logoErr.stars" :src="starsLogo" alt="" @error="logoErr.stars = true" /><span v-else>⭐</span> Stars
            </button>
          </div>
          <template v-if="method === 'stars'">
            <StarsPay :price="amountMmk" @paid="onStarsPaid" />
          </template>
          <template v-else>
            <p class="tip-number">{{ payLabel }} · {{ payNumber }}</p>
            <p v-if="method === 'usdt'" class="note">Send {{ ((amount * 300) / (paymentInfo.usdtRateMmk || 4500)).toFixed(4).replace(/0+$/, "").replace(/\.$/, "") }} USDT · BEP20 only — wrong network = lost funds</p>
            <input v-model="txnId" class="tip-txn" type="text" :inputmode="method === 'usdt' ? 'text' : 'numeric'" :maxlength="method === 'usdt' ? 66 : 5" @input="onTxnInput" :placeholder="method === 'usdt' ? 'BEP20 TxID (0x…) ထည့်ပါ' : 'Wave txn id ၅ လုံး ထည့်ပါ'" />
            <p v-if="note" class="tip-note">{{ note }}</p>
            <button type="button" class="tip-cta" :disabled="busy" @click="submitBuy">
              Confirm · {{ amount }} tk
            </button>
          </template>
          <button type="button" class="tip-back" @click="step = 1">‹ Back</button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.tip-backdrop {
  position: fixed; inset: 0; z-index: 70;
  background: rgba(0, 0, 0, 0.55);
  display: flex; align-items: flex-end;
}
.tip-sheet {
  width: 100%; padding: 18px 18px calc(18px + env(safe-area-inset-bottom, 0px));
  background: #141016; color: #fff;
  border: 2px solid rgba(255, 45, 120, 0.55); border-bottom: none;
  border-radius: 26px 26px 0 0;
  animation: tip-up 320ms ease;
}
@keyframes tip-up { from { transform: translateY(60px); opacity: 0; } to { transform: none; opacity: 1; } }
.tip-step2 { animation: tip-slide 320ms ease; }
@keyframes tip-slide { from { transform: translateX(48px); opacity: 0; } to { transform: none; opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .tip-sheet, .tip-step2 { animation: none; } }
.tip-head { display: flex; align-items: center; gap: 10px; }
.tip-ava { width: 44px; height: 44px; border-radius: 50%; object-fit: cover; }
.tip-ava-fallback { display: flex; align-items: center; justify-content: center; background: linear-gradient(135deg, #ff2d78, #7a1038); font-size: 19px; }
.tip-small { margin: 0; color: #b9a8b2; font-size: 12px; font-weight: 700; }
.tip-name { margin: 0; font-size: 16px; font-weight: 900; }
.tip-balance { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; font-weight: 800; font-size: 14px; }
.tip-q { margin: 18px 0 10px; font-size: 16px; font-weight: 900; }
.tip-chips { display: flex; gap: 7px; flex-wrap: wrap; }
.tip-chip {
  display: inline-flex; align-items: center; gap: 7px;
  padding: 10px 15px; border-radius: 12px; cursor: pointer;
  border: 2px solid #3a2a33; background: #241a20; color: #fff;
  font: inherit; font-weight: 900;
}
.tip-chip.on { border-color: #ff2d78; background: rgba(255, 45, 120, 0.22); color: #ff7aa8; }
.tip-custom { margin-top: 14px; display: flex; align-items: center; gap: 10px; color: #b9a8b2; font-size: 13px; font-weight: 700; }
.tip-custom input {
  flex: 1; min-width: 0; padding: 11px 16px; text-align: center;
  background: #000; border: 2px solid #3a2a33; border-radius: 99px;
  color: #fff; font: inherit; font-size: 15px;
}
.tip-note { margin: 12px 0 0; text-align: center; font-weight: 700; font-size: 14px; }
.tip-cta {
  margin-top: 16px; width: 100%; min-height: 52px; border: none; border-radius: 99px;
  background: #ff2d78; color: #fff; font: inherit; font-size: 16px; font-weight: 900; cursor: pointer;
}
.tip-cta:disabled { opacity: 0.6; }
.tip-methods { display: flex; gap: 8px; }
.tip-method {
  flex: 1; padding: 12px 4px; border-radius: 14px; cursor: pointer;
  border: 2px solid #3a2a33; background: #241a20; color: #fff; font: inherit; font-weight: 900;
}
.tip-method.on { border-color: #ff2d78; }
.tip-method img { width: 26px; height: 26px; border-radius: 7px; vertical-align: -7px; margin-right: 5px; }
.tip-number {
  margin: 14px 0 0; padding: 12px; text-align: center; font-weight: 900; letter-spacing: 0.5px;
  background: #000; border: 2px dashed rgba(255, 45, 120, 0.6); border-radius: 14px;
}
.tip-txn {
  margin-top: 10px; width: 100%; padding: 12px 16px;
  background: #000; border: 2px solid #3a2a33; border-radius: 99px;
  color: #fff; font: inherit; font-size: 14px;
}
.tip-back { margin-top: 14px; padding: 0; background: none; border: none; color: #ff7aa8; font: inherit; font-weight: 900; cursor: pointer; }
</style>
