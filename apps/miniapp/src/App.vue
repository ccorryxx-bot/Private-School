<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import CatalogView from "./components/CatalogView.vue";
import PlayerView from "./components/PlayerView.vue";
import AppButton from "./components/AppButton.vue";
import Icon from "./components/Icon.vue";
import {
  authenticate,
  confirmAge,
  fetchCatalog,
  fetchState,
  setCredentials,
  submitPay,
  ApiError,
  type CatalogVideo,
  type PublicUser,
} from "./api";
import {
  botIdFromUrl,
  hapticError,
  initDataString,
  setupTelegram,
} from "./telegram";

/**
 * Screen state machine (no router):
 * boot -> age gate (UI-only, locked decision: the server deliberately does
 * not block catalog/play for unconfirmed users) -> catalog <-> player,
 * with the payment sheet, payment page, and waiting-for-admin polling as
 * layers over the player. The player stays mounted under payment/waiting
 * so the unlock moment can blur-clear in place.
 */
type Screen =
  | "boot"
  | "boot-error"
  | "auth-error"
  | "banned"
  | "reopen"
  | "age"
  | "catalog"
  | "player"
  | "payment"
  | "waiting"
  | "rejected"
  | "expired"
  | "stream-in-use";

const screen = ref<Screen>("boot");
const user = ref<PublicUser | null>(null);
const videos = ref<CatalogVideo[]>([]);
const paymentInfo = ref("");
const catalogError = ref<string | null>(null);
const selected = ref<CatalogVideo | null>(null);
const sheetOpen = ref(false);

const ageLoading = ref(false);
const ageError = ref<string | null>(null);

const payTxn = ref("");
const payLoading = ref(false);
const payError = ref<string | null>(null);

const playerRef = ref<{ unlock: () => Promise<void> } | null>(null);
/** Bump to remount the player (fresh playback session) after a stream-in-use hand-over. */
const playerKey = ref(0);

let pollTimer: number | null = null;

const inPlayerScreens = computed(
  () => screen.value === "player" || screen.value === "payment" || screen.value === "waiting",
);

function fmtPrice(v: CatalogVideo): string {
  return `${v.price.toLocaleString("en-US")} ${v.currency}`;
}

async function loadCatalog(): Promise<void> {
  const res = await fetchCatalog();
  videos.value = res.videos;
  paymentInfo.value = res.paymentInfo;
  catalogError.value = null;
}

async function refreshCatalogQuiet(): Promise<void> {
  try {
    await loadCatalog();
    if (selected.value) {
      const fresh = videos.value.find((v) => v.id === selected.value?.id);
      if (fresh) selected.value = fresh;
    }
  } catch {
    // keep the last good list; states re-derive on next successful load
  }
}

function goReopen(): void {
  stopPolling();
  screen.value = "reopen";
}

async function boot(): Promise<void> {
  screen.value = "boot";
  setupTelegram();
  const data = initDataString();
  setCredentials(data, botIdFromUrl());
  if (!data) {
    screen.value = "auth-error";
    return;
  }
  try {
    const auth = await authenticate();
    user.value = auth.user;
    if (!auth.user.ageConfirmed) {
      screen.value = "age";
      return;
    }
    await loadCatalog();
    screen.value = "catalog";
  } catch (err) {
    if (err instanceof ApiError && err.code === "banned") {
      screen.value = "banned";
    } else if (err instanceof ApiError && err.code === "auth_expired") {
      screen.value = "reopen";
    } else if (err instanceof ApiError) {
      screen.value = "boot-error";
    } else {
      screen.value = "boot-error";
    }
  }
}

async function onAgeConfirm(): Promise<void> {
  ageLoading.value = true;
  ageError.value = null;
  try {
    await confirmAge();
    if (user.value) user.value = { ...user.value, ageConfirmed: true };
    await loadCatalog();
    screen.value = "catalog";
  } catch (err) {
    if (err instanceof ApiError && err.code === "auth_expired") {
      goReopen();
    } else if (err instanceof ApiError && err.code === "banned") {
      screen.value = "banned";
    } else {
      ageError.value = "မဖြစ်မြောက်ဘူး။ ပြန်ကြိုးစားပါ";
    }
  } finally {
    ageLoading.value = false;
  }
}

async function onCatalogRetry(): Promise<void> {
  catalogError.value = null;
  try {
    await loadCatalog();
  } catch (err) {
    if (err instanceof ApiError && err.code === "auth_expired") {
      goReopen();
      return;
    }
    catalogError.value = "ဖွင့်လို့မရဘူး။ ပြန်ကြိုးစားပါ";
  }
}

function openVideo(video: CatalogVideo): void {
  selected.value = video;
  sheetOpen.value = false;
  payError.value = null;
  screen.value = "player";
}

function onPlayerBack(): void {
  stopPolling();
  sheetOpen.value = false;
  screen.value = "catalog";
  void refreshCatalogQuiet();
}

function onNeedPayment(): void {
  if (screen.value !== "player") return;
  sheetOpen.value = true;
}

function onPlayerExpired(): void {
  stopPolling();
  sheetOpen.value = false;
  screen.value = "expired";
}

function onPlayerUnlocked(): void {
  sheetOpen.value = false;
}

function onPlayerStreamInUse(): void {
  stopPolling();
  sheetOpen.value = false;
  screen.value = "stream-in-use";
}

function onStreamInUseRetry(): void {
  playerKey.value += 1;
  screen.value = selected.value?.state === "pending" ? "waiting" : "player";
  if (screen.value === "waiting") startPolling();
}

function goPayment(): void {
  sheetOpen.value = false;
  payError.value = null;
  screen.value = "payment";
}

function goWaiting(): void {
  sheetOpen.value = false;
  screen.value = "waiting";
  startPolling();
}

function stopPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function pollOnce(): Promise<void> {
  const video = selected.value;
  if (!video) return;
  try {
    const st = await fetchState(video.id);
    if (st.state === "active") {
      stopPolling();
      selected.value = { ...video, state: "active", startedAt: st.startedAt, expiresAt: st.expiresAt };
      screen.value = "player";
      sheetOpen.value = false;
      await nextTick();
      await playerRef.value?.unlock();
    } else if (st.state === "rejected") {
      stopPolling();
      selected.value = { ...video, state: "rejected" };
      screen.value = "rejected";
    } else if (st.state === "expired") {
      stopPolling();
      selected.value = { ...video, state: "expired" };
      screen.value = "expired";
    }
    // pending/locked: keep polling
  } catch (err) {
    if (err instanceof ApiError && err.code === "auth_expired") {
      goReopen();
    }
    // transient errors: keep polling, next tick retries
  }
}

function startPolling(): void {
  stopPolling();
  void pollOnce();
  pollTimer = window.setInterval(() => {
    void pollOnce();
  }, 4000);
}

async function onSubmitPay(): Promise<void> {
  const video = selected.value;
  if (!video || payLoading.value) return;
  const txnId = payTxn.value.trim();
  payError.value = null;
  if (!txnId) {
    payError.value = "txn id ထည့်ပါ";
    hapticError();
    return;
  }
  payLoading.value = true;
  try {
    await submitPay(video.id, txnId);
    payTxn.value = "";
    selected.value = { ...video, state: "pending" };
    goWaiting();
  } catch (err) {
    if (!(err instanceof ApiError)) {
      payError.value = "မဖြစ်မြောက်ဘူး။ ပြန်ကြိုးစားပါ";
      hapticError();
      return;
    }
    switch (err.code) {
      case "duplicate_txn":
        payError.value = "ဒီ txn id ကို သုံးပြီးသားပါ။ တခြား id ထည့်ပါ";
        break;
      case "already_open":
        if (err.state === "pending") {
          selected.value = { ...video, state: "pending" };
          goWaiting();
          return;
        }
        if (err.state === "active") {
          selected.value = { ...video, state: "active" };
          screen.value = "player";
          sheetOpen.value = false;
          await nextTick();
          await playerRef.value?.unlock();
          return;
        }
        payError.value = "ပေးချေမှု ပွင့်နေဆဲပါ";
        break;
      case "rate_limited":
        payError.value = "ခဏစောင့်ပြီး ပြန်ကြိုးစားပါ";
        break;
      case "bad_txn_id":
        payError.value = "txn id ပုံစံ မမှန်ဘူး";
        break;
      case "banned":
        screen.value = "banned";
        return;
      case "auth_expired":
        goReopen();
        return;
      case "not_found":
        payError.value = "ဗီဒီယို မတွေ့ဘူး";
        break;
      default:
        payError.value = "မဖြစ်မြောက်ဘူး။ ပြန်ကြိုးစားပါ";
    }
    hapticError();
  } finally {
    payLoading.value = false;
  }
}

function backToCatalog(): void {
  stopPolling();
  sheetOpen.value = false;
  screen.value = "catalog";
  void refreshCatalogQuiet();
}

onMounted(() => {
  void boot();
});

onBeforeUnmount(() => {
  stopPolling();
});
</script>

<template>
  <!-- boot loading -->
  <div v-if="screen === 'boot'" class="screen">
    <div class="center-col">
      <div class="progress-pill" style="width: 240px">
        <div class="progress-pill-fill" />
        <div class="progress-pill-label">ဖွင့်နေသည်</div>
      </div>
    </div>
  </div>

  <!-- no Telegram initData (plain browser) -->
  <div v-else-if="screen === 'auth-error'" class="screen">
    <div class="center-col">
      <div class="state-icon-pill"><Icon name="alert" :size="40" /></div>
      <h2 class="state-title">Telegram ထဲကနေ ဖွင့်ပါ</h2>
      <p class="state-text">ဒီအက်ပ်ကို Telegram bot ကနေဖွင့်ပါ</p>
    </div>
  </div>

  <!-- boot failed (network etc.) -->
  <div v-else-if="screen === 'boot-error'" class="screen">
    <div class="center-col">
      <div class="state-icon-pill"><Icon name="alert" :size="40" /></div>
      <h2 class="state-title">ဖွင့်လို့မရဘူး</h2>
      <p class="state-text">အင်တာနက် စစ်ဆေးပြီး ပြန်ကြိုးစားပါ</p>
      <AppButton variant="primary" @click="boot">ပြန်ကြိုးစားပါ</AppButton>
    </div>
  </div>

  <!-- session/initData expired -->
  <div v-else-if="screen === 'reopen'" class="screen">
    <div class="center-col">
      <div class="state-icon-pill"><Icon name="refresh" :size="40" /></div>
      <h2 class="state-title">ပြန်ဖွင့်ပါ</h2>
      <p class="state-text">Session ကုန်သွားပြီ။
bot ကနေပြန်ဖွင့်ပါ</p>
      <AppButton variant="primary" @click="boot">ပြန်ကြိုးစားပါ</AppButton>
    </div>
  </div>

  <!-- banned -->
  <div v-else-if="screen === 'banned'" class="screen">
    <div class="center-col">
      <div class="state-icon-pill"><Icon name="lock" :size="40" /></div>
      <h2 class="state-title">အကောင့်ကို ပိတ်ထားသည်</h2>
      <p class="state-text">admin ထံ ဆက်သွယ်ပါ</p>
    </div>
  </div>

  <!-- age gate (UI-only, locked decision) -->
  <div v-else-if="screen === 'age'" class="screen">
    <div class="center-col">
      <div class="state-icon-pill age-pill">18+</div>
      <h2 class="state-title">အသက် ၁၈ နှစ် ပြည့်ပြီ?</h2>
      <p class="state-text">ဒီဗီဒီယိုတွေက အရွယ်ရောက်ပြီးသူများအတွက်ပါ။
အသက် ပြည့်ပြီဆိုတာကို အတည်ပြုပါ။</p>
      <div class="stack">
        <p v-if="ageError" class="error-text">{{ ageError }}</p>
        <AppButton variant="primary" block :loading="ageLoading" @click="onAgeConfirm">
          အတည်ပြုမည်
        </AppButton>
      </div>
    </div>
  </div>

  <!-- catalog -->
  <CatalogView
    v-else-if="screen === 'catalog'"
    :videos="videos"
    @open="openVideo"
  />
  <div v-if="screen === 'catalog' && catalogError" class="catalog-error">
    <p class="error-text">{{ catalogError }}</p>
    <AppButton variant="secondary" @click="onCatalogRetry">
      <Icon name="refresh" :size="18" /> ပြန်ကြိုးစားပါ
    </AppButton>
  </div>

  <!-- player (+ payment/waiting overlays above it) -->
  <template v-else-if="selected && inPlayerScreens">
    <PlayerView
      ref="playerRef"
      :key="`${selected.id}:${playerKey}`"
      :video="selected"
      :user-id="user?.id"
      @back="onPlayerBack"
      @need-payment="onNeedPayment"
      @expired="onPlayerExpired"
      @unlocked="onPlayerUnlocked"
      @stream-in-use="onPlayerStreamInUse"
    />

    <!-- payment sheet -->
    <div v-if="sheetOpen && screen === 'player'" class="sheet-backdrop" @click.self="sheetOpen = false">
      <div class="sheet">
        <div class="state-icon-pill sheet-icon"><Icon name="lock" :size="36" /></div>
        <template v-if="selected.state === 'pending'">
          <h2 class="state-title">ငွေပေးချေမှု စစ်ဆေးနေသည်</h2>
          <p class="state-text">admin အတည်ပြုပြီးရင် အလိုအလျောက် ဆက်ကြည့်နိုင်မည်</p>
          <div class="stack">
            <AppButton variant="primary" block @click="goWaiting">အခြေအနေ ကြည့်ရန်</AppButton>
            <AppButton variant="ghost" block @click="sheetOpen = false">နောက်မှ ကြည့်မည်</AppButton>
          </div>
        </template>
        <template v-else>
          <h2 class="state-title">ဆက်ကြည့်ရန် ပေးချေပါ</h2>
          <p class="sheet-price">{{ fmtPrice(selected) }}</p>
          <div class="stack">
            <AppButton variant="primary" block @click="goPayment">
              ပေးချေမည် · {{ fmtPrice(selected) }}
            </AppButton>
            <AppButton variant="ghost" block @click="sheetOpen = false">နောက်မှ ကြည့်မည်</AppButton>
          </div>
        </template>
      </div>
    </div>

    <!-- payment page -->
    <div v-if="screen === 'payment'" class="overlay-page">
      <div class="screen">
        <button type="button" class="surface player-back overlay-back" @click="screen = 'player'">
          <Icon name="back" :size="20" />
          <span>နောက်သို့</span>
        </button>
        <h2 class="screen-title payment-title">{{ selected.title }}</h2>
        <p class="payment-price">{{ fmtPrice(selected) }}</p>

        <div class="payment-info-box">
          <span class="field-label">ငွေလွှဲရန်</span>
          <p v-if="paymentInfo" class="payment-info-text">{{ paymentInfo }}</p>
          <p v-else class="payment-info-text">ငွေလွှဲရန် wallet အချက်အလက်ကို admin ထံ တောင်းယူပါ။</p>
        </div>

        <form class="stack payment-form" @submit.prevent="onSubmitPay">
          <div>
            <label class="field-label" for="txn-input">ငွေလွှဲ txn id</label>
            <input
              id="txn-input"
              v-model="payTxn"
              class="text-input"
              type="text"
              inputmode="text"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck="false"
              placeholder="Txn id ထည့်ပါ"
            />
          </div>
          <p v-if="payError" class="error-text">{{ payError }}</p>
          <AppButton variant="primary" type="submit" block :loading="payLoading">
            ပေးချေမည် · {{ fmtPrice(selected) }}
          </AppButton>
        </form>
      </div>
    </div>

    <!-- waiting for admin -->
    <div v-else-if="screen === 'waiting'" class="overlay-page">
      <div class="screen">
        <div class="center-col">
          <div class="state-icon-pill"><Icon name="clock" :size="40" /></div>
          <h2 class="state-title">လက်ခံရရှိပြီ။ စစ်ဆေးနေသည်။</h2>
          <p class="state-text">admin အတည်ပြုပြီးရင် အလိုအလျောက် ဆက်ကြည့်နိုင်မည်</p>
          <div class="progress-pill waiting-pill">
            <div class="progress-pill-fill" />
            <div class="progress-pill-label">စစ်ဆေးနေသည်</div>
          </div>
          <AppButton variant="ghost" @click="stopPolling(); screen = 'player'">နောက်သို့</AppButton>
        </div>
      </div>
    </div>
  </template>

  <!-- rejected -->
  <div v-else-if="screen === 'rejected' && selected" class="screen">
    <div class="center-col">
      <div class="state-icon-pill"><Icon name="alert" :size="40" /></div>
      <h2 class="state-title">ငွေပေးချေမှု ငြင်းပယ်ခံရသည်</h2>
      <p class="state-text">txn id ကို စစ်ဆေးပြီး
ထပ်ကြိုးစားနိုင်သည်</p>
      <div class="stack">
        <AppButton variant="primary" block @click="goPayment">ထပ်ကြိုးစားပါ · {{ fmtPrice(selected) }}</AppButton>
        <AppButton variant="ghost" block @click="backToCatalog">နောက်သို့</AppButton>
      </div>
    </div>
  </div>

  <!-- another device is already playing this video (Phase 6 concurrent limit) -->
  <div v-else-if="screen === 'stream-in-use' && selected" class="screen">
    <div class="center-col">
      <div class="state-icon-pill"><Icon name="lock" :size="40" /></div>
      <h2 class="state-title">တခြား device မှာ ကြည့်နေသည်</h2>
      <p class="state-text">ဒီ video ကို တခြား device မှာ ဖွင့်ထားသည်။
ဟိုဘက်မှာ ပိတ်ပြီးရင် ပြန်ကြိုးစားပါ</p>
      <div class="stack">
        <AppButton variant="primary" block @click="onStreamInUseRetry">ပြန်ကြိုးစားကြည့်မည်</AppButton>
        <AppButton variant="ghost" block @click="backToCatalog">နောက်သို့</AppButton>
      </div>
    </div>
  </div>

  <!-- expired -->
  <div v-else-if="screen === 'expired' && selected" class="screen">
    <div class="center-col">
      <div class="state-icon-pill"><Icon name="clock" :size="40" /></div>
      <h2 class="state-title">သက်တမ်း ကုန်ပြီ</h2>
      <p class="state-text">ထပ်ကြည့်ရန် ပြန်ဝယ်ပါ</p>
      <div class="stack">
        <AppButton variant="primary" block @click="goPayment">ထပ်ဝယ်ရန် · {{ fmtPrice(selected) }}</AppButton>
        <AppButton variant="ghost" block @click="backToCatalog">နောက်သို့</AppButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
.error-text {
  color: var(--danger);
  font-weight: 600;
  font-size: 15px;
  margin: 0;
  min-height: 1.6em;
  text-align: center;
}

.age-pill {
  font-size: 30px;
  font-weight: 700;
  color: var(--amber);
  border: 2px solid var(--amber);
  background: transparent;
}

.catalog-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 0 16px 20px;
}

/* payment sheet floats over the player */
.sheet-backdrop {
  position: fixed;
  inset: 0;
  z-index: 30;
  background: rgba(0, 0, 0, 0.45);
  display: flex;
  align-items: flex-end;
}

.sheet {
  width: 100%;
  background: var(--surface-deep);
  backdrop-filter: blur(18px);
  -webkit-backdrop-filter: blur(18px);
  border-radius: 28px 28px 0 0;
  padding: 22px 18px calc(18px + env(safe-area-inset-bottom, 0px));
}

.sheet-icon {
  margin-bottom: 14px;
}

.sheet-price {
  text-align: center;
  font-size: 24px;
  font-weight: 700;
  margin: 0 0 18px;
}

/* payment + waiting pages render above the still-mounted player */
.overlay-page {
  position: fixed;
  inset: 0;
  z-index: 20;
  background: var(--bg);
  overflow-y: auto;
}

.overlay-back {
  align-self: flex-start;
  margin-bottom: 14px;
}

.payment-title {
  margin-bottom: 6px;
}

.payment-price {
  font-size: 22px;
  font-weight: 700;
  margin: 0 0 22px;
}

.payment-info-box {
  background: var(--surface-deep);
  border-radius: var(--radius-card);
  padding: 16px 18px;
  margin-bottom: 22px;
}

.payment-info-text {
  margin: 0;
  font-weight: 600;
  font-size: 16px;
  white-space: pre-line;
  word-break: break-word;
}

.payment-form {
  margin-top: auto;
}

.waiting-pill {
  width: 100%;
  max-width: 320px;
  margin-bottom: 14px;
}
</style>
