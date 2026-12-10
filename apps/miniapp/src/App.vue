<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import CatalogView from "./components/CatalogView.vue";
import PlayerView from "./components/PlayerView.vue";
import ProfilesHome from "./components/ProfilesHome.vue";
import AppButton from "./components/AppButton.vue";
import Icon from "./components/Icon.vue";
import {
  authenticate,
  confirmAge,
  createTopup,
  fetchCatalog,
  fetchState,
  fetchTopupState,
  fetchWallet,
  setCredentials,
  submitBuy,
  ApiError,
  type CatalogVideo,
  type ProfileGroup,
  type PaymentInfo,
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
 * not block catalog/play for unconfirmed users) -> profiles -> that
 * profile's catalog <-> player, with the payment sheet, payment page, and
 * waiting-for-admin polling as layers over the player. The player stays
 * mounted under payment/waiting so the unlock moment can blur-clear in
 * place.
 */
type Screen =
  | "boot"
  | "boot-error"
  | "auth-error"
  | "banned"
  | "reopen"
  | "age"
  | "profiles"
  | "catalog"
  | "player"
  | "topup"
  | "topup-waiting"
  | "topup-rejected"
  | "waiting"
  | "rejected"
  | "expired"
  | "stream-in-use";

const screen = ref<Screen>("boot");
const user = ref<PublicUser | null>(null);
const videos = ref<CatalogVideo[]>([]);
const profiles = ref<ProfileGroup[]>([]);
const selectedProfile = ref<ProfileGroup | null>(null);
const paymentInfo = ref<PaymentInfo>({
  kbzLabel: "",
  kbzNumber: "",
  waveLabel: "",
  waveNumber: "",
  instructions: "",
});
const balanceMmk = ref(0);
const catalogError = ref<string | null>(null);
const selected = ref<CatalogVideo | null>(null);
const sheetOpen = ref(false);

const ageLoading = ref(false);
const ageError = ref<string | null>(null);

const payLoading = ref(false);
const payError = ref<string | null>(null);

const TOPUP_MIN_MMK = 1000;
const TOPUP_MAX_MMK = 1_000_000;
const topupAmount = ref("");
const topupTxn = ref("");
const topupLoading = ref(false);
const topupError = ref<string | null>(null);
const pendingTopupId = ref<number | null>(null);
let topupReturn: "player" | "catalog" | "profiles" = "catalog";
let topupTimer: number | null = null;

const playerRef = ref<{ unlock: () => Promise<void> } | null>(null);
/** Bump to remount the player (fresh playback session) after a stream-in-use hand-over. */
const playerKey = ref(0);

let pollTimer: number | null = null;

const inPlayerScreens = computed(
  () => screen.value === "player" || screen.value === "waiting",
);

const canAffordSelected = computed(
  () => selected.value !== null && balanceMmk.value >= selected.value.price,
);

function fmtPrice(v: CatalogVideo): string {
  return `${v.price.toLocaleString("en-US")} ${v.currency}`;
}

async function loadCatalog(): Promise<void> {
  const res = await fetchCatalog();
  videos.value = res.videos;
  profiles.value = res.profiles ?? [];
  paymentInfo.value = res.paymentInfo;
  balanceMmk.value = res.balanceMmk;
  catalogError.value = null;
}

/** Videos of the open profile; the synthetic "__all__" group takes every
 * video without a (real) profile so nothing published is ever hidden. */
const profileVideos = computed<CatalogVideo[]>(() => {
  const sel = selectedProfile.value;
  if (!sel) return videos.value;
  if (sel.id === "__all__") {
    const realIds = new Set(
      profiles.value.filter((p) => p.id !== "__all__").map((p) => p.id),
    );
    return videos.value.filter(
      (v) => v.profileId === null || !realIds.has(v.profileId),
    );
  }
  return videos.value.filter((v) => v.profileId === sel.id);
});

/** Where "back to videos" lands: the open profile's list, else profiles home. */
function videosScreen(): Screen {
  return selectedProfile.value ? "catalog" : "profiles";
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
  stopTopupPolling();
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
    balanceMmk.value = auth.user.balanceMmk;
    if (!auth.user.ageConfirmed) {
      screen.value = "age";
      return;
    }
    await loadCatalog();
    screen.value = "profiles";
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
    screen.value = "profiles";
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
  screen.value = videosScreen();
  void refreshCatalogQuiet();
}

function openProfile(profile: ProfileGroup): void {
  selectedProfile.value = profile;
  screen.value = "catalog";
}

function backToProfiles(): void {
  selectedProfile.value = null;
  screen.value = "profiles";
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

function openBuySheet(): void {
  payError.value = null;
  sheetOpen.value = true;
  screen.value = "player";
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

async function onSubmitBuy(): Promise<void> {
  const video = selected.value;
  if (!video || payLoading.value) return;
  payError.value = null;
  payLoading.value = true;
  try {
    const res = await submitBuy(video.id);
    balanceMmk.value = res.balanceMmk;
    selected.value = { ...video, state: "active" };
    sheetOpen.value = false;
    screen.value = "player";
    await nextTick();
    await playerRef.value?.unlock();
  } catch (err) {
    if (!(err instanceof ApiError)) {
      payError.value = "မဖြစ်မြောက်ဘူး။ ပြန်ကြိုးစားပါ";
      hapticError();
      return;
    }
    switch (err.code) {
      case "insufficient_balance":
        if (typeof err.balanceMmk === "number") balanceMmk.value = err.balanceMmk;
        payError.value = "လက်ကျန် မလုံလောက်ဘူး";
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

function fmtMmk(n: number): string {
  return `${n.toLocaleString("en-US")} MMK`;
}

function stopTopupPolling(): void {
  if (topupTimer !== null) {
    window.clearInterval(topupTimer);
    topupTimer = null;
  }
}

function exitTopup(): void {
  stopTopupPolling();
  if (topupReturn === "player" && selected.value) {
    screen.value = "player";
  } else {
    screen.value = videosScreen();
    void refreshCatalogQuiet();
  }
}

async function openTopup(from: "player" | "catalog" | "profiles"): Promise<void> {
  topupReturn = from;
  topupError.value = null;
  sheetOpen.value = false;
  if (from === "player" && selected.value && balanceMmk.value < selected.value.price) {
    const shortfall = selected.value.price - balanceMmk.value;
    topupAmount.value = String(Math.max(shortfall, TOPUP_MIN_MMK));
  }
  screen.value = "topup";
  try {
    const wallet = await fetchWallet();
    balanceMmk.value = wallet.balanceMmk;
    paymentInfo.value = wallet.paymentInfo;
  } catch {
    // catalog already gave payment info + balance; keep last good values
  }
}

async function onSubmitTopup(): Promise<void> {
  if (topupLoading.value) return;
  topupError.value = null;
  const amount = Number(topupAmount.value.replace(/[,\s]/g, ""));
  if (!Number.isInteger(amount) || amount < TOPUP_MIN_MMK || amount > TOPUP_MAX_MMK) {
    topupError.value = `${TOPUP_MIN_MMK.toLocaleString("en-US")} မှ ${TOPUP_MAX_MMK.toLocaleString("en-US")} MMK ကြား ထည့်ပါ`;
    hapticError();
    return;
  }
  const txnId = topupTxn.value.trim();
  if (!txnId) {
    topupError.value = "txn id ထည့်ပါ";
    hapticError();
    return;
  }
  topupLoading.value = true;
  try {
    const res = await createTopup(amount, txnId);
    pendingTopupId.value = res.topupId;
    topupTxn.value = "";
    screen.value = "topup-waiting";
    startTopupPolling();
  } catch (err) {
    if (!(err instanceof ApiError)) {
      topupError.value = "မဖြစ်မြောက်ဘူး။ ပြန်ကြိုးစားပါ";
      hapticError();
      return;
    }
    switch (err.code) {
      case "duplicate_txn":
        topupError.value = "ဒီ txn id ကို သုံးပြီးသားပါ။ တခြား id ထည့်ပါ";
        break;
      case "bad_amount":
        topupError.value = "ပမာဏ မမှန်ဘူး";
        break;
      case "bad_txn_id":
        topupError.value = "txn id ပုံစံ မမှန်ဘူး";
        break;
      case "rate_limited":
        topupError.value = "ခဏစောင့်ပြီး ပြန်ကြိုးစားပါ";
        break;
      case "banned":
        screen.value = "banned";
        return;
      case "auth_expired":
        goReopen();
        return;
      default:
        topupError.value = "မဖြစ်မြောက်ဘူး။ ပြန်ကြိုးစားပါ";
    }
    hapticError();
  } finally {
    topupLoading.value = false;
  }
}

async function pollTopupOnce(): Promise<void> {
  const id = pendingTopupId.value;
  if (id === null) return;
  try {
    const st = await fetchTopupState(id);
    if (st.status === "confirmed") {
      stopTopupPolling();
      balanceMmk.value = st.balanceMmk;
      await refreshCatalogQuiet();
      if (topupReturn === "player" && selected.value) {
        screen.value = "player";
        sheetOpen.value = false;
        await nextTick();
        await onSubmitBuy();
      } else {
        screen.value = videosScreen();
      }
    } else if (st.status === "rejected") {
      stopTopupPolling();
      screen.value = "topup-rejected";
    }
  } catch (err) {
    if (err instanceof ApiError && err.code === "auth_expired") {
      goReopen();
    }
    // transient errors: keep polling, next tick retries
  }
}

function startTopupPolling(): void {
  stopTopupPolling();
  void pollTopupOnce();
  topupTimer = window.setInterval(() => {
    void pollTopupOnce();
  }, 4000);
}

function backToCatalog(): void {
  stopPolling();
  stopTopupPolling();
  sheetOpen.value = false;
  screen.value = videosScreen();
  void refreshCatalogQuiet();
}

onMounted(() => {
  void boot();
});

onBeforeUnmount(() => {
  stopPolling();
  stopTopupPolling();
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

  <!-- profiles home -->
  <ProfilesHome
    v-else-if="screen === 'profiles'"
    :profiles="profiles"
    :balance-mmk="balanceMmk"
    @open="openProfile"
    @topup="openTopup('profiles')"
  />

  <!-- catalog (videos of the open profile) -->
  <CatalogView
    v-else-if="screen === 'catalog'"
    :videos="profileVideos"
    :balance-mmk="balanceMmk"
    :title="selectedProfile?.name ?? 'ဗီဒီယိုအားလုံး'"
    show-back
    @open="openVideo"
    @topup="openTopup('catalog')"
    @back="backToProfiles"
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
          <h2 class="state-title">ဆက်ကြည့်ရန် ဝယ်ပါ</h2>
          <p class="sheet-price">{{ fmtPrice(selected) }}</p>
          <p class="sheet-balance">လက်ကျန် · {{ fmtMmk(balanceMmk) }}</p>
          <div class="stack">
            <p v-if="payError" class="error-text">{{ payError }}</p>
            <AppButton
              v-if="canAffordSelected"
              variant="primary"
              block
              :loading="payLoading"
              @click="onSubmitBuy"
            >
              ဝယ်မည် · {{ fmtPrice(selected) }}
            </AppButton>
            <AppButton v-else variant="primary" block @click="openTopup('player')">
              Top Up လုပ်မည်
            </AppButton>
            <AppButton variant="ghost" block @click="sheetOpen = false">နောက်မှ ကြည့်မည်</AppButton>
          </div>
        </template>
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

  <!-- top up -->
  <div v-else-if="screen === 'topup'" class="screen">
    <button type="button" class="surface player-back overlay-back" @click="exitTopup">
      <Icon name="back" :size="20" />
      <span>နောက်သို့</span>
    </button>
    <h2 class="screen-title">Top Up</h2>
    <p class="sheet-balance topup-balance">လက်ကျန် · {{ fmtMmk(balanceMmk) }}</p>

    <div class="payment-info-box">
      <span class="field-label">{{ paymentInfo.kbzLabel || "KBZPay" }}</span>
      <p v-if="paymentInfo.kbzNumber" class="payment-info-text">{{ paymentInfo.kbzNumber }}</p>
      <p v-else class="payment-info-text">အချက်အလက် မရှိသေးဘူး</p>
    </div>

    <div class="payment-info-box">
      <span class="field-label">{{ paymentInfo.waveLabel || "WavePay" }}</span>
      <p v-if="paymentInfo.waveNumber" class="payment-info-text">{{ paymentInfo.waveNumber }}</p>
      <p v-else class="payment-info-text">အချက်အလက် မရှိသေးဘူး</p>
    </div>

    <p v-if="paymentInfo.instructions" class="payment-info-text topup-instructions">
      {{ paymentInfo.instructions }}
    </p>

    <form class="stack payment-form" @submit.prevent="onSubmitTopup">
      <div>
        <label class="field-label" for="topup-amount">ပမာဏ (MMK)</label>
        <input
          id="topup-amount"
          v-model="topupAmount"
          class="text-input"
          type="text"
          inputmode="numeric"
          autocomplete="off"
          spellcheck="false"
          placeholder="5000"
        />
      </div>
      <div>
        <label class="field-label" for="topup-txn">ငွေလွှဲ txn id</label>
        <input
          id="topup-txn"
          v-model="topupTxn"
          class="text-input"
          type="text"
          inputmode="text"
          autocomplete="off"
          autocapitalize="characters"
          spellcheck="false"
          placeholder="Txn id ထည့်ပါ"
        />
      </div>
      <p v-if="topupError" class="error-text">{{ topupError }}</p>
      <AppButton variant="primary" type="submit" block :loading="topupLoading">
        Top Up လုပ်မည်
      </AppButton>
    </form>
  </div>

  <!-- top-up waiting for admin -->
  <div v-else-if="screen === 'topup-waiting'" class="screen">
    <div class="center-col">
      <div class="state-icon-pill"><Icon name="clock" :size="40" /></div>
      <h2 class="state-title">လက်ခံရရှိပြီ။ စစ်ဆေးနေသည်</h2>
      <p class="state-text">admin အတည်ပြုပြီးရင် လက်ကျန်ထဲ ထည့်ပေးမည်</p>
      <div class="progress-pill waiting-pill">
        <div class="progress-pill-fill" />
        <div class="progress-pill-label">စစ်ဆေးနေသည်</div>
      </div>
      <AppButton variant="ghost" @click="exitTopup">နောက်သို့</AppButton>
    </div>
  </div>

  <!-- top-up rejected -->
  <div v-else-if="screen === 'topup-rejected'" class="screen">
    <div class="center-col">
      <div class="state-icon-pill"><Icon name="alert" :size="40" /></div>
      <h2 class="state-title">Top Up ငြင်းပယ်ခံရသည်</h2>
      <p class="state-text">txn id ကို စစ်ဆေးပြီး
ထပ်ကြိုးစားနိုင်သည်</p>
      <div class="stack">
        <AppButton variant="primary" block @click="screen = 'topup'">ထပ်ကြိုးစားပါ</AppButton>
        <AppButton variant="ghost" block @click="backToCatalog">နောက်သို့</AppButton>
      </div>
    </div>
  </div>

  <!-- rejected -->
  <div v-else-if="screen === 'rejected' && selected" class="screen">
    <div class="center-col">
      <div class="state-icon-pill"><Icon name="alert" :size="40" /></div>
      <h2 class="state-title">ငွေပေးချေမှု ငြင်းပယ်ခံရသည်</h2>
      <p class="state-text">txn id ကို စစ်ဆေးပြီး
ထပ်ကြိုးစားနိုင်သည်</p>
      <div class="stack">
        <AppButton variant="primary" block @click="openBuySheet">ထပ်ကြိုးစားပါ · {{ fmtPrice(selected) }}</AppButton>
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
        <AppButton variant="primary" block @click="openBuySheet">ထပ်ဝယ်ရန် · {{ fmtPrice(selected) }}</AppButton>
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

.sheet-balance {
  text-align: center;
  font-size: 16px;
  font-weight: 700;
  margin: 0 0 18px;
}

.topup-balance {
  text-align: left;
  margin: 0 0 18px;
}

.topup-instructions {
  margin: 0 0 22px;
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
