<script setup lang="ts">
/**
 * D96 in-room top-up sheet (option A, pack rows). Slides up over the video
 * without covering it fully; pack/custom amount first, then the payment
 * step (USDT (BEP20) / Wave + txn box, or Stars) inside the same sheet.
 * Watch For with insufficient tokens lands here, never on the top-up page.
 */
import { computed, onUnmounted, ref } from "vue";
import FirstBonusBanner from "./FirstBonusBanner.vue";
import StarsPay from "./StarsPay.vue";
import TokenCoin from "./TokenCoin.vue";
import {
  ApiError,
  createTopup,
  fetchTopupState,
  type PaidState,
  type PaymentInfo,
  type TopupProvider,
} from "../api";
import { balanceTokens, PACKS, TOKEN_MMK } from "../lib/tokens";
import { hapticError, hapticSuccess } from "../telegram";
import usdtLogo from "../assets/pay/usdt.webp";
import waveLogo from "../assets/pay/wave.webp";
import starsLogo from "../assets/pay/stars.webp";

const props = withDefaults(
  defineProps<{
    balanceMmk: number;
    paymentInfo: PaymentInfo;
    manualPay: boolean;
    /** D123: >0 while the first top-up bonus is available to this user. */
    firstBonusPercent?: number;
  }>(),
  { firstBonusPercent: 0 },
);
const bonusTokens = (tokens: number) => Math.floor((tokens * props.firstBonusPercent) / 100);
const emit = defineEmits<{
  close: [];
  balance: [balanceMmk: number];
  paid: [balanceMmk: number, firstBonusMmk: number];
}>();

const SHEET_PACKS = PACKS.slice(0, 3);
const tokens = ref(90);
const custom = ref("90");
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
const logoErr = ref<Record<string, boolean>>({});
let pollTimer: number | undefined;

const amountMmk = computed(() => {
  const pack = PACKS.find((p) => p.tokens === tokens.value);
  return pack ? pack.mmk : tokens.value * TOKEN_MMK;
});
const payNumber = computed(() =>
  method.value === "usdt" ? props.paymentInfo.usdtAddress : props.paymentInfo.waveNumber,
);
const payLabel = computed(() =>
  method.value === "usdt" ? "USDT · BEP20 only" : props.paymentInfo.waveLabel,
);

function pick(n: number): void {
  tokens.value = n;
  custom.value = String(n);
  note.value = "";
}
function onCustom(): void {
  const v = Number.parseInt(custom.value, 10);
  if (Number.isInteger(v) && v >= 4 && v <= 3333) tokens.value = v;
}

function onStarsPaid(state: PaidState): void {
  emit("paid", state.balanceMmk, state.firstBonusMmk ?? 0);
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
    const res = await createTopup({ provider: method.value, txnId: txn, amountMmk: amountMmk.value, tokens: tokens.value });
    note.value = "Payment received. Checking…";
    pollTimer = window.setInterval(async () => {
      try {
        const st = await fetchTopupState(res.topupId);
        if (st.status === "confirmed") {
          window.clearInterval(pollTimer);
          hapticSuccess();
          emit("paid", st.balanceMmk, st.firstBonusMmk ?? 0);
        } else if (st.status === "rejected" || st.status === "cancelled") {
          window.clearInterval(pollTimer);
          note.value = "Payment was not confirmed. Try again";
          hapticError();
        }
      } catch {
        // keep polling; closing the sheet clears the timer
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
  <div class="topup-backdrop" @click.self="emit('close')">
    <div class="topup-sheet" role="dialog" aria-label="Top Up">
      <div class="grab" />
      <div class="head">
        <b>Top Up</b>
        <span class="bal"><TokenCoin :size="18" /> {{ balanceTokens(balanceMmk) }} Token</span>
      </div>

      <template v-if="step === 1">
        <FirstBonusBanner v-if="firstBonusPercent > 0" :percent="firstBonusPercent" />
        <button
          v-for="p in SHEET_PACKS"
          :key="p.tokens"
          type="button"
          class="row"
          :class="{ on: tokens === p.tokens }"
          @click="pick(p.tokens)"
        >
          <TokenCoin :size="22" />
          <span class="pack-name">
            <span v-if="bonusTokens(p.tokens) > 0" class="pack-title">
              {{ p.tokens }} → <span class="bonus-total">{{ p.tokens + bonusTokens(p.tokens) }}</span>
            </span>
            <span v-else class="pack-title">{{ p.tokens }} Token</span>
            <small v-if="bonusTokens(p.tokens) > 0" class="bonus-line">+{{ bonusTokens(p.tokens) }} FREE</small>
          </span>
          <span v-if="p.save" class="save">Save {{ p.save }}%</span>
          <span class="price">{{ p.mmk.toLocaleString("en-US") }} MMK</span>
        </button>
        <label class="custom">
          Custom:
          <input v-model="custom" type="number" min="4" max="3333" inputmode="numeric" @input="onCustom" />
          tk
        </label>
        <button type="button" class="cta" @click="step = 2">
          Continue · {{ amountMmk.toLocaleString("en-US") }} MMK
        </button>
      </template>

      <template v-else>
        <div class="step2">
          <p class="q">Pay {{ amountMmk.toLocaleString("en-US") }} MMK · {{ tokens }} tk</p>
          <div v-if="manualPay" class="methods">
            <button type="button" class="method" :class="{ on: method === 'usdt' }" @click="method = 'usdt'">
              <img v-if="!logoErr.usdt" :src="usdtLogo" alt="" @error="logoErr.usdt = true" /><span v-else>₮</span> USDT
            </button>
            <button type="button" class="method" :class="{ on: method === 'wave' }" @click="method = 'wave'">
              <img v-if="!logoErr.wave" :src="waveLogo" alt="" @error="logoErr.wave = true" /><span v-else>💛</span> Wave
            </button>
            <button type="button" class="method" :class="{ on: method === 'stars' }" @click="method = 'stars'">
              <img v-if="!logoErr.stars" :src="starsLogo" alt="" @error="logoErr.stars = true" /><span v-else>⭐</span> Stars
            </button>
          </div>
          <template v-if="method === 'stars'">
            <StarsPay :price="amountMmk" @paid="onStarsPaid" />
          </template>
          <template v-else>
            <p class="number">{{ payLabel }} · {{ payNumber }}</p>
            <p v-if="method === 'usdt'" class="note">Send {{ ((tokens * 300) / (paymentInfo.usdtRateMmk || 4500)).toFixed(4).replace(/0+$/, "").replace(/\.$/, "") }} USDT · BEP20 only — wrong network = lost funds</p>
            <input v-model="txnId" class="txn" type="text" :inputmode="method === 'usdt' ? 'text' : 'numeric'" :maxlength="method === 'usdt' ? 66 : 5" @input="onTxnInput" :placeholder="method === 'usdt' ? 'BEP20 TxID (0x…) ထည့်ပါ' : 'Wave txn id ၅ လုံး ထည့်ပါ'" />
            <p v-if="note" class="note">{{ note }}</p>
            <button type="button" class="cta" :disabled="busy" @click="submitBuy">Confirm Request</button>
          </template>
          <button type="button" class="back" @click="step = 1">‹ Back</button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.topup-backdrop {
  position: fixed; inset: 0; z-index: 70;
  background: rgba(0, 0, 0, 0.35);
  display: flex; align-items: flex-end;
}
.topup-sheet {
  width: 100%; max-height: 62dvh; overflow-y: auto;
  padding: 12px 16px calc(18px + env(safe-area-inset-bottom, 0px));
  background: #101014; color: #fff;
  border-top: 2px solid rgba(255, 45, 120, 0.55);
  border-radius: 26px 26px 0 0;
  animation: topup-up 340ms ease;
}
@keyframes topup-up { from { transform: translateY(80px); opacity: 0; } to { transform: none; opacity: 1; } }
.step2 { animation: topup-slide 320ms ease; }
@keyframes topup-slide { from { transform: translateX(48px); opacity: 0; } to { transform: none; opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .topup-sheet, .step2 { animation: none; } }
.grab { width: 44px; height: 5px; border-radius: 99px; background: #3a3a42; margin: 0 auto 12px; }
.head { display: flex; align-items: center; }
.head b { font-size: 17px; }
.bal {
  margin-left: auto; display: inline-flex; align-items: center; gap: 6px;
  background: #1c1c22; border-radius: 99px; padding: 7px 13px; font-weight: 800; font-size: 13px;
}
.row {
  display: flex; align-items: center; gap: 10px; width: 100%; margin-top: 9px;
  min-height: 56px; padding: 6px 14px; border-radius: 16px; cursor: pointer; text-align: left;
  border: 2px solid #26262e; background: #17171c; color: #fff;
  font: inherit; font-size: 15px; font-weight: 900;
}
.row.on { border-color: #ff2d78; }
.save { flex: none; background: #a3e635; color: #000; border-radius: 99px; padding: 2px 9px; font-size: 11px; font-weight: 900; white-space: nowrap; }
.price { margin-left: auto; white-space: nowrap; }
.pack-name { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.pack-title { white-space: nowrap; }
.bonus-total { color: #4ade80; }
.bonus-line { font-size: 12px; font-weight: 700; color: #fde68a; white-space: nowrap; }
.custom { margin-top: 14px; display: flex; align-items: center; gap: 10px; color: #b9b9c2; font-size: 13px; font-weight: 700; }
.custom input {
  flex: 1; min-width: 0; padding: 11px 16px; text-align: center;
  background: #000; border: 2px solid #26262e; border-radius: 99px;
  color: #fff; font: inherit; font-size: 15px;
}
.cta {
  margin-top: 14px; width: 100%; min-height: 52px; border: none; border-radius: 99px;
  background: #ff2d78; color: #fff; font: inherit; font-size: 16px; font-weight: 900; cursor: pointer;
}
.cta:disabled { opacity: 0.6; }
.q { margin: 14px 0 4px; font-weight: 900; }
.methods { display: flex; gap: 8px; margin-top: 10px; }
.method {
  flex: 1; padding: 12px 4px; border-radius: 14px; cursor: pointer;
  border: 2px solid #26262e; background: #17171c; color: #fff; font: inherit; font-weight: 900;
}
.method.on { border-color: #ff2d78; }
.method img { width: 26px; height: 26px; border-radius: 7px; vertical-align: -7px; margin-right: 5px; }
.number {
  margin: 14px 0 0; padding: 12px; text-align: center; font-weight: 900; letter-spacing: 0.5px;
  background: #000; border: 2px dashed rgba(255, 45, 120, 0.6); border-radius: 14px;
}
.txn {
  margin-top: 10px; width: 100%; padding: 12px 16px;
  background: #000; border: 2px solid #26262e; border-radius: 99px;
  color: #fff; font: inherit; font-size: 14px;
}
.note { margin: 12px 0 0; text-align: center; font-weight: 700; font-size: 14px; }
.back { margin-top: 14px; padding: 0; background: none; border: none; color: #ff7aa8; font: inherit; font-weight: 900; cursor: pointer; }
</style>
