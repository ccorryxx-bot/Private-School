<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import {
  absUrl,
  ApiError,
  decidePayment,
  listPendingPayments,
  type PendingPayment,
} from "../api";

/**
 * Pending payment queue (D33). One card per request: account, provider, txn id,
 * amount and — for a direct video payment — the video, its tier and the profile
 * photo. Confirm/Reject call the same exactly-once decision the bot uses. The
 * server auto-cancels a request after 10 minutes; each card counts down to it and
 * the list is re-read every 5 s, so a cancelled request disappears by itself.
 */
const emit = defineEmits<{ unauthorized: [] }>();

const POLL_MS = 5000;
const TIER_NAME: Record<string, string> = {
  classic: "Classic",
  honors: "Honors",
  "ai-generation": "AI Generation",
};
const PROVIDER_NAME = { kbz: "KBZ Pay (legacy)", wave: "Wave Money", usdt: "USDT (BEP20)", btc: "BTC" } as const;

const payments = ref<PendingPayment[]>([]);
const loaded = ref(false);
const error = ref("");
const message = ref("");
const busyIds = ref<number[]>([]);
const nowSec = ref(Math.floor(Date.now() / 1000));
/** server clock minus local clock, so the countdown is right even when the admin PC drifts */
let skew = 0;
let pollTimer: number | undefined;
let tickTimer: number | undefined;

const count = computed(() => payments.value.length);

function fmtMmk(n: number): string {
  return `${n.toLocaleString("en-US")} MMK`;
}

function accountName(p: PendingPayment): string {
  const { firstName, username, tgId } = p.account;
  const handle = username ? `@${username}` : `id ${tgId}`;
  return firstName ? `${firstName} · ${handle}` : handle;
}

function remaining(p: PendingPayment): number {
  return Math.max(0, p.expiresAt - (nowSec.value + skew));
}

function clock(secs: number): string {
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

async function load(): Promise<void> {
  try {
    const res = await listPendingPayments();
    skew = res.serverNow - Math.floor(Date.now() / 1000);
    payments.value = res.payments;
    error.value = "";
    loaded.value = true;
    document.title = res.payments.length > 0 ? `(${res.payments.length}) Private School Admin` : "Private School Admin";
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      emit("unauthorized");
      return;
    }
    error.value = "Pending list ဖတ်လို့မရဘူး။ ပြန်ကြိုးစားနေပါတယ်";
  }
}

async function decide(p: PendingPayment, decision: "confirmed" | "rejected"): Promise<void> {
  if (busyIds.value.includes(p.id)) return;
  const verb = decision === "confirmed" ? "Confirm" : "Reject";
  const what = p.video ? `${p.video.title ?? p.video.id}` : "wallet top-up";
  if (!window.confirm(`${verb} ${fmtMmk(p.amountMmk)} (${what}) from ${accountName(p)}?\nTxn: ${p.txnRef}`)) return;
  busyIds.value = [...busyIds.value, p.id];
  message.value = "";
  try {
    const res = await decidePayment(p.id, decision);
    message.value =
      decision === "rejected"
        ? `#${p.id} rejected`
        : res.videoUnlocked
          ? `#${p.id} confirmed — video unlocked`
          : `#${p.id} confirmed — ${fmtMmk(p.amountMmk)} added to balance`;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      emit("unauthorized");
      return;
    }
    message.value =
      err instanceof ApiError && err.status === 409
        ? `#${p.id} ကို ဆုံးဖြတ်ပြီးသား (သို့) 10 မိနစ်ကျော်လို့ auto-cancel ဖြစ်သွားပြီ`
        : "မဖြစ်မြောက်ဘူး။ ပြန်ကြိုးစားပါ";
  } finally {
    busyIds.value = busyIds.value.filter((id) => id !== p.id);
    await load();
  }
}

onMounted(() => {
  void load();
  pollTimer = window.setInterval(() => void load(), POLL_MS);
  tickTimer = window.setInterval(() => {
    nowSec.value = Math.floor(Date.now() / 1000);
  }, 1000);
});

onUnmounted(() => {
  if (pollTimer !== undefined) window.clearInterval(pollTimer);
  if (tickTimer !== undefined) window.clearInterval(tickTimer);
  document.title = "Private School Admin";
});
</script>

<template>
  <section aria-labelledby="pay-queue-title">
    <h2 id="pay-queue-title" class="section-title">
      ငွေလွှဲ အတည်ပြုရန်
      <span v-if="count > 0" class="chip chip-lime">{{ count }} pending</span>
    </h2>
    <p v-if="error" class="error-text" role="alert">{{ error }}</p>
    <p v-if="message" class="queue-msg" role="status">{{ message }}</p>

    <div v-if="loaded && count === 0" class="card queue-empty">Pending payment မရှိသေးဘူး</div>

    <article v-for="p in payments" :key="p.id" class="card pay-card" :class="{ urgent: remaining(p) <= 60 }">
      <div class="pay-photo">
        <img v-if="p.video?.profilePicUrl" :src="absUrl(p.video.profilePicUrl) ?? ''" alt="" />
        <span v-else aria-hidden="true">{{ p.video ? "▶" : "₭" }}</span>
      </div>

      <div class="pay-main">
        <div class="pay-top">
          <strong class="pay-account">{{ accountName(p) }}</strong>
          <span class="pay-timer" :aria-label="`${remaining(p)} seconds left`">{{ clock(remaining(p)) }}</span>
        </div>

        <div class="pay-chips">
          <span class="chip">{{ p.provider ? PROVIDER_NAME[p.provider] : "—" }}</span>
          <span class="chip chip-lime">{{ p.video ? "Video pay" : "Wallet top-up" }}</span>
          <span v-if="p.video?.label" class="chip">{{ TIER_NAME[p.video.label] ?? p.video.label }}</span>
        </div>

        <p v-if="p.video" class="pay-video">
          {{ p.video.title ?? p.video.id }}
          <span v-if="p.video.profileName" class="pay-dim"> · {{ p.video.profileName }}</span>
        </p>

        <div class="pay-meta">
          <span class="pay-amount">{{ fmtMmk(p.amountMmk) }}</span>
          <span class="pay-txn">Txn <code>{{ p.txnRef }}</code></span>
          <span v-if="p.cryptoAmount" class="pay-txn">
            Expected <strong>{{ p.cryptoAmount }} {{ p.provider === "btc" ? "BTC" : "USDT" }}</strong>
            <a v-if="p.explorerUrl" :href="p.explorerUrl" target="_blank" rel="noopener">Check on explorer ↗</a>
          </span>
        </div>

        <div class="pay-actions">
          <button
            type="button"
            class="btn btn-primary btn-small"
            :disabled="busyIds.includes(p.id)"
            @click="decide(p, 'confirmed')"
          >
            ✓ Confirm
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-small"
            :disabled="busyIds.includes(p.id)"
            @click="decide(p, 'rejected')"
          >
            ✕ Reject
          </button>
        </div>
      </div>
    </article>
  </section>
</template>

<style scoped>
.queue-empty,
.queue-msg {
  color: var(--text-dim);
}

.queue-msg {
  margin: 0 0 10px;
  font-weight: 600;
  color: var(--lime);
}

.pay-card {
  display: flex;
  gap: 14px;
  margin-bottom: 12px;
}

.pay-card.urgent {
  border-color: var(--amber);
}

.pay-photo {
  flex: none;
  width: 72px;
  height: 72px;
  border-radius: 20px;
  overflow: hidden;
  display: grid;
  place-items: center;
  background: var(--surface);
  border: 2px solid rgba(255, 255, 255, 0.14);
  color: var(--text-dim);
  font-size: 24px;
}

.pay-photo img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.pay-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pay-top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}

.pay-account {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 17px;
}

.pay-timer {
  flex: none;
  font-variant-numeric: tabular-nums;
  font-weight: 700;
  color: var(--text-dim);
}

.urgent .pay-timer {
  color: var(--amber);
}

.pay-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.pay-video {
  margin: 0;
  font-weight: 600;
  word-break: break-word;
}

.pay-dim {
  color: var(--text-dim);
  font-weight: 400;
}

.pay-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 16px;
}

.pay-amount {
  font-size: 20px;
  font-weight: 700;
}

.pay-txn {
  color: var(--text-dim);
}

.pay-txn code {
  color: var(--text);
  font-size: 15px;
  word-break: break-all;
}

.pay-actions {
  display: flex;
  gap: 10px;
  margin-top: 2px;
}
</style>
