<script setup lang="ts">
import TicketRoom from "./components/TicketRoom.vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import OffShowProfile from "./components/OffShowProfile.vue";
import type { PendingExtra } from "./components/OffShowExtras.vue";
import { setContentGuardEnabled } from "./lib/contentGuard";
import PlayerView from "./components/PlayerView.vue";
import TipSheet from "./components/TipSheet.vue";
import TopupSheet from "./components/TopupSheet.vue";
import ProfilesHome from "./components/ProfilesHome.vue";
import AssignedRoom from "./components/AssignedRoom.vue";
import BottomNav, { type NavTab } from "./components/BottomNav.vue";
import LoungeView from "./components/LoungeView.vue";
import MyShowsView from "./components/MyShowsView.vue";
import MoreView from "./components/MoreView.vue";
import { SOCIAL_PROOF_CONFIG, resolveOnShowIds, setServerOnShowEnabled } from "./socialSeed";
import AgeGate from "./components/AgeGate.vue";
import AppButton from "./components/AppButton.vue";
import TopupView from "./components/TopupView.vue";
import { balanceTokens, priceTokens } from "./lib/tokens";
import AlertToast from "./components/AlertToast.vue";
import Icon from "./components/Icon.vue";
import {
  authenticate,
  confirmAge,
  createTopup,
  fetchCatalog,
  fetchMe,
  fetchState,
  fetchTopupState,
  fetchWallet,
  setCredentials,
  submitBuy,
  buyPass,
  sendRoomStat,
  skipAssignedRoom,
  type AssignedRoom as AssignedRoomInfo,
  ApiError,
  type CatalogVideo,
  type ProfileGroup,
  type PaymentInfo,
  type PublicUser,
  type TopupProvider,
  type PaidState,
  type PassInfo,
  type FirstBonusInfo,
} from "./api";
import {
  botIdFromUrl,
  closeApp,
  hapticError,
  hapticSuccess,
  initDataString,
  setupTelegram,
  showAlert,
} from "./telegram";
import { track } from "./lib/track";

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
  | "lounge"
  | "myshows"
  | "more"
  | "room-closed"
  | "player"
  | "topup"
  | "topup-waiting"
  | "waiting"
  | "rejected"
  | "expired";

const screen = ref<Screen>("boot");
const user = ref<PublicUser | null>(null);
/** Tester-only seek (D19): server-verified via /api/me, never initDataUnsafe. */
const canSeek = ref(false);
/** Server-verified admin: opens every room (server agrees) and skips the content guard. */
const isAdminUser = ref(false);
function setAdminUser(admin: boolean): void {
  isAdminUser.value = admin;
  setContentGuardEnabled(!admin);
}
const videos = ref<CatalogVideo[]>([]);
const profiles = ref<ProfileGroup[]>([]);
/** D158 1-user-1-room assignment from the catalog; null = rooms-list fallback. */
const assignedRoom = ref<AssignedRoomInfo | null>(null);
const assignedProfile = computed(
  () => profiles.value.find((p) => p.id === assignedRoom.value?.profileId) ?? null,
);
const tomorrowProfiles = computed(() =>
  (assignedRoom.value?.lineupIds ?? [])
    .filter((id) => id !== assignedRoom.value?.profileId)
    .map((id) => profiles.value.find((p) => p.id === id))
    .filter((p): p is ProfileGroup => !!p),
);
async function onSkipAssigned(): Promise<void> {
  try {
    const next = await skipAssignedRoom();
    if (next) assignedRoom.value = next;
  } catch {
    // keep tonight's room; a failed skip must not strand the user
  }
}
const selectedProfile = ref<ProfileGroup | null>(null);
/** What the server said in the last catalog (D62): true = decided by the server, false = switched off. */
const serverOnShow = ref<boolean | undefined>(undefined);

/**
 * A room is closed only while On Show is actually decided: by the server, or (older server only)
 * by the seeded rotation. The "All Videos" group is not a room. Off on the server = nothing closes.
 */
const selectedOffShow = computed(
  () =>
    SOCIAL_PROOF_CONFIG.enabled &&
    SOCIAL_PROOF_CONFIG.showProfileRatings &&
    SOCIAL_PROOF_CONFIG.lockOffShowRooms &&
    serverOnShow.value !== false &&
    !!selectedProfile.value &&
    selectedProfile.value.id !== "__all__" &&
    (serverOnShow.value === true ||
      SOCIAL_PROOF_CONFIG.seedOnShow ||
      profiles.value.some((p) => p.onShow !== undefined)) &&
    !selectedOnShow.value,
);
/** Same rule as the On Show pill on the profile grid (socialSeed rotation or server onShow). */
const selectedOnShow = computed(
  () =>
    SOCIAL_PROOF_CONFIG.enabled &&
    SOCIAL_PROOF_CONFIG.showProfileRatings &&
    !!selectedProfile.value &&
    resolveOnShowIds(profiles.value).has(selectedProfile.value.id),
);
const paymentInfo = ref<PaymentInfo>({
  btcAddress: "",
  usdtAddress: "",
  usdtRateMmk: 4500,
  waveLabel: "",
  waveNumber: "",
  instructions: "",
});
const balanceMmk = ref(0);
const tipOpen = ref(false);
/** D105: extras tab + pending unlock carried across a Top Up trip. */
const extrasTab = ref<"videos" | "photos">("videos");
const pendingExtra = ref<PendingExtra | null>(null);
const extrasResume = ref(false);
const topupSheetOpen = ref(false);
const catalogError = ref<string | null>(null);
const selected = ref<CatalogVideo | null>(null);
const sheetOpen = ref(false);
/** D136: More in-app room open — bottom nav hides like inside other rooms. */
const moreRoomOpen = ref(false);

/* D99: where the top-up sheet was opened from. Closing it must return to
   exactly that state — the paywall only comes back if it was already up
   (D97), never summoned fresh over a video that has not played yet. */
let topupWallBefore = false;
let topupBuyIntent = false;

function openTopupSheet(buyIntent: boolean): void {
  topupWallBefore = sheetOpen.value;
  topupBuyIntent = buyIntent;
  topupSheetOpen.value = true;
}

const ageError = ref<string | null>(null);
// Shown on the boot-error screen so one screenshot tells us WHY a launch failed.
const bootDiag = ref("");
// The gate overlay outlives the 'age' screen so its reveal can play over
// the freshly mounted profiles home.
const gateOpen = ref(false);
const gateReady = ref(false);

const payLoading = ref(false);
const payError = ref<string | null>(null);

const TOPUP_MIN_MMK = 1000;
const TOPUP_MAX_MMK = 1_000_000;
const manualPay = ref(true);
/** D123 First Top-Up Bonus: server-decided eligibility + percent (wallet payload). */
const firstBonus = ref<FirstBonusInfo>({ eligible: false, percent: 0 });
const firstBonusPercent = computed(() =>
  firstBonus.value.eligible ? firstBonus.value.percent : 0,
);
const topupAmount = ref("");
const topupTxn = ref("");
const topupLoading = ref(false);
const topupError = ref<string | null>(null);
const pendingTopupId = ref<number | null>(null);
let topupReturn: "player" | "profiles" | "offshow" | "lounge" | "myshows" | "more" = "profiles";
/** D115: where Back from a room lands — Rooms home, or Lounge if entered from there. */
let roomReturn: "profiles" | "lounge" | "myshows" = "profiles";
/** D116: boost confirm to reopen after a paid Top Up return to Lounge. */
const loungeBoostResume = ref<string | null>(null);

/** D120 All-Access Pass: server price + active expiry, one confirm flow
 * shared by the Lounge gold card and the paywall upsell. */
const passInfo = ref<PassInfo>({ priceTokens: 99, activeUntil: null });
/** D124 membership expiry for the My Shows banner (catalog payload). */
const memberUntil = ref<number | null>(null);
const passConfirmOpen = ref(false);
const passBuying = ref(false);
const passError = ref<string | null>(null);
let passOrigin: "lounge" | "wall" = "lounge";
let passRequestId = "";
/** Pass confirm to reopen after a paid Top Up return (never auto-debit). */
let loungePassResume = false;
let wallPassResume = false;
const canAffordPass = computed(() => balanceMmk.value >= passInfo.value.priceTokens * 300);
const passActive = computed(
  () => passInfo.value.activeUntil !== null && passInfo.value.activeUntil > Date.now() / 1000,
);

function openPassConfirm(origin: "lounge" | "wall"): void {
  passOrigin = origin;
  passError.value = null;
  passRequestId = crypto.randomUUID();
  passConfirmOpen.value = true;
}

async function confirmPass(): Promise<void> {
  if (passBuying.value) return;
  passBuying.value = true;
  passError.value = null;
  try {
    const res = await buyPass(passRequestId);
    balanceMmk.value = res.balanceMmk;
    passInfo.value = { priceTokens: res.priceTokens, activeUntil: res.activeUntil };
    passConfirmOpen.value = false;
    hapticSuccess();
    await refreshCatalogQuiet();
    if (passOrigin === "wall" && selected.value) {
      selected.value = { ...selected.value, state: "active", expiresAt: res.activeUntil };
      sheetOpen.value = false;
      screen.value = "player";
      await nextTick();
      await playerRef.value?.unlock();
    }
  } catch (err) {
    if (err instanceof ApiError && err.code === "auth_expired") {
      passConfirmOpen.value = false;
      goReopen();
      return;
    }
    if (err instanceof ApiError && err.code === "insufficient_balance") {
      if (typeof err.balanceMmk === "number") balanceMmk.value = err.balanceMmk;
      passError.value = "Not enough tokens.";
    } else {
      passError.value = "Pass did not go through. Try again.";
    }
    hapticError();
  } finally {
    passBuying.value = false;
  }
}

/** Confirm sheet's insufficient path: Top Up, then reopen the confirm. */
function passGoTopup(): void {
  passConfirmOpen.value = false;
  if (passOrigin === "lounge") {
    loungePassResume = true;
    void openTopup("lounge");
  } else {
    wallPassResume = true;
    void openTokenTopup(true);
  }
}

/** Transient "declined" alert: auto-hides after 5 s (admin reject or 10-minute auto-cancel). */
const TOAST_MS = 5000;
const toast = ref<{ title: string; body: string; seq: number } | null>(null);
let toastTimer: number | null = null;
let toastSeq = 0;

function hideToast(): void {
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  toast.value = null;
}

function showDeclinedToast(): void {
  hapticError();
  hideToast();
  toastSeq += 1;
  toast.value = {
    title: "Declined Your Request",
    body: "Admin မှ တောင်းဆိုမှုကို ပယ်ဖျက်ထားပါသည်။ ငွေလွှဲပြီးပါက ထပ်မံတောင်းဆိုနိုင်ပါသည်။",
    seq: toastSeq,
  };
  toastTimer = window.setTimeout(hideToast, TOAST_MS);
}
/** D123: bonus landed with a confirmed top-up — celebrate it once. */
function showFirstBonusToast(firstBonusMmk: number): void {
  if (firstBonusMmk <= 0) return;
  firstBonus.value = { eligible: false, percent: firstBonus.value.percent };
  hideToast();
  toastSeq += 1;
  toast.value = {
    title: "🎁 First Top-Up Bonus",
    body: `+${Math.floor(firstBonusMmk / 300).toLocaleString("en-US")} Token FREE added to your balance.`,
    seq: toastSeq,
  };
  toastTimer = window.setTimeout(hideToast, TOAST_MS);
}
let topupTimer: number | null = null;

const playerRef = ref<{
  unlock: () => Promise<void>;
  refreshTopFans: () => Promise<void>;
} | null>(null);

let pollTimer: number | null = null;

const inPlayerScreens = computed(
  () => screen.value === "player" || screen.value === "waiting",
);

/** Ticket Show without a ticket: its own blurred room instead of the player. */
const ticketLocked = computed(
  () => !!selected.value?.ticketTokens && selected.value.state !== "active",
);

/** Token button of a Ticket Show: buy from balance, else open the token packs. */
async function onTicketBuy(): Promise<void> {
  if (canAffordSelected.value) {
    await onSubmitBuy();
    return;
  }
  hideToast();
  openTopupSheet(true);
  await refreshWalletQuiet();
}

const canAffordSelected = computed(
  () => selected.value !== null && balanceMmk.value >= selected.value.price,
);

/** Gold blur wall (B1) identity: the profile the user came from. The
 * synthetic "__all__" group carries its own fallback name and a null pic,
 * so unassigned videos render the group name + letter avatar. */
const wallProfileName = computed(
  () =>
    selectedProfile.value?.name ??
    profiles.value.find((p) => p.id === selected.value?.profileId)?.name ??
    "ဗီဒီယိုအားလုံး",
);
const wallProfilePicUrl = computed(
  () =>
    selectedProfile.value?.picUrl ??
    profiles.value.find((p) => p.id === selected.value?.profileId)?.picUrl ??
    null,
);

function fmtPrice(v: CatalogVideo): string {
  if (v.ticketTokens) return `${v.ticketTokens} tk`;
  return `${priceTokens(v.price)}/tk`;
}

async function loadCatalog(): Promise<void> {
  const res = await fetchCatalog();
  videos.value = res.videos;
  setServerOnShowEnabled(res.onShowEnabled);
  serverOnShow.value = res.onShowEnabled;
  profiles.value = res.profiles ?? [];
  assignedRoom.value = res.assignedRoom ?? null;
  if (res.pass) passInfo.value = res.pass;
  memberUntil.value = res.memberUntil ?? null;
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

/** D87: no catalog page. Back lands on Rooms home (or Lounge, D115, if the
 * room was entered from the Tonight board). */
function videosScreen(): Screen {
  return roomReturn;
}

async function refreshCatalogQuiet(): Promise<void> {
  try {
    await loadCatalog();
    if (selected.value) {
      const fresh = videos.value.find((v) => v.id === selected.value?.id);
      if (fresh) selected.value = fresh;
    }
    if (selectedProfile.value) {
      const freshProfile = profiles.value.find((p) => p.id === selectedProfile.value?.id);
      if (freshProfile) selectedProfile.value = freshProfile;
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

async function boot(auto = 0): Promise<void> {
  screen.value = "boot";
  setupTelegram();
  const data = initDataString();
  setCredentials(data, botIdFromUrl());
  if (!data) {
    track("boot_error", "no_initdata");
    screen.value = "auth-error";
    return;
  }
  try {
    const auth = await authenticate();
    user.value = auth.user;
    canSeek.value = auth.canSeek ?? false;
    setAdminUser(auth.isAdmin ?? false);
    balanceMmk.value = auth.user.balanceMmk;
    try {
      // /api/me is the authoritative tester-seek flag (D19); the auth value
      // above is only the fallback if this refresh fails transiently.
      const me = await fetchMe();
      canSeek.value = me.canSeek ?? canSeek.value;
      setAdminUser(me.isAdmin ?? isAdminUser.value);
    } catch (err) {
      if (err instanceof ApiError && err.code === "auth_expired") throw err;
    }
    // The age gate shows on every load (owner decision, D30). The server
    // flag only decides whether onAgeConfirm still has to write it.
    gateReady.value = false;
    gateOpen.value = true;
    screen.value = "age";
    track("ready");
  } catch (err) {
    if (err instanceof ApiError && err.code === "banned") {
      screen.value = "banned";
    } else if (err instanceof ApiError && err.code === "auth_expired") {
      screen.value = "reopen";
    } else if (auto < 2) {
      // Network blip or a server hiccup: retry quietly behind the loading screen.
      await new Promise<void>((resolve) => window.setTimeout(resolve, 1500));
      return boot(auto + 1);
    } else {
      const kind = err instanceof ApiError ? `${err.status} ${err.code}` : err instanceof Error ? err.name : "unknown";
      bootDiag.value = `${window.location.origin} · bot ${botIdFromUrl() ?? "main"} · ${kind}`;
      track("boot_error", kind);
      screen.value = "boot-error";
    }
  }
}

async function onAgeConfirm(): Promise<void> {
  ageError.value = null;
  try {
    // age_confirmed_at is written once per account (COALESCE server-side), so
    // a returning person's repeat confirmation is UI-only and skips the write.
    if (!user.value?.ageConfirmed) {
      await confirmAge();
      if (user.value) user.value = { ...user.value, ageConfirmed: true };
    }
    await loadCatalog();
    screen.value = "profiles";
    gateReady.value = true; // AgeGate plays its reveal over the mounted catalog
  } catch (err) {
    if (err instanceof ApiError && err.code === "auth_expired") {
      gateOpen.value = false;
      goReopen();
    } else if (err instanceof ApiError && err.code === "banned") {
      gateOpen.value = false;
      screen.value = "banned";
    } else {
      ageError.value = "Something went wrong. Try again";
    }
  }
}

function onGateDone(): void {
  gateOpen.value = false;
  gateReady.value = false;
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
  // D72: one guard for every entry point (cards, spotlight, "more like this").
  if ((video.freeLockedUntil ?? 0) > Date.now() / 1000) return;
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

/** D72: show the lock at once; the next catalog refresh confirms it from the server. */
function onFreeDone(videoId: string): void {
  if (isAdminUser.value) return;
  const until = Math.floor(Date.now() / 1000) + 24 * 60 * 60;
  for (const v of [...videos.value, ...profiles.value.flatMap((p) => p.videos)]) {
    if (v.id === videoId) v.freeLockedUntil = until;
  }
}

function onFreeEnded(): void {
  if (!isAdminUser.value) onPlayerBack();
}

/** D87: profile click goes straight into the room (player). The room video is
 * the first openable one; a room with nothing openable shows the Last Show card. */
function openProfile(profile: ProfileGroup): void {
  // D126: card tap + room view stats (deduped server-side per day).
  sendRoomStat(profile.id, "tap");
  sendRoomStat(profile.id, "view");
  roomReturn =
    screen.value === "lounge" ? "lounge" : screen.value === "myshows" ? "myshows" : "profiles";
  selectedProfile.value = profile;
  extrasTab.value = "videos";
  pendingExtra.value = null;
  extrasResume.value = false;
  const list = profileVideos.value;
  const nowSec = Date.now() / 1000;
  const openable = list.find((v) => !isRoomClosed(v) && (v.freeLockedUntil ?? 0) <= nowSec);
  if (openable) {
    openVideo(openable);
  } else {
    selected.value = null;
    sheetOpen.value = false;
    screen.value = "room-closed";
  }
}

/** Closed-room rule (was CatalogView isClosed): Off Show unbought videos are closed. */
function isRoomClosed(v: CatalogVideo): boolean {
  if (v.ticketTokens) return false;
  if (v.access === "free" && v.state !== "active" && v.state !== "pending") {
    return (v.freeLockedUntil ?? 0) > Date.now() / 1000;
  }
  return selectedOffShow.value && !isAdminUser.value && v.state !== "active" && v.state !== "pending";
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

function openBuySheet(): void {
  payError.value = null;
  sheetOpen.value = true;
  screen.value = "player";
}

/** D86: Watch For {x}/tk. Balance covers it -> buy now; else token packs (MMK buys tokens only). */
function onWallBuy(): void {
  track("watch_for_click", selected.value?.profileId ?? selected.value?.id);
  if (canAffordSelected.value) void onSubmitBuy();
  else void openTokenTopup(true);
}

/** D67: price chip -> pay page. Never ask for a second transfer: a pending
 * payment goes to waiting, and a wallet that already covers the price gets
 * the wall (one confirm tap) instead of the deposit form. */
function onPriceChip(): void {
  const video = selected.value;
  if (!video) return;
  if (video.state === "pending") goWaiting();
  else if (canAffordSelected.value) {
    payError.value = null;
    sheetOpen.value = true;
  } else void openTokenTopup(true);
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
    // A ticket buy mounts a fresh, already entitled player: a second unlock() would race its own load.
    if (!video.ticketTokens) await playerRef.value?.unlock();
  } catch (err) {
    if (!(err instanceof ApiError)) {
      payError.value = "Something went wrong. Try again";
      hapticError();
      return;
    }
    switch (err.code) {
      case "insufficient_balance":
        if (typeof err.balanceMmk === "number") balanceMmk.value = err.balanceMmk;
        payError.value = "Not enough tokens";
        break;
      case "show_over":
        payError.value = "The show is over now, but maybe you'll catch it next time.";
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
        payError.value = "A payment is still open";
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
        payError.value = "Something went wrong. Try again";
    }
    hapticError();
  } finally {
    payLoading.value = false;
  }
}

function stopTopupPolling(): void {
  if (topupTimer !== null) {
    window.clearInterval(topupTimer);
    topupTimer = null;
  }
}

function exitTopup(): void {
  stopTopupPolling();
  if (topupReturn === "offshow" && selectedProfile.value) {
    // Unpaid return: do not reopen the unlock confirm (D105).
    pendingExtra.value = null;
    extrasResume.value = false;
    screen.value = "room-closed";
  } else if (topupReturn === "player" && selected.value) {
    screen.value = "player";
  } else if (topupReturn === "lounge") {
    loungeBoostResume.value = null;
    loungePassResume = false;
    screen.value = "lounge";
    void refreshCatalogQuiet();
  } else if (topupReturn === "myshows") {
    screen.value = "myshows";
    void refreshCatalogQuiet();
  } else if (topupReturn === "more") {
    screen.value = "more";
  } else {
    screen.value = "profiles";
    void refreshCatalogQuiet();
  }
}

/** D86: not enough tokens -> token packs. `buyIntent` = opened from Watch
 * For / price chip / ticket (the user is mid-unlock), as opposed to the
 * rail's plain top-up. The rail emit passes no argument. */
async function openTokenTopup(buyIntent = false): Promise<void> {
  if (!selected.value) return;
  hideToast();
  openTopupSheet(buyIntent);
  await refreshWalletQuiet();
}

/** D101: the top-up popup/sheet is live-room only (it protects the show's
 * movement). Off Show actions with insufficient tokens pull the user to
 * the Top Up page instead, and return to the profile afterwards. */
async function openOffshowTopup(pending: PendingExtra | null = null): Promise<void> {
  pendingExtra.value = pending;
  extrasResume.value = false;
  if (pending) extrasTab.value = pending.tab;
  await openTopup("offshow");
}

/** D99: closing unpaid returns to exactly where the sheet was opened from.
 * Wall was up -> wall stays (D97, never bare blur). Thumbnail page or
 * playing preview -> back there; the paywall is never summoned over a
 * video that has not reached it yet. */
function onTopupSheetClose(): void {
  topupSheetOpen.value = false;
  wallPassResume = false;
  sheetOpen.value =
    topupWallBefore && selected.value?.state !== "active";
}

/** D96: tokens landed mid-unlock — back to the wall for the one-tap unlock.
 * A plain rail top-up (no buy intent, no wall before) returns quietly. */
function onTopupSheetPaid(balance: number, firstBonusMmk = 0): void {
  balanceMmk.value = balance;
  showFirstBonusToast(firstBonusMmk);
  topupSheetOpen.value = false;
  // D120: paid return reopens the pass confirm over the wall, never auto-debits.
  if (wallPassResume) {
    wallPassResume = false;
    sheetOpen.value = !!selected.value && selected.value.state !== "active";
    openPassConfirm("wall");
    return;
  }
  sheetOpen.value =
    !!selected.value &&
    selected.value.state !== "active" &&
    !ticketLocked.value &&
    (topupWallBefore || topupBuyIntent);
}

/** Top Up layer (balance button): editable amount, credits the wallet when confirmed. */
async function openTopup(from: "profiles" | "offshow" | "lounge" | "myshows" | "more"): Promise<void> {
  topupReturn = from;
  topupError.value = null;
  hideToast();
  sheetOpen.value = false;
  screen.value = "topup";
  await refreshWalletQuiet();
}

async function refreshWalletQuiet(): Promise<void> {
  try {
    const wallet = await fetchWallet();
    balanceMmk.value = wallet.balanceMmk;
    paymentInfo.value = wallet.paymentInfo;
    manualPay.value = wallet.manualPay !== false;
    if (wallet.firstBonus) firstBonus.value = wallet.firstBonus;
  } catch {
    // catalog already gave payment info + balance; keep last good values
  }
}

async function onSubmitTopup(provider: TopupProvider, meta?: { tokens?: number; quoteId?: string }): Promise<void> {
  if (topupLoading.value) return;
  topupError.value = null;
  const txnId = topupTxn.value.trim();
  if (!txnId) {
    hapticError();
    showAlert("Enter the receipt ID");
    return;
  }
  // Wave receipts are numbers only; crypto TxIDs are hex (Worker checks again).
  if (provider === "wave" && !/^\d+$/.test(txnId)) {
    hapticError();
    showAlert("Numbers only");
    return;
  }
  if (provider === "usdt" && !/^0x[0-9a-fA-F]{64}$/.test(txnId)) {
    hapticError();
    showAlert("Enter the full BEP20 TxID (0x…)");
    return;
  }
  if (provider === "btc" && !/^[0-9a-fA-F]{64}$/.test(txnId)) {
    hapticError();
    showAlert("Enter the full BTC TxID");
    return;
  }
  const amount = Number(topupAmount.value.replace(/[,\s]/g, ""));
  if (!Number.isInteger(amount) || amount < TOPUP_MIN_MMK || amount > TOPUP_MAX_MMK) {
    topupError.value = `Choose a token pack`;
    hapticError();
    return;
  }

  topupLoading.value = true;
  hideToast();
  try {
    const res = await createTopup({ provider, txnId, amountMmk: amount, tokens: meta?.tokens, quoteId: meta?.quoteId });
    pendingTopupId.value = res.topupId;
    screen.value = "topup-waiting";
    startTopupPolling();
  } catch (err) {
    if (!(err instanceof ApiError)) {
      topupError.value = "Something went wrong. Try again";
      hapticError();
      return;
    }
    switch (err.code) {
      case "duplicate_txn":
        topupError.value = "This Txn ID was already used";
        break;
      case "bad_amount":
        topupError.value = "Invalid amount";
        break;
      case "bad_txn_id":
        topupError.value = "Invalid Txn ID";
        break;
      case "txn_digits_only":
        topupError.value = "Numbers only";
        break;
      case "quote_expired":
        topupError.value = "BTC quote expired — get a new quote";
        break;
      case "method_unavailable":
        topupError.value = "This method is unavailable right now";
        break;
      case "rate_limited":
        topupError.value = "Please wait and try again";
        break;
      case "already_pending":
        topupError.value = "Your request is still being checked";
        break;
      case "already_open":
        topupError.value = "A payment is still open";
        break;
      case "banned":
        screen.value = "banned";
        return;
      case "auth_expired":
        goReopen();
        return;
      default:
        topupError.value = "Something went wrong. Try again";
    }
    hapticError();
  } finally {
    topupLoading.value = false;
  }
}

/** Shared by admin-confirmed payments and Telegram Stars. */
async function onPaid(st: PaidState): Promise<void> {
  topupTxn.value = "";
  balanceMmk.value = st.balanceMmk;
  showFirstBonusToast(st.firstBonusMmk ?? 0);
  await refreshCatalogQuiet();
  // D86: tokens landed. Back to the video wall for the one-tap unlock, else the list.
  if (topupReturn === "offshow" && selectedProfile.value) {
    // Paid return: reopen the pending extra confirm, never auto-debit (D105).
    extrasResume.value = pendingExtra.value !== null;
    screen.value = "room-closed";
  } else if (topupReturn === "player" && selected.value) {
    screen.value = "player";
    sheetOpen.value = selected.value.state !== "active";
  } else if (topupReturn === "lounge") {
    screen.value = "lounge";
    // D120: paid return reopens the pass confirm, never auto-debits.
    if (loungePassResume) {
      loungePassResume = false;
      openPassConfirm("lounge");
    }
  } else if (topupReturn === "myshows") {
    screen.value = "myshows";
  } else if (topupReturn === "more") {
    screen.value = "more";
  } else {
    screen.value = "profiles";
  }
}

async function pollTopupOnce(): Promise<void> {
  const id = pendingTopupId.value;
  if (id === null) return;
  try {
    const st = await fetchTopupState(id);
    if (st.status === "confirmed") {
      stopTopupPolling();
      await onPaid(st);
    } else if (st.status === "rejected" || st.status === "cancelled") {
      // Admin declined OR 10 minutes passed with no decision: same alert, back to the form.
      stopTopupPolling();
      pendingTopupId.value = null;
      screen.value = "topup";
      showDeclinedToast();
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

/** D115 bottom nav: top-level destinations only. Hidden inside rooms and
 * payment flows (offshow/player top-up returns) so nothing covers the stage. */
const showBottomNav = computed(
  () =>
    !moreRoomOpen.value &&
    (screen.value === "profiles" ||
    screen.value === "lounge" ||
    screen.value === "myshows" ||
    screen.value === "more" ||
    (screen.value === "topup" &&
      (topupReturn === "profiles" ||
        topupReturn === "lounge" ||
        topupReturn === "myshows" ||
        topupReturn === "more"))),
);
const navActive = computed<NavTab>(() =>
  screen.value === "lounge"
    ? "lounge"
    : screen.value === "myshows"
      ? "myshows"
      : screen.value === "more"
        ? "more"
        : screen.value === "topup"
          ? "tokens"
          : "rooms",
);

function onNavSelect(tab: NavTab): void {
  if (screen.value === "topup") { loungeBoostResume.value = null; loungePassResume = false; }
  if (tab === "rooms") {
    if (screen.value !== "profiles") {
      stopTopupPolling();
      sheetOpen.value = false;
      selectedProfile.value = null;
      screen.value = "profiles";
      void refreshCatalogQuiet();
    }
  } else if (tab === "lounge") {
    stopTopupPolling();
    sheetOpen.value = false;
    screen.value = "lounge";
    void refreshCatalogQuiet();
  } else if (tab === "myshows") {
    stopTopupPolling();
    sheetOpen.value = false;
    screen.value = "myshows";
    void refreshCatalogQuiet();
  } else if (tab === "more") {
    stopTopupPolling();
    sheetOpen.value = false;
    screen.value = "more";
  } else if (screen.value !== "topup") {
    void openTopup(
      screen.value === "lounge"
        ? "lounge"
        : screen.value === "myshows"
          ? "myshows"
          : screen.value === "more"
            ? "more"
            : "profiles",
    );
  }
}

/** Lounge Tonight row: enter that profile's room through the normal path. */
async function openLoungeProfile(profileId: string): Promise<void> {
  let profile = profiles.value.find((p) => p.id === profileId);
  if (!profile) {
    await refreshCatalogQuiet();
    profile = profiles.value.find((p) => p.id === profileId);
  }
  if (profile) openProfile(profile);
}

/** D124 My Shows row: open that exact bought video; Back returns to My Shows. */
function openMyShow(video: CatalogVideo): void {
  roomReturn = "myshows";
  selectedProfile.value =
    profiles.value.find((p) => p.id === video.profileId) ?? selectedProfile.value;
  openVideo(video);
}

function backToProfiles(): void {
  stopPolling();
  stopTopupPolling();
  sheetOpen.value = false;
  selectedProfile.value = null;
  screen.value = roomReturn;
  void refreshCatalogQuiet();
}

onMounted(() => {
  void boot();
});

onBeforeUnmount(() => {
  stopPolling();
  stopTopupPolling();
  hideToast();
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
      <p v-if="bootDiag" class="diag">{{ bootDiag }}</p>
      <AppButton variant="primary" @click="boot()">ပြန်ကြိုးစားပါ</AppButton>
    </div>
  </div>

  <!-- session/initData expired -->
  <div v-else-if="screen === 'reopen'" class="screen">
    <div class="center-col">
      <div class="state-icon-pill"><Icon name="refresh" :size="40" /></div>
      <h2 class="state-title">ပြန်ဖွင့်ပါ</h2>
      <p class="state-text">Session ကုန်သွားပြီ။
bot ကနေပြန်ဖွင့်ပါ</p>
      <AppButton variant="primary" @click="boot()">ပြန်ကြိုးစားပါ</AppButton>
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

  <!-- age gate: the AgeGate overlay (end of template) carries the UI -->
  <div v-else-if="screen === 'age'" class="screen" />

  <!-- D158: one assigned room fills the Rooms tab; list is the fallback. -->
  <AssignedRoom
    v-else-if="screen === 'profiles' && assignedProfile"
    :profile="assignedProfile"
    :tomorrow="tomorrowProfiles"
    :skips-left="assignedRoom?.skipsLeft ?? 0"
    :balance-mmk="balanceMmk"
    @open="openProfile"
    @skip="onSkipAssigned"
    @topup="openTopup('profiles')"
  />
  <ProfilesHome
    v-else-if="screen === 'profiles'"
    :profiles="profiles"
    :balance-mmk="balanceMmk"
    @open="openProfile"
    @topup="openTopup('profiles')"
  />

  <!-- D115 Lounge: Tonight board, Activity, Daily Poll -->
  <LoungeView
    v-else-if="screen === 'lounge'"
    :balance-mmk="balanceMmk"
    :pass="passInfo"
    :resume-boost="loungeBoostResume"
    :assigned-profile-id="assignedRoom?.profileId ?? null"
    :assigned-profile="assignedProfile"
    @open-profile="openLoungeProfile"
    @topup="openTopup('lounge')"
    @topup-boost="loungeBoostResume = $event; openTopup('lounge')"
    @balance="balanceMmk = $event"
    @boost-resumed="loungeBoostResume = null"
    @buy-pass="openPassConfirm('lounge')"
    @auth-expired="goReopen"
  />

  <!-- D124 My Shows: bought shows + time left (catalog-derived) -->
  <MyShowsView
    v-else-if="screen === 'myshows'"
    :videos="videos"
    :profiles="profiles"
    :pass="passInfo"
    :member-until="memberUntil"
    :error="catalogError"
    @open="openMyShow"
    @browse="onNavSelect('rooms')"
    @retry="onCatalogRetry"
  />

  <!-- D135 More: third-party live grid, preview + external link only -->
  <MoreView
    v-else-if="screen === 'more'"
    :balance-mmk="balanceMmk"
    @topup="openTopup('more')"
    @auth-expired="goReopen"
    @room="moreRoomOpen = $event"
    @balance="balanceMmk = $event"
  />

  <!-- D100/D105: closed room (Off Show, nothing openable): full profile with
       Offline Tip / First Access / Love Note, then Extra Videos/Photos tabs. -->
  <div v-else-if="screen === 'room-closed' && selectedProfile" class="screen">
    <OffShowProfile
      :profile="selectedProfile"
      :all-profile-ids="profiles.map((p) => p.id)"
      :balance-mmk="balanceMmk"
      :extras-tab="extrasTab"
      :resume-pending="extrasResume ? pendingExtra : null"
      @back="backToProfiles"
      @tip="tipOpen = true"
      @topup="openOffshowTopup"
      @balance="balanceMmk = $event"
      @extras-tab="extrasTab = $event"
      @pending-consumed="pendingExtra = null; extrasResume = false"
    />
    <TipSheet
      v-if="tipOpen"
      :profile-name="selectedProfile.name"
      :profile-id="selectedProfile.id"
      :profile-pic-url="selectedProfile.picUrl"
      :balance-mmk="balanceMmk"
      :payment-info="paymentInfo"
      :manual-pay="manualPay"
      :allow-buy-step="false"
      @close="tipOpen = false"
      @balance="balanceMmk = $event"
      @topup="tipOpen = false; openOffshowTopup()"
    />
  </div>
  <div v-if="screen === 'profiles' && catalogError" class="catalog-error">
    <p class="error-text">{{ catalogError }}</p>
    <AppButton variant="secondary" @click="onCatalogRetry">
      <Icon name="refresh" :size="18" /> ပြန်ကြိုးစားပါ
    </AppButton>
  </div>

  <!-- player (+ waiting overlay above it; the gold blur wall now renders
       inside PlayerView, fed by these props, so payment state stays here) -->
  <template v-else-if="selected && inPlayerScreens">
    <TicketRoom
      v-if="ticketLocked"
      :key="`ticket-${selected.id}`"
      :video="selected"
      :name="wallProfileName"
      :pic-url="wallProfilePicUrl"
      :user-name="user?.username ?? null"
      :loading="payLoading"
      :error="payError"
      @back="onPlayerBack"
      @buy="onTicketBuy"
    />
    <PlayerView
      v-else
      ref="playerRef"
      :key="selected.id"
      :video="selected"
      :profile-name="wallProfileName"
      :profile-pic-url="wallProfilePicUrl"
      :profile-bg-url="selectedProfile?.bgUrl ?? profiles.find((p) => p.id === selected?.profileId)?.bgUrl ?? null"
      :balance-mmk="balanceMmk"
      :can-afford="canAffordSelected"
      :pass-price-tokens="passActive ? null : passInfo.priceTokens"
      :pay-loading="payLoading"
      :pay-error="payError"
      :is-pending="selected.state === 'pending'"
      :show-wall="sheetOpen && screen === 'player'"
      :can-seek="canSeek"
      :user-name="user?.username ?? null"
      :more-videos="profileVideos.filter((v) => v.id !== selected?.id)"
      @back="onPlayerBack"
      @free-done="onFreeDone"
      @free-ended="onFreeEnded"
      @need-payment="onNeedPayment"
      @expired="onPlayerExpired"
      @unlocked="onPlayerUnlocked"
      @buy="onWallBuy"
      @buy-pass="openPassConfirm('wall')"
      @price-chip="onPriceChip"
      @check-status="goWaiting"
      @later="onPlayerBack"
      @dismiss="sheetOpen = false"
      @topup="openTokenTopup"
      @tip="tipOpen = true"
      @open-video="openVideo"
    />

    <TopupSheet
      v-if="topupSheetOpen && selected"
      :balance-mmk="balanceMmk"
      :payment-info="paymentInfo"
      :manual-pay="manualPay"
      :first-bonus-percent="firstBonusPercent"
      @close="onTopupSheetClose"
      @balance="balanceMmk = $event"
      @paid="onTopupSheetPaid"
    />
    <TipSheet
      v-if="tipOpen && selected"
      :profile-name="wallProfileName"
      :profile-pic-url="wallProfilePicUrl"
      :balance-mmk="balanceMmk"
      :payment-info="paymentInfo"
      :manual-pay="manualPay"
      @close="tipOpen = false"
      @balance="balanceMmk = $event"
      @tipped="playerRef?.refreshTopFans()"
    />

    <!-- waiting for admin -->
    <div v-if="screen === 'waiting'" class="overlay-page">
      <div class="screen">
        <div class="center-col">
          <div class="state-icon-pill"><Icon name="clock" :size="40" /></div>
          <h2 class="state-title">Payment received. Checking.</h2>
          <p class="state-text">Playback resumes after admin confirms</p>
          <div class="progress-pill waiting-pill">
            <div class="progress-pill-fill" />
            <div class="progress-pill-label">Checking</div>
          </div>
          <AppButton variant="ghost" @click="stopPolling(); screen = 'player'">Back</AppButton>
        </div>
      </div>
    </div>
  </template>

  <!-- top up -->
  <TopupView
    v-if="screen === 'topup'"
    v-model:amount="topupAmount"
    v-model:txn="topupTxn"
    :balance-text="`${balanceTokens(balanceMmk)} Token`"
    :payment-info="paymentInfo"
    :loading="topupLoading"
    :error="topupError"
    @back="exitTopup"
    @submit="onSubmitTopup"
    :manual-pay="manualPay"
    :first-bonus-percent="firstBonusPercent"
    @paid="onPaid"
  />

  <!-- top-up waiting for admin -->
  <div v-else-if="screen === 'topup-waiting'" class="screen">
    <div class="center-col">
      <div class="state-icon-pill"><Icon name="clock" :size="40" /></div>
      <h2 class="state-title">Payment received. Checking</h2>
      <p class="state-text">
        Tokens are added after admin confirms
      </p>
      <div class="progress-pill waiting-pill">
        <div class="progress-pill-fill" />
        <div class="progress-pill-label">Checking</div>
      </div>
      <AppButton variant="ghost" @click="exitTopup">Back</AppButton>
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
        <AppButton variant="ghost" block @click="backToProfiles">Back</AppButton>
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
        <AppButton variant="ghost" block @click="backToProfiles">Back</AppButton>
      </div>
    </div>
  </div>

  <!-- D120 All-Access Pass confirm (Lounge card + paywall upsell share it) -->
  <div v-if="passConfirmOpen" class="pass-backdrop" @click.self="passConfirmOpen = false">
    <div class="pass-sheet" role="dialog" aria-modal="true" aria-label="All-Access Pass">
      <div class="pass-grab" aria-hidden="true" />
      <h2 class="pass-title">👑 All-Access Pass</h2>
      <p class="pass-text">
        Every <b>paid show</b> unlocked for <b>24 hours</b>.
        <template v-if="passActive">Buying again adds 24 hours to your current pass.</template>
        Ticket Shows are not included.
      </p>
      <div class="pass-row"><span>Price</span><b>{{ passInfo.priceTokens }} tk</b></div>
      <div class="pass-row"><span>Your balance</span><b>{{ balanceTokens(balanceMmk) }} tk</b></div>
      <p v-if="passError" class="pass-error">{{ passError }}</p>
      <button
        v-if="canAffordPass"
        type="button"
        class="pass-cta"
        :disabled="passBuying"
        @click="confirmPass"
      >
        {{ passBuying ? "Getting your pass…" : `${passActive ? "Extend" : "Get"} Pass · ${passInfo.priceTokens} tk` }}
      </button>
      <button v-else type="button" class="pass-cta" @click="passGoTopup">
        Not enough tokens · Go to Top Up
      </button>
      <button type="button" class="pass-cancel" :disabled="passBuying" @click="passConfirmOpen = false">
        Cancel
      </button>
    </div>
  </div>

  <!-- D115 bottom nav (+D124 My Shows, +D135 More): Rooms / Lounge / My Shows / More / Tokens -->
  <BottomNav v-if="showBottomNav" :active="navActive" @select="onNavSelect" />

  <!-- age gate overlay (every load; stays mounted through its reveal) -->
  <AgeGate
    v-if="gateOpen"
    :error="ageError"
    :ready="gateReady"
    @confirm="onAgeConfirm"
    @decline="closeApp"
    @done="onGateDone"
  />

  <!-- declined alert: admin reject or 10-minute auto-cancel, auto-hides after 5 s -->
  <AlertToast v-if="toast" :key="toast.seq" :title="toast.title" :body="toast.body" @close="hideToast" />
</template>

<style scoped>
/* D120 pass confirm sheet (mirrors the Lounge boost sheet) */
.pass-backdrop {
  position: fixed;
  inset: 0;
  z-index: 45;
  background: rgba(0, 0, 0, 0.62);
  display: flex;
  align-items: flex-end;
}
.pass-sheet {
  width: 100%;
  padding: 12px 20px calc(20px + env(safe-area-inset-bottom, 0px));
  border-radius: 28px 28px 0 0;
  background: #17181f;
  border-top: 2px solid rgba(251, 191, 36, 0.65);
  animation: pass-sheet-up 220ms var(--ease-out);
}
.pass-grab {
  width: 44px;
  height: 5px;
  margin: 0 auto 16px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.28);
}
.pass-title { margin: 0 0 8px; font-size: 22px; font-weight: 900; }
.pass-text {
  margin: 0 0 16px;
  font-size: 15.5px;
  font-weight: 600;
  line-height: 1.65;
  color: rgba(255, 255, 255, 0.88);
}
.pass-row {
  display: flex;
  justify-content: space-between;
  padding: 10px 0;
  border-top: 2px solid rgba(255, 255, 255, 0.08);
  font-size: 15px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.78);
}
.pass-row b { color: #fff; }
.pass-error { margin: 10px 0 0; font-size: 14px; font-weight: 700; color: var(--danger); }
.pass-cta {
  width: 100%;
  min-height: 56px;
  margin-top: 16px;
  border: none;
  border-radius: 999px;
  background: linear-gradient(135deg, #fbbf24, #d97706);
  color: #201400;
  font-family: inherit;
  font-size: 16px;
  font-weight: 900;
  cursor: pointer;
  touch-action: manipulation;
}
.pass-cta:active { transform: scale(0.98); }
.pass-cta:disabled { opacity: 0.7; }
.pass-cancel {
  width: 100%;
  min-height: 50px;
  margin-top: 8px;
  border: none;
  background: none;
  color: rgba(255, 255, 255, 0.72);
  font-family: inherit;
  font-size: 15px;
  font-weight: 800;
  cursor: pointer;
}
@keyframes pass-sheet-up {
  from { transform: translateY(28px); opacity: 0; }
}

.diag {
  margin: -10px 0 22px;
  font-size: 13px;
  line-height: 1.6;
  text-align: center;
  word-break: break-all;
}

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

.waiting-pill {
  width: 100%;
  max-width: 320px;
  margin-bottom: 14px;
}
</style>
