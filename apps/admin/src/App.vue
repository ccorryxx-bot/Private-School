<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import {
  ApiError,
  absUrl,
  createProfile,
  createVideo,
  fetchVideoPosterObjectUrl,
  getMe,
  getOnShowSettings,
  getCheckinSettings,
  getFirstBonusSettings,
  getPassSettings,
  getMoreSettings,
  getPaymentSettings,
  listProfiles,
  listVideos,
  login as apiLogin,
  logout as clearSession,
  patchLogoOverlay,
  patchWatermark,
  profilePicAbsUrl,
  renameVideo,
  moveVideoToExtra,
  setFsOrientation,
  setProfileShowtime,
  getLineup,
  swapLineup,
  broadcastLineup,
  testBroadcastLineup,
  setAccess,
  retryJob,
  setPublished,
  updateOnShowSettings,
  updateCheckinSettings,
  updateFirstBonusSettings,
  updatePassSettings,
  updateMoreSettings,
  type MorePrices,
  updatePaymentSettings,
  uploadFileMultipart,
  uploadProfilePic,
  type AdminMe,
  type ContentLabel,
  type AdminProfile,
  type OnShowSettings,
  type AdminVideo,
  type PaymentInfo,
  type LineupState,
} from "./api";
import MarkImage from "./components/MarkImage.vue";
import PreProfilePanel from "./components/PreProfilePanel.vue";
import ExtraMediaPanel from "./components/ExtraMediaPanel.vue";
import PaymentsQueue from "./components/PaymentsQueue.vue";
import BotStatsPanel from "./components/BotStatsPanel.vue";
import SupportPanel from "./components/SupportPanel.vue";
import TrackingPanel from "./components/TrackingPanel.vue";
import UsersPanel from "./components/UsersPanel.vue";
import TokenPriceAlert from "./components/TokenPriceAlert.vue";
import {
  ClipboardImageError,
  fitBackground,
  fitProfilePic,
  isLowResBackground,
  imageFromPasteEvent,
  readClipboardImage,
} from "./clipboardImage";
import WatermarkMark from "./components/WatermarkMark.vue";

const PRESETS = [15, 30, 60, 90];
const CURRENCIES = ["MMK", "USD", "THB", "SGD"];
const PREVIEW_MAX = 86400;
/** Slider tops out here; the number input stays the authority beyond it. */
const PREVIEW_SLIDER_MAX = 600;

type MeState = "loading" | "login" | "ok" | "error";
const meState = ref<MeState>("loading");

// D58: dashboard tabs. The Tracking and Users panels mount the first time they are opened and then stay
// mounted (v-show), so switching tabs never interrupts an upload that is running on the Content tab.
type Tab = "content" | "profiles" | "pre" | "ticket" | "showtime" | "lineup" | "payment" | "users" | "tracking" | "support" | "botstats";
function tabFromHash(): Tab {
  const h = window.location.hash.replace("#", "");
  return h === "profiles" || h === "pre" || h === "ticket" || h === "showtime" || h === "lineup" || h === "payment" || h === "users" || h === "tracking" || h === "support" || h === "botstats" ? h : "content";
}
const tab = ref<Tab>(tabFromHash());
// Ticket Show tab reuses the upload form and video list, filtered to ticket videos.
const isTicket = computed(() => tab.value === "ticket");
const ticketTokens = ref<number | string>(8);
const consent = ref(false);
const shownVideos = computed(() =>
  videos.value.filter((v) => v.kind !== "extra" && (v.ticketTokens !== null) === isTicket.value),
);
/** D105: an extra-media upload is running in ExtraMediaPanel. */
const extraBusy = ref(false);
const seenTabs = reactive({ users: tab.value === "users", tracking: tab.value === "tracking", support: tab.value === "support", botstats: tab.value === "botstats" });
function selectTab(next: Tab): void {
  // A half-made draft belongs to the form it was started in: no switching between the two types mid-upload.
  const form = (t: Tab) => t === "content" || t === "ticket";
  if (form(next) && next !== tab.value) {
    if ((uploading.value || extraBusy.value) && form(tab.value)) return;
    if (!uploading.value) {
      pendingDraftId.value = null;
      consent.value = false;
    }
  }
  tab.value = next;
  if (next === "users" || next === "tracking" || next === "support" || next === "botstats") seenTabs[next] = true;
  window.history.replaceState(
    null,
    "",
    next === "content" ? window.location.pathname + window.location.search : `#${next}`,
  );
}
const me = ref<AdminMe | null>(null);
const meError = ref("");
const password = ref("");
const loginBusy = ref(false);
const loginErr = ref("");

const videos = ref<AdminVideo[]>([]);
const videosLoading = ref(false);
const listError = ref("");
const actionError = ref("");
const actionOk = ref("");

const title = ref("");
const price = ref<number | string>("");
const currency = ref("MMK");
const previewSec = ref<number | string>(30);
/** Thumbnail clip (0018): start as typed ("85" or "1:25"; empty = no clip) + length 3-6 s. */
const clipStart = ref("");
const clipLen = ref(4);
const CLIP_LENGTHS = [3, 4, 5, 6];
/** Tag for the next video upload; follows the selected profile's label (else Classic). */
const videoLabel = ref<ContentLabel>("classic");
const file = ref<File | null>(null);
const access = ref<"paid" | "free">("paid");
const aiDeclared = ref(false);
const isAi = computed(() => videoLabel.value === "ai-generation");
/** Free exists only for AI-Generation, so a label change can never leave a free classic video. */
const isFree = computed(() => tab.value !== "ticket" && isAi.value && access.value === "free");
const fileInput = ref<HTMLInputElement | null>(null);
const uploading = ref(false);
const progress = ref(-1);
const formErr = ref("");
const statusMsg = ref("");
const pendingDraftId = ref<string | null>(null);
const busyIds = ref<string[]>([]);

// ----- profiles (STEP 1) -----
const profiles = ref<AdminProfile[]>([]);
/** Selected profile for the next video upload; "" = Unassigned (All Videos). */
const selectedProfileId = ref<string>("");
/** Label for a new profile; "" = unlabeled. */
const newProfileLabel = ref<ContentLabel | "">("");
const newProfileName = ref("");
const newProfilePic = ref<File | null>(null);
const newProfilePicInput = ref<HTMLInputElement | null>(null);
const replacePicInput = ref<HTMLInputElement | null>(null);
const profileBusy = ref(false);
const profileErr = ref("");
const profileMsg = ref("");

const payInfo = ref<PaymentInfo>({
  btcAddress: "",
  usdtAddress: "",
  usdtRateMmk: 4500,
  waveLabel: "",
  waveNumber: "",
  instructions: "",
});
const payLoading = ref(false);
const paySaving = ref(false);
const payError = ref("");
const payMsg = ref("");

let pollTimer: number | undefined;

function toInt(value: number | string | null | undefined): number | null {
  if (value === "" || value === null || value === undefined) return null;
  const n = typeof value === "string" ? Number(value) : value;
  return Number.isSafeInteger(n) ? n : null;
}

function humanError(err: unknown): string {
  if (err instanceof ApiError) {
    switch (err.code) {
      case "not_ready":
        return "Processing မပြီးသေးလို့ Publish မရသေးဘူး";
      case "upload_in_progress":
        return "ဒီ video ကို upload/processing လုပ်နေတုန်း — ခဏစောင့်ပါ";
      case "payload_too_large":
        return "ဖိုင်ကြီးလွန်းပါတယ် (server size limit)";
      case "storage_not_configured":
        return "R2 storage မချိတ်ရသေးဘူး (MEDIA binding စစ်ပါ)";
      case "upload_not_configured":
        return "Server မှာ R2 multipart upload မချိတ်ရသေးဘူး (R2_S3_* secrets စစ်ပါ)";
      case "upload_incomplete":
        return "R2 မှာ ဖိုင်မတွေ့ဘူး — upload ပြန်လုပ်ပါ";
      case "upload_size_mismatch":
        return "Upload ဖိုင်အရွယ် မကိုက်ဘူး — upload ပြန်လုပ်ပါ";
      case "part_upload_failed":
        return err.message;
      case "dashboard_not_configured":
        return "Dashboard password (ADMIN_DASHBOARD_PASSWORD) server မှာ မရှိသေးဘူး";
      case "processor_not_configured":
        return "PROCESSOR_TOKEN config မရှိသေးဘူး";
      case "unauthorized":
      case "forbidden":
        return "Session မရှိဘူး / expired ဖြစ်သွားပြီ — ပြန်ဝင်ပါ";
      case "empty_upload":
        return "ဖိုင်ဗလာဖြစ်နေတယ်";
      case "bad_title":
        return "Title ကို 1–200 characters ထည့်ပါ";
      case "bad_fs_orientation":
        return "Orientation တန်ဖိုး မမှန်ဘူး (auto / landscape)";
      case "bad_price":
        return "စျေးနှုန်း မှန်မှန်ထည့်ပါ";
      case "price_not_token_multiple":
        return "MMK စျေးနှုန်းက 300 ရဲ့ multiple ဖြစ်ရမယ် (1 token = 300 MMK) — အနီးဆုံး token စျေးကို ပြောင်းထည့်ပါ";
      case "bad_token_price":
        return "Token amount မှန်မှန်ထည့်ပါ (video 1–1000, photo 0–1000)";
      case "consent_declaration_required":
        return "အသက်ပြည့်ပြီး သဘောတူကြောင်း အမှန်ခြစ်ပါ";
      case "bad_preview_sec":
        return "Preview စက္ကန့် မှန်မှန်ထည့်ပါ (0–86400)";
      case "bad_clip_start_sec":
      case "bad_clip_len_sec":
        return "Clip စတင်ချိန် / အရှည် မှန်မှန်ထည့်ပါ (အရှည် 3–6 စက္ကန့်)";
      case "bad_currency":
        return "Currency ကို 3–5 letters ထည့်ပါ";
      case "bad_logo_overlay":
        return "Logo size က ရွေးချယ်နိုင်တဲ့ range ပြင်ပ ရောက်နေတယ် (width 10–50, height 5–25, opacity 0.4–1, vertical 0–45, horizontal 0–45)";
      case "bad_watermark":
        return "Watermark တန်ဖိုးက ရွေးချယ်နိုင်တဲ့ range ပြင်ပ ရောက်နေတယ် (opacity 0.06–0.4, logo 12–36, URL 2–6)";
      case "bad_profile_id":
        return "Profile မမှန်ဘူး — profile ပြန်ရွေးပါ";
      case "free_requires_ai":
        return "Free video က AI-Generation label / profile မှာပဲ ရပါတယ်";
      case "ai_declaration_required":
        return "AI content အတည်ပြုချက် အမှန်ခြစ်ပါ";
      case "bad_label":
        return "Label မမှန်ဘူး — AI-Generation / Classic / Honors ထဲက ရွေးပါ";
      case "bad_name":
        return "Profile အမည် ထည့်ပါ (1–100)";
      case "bad_file":
        return "ပုံဖိုင် ရွေးပါ";
      case "bad_file_type":
        return "ပုံဖိုင်က JPG / PNG / WebP / GIF ပဲ ရွေးပါ";
      case "profile_exists":
        return "Profile မဖန်တီးနိုင်ဘူး — ထပ်ကြိုးစားပါ";
      case "bad_settings":
        return "ငွေလွှဲ အချက်အလက် မမှန်ဘူး (label/number က 64 characters, instructions က 1000 characters ထက် မကျော်ရဘူး)";
      default:
        return err.message;
    }
  }
  return err instanceof Error ? err.message : "မမျှော်လင့်တဲ့ error ဖြစ်သွားတယ်";
}

/** "85", "1:25" or "1:02:03" (what a video player shows) -> seconds; null when it is not a time. */
function parseClipStart(text: string): number | null {
  const t = text.trim();
  if (/^\d+$/.test(t)) return Number(t);
  const m = /^(\d+):([0-5]?\d)(?::([0-5]?\d))?$/.exec(t);
  if (!m) return null;
  return m[3] === undefined
    ? Number(m[1]) * 60 + Number(m[2])
    : Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function fmtClock(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const ss = String(sec % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

const clipStartSec = computed<number | null>(() => {
  const t = clipStart.value.trim();
  return t === "" ? null : parseClipStart(t);
});
const clipStartInvalid = computed(
  () => clipStart.value.trim() !== "" && (clipStartSec.value === null || clipStartSec.value > PREVIEW_MAX),
);

function clipBadge(video: AdminVideo): string {
  if (video.clipStartSec === null) return "";
  const pick = `${fmtClock(video.clipStartSec)}+${video.clipLenSec ?? 4}s`;
  if (video.hasClip) return `clip ${pick} ✓`;
  return video.displayStatus === "ready" || video.displayStatus === "published"
    ? `clip ${pick} ✗ (မဖြတ်နိုင်ခဲ့)`
    : `clip ${pick} …`;
}

function validateForm(): string {
  if (!title.value.trim()) return "Title ထည့်ပါ";
  if (isTicket.value) {
    const t = toInt(String(ticketTokens.value));
    if (t === null || t < 1 || t > 1000) return "Ticket token 1 မှ 1000 ကြား ထည့်ပါ";
    if (!consent.value) return "အသက်ပြည့်ပြီး သဘောတူကြောင်း အမှန်ခြစ်ပါ";
  }
  if (isAi.value && !aiDeclared.value) return "AI content အတည်ပြုချက် အမှန်ခြစ်ပါ";
  const p = toInt(price.value);
  if (!isTicket.value && !isFree.value && (p === null || p <= 0)) return "စျေးနှုန်း မှန်မှန်ထည့်ပါ (0 ထက် ကြီးတဲ့ integer)";
  if (!isTicket.value && !isFree.value && currency.value === "MMK" && p !== null && p % 300 !== 0) {
    const lo = Math.floor(p / 300) * 300;
    const hi = lo + 300;
    return `MMK စျေးက 300 multiple ဖြစ်ရမယ် — ${lo.toLocaleString()} (${lo / 300} tk) သို့မဟုတ် ${hi.toLocaleString()} (${hi / 300} tk) ရွေးပါ`;
  }
  const pv = toInt(previewSec.value);
  if (!isTicket.value && !isFree.value && (pv === null || pv < 0 || pv > PREVIEW_MAX)) return "Preview စက္ကန့် မှန်မှန်ထည့်ပါ (0–86400)";
  if (clipStartInvalid.value) return "Clip စတင်ချိန် မှန်မှန်ထည့်ပါ (ဥပမာ 85 သို့ 1:25)";
  if (!file.value) return "MP4 ဖိုင် ရွေးပါ";
  if (!/\.mp4$/i.test(file.value.name)) return "MP4 ဖိုင်ပဲ ရွေးပါ";
  return "";
}

const canSubmit = computed(() => validateForm() === "");

/** Preview seconds, clamped to the slider range. The number input stays
 *  the authority — values above PREVIEW_SLIDER_MAX pin the slider at max. */
const previewSlider = computed<number>({
  get() {
    const v = toInt(previewSec.value);
    return v === null ? 0 : Math.min(Math.max(v, 0), PREVIEW_SLIDER_MAX);
  },
  set(v: number) {
    previewSec.value = v;
  },
});

const previewOverSlider = computed(() => {
  const v = toInt(previewSec.value);
  return v !== null && v > PREVIEW_SLIDER_MAX;
});

const selectedProfile = computed<AdminProfile | null>(
  () => profiles.value.find((p) => p.id === selectedProfileId.value) ?? null,
);

// Upload tag follows the selected profile: its label when set, else Classic.
watch(selectedProfile, (p) => {
  videoLabel.value = p?.label ?? "classic";
});

const priceLabel = computed(() => {
  if (isFree.value) return "FREE";
  if (isTicket.value) return `${ticketTokens.value} tk`;
  const p = toInt(price.value);
  return p !== null && p > 0 ? `${p.toLocaleString()} ${currency.value}` : "";
});

const progressFillStyle = computed(() =>
  uploading.value && progress.value >= 0 ? `transform: scaleX(${progress.value / 100})` : "",
);

function formatSize(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Any 401 sends the dashboard back to the password login screen. */
function handle401(err: unknown): boolean {
  if (err instanceof ApiError && err.status === 401) {
    clearSession();
    me.value = null;
    meState.value = "login";
    return true;
  }
  return false;
}

async function loadMe() {
  meState.value = "loading";
  meError.value = "";
  try {
    me.value = await getMe();
    meState.value = "ok";
    await loadVideos();
    await loadProfiles();
    await loadPaymentSettings();
    await loadOnShowSettings();
    await loadPassSettings();
    await loadMoreSettings();
    await loadCheckinSettings();
    await loadFirstBonusSettings();
  } catch (err) {
    if (handle401(err)) return;
    meState.value = "error";
    meError.value = humanError(err);
  }
}

async function submitLogin() {
  if (loginBusy.value) return;
  loginErr.value = "";
  loginBusy.value = true;
  try {
    await apiLogin(password.value);
    password.value = "";
    await loadMe();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      loginErr.value = "Password မှားနေတယ်";
    } else {
      loginErr.value = humanError(err);
    }
  } finally {
    loginBusy.value = false;
  }
}

/** Frees one poster blob URL and forgets it (logout must not keep another admin's posters alive). */
function revokeLogoPoster(id: string) {
  const url = logoPosterUrls.value[id];
  if (url) URL.revokeObjectURL(url);
  delete logoPosterUrls.value[id];
  delete logoPosterDims.value[id];
}

function doLogout() {
  clearSession();
  password.value = "";
  loginErr.value = "";
  me.value = null;
  meState.value = "login";
  expandedLogoId.value = null;
  expandedWmId.value = null;
  wmDrafts.value = {};
  for (const id of Object.keys(logoPosterUrls.value)) revokeLogoPoster(id);
}

async function loadVideos(silent = false) {
  if (!silent) videosLoading.value = true;
  else listError.value = "";
  try {
    videos.value = (await listVideos()).videos;
  } catch (err) {
    if (handle401(err)) return;
    if (!silent) listError.value = humanError(err);
  } finally {
    videosLoading.value = false;
  }
}

// ----- On Show rooms (D62): switch + how many rooms each user sees On Show -----
const onShowSaved = ref<OnShowSettings | null>(null);
const onShowDraft = reactive({ enabled: true, count: 2 });
const onShowBusy = ref(false);
const onShowErr = ref("");
const onShowMsg = ref("");

const onShowCountValid = computed(
  () => Number.isInteger(onShowDraft.count) && onShowDraft.count >= 1 && onShowDraft.count <= 50,
);
const onShowDirty = computed(
  () =>
    !!onShowSaved.value &&
    (onShowSaved.value.enabled !== onShowDraft.enabled || onShowSaved.value.count !== onShowDraft.count),
);

function applyOnShow(settings: OnShowSettings) {
  onShowSaved.value = settings;
  onShowDraft.enabled = settings.enabled;
  onShowDraft.count = settings.count;
}

async function loadOnShowSettings() {
  try {
    applyOnShow((await getOnShowSettings()).onShow);
  } catch (err) {
    if (!handle401(err)) onShowErr.value = humanError(err);
  }
}

async function saveOnShowSettings() {
  if (onShowBusy.value || !onShowCountValid.value) return;
  onShowBusy.value = true;
  onShowErr.value = "";
  onShowMsg.value = "";
  try {
    applyOnShow(
      (await updateOnShowSettings({ enabled: onShowDraft.enabled, count: onShowDraft.count })).onShow,
    );
    onShowMsg.value = "သိမ်းပြီးပြီ — user တွေ နောက်တစ်ခါ app ဖွင့်တာနဲ့ အသက်ဝင်မယ်";
  } catch (err) {
    if (!handle401(err)) onShowErr.value = humanError(err);
  } finally {
    onShowBusy.value = false;
  }
}

// ----- All-Access Pass price (D120) -----
const passSaved = ref<number | null>(null);
const passDraft = ref(99);
const passBusy = ref(false);
const passErr = ref("");
const passMsg = ref("");
const passValid = computed(
  () => Number.isInteger(passDraft.value) && passDraft.value >= 1 && passDraft.value <= 10000,
);
const passDirty = computed(() => passSaved.value !== null && passSaved.value !== passDraft.value);

async function loadPassSettings() {
  try {
    passSaved.value = (await getPassSettings()).pass.priceTokens;
    passDraft.value = passSaved.value;
  } catch (err) {
    if (!handle401(err)) passErr.value = humanError(err);
  }
}

async function savePassSettings() {
  if (passBusy.value || !passValid.value) return;
  passBusy.value = true;
  passErr.value = "";
  passMsg.value = "";
  try {
    passSaved.value = (await updatePassSettings(passDraft.value)).pass.priceTokens;
    passDraft.value = passSaved.value;
    passMsg.value = "သိမ်းပြီးပြီ — pass အသစ်ဝယ်သူတွေ ဒီစျေးနဲ့ ရမယ်";
  } catch (err) {
    if (!handle401(err)) passErr.value = humanError(err);
  } finally {
    passBusy.value = false;
  }
}

// ----- More Boost price (D141; D142 fullscreen+sound free) -----
const MORE_FIELDS: { key: keyof MorePrices; label: string }[] = [
  { key: "boost", label: "Boost" },
];
const moreSaved = ref<MorePrices | null>(null);
const moreDraft = ref<MorePrices>({ boost: 5 });
const moreBusy = ref(false);
const moreErr = ref("");
const moreMsg = ref("");
const moreValid = computed(() =>
  MORE_FIELDS.every(({ key }) => {
    const n = moreDraft.value[key];
    return Number.isInteger(n) && n >= 1 && n <= 10000;
  }),
);
const moreDirty = computed(
  () => moreSaved.value !== null && MORE_FIELDS.some(({ key }) => moreSaved.value![key] !== moreDraft.value[key]),
);

async function loadMoreSettings() {
  try {
    moreSaved.value = (await getMoreSettings()).more;
    moreDraft.value = { ...moreSaved.value };
  } catch (err) {
    if (!handle401(err)) moreErr.value = humanError(err);
  }
}

async function saveMoreSettings() {
  if (moreBusy.value || !moreValid.value) return;
  moreBusy.value = true;
  moreErr.value = "";
  moreMsg.value = "";
  try {
    moreSaved.value = (await updateMoreSettings({ ...moreDraft.value })).more;
    moreDraft.value = { ...moreSaved.value };
    moreMsg.value = "သိမ်းပြီးပြီ — More token စျေးအသစ် အလုပ်လုပ်နေပြီ";
  } catch (err) {
    if (!handle401(err)) moreErr.value = humanError(err);
  } finally {
    moreBusy.value = false;
  }
}

// ----- Daily Check-in streak rewards (D121) -----
const checkinSaved = ref<number[] | null>(null);
const checkinDraft = ref<number[]>([1, 1, 2, 2, 3, 3, 7]);
const checkinBusy = ref(false);
const checkinErr = ref("");
const checkinMsg = ref("");
const checkinValid = computed(
  () =>
    checkinDraft.value.length === 7 &&
    checkinDraft.value.every((n) => Number.isInteger(n) && n >= 0 && n <= 100),
);
const checkinDirty = computed(
  () =>
    checkinSaved.value !== null &&
    checkinSaved.value.some((n, i) => n !== checkinDraft.value[i]),
);

async function loadCheckinSettings() {
  try {
    checkinSaved.value = (await getCheckinSettings()).checkin.rewards;
    checkinDraft.value = [...checkinSaved.value];
  } catch (err) {
    if (!handle401(err)) checkinErr.value = humanError(err);
  }
}

async function saveCheckinSettings() {
  if (checkinBusy.value || !checkinValid.value) return;
  checkinBusy.value = true;
  checkinErr.value = "";
  checkinMsg.value = "";
  try {
    checkinSaved.value = (await updateCheckinSettings([...checkinDraft.value])).checkin.rewards;
    checkinDraft.value = [...checkinSaved.value];
    checkinMsg.value = "သိမ်းပြီးပြီ — နောက် claim တွေ ဒီ reward နဲ့ ရမယ်";
  } catch (err) {
    if (!handle401(err)) checkinErr.value = humanError(err);
  } finally {
    checkinBusy.value = false;
  }
}

// ----- First Top-Up Bonus percent (D123) -----
const firstBonusSaved = ref<number | null>(null);
const firstBonusDraft = ref(100);
const firstBonusBusy = ref(false);
const firstBonusErr = ref("");
const firstBonusMsg = ref("");
const firstBonusValid = computed(
  () =>
    Number.isInteger(firstBonusDraft.value) &&
    firstBonusDraft.value >= 0 &&
    firstBonusDraft.value <= 500,
);
const firstBonusDirty = computed(
  () => firstBonusSaved.value !== null && firstBonusSaved.value !== firstBonusDraft.value,
);

async function loadFirstBonusSettings() {
  try {
    firstBonusSaved.value = (await getFirstBonusSettings()).firstBonus.percent;
    firstBonusDraft.value = firstBonusSaved.value;
  } catch (err) {
    if (!handle401(err)) firstBonusErr.value = humanError(err);
  }
}

async function saveFirstBonusSettings() {
  if (firstBonusBusy.value || !firstBonusValid.value) return;
  firstBonusBusy.value = true;
  firstBonusErr.value = "";
  firstBonusMsg.value = "";
  try {
    firstBonusSaved.value = (
      await updateFirstBonusSettings(firstBonusDraft.value)
    ).firstBonus.percent;
    firstBonusDraft.value = firstBonusSaved.value;
    firstBonusMsg.value = "သိမ်းပြီးပြီ — ပထမဆုံး top-up လုပ်သူတွေ ဒီ bonus နဲ့ ရမယ်";
  } catch (err) {
    if (!handle401(err)) firstBonusErr.value = humanError(err);
  } finally {
    firstBonusBusy.value = false;
  }
}

async function loadProfiles() {
  try {
    profiles.value = (await listProfiles()).profiles;
  } catch (err) {
    if (!handle401(err)) profileErr.value = humanError(err);
  }
}

function mergeProfile(profile: AdminProfile) {
  const i = profiles.value.findIndex((p) => p.id === profile.id);
  if (i >= 0) {
    const old = profiles.value[i];
    profiles.value[i] = {
      ...profile,
      roomVideos: profile.roomVideos ?? old.roomVideos,
      extraVideos: profile.extraVideos ?? old.extraVideos,
      extraPhotos: profile.extraPhotos ?? old.extraPhotos,
    };
  }
  else profiles.value = [profile, ...profiles.value];
}

function profileNameOf(video: AdminVideo): string {
  if (!video.profileId) return "Unassigned";
  return profiles.value.find((p) => p.id === video.profileId)?.name ?? "Unassigned";
}

/** D79: "Video တင်" on a pre profile card -> the upload form with that profile already selected. */
/** D105: video-card extra buttons select that profile and scroll to its Extra panel. */
async function openExtraForProfile(profileId: string) {
  if (extraBusy.value) return;
  tab.value = "content";
  selectedProfileId.value = profileId;
  await nextTick();
  document.getElementById("extra-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function uploadIntoProfile(profileId: string) {
  if (uploading.value) return;
  // A draft or a picked file belongs to the previous profile: never carry it across.
  if (profileId !== selectedProfileId.value || pendingDraftId.value) newForm();
  selectedProfileId.value = profileId;
  selectTab("content");
  await nextTick();
  document.getElementById("upload-form")?.scrollIntoView({ behavior: "smooth" });
}

/**
 * Card avatar: the profile's pic, else its first letter. A pic URL that fails to load is
 * remembered so the letter shows instead of a broken image. The URL carries a version hash,
 * so a replaced pic is a new URL and gets a fresh try.
 */
const brokenPicUrls = ref<string[]>([]);

function avatarSrc(video: AdminVideo): string | null {
  const profile = profiles.value.find((p) => p.id === video.profileId);
  const url = profile ? profilePicAbsUrl(profile) : null;
  return url && !brokenPicUrls.value.includes(url) ? url : null;
}

function onAvatarError(url: string | null) {
  if (url && !brokenPicUrls.value.includes(url)) brokenPicUrls.value = [...brokenPicUrls.value, url];
}

function avatarLetter(video: AdminVideo): string {
  if (!video.profileId) return "?";
  return [...profileNameOf(video)][0]?.toUpperCase() ?? "?";
}

/** Preview of the picked/pasted new-profile image (revoked when it changes). */
const newPicPreview = ref<string | null>(null);
watch(newProfilePic, (file, _old, onCleanup) => {
  if (!file) {
    newPicPreview.value = null;
    return;
  }
  const url = URL.createObjectURL(file);
  newPicPreview.value = url;
  onCleanup(() => URL.revokeObjectURL(url));
});

function picErrorText(err: unknown): string {
  if (err instanceof ClipboardImageError) {
    switch (err.code) {
      case "unsupported":
        return "ဒီ browser မှာ Clipboard button မရဘူး — ပုံ copy လုပ်ပြီး Ctrl+V နှိပ်ပါ";
      case "denied":
        return "Browser က clipboard ဖတ်ခွင့် မပေးဘူး — ခွင့်ပြုပါ၊ ဒါမှမဟုတ် Ctrl+V နှိပ်ပါ";
      case "empty":
        return "Clipboard ထဲမှာ ပုံမရှိဘူး — ပုံကို အရင် copy လုပ်ပါ";
      case "bad_image":
        return "ဒီပုံကို ဖတ်မရဘူး (သို့) 5MB အောက် ချုံ့မရဘူး — တခြားပုံ စမ်းပါ";
    }
  }
  return humanError(err);
}

/** Every new-profile image (file picker, button, Ctrl+V) goes through here. */
async function setNewPic(file: File) {
  profileErr.value = "";
  profileMsg.value = "";
  try {
    newProfilePic.value = await fitProfilePic(file);
    if (newProfilePicInput.value) newProfilePicInput.value.value = "";
  } catch (err) {
    profileErr.value = picErrorText(err);
  }
}

async function onNewProfilePicChange(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0] ?? null;
  if (!file) {
    newProfilePic.value = null;
    return;
  }
  await setNewPic(file);
}

async function pasteNewPic() {
  if (profileBusy.value) return;
  try {
    await setNewPic(await readClipboardImage());
  } catch (err) {
    profileErr.value = picErrorText(err);
  }
}

/** Ctrl+V anywhere in the profile panel: an image goes to the new-profile slot; text pastes normally. */
function onProfilePanelPaste(event: ClipboardEvent) {
  if (profileBusy.value) return;
  const file = imageFromPasteEvent(event);
  if (!file) return;
  event.preventDefault();
  void setNewPic(file);
}

async function pasteReplacePic() {
  if (!selectedProfileId.value || profileBusy.value) return;
  profileErr.value = "";
  profileMsg.value = "";
  profileBusy.value = true;
  try {
    const file = await fitProfilePic(await readClipboardImage());
    const profile = (await uploadProfilePic(selectedProfileId.value, file)).profile;
    mergeProfile(profile);
    profileMsg.value = "Profile ပုံ ပြောင်းပြီးပြီ (clipboard)";
  } catch (err) {
    if (!handle401(err)) profileErr.value = picErrorText(err);
  } finally {
    profileBusy.value = false;
  }
}

async function submitNewProfile() {
  if (profileBusy.value) return;
  profileErr.value = "";
  profileMsg.value = "";
  const name = newProfileName.value.trim();
  if (!name) {
    profileErr.value = "Profile အမည် ထည့်ပါ";
    return;
  }
  profileBusy.value = true;
  try {
    let profile = (await createProfile(name, newProfileLabel.value || null)).profile;
    mergeProfile(profile);
    if (newProfilePic.value) {
      profile = (await uploadProfilePic(profile.id, newProfilePic.value)).profile;
      mergeProfile(profile);
    }
    selectedProfileId.value = profile.id;
    newProfileName.value = "";
    newProfilePic.value = null;
    if (newProfilePicInput.value) newProfilePicInput.value.value = "";
    profileMsg.value = `Profile "${profile.name}" ဖန်တီးပြီးပြီ`;
    await loadProfiles();
  } catch (err) {
    if (!handle401(err)) profileErr.value = humanError(err);
  } finally {
    profileBusy.value = false;
  }
}

async function onReplacePic(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0] ?? null;
  input.value = "";
  if (!file || !selectedProfileId.value || profileBusy.value) return;
  profileErr.value = "";
  profileMsg.value = "";
  profileBusy.value = true;
  try {
    const profile = (await uploadProfilePic(selectedProfileId.value, await fitProfilePic(file))).profile;
    mergeProfile(profile);
    profileMsg.value = "Profile ပုံ ပြောင်းပြီးပြီ";
  } catch (err) {
    if (!handle401(err)) profileErr.value = picErrorText(err);
  } finally {
    profileBusy.value = false;
  }
}

// D82: Last Show background of the selected profile (auto resized, replaces at once).
const bgInput = ref<HTMLInputElement | null>(null);

// D126: Lineup tab — today's global lineup, scores, manual swap, broadcast.
const lineupState = ref<LineupState | null>(null);
const lineupBusy = ref(false);
const lineupMsg = ref("");
const lineupErr = ref("");
const swapChoice = reactive<Record<string, string>>({});

async function loadLineup() {
  lineupBusy.value = true;
  lineupErr.value = "";
  try {
    lineupState.value = await getLineup();
  } catch (err) {
    if (!handle401(err)) lineupErr.value = humanError(err);
  } finally {
    lineupBusy.value = false;
  }
}

async function doSwap(outId: string) {
  const inId = swapChoice[outId];
  if (!inId || lineupBusy.value) return;
  lineupBusy.value = true;
  lineupErr.value = "";
  lineupMsg.value = "";
  try {
    lineupState.value = await swapLineup(outId, inId);
    lineupMsg.value = "Lineup လဲပြီးပြီ — ဒီနေ့အတွက် အကျုံးဝင်တယ်";
  } catch (err) {
    if (!handle401(err)) lineupErr.value = humanError(err);
  } finally {
    lineupBusy.value = false;
  }
}

async function doBroadcast(force: boolean) {
  if (lineupBusy.value) return;
  if (force && !window.confirm("ဒီနေ့ broadcast ကို အစကနေ ပြန်ပို့မလား? User တွေ ထပ်ရမယ်။")) return;
  lineupBusy.value = true;
  lineupErr.value = "";
  lineupMsg.value = "";
  try {
    const { broadcast } = await broadcastLineup(force);
    lineupMsg.value = `Broadcast ${broadcast.status}: ပို့ပြီး ${broadcast.sent} · မရောက် ${broadcast.failed} · ကျန် ${broadcast.remaining}`;
    lineupState.value = await getLineup();
  } catch (err) {
    if (!handle401(err)) lineupErr.value = humanError(err);
  } finally {
    lineupBusy.value = false;
  }
}

async function doTestBroadcast() {
  if (lineupBusy.value) return;
  lineupBusy.value = true;
  lineupErr.value = "";
  lineupMsg.value = "";
  try {
    const r = await testBroadcastLineup();
    lineupMsg.value = `🧪 Test ပို့ပြီး ${r.sent} · မရောက် ${r.failed} (admin ဆီပဲ၊ ဒီနေ့ broadcast claim မထိပါ)`;
  } catch (err) {
    if (!handle401(err)) lineupErr.value = humanError(err);
  } finally {
    lineupBusy.value = false;
  }
}

watch(tab, (t) => {
  if (t === "lineup" && !lineupState.value) void loadLineup();
});

// D125: Showtime tab — every profile's daily showtime (Asia/Yangon) in one
// list, instead of buried in the Content tab's selected-profile panel (D119).
const showtimeInputs = reactive<Record<string, string>>({});
const showtimeBusyId = ref("");
const showtimeMsg = ref("");
const showtimeErr = ref("");

function fmtShowtime(min: number | null): string {
  if (min === null) return "—";
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

// D129: Profiles tab link tree.
const profileSearch = ref("");
const expandedProfileId = ref("");
const shownProfiles = computed(() => {
  const q = profileSearch.value.trim().toLowerCase();
  return q ? profiles.value.filter((p) => p.name.toLowerCase().includes(q)) : profiles.value;
});
function profileVideos(p: AdminProfile, kind: "room" | "extra"): AdminVideo[] {
  return videos.value.filter((v) => v.profileId === p.id && (v.kind ?? "room") === kind);
}
function tokenRange(list: AdminVideo[], extra: boolean): string {
  const prices = list
    .map((v) => (extra ? v.ticketTokens : v.currency === "MMK" && v.price % 300 === 0 ? v.price / 300 : null))
    .filter((n): n is number => n !== null && n > 0);
  if (!prices.length) return "";
  const lo = Math.min(...prices), hi = Math.max(...prices);
  return lo === hi ? ` · ${lo} tk` : ` · ${lo}–${hi} tk`;
}
function profileSummary(p: AdminProfile): string {
  const parts = [
    `${p.roomVideos ?? profileVideos(p, "room").length} videos`,
    `${p.extraVideos ?? profileVideos(p, "extra").length} extra 🎬`,
    `${p.extraPhotos ?? 0} extra 📷`,
  ];
  if (p.showtimeMin !== null) parts.push(`🕘 ${fmtShowtime(p.showtimeMin)}`);
  return parts.join(" · ");
}
function lastSeenText(p: AdminProfile): string {
  if (!p.lastSeenAt) return "—";
  const mins = Math.max(0, Math.floor(Date.now() / 1000 - p.lastSeenAt) / 60);
  if (mins < 60) return `${Math.floor(mins)}m ago`;
  if (mins < 1440) return `${Math.floor(mins / 60)}h ago`;
  return `${Math.floor(mins / 1440)}d ago`;
}
async function editProfileFromTree(p: AdminProfile) {
  selectedProfileId.value = p.id;
  selectTab("content");
  await nextTick();
  document.getElementById("profile-panel")?.scrollIntoView({ behavior: "smooth" });
}

function showtimeValue(profile: AdminProfile): string {
  return showtimeInputs[profile.id] ?? (profile.showtimeMin === null ? "" : fmtShowtime(profile.showtimeMin));
}

async function saveShowtimeRow(profile: AdminProfile, clear = false) {
  if (showtimeBusyId.value) return;
  let showtimeMin: number | null = null;
  if (!clear) {
    const match = /^(\d{2}):(\d{2})$/.exec(showtimeValue(profile));
    if (!match) {
      showtimeErr.value = `${profile.name}: Showtime အချိန် ရွေးပါ (သို့) Clear နှိပ်ပါ`;
      return;
    }
    showtimeMin = Number(match[1]) * 60 + Number(match[2]);
  }
  showtimeErr.value = "";
  showtimeMsg.value = "";
  showtimeBusyId.value = profile.id;
  try {
    mergeProfile((await setProfileShowtime(profile.id, showtimeMin)).profile);
    delete showtimeInputs[profile.id];
    showtimeMsg.value =
      showtimeMin === null
        ? `${profile.name}: Showtime ဖျက်ပြီးပြီ`
        : `${profile.name}: Showtime ${fmtShowtime(showtimeMin)} (နေ့တိုင်း) သိမ်းပြီးပြီ`;
  } catch (err) {
    if (!handle401(err)) showtimeErr.value = humanError(err);
  } finally {
    showtimeBusyId.value = "";
  }
}

async function setBackground(getFile: () => Promise<File>) {
  const id = selectedProfileId.value;
  if (!id || profileBusy.value) return;
  profileErr.value = "";
  profileMsg.value = "";
  profileBusy.value = true;
  try {
    const file = await fitBackground(await getFile());
    const low = await isLowResBackground(file);
    mergeProfile((await uploadProfilePic(id, file, "bg")).profile);
    profileMsg.value = low ? "Background သိမ်းပြီး — ပုံက အကျယ် 720px အောက်မို့ နည်းနည်း ဝါးနိုင်တယ်" : "Background ပုံ သိမ်းပြီးပြီ";
  } catch (err) {
    if (!handle401(err)) profileErr.value = picErrorText(err);
  } finally {
    profileBusy.value = false;
  }
}

// Per video card: the background lives on the profile, so it applies to all of that profile's videos.
const videoBgInput = ref<HTMLInputElement | null>(null);
const videoBgProfileId = ref<string | null>(null);

function hasBg(video: AdminVideo): boolean {
  return !!profiles.value.find((p) => p.id === video.profileId)?.bgUrl;
}

async function replaceBgForProfile(profileId: string, getFile: () => Promise<File>) {
  const key = `bg:${profileId}`;
  if (isBusy(key)) return;
  setBusy(key, true);
  actionError.value = "";
  actionOk.value = "";
  try {
    const file = await fitBackground(await getFile());
    const low = await isLowResBackground(file);
    const { profile } = await uploadProfilePic(profileId, file, "bg");
    mergeProfile(profile);
    actionOk.value = `"${profile.name}" ရဲ့ Background ပုံ သိမ်းပြီးပြီ` + (low ? " — ပုံသေးလို့ နည်းနည်း ဝါးနိုင်တယ်" : "");
  } catch (err) {
    if (!handle401(err)) actionError.value = picErrorText(err);
  } finally {
    setBusy(key, false);
  }
}

function pickBgFor(video: AdminVideo) {
  videoBgProfileId.value = video.profileId;
  videoBgInput.value?.click();
}

function onVideoBgPicked(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  const id = videoBgProfileId.value;
  if (file && id) void replaceBgForProfile(id, async () => file);
}

function onBgPicked(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) void setBackground(async () => file);
}

/**
 * One-time cleanup of the pictures uploaded before D65 (PNG/JPEG, up to ~2 MB each).
 * Each one is fetched from the public pic URL, converted by the same fitProfilePic() every new
 * upload uses, and replaced through the normal PUT route (new key, old object deleted). Only
 * pictures that are not WebP yet are listed, so the button disappears once everything is done
 * and a second click never re-processes a finished one.
 */
const legacyPicProfiles = computed(() =>
  profiles.value.filter((p) => p.picKey && !p.picKey.toLowerCase().endsWith(".webp")),
);
const optimizeBusy = ref(false);
const optimizeStatus = ref("");

async function optimizeAllPics() {
  if (optimizeBusy.value || profileBusy.value) return;
  const targets = [...legacyPicProfiles.value];
  if (targets.length === 0) return;
  optimizeBusy.value = true;
  profileBusy.value = true;
  profileErr.value = "";
  profileMsg.value = "";
  let converted = 0;
  let kept = 0;
  let before = 0;
  let after = 0;
  const failed: string[] = [];
  try {
    for (const [i, profile] of targets.entries()) {
      optimizeStatus.value = `${i + 1}/${targets.length} · ${profile.name}`;
      try {
        const url = profilePicAbsUrl(profile);
        if (!url) continue;
        // "reload": skip the HTTP cache, which may hold this image from an <img> load without CORS headers.
        const res = await fetch(url, { cache: "reload" });
        if (!res.ok) throw new Error(`pic_fetch_${res.status}`);
        const blob = await res.blob();
        const original = new File([blob], `profile-${profile.id}`, { type: blob.type });
        const fitted = await fitProfilePic(original);
        before += blob.size;
        if (fitted === original || fitted.size >= blob.size) {
          kept++;
          after += blob.size;
          continue;
        }
        mergeProfile((await uploadProfilePic(profile.id, fitted)).profile);
        converted++;
        after += fitted.size;
      } catch (err) {
        if (handle401(err)) return;
        failed.push(profile.name);
      }
    }
    profileMsg.value =
      `Profile ပုံ optimize ပြီးပြီ: ${converted} ခု WebP ပြောင်း၊ ${kept} ခု ကျော် · ` +
      `${formatSize(before)} → ${formatSize(after)}`;
    if (failed.length) profileErr.value = `မအောင်မြင်: ${failed.join(", ")} (ထပ်နှိပ်ရင် ကျန်တာပဲ ထပ်လုပ်မယ်)`;
  } finally {
    optimizeBusy.value = false;
    optimizeStatus.value = "";
    profileBusy.value = false;
  }
}

/**
 * Per-video "Profile ပုံ" button. The pic lives on the profile (shared by all its videos),
 * so this replaces the profile's pic through the same PUT /admin/profiles/:id/pic route
 * as the profile panel. One hidden picker serves every card.
 */
const videoPicInput = ref<HTMLInputElement | null>(null);
const videoPicProfileId = ref<string | null>(null);

function picBusyKey(profileId: string): string {
  return `pic:${profileId}`;
}

function isPicBusy(video: AdminVideo): boolean {
  return !!video.profileId && isBusy(picBusyKey(video.profileId));
}

function pickProfilePicFor(video: AdminVideo) {
  if (!video.profileId || isPicBusy(video)) return;
  videoPicProfileId.value = video.profileId;
  videoPicInput.value?.click();
}

/** Shared by the file picker and the clipboard button: same busy key, same route, same messages. */
async function replacePicForProfile(profileId: string, getFile: () => Promise<File>) {
  const key = picBusyKey(profileId);
  if (isBusy(key)) return;
  setBusy(key, true);
  actionError.value = "";
  actionOk.value = "";
  try {
    const profile = (await uploadProfilePic(profileId, await fitProfilePic(await getFile()))).profile;
    mergeProfile(profile);
    const n = videos.value.filter((v) => v.profileId === profileId).length;
    actionOk.value = `"${profile.name}" ရဲ့ Profile ပုံ ပြောင်းပြီးပြီ (video ${n} ခုမှာ ပေါ်မယ်)`;
  } catch (err) {
    if (!handle401(err)) actionError.value = picErrorText(err);
  } finally {
    setBusy(key, false);
  }
}

async function onVideoPicChange(event: Event) {
  const input = event.target as HTMLInputElement;
  const picked = input.files?.[0] ?? null;
  input.value = "";
  const profileId = videoPicProfileId.value;
  videoPicProfileId.value = null;
  if (!picked || !profileId) return;
  await replacePicForProfile(profileId, async () => picked);
}

/** Copy an image on the desktop, press this button: replaces the profile's pic at once. */
function pasteProfilePicFor(video: AdminVideo) {
  if (!video.profileId || isPicBusy(video)) return;
  void replacePicForProfile(video.profileId, readClipboardImage);
}

async function loadPaymentSettings() {
  payLoading.value = true;
  try {
    payInfo.value = (await getPaymentSettings()).paymentInfo;
  } catch (err) {
    if (!handle401(err)) payError.value = humanError(err);
  } finally {
    payLoading.value = false;
  }
}

async function savePaymentSettings() {
  if (paySaving.value) return;
  payError.value = "";
  payMsg.value = "";
  paySaving.value = true;
  try {
    payInfo.value = (await updatePaymentSettings({ ...payInfo.value })).paymentInfo;
    payMsg.value = "သိမ်းပြီးပြီ";
  } catch (err) {
    if (!handle401(err)) payError.value = humanError(err);
  } finally {
    paySaving.value = false;
  }
}

function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  file.value = input.files?.[0] ?? null;
}

function newForm() {
  pendingDraftId.value = null;
  title.value = "";
  price.value = "";
  currency.value = "MMK";
  previewSec.value = 30;
  clipStart.value = "";
  clipLen.value = 4;
  file.value = null;
  access.value = "paid";
  aiDeclared.value = false;
  if (fileInput.value) fileInput.value.value = "";
  formErr.value = "";
  statusMsg.value = "";
}

async function submit() {
  const problem = validateForm();
  if (problem) {
    formErr.value = problem;
    return;
  }
  formErr.value = "";
  statusMsg.value = "";
  uploading.value = true;
  progress.value = 0;
  try {
    let videoId = pendingDraftId.value;
    if (!videoId) {
      const created = await createVideo({
        title: title.value.trim(),
        price: isTicket.value || isFree.value ? 1 : (toInt(price.value) as number),
        access: !isTicket.value && isFree.value ? "free" : "paid",
        ...(isTicket.value ? { ticketTokens: Number(ticketTokens.value), consentDeclared: consent.value } : {}),
        aiDeclared: isAi.value && aiDeclared.value,
        currency: currency.value,
        previewSec: isTicket.value || isFree.value ? 1 : (toInt(previewSec.value) as number),
        clipStartSec: clipStartSec.value,
        clipLenSec: clipLen.value,
        profileId: selectedProfileId.value || null,
        label: videoLabel.value,
      });
      videoId = created.video.id;
      pendingDraftId.value = videoId;
      statusMsg.value = "Draft ဖန်တီးပြီး — upload စတင်နေသည်…";
    }
    await uploadFileMultipart(videoId, file.value as File, (pct) => {
      progress.value = pct;
    });
    statusMsg.value = "Upload ပြီးပြီ — processor ကို စောင့်ပါ (queued)";
    newForm();
    statusMsg.value = "Upload ပြီးပြီ — processor ကို စောင့်ပါ (queued)";
    await loadVideos(true);
  } catch (err) {
    if (!handle401(err)) {
      formErr.value = `${humanError(err)} — ဖိုင်ကို မပြောင်းဘဲ Upload ပြန်နှိပ်လို့ရပါတယ် (draft ကို ပြန်သုံးမယ်)`;
    }
  } finally {
    uploading.value = false;
    progress.value = -1;
  }
}

function isBusy(id: string): boolean {
  return busyIds.value.includes(id);
}

function setBusy(id: string, on: boolean) {
  busyIds.value = on ? [...busyIds.value, id] : busyIds.value.filter((x) => x !== id);
}

async function runAction(id: string, fn: () => Promise<void>) {
  if (isBusy(id)) return;
  setBusy(id, true);
  actionError.value = "";
  actionOk.value = "";
  try {
    await fn();
    await loadVideos(true);
  } catch (err) {
    if (!handle401(err)) actionError.value = humanError(err);
  } finally {
    setBusy(id, false);
  }
}

function retry(video: AdminVideo) {
  const jobId = video.job?.id;
  if (!jobId) return;
  void runAction(jobId, async () => {
    await retryJob(jobId);
  });
}

function togglePublish(video: AdminVideo) {
  const next = !video.isPublished;
  void runAction(video.id, async () => {
    await setPublished(video.id, next);
  });
}

// ----- rename a video title (any status, any time) -----
const editingTitleId = ref<string | null>(null);
const titleDraft = ref("");

function startEditTitle(video: AdminVideo) {
  editingTitleId.value = video.id;
  titleDraft.value = video.title;
  void nextTick(() => document.getElementById(`title-${video.id}`)?.focus());
}

function cancelEditTitle() {
  editingTitleId.value = null;
  titleDraft.value = "";
}

function saveTitle(video: AdminVideo) {
  const next = titleDraft.value.trim();
  if (next === video.title) {
    cancelEditTitle();
    return;
  }
  if (next.length < 1 || next.length > 200) {
    actionError.value = "Title ကို 1–200 characters ထည့်ပါ";
    return;
  }
  void runAction(video.id, async () => {
    await renameVideo(video.id, next);
    cancelEditTitle();
  });
}

/** Landscape fullscreen on/off for one video. Player-only flag: the video itself is never touched. */
function toggleFsOrientation(video: AdminVideo) {
  const next = video.fsOrientation === "landscape" ? "auto" : "landscape";
  void runAction(video.id, async () => {
    await setFsOrientation(video.id, next);
  });
}

// D128: free -> paid price entry is inline (was window.prompt) so the
// not-a-300-multiple alert + nearby amount chips can show live.
const accessPriceId = ref<string | null>(null);
const accessPriceDraft = ref<number | string>("");

function toggleAccess(video: AdminVideo) {
  if (video.access === "free") {
    accessPriceId.value = video.id;
    accessPriceDraft.value = video.price > 1 ? video.price : "";
    void nextTick(() => document.getElementById(`access-price-${video.id}`)?.focus());
    return;
  }
  if (!window.confirm("Truly Free ပြောင်းမလား?\nAI နဲ့ဖန်တီးထားတာ၊ တကယ့်လူရဲ့ရုပ် မသုံးထားဘူး၊ အသက်မပြည့်ပုံ မပါဘူးဆိုတာ အတည်ပြုပါတယ်။")) return;
  void runAction(video.id, async () => {
    await setAccess(video.id, { access: "free", aiDeclared: true });
  });
}

function cancelAccessPrice() {
  accessPriceId.value = null;
  accessPriceDraft.value = "";
}

function saveAccessPrice(video: AdminVideo) {
  const value = toInt(accessPriceDraft.value);
  if (value === null || value <= 0) {
    actionError.value = "စျေးနှုန်း မှန်မှန်ထည့်ပါ";
    return;
  }
  if (video.currency === "MMK" && value % 300 !== 0) return; // alert + chips already showing
  void runAction(video.id, async () => {
    await setAccess(video.id, { access: "paid", price: value });
    cancelAccessPrice();
  });
}

// D130: move a room video to Extra. Extra shows only under the profile while
// Offline (below the 3 buttons) — it must never take the room main place.
const moveExtraId = ref<string | null>(null);
const moveExtraTokens = ref<number | string>("");

function canMoveToExtra(video: AdminVideo): boolean {
  return (
    video.kind !== "extra" &&
    !!video.profileId &&
    video.access !== "free" &&
    video.ticketTokens === null
  );
}

/** Derived token price when the MMK price is an exact 300 multiple, else null. */
function derivedExtraTokens(video: AdminVideo): number | null {
  return video.currency === "MMK" && video.price % 300 === 0 && video.price >= 300
    ? video.price / 300
    : null;
}

function startMoveToExtra(video: AdminVideo) {
  moveExtraId.value = video.id;
  moveExtraTokens.value = "";
  if (derivedExtraTokens(video) === null) {
    void nextTick(() => document.getElementById(`move-extra-${video.id}`)?.focus());
  }
}

function cancelMoveToExtra() {
  moveExtraId.value = null;
  moveExtraTokens.value = "";
}

function confirmMoveToExtra(video: AdminVideo) {
  const derived = derivedExtraTokens(video);
  let tokenPrice: number | undefined;
  if (derived === null) {
    const value = toInt(moveExtraTokens.value);
    if (value === null || value < 1 || value > 1000) {
      actionError.value = "Extra စျေးကို token (1–1000) မှန်မှန်ထည့်ပါ";
      return;
    }
    tokenPrice = value;
  }
  void runAction(video.id, async () => {
    await moveVideoToExtra(video.id, tokenPrice);
    cancelMoveToExtra();
    actionOk.value = "🎞 Extra ထဲ ရွှေ့ပြီးပြီ — profile Offline ဖြစ်ချိန်မှာ ခလုတ် ၃ ခုအောက်မှာ ပြမယ်";
  });
}

function canPublish(video: AdminVideo): boolean {
  return video.isPublished || video.displayStatus === "ready";
}

function durationLabel(video: AdminVideo): string {
  return video.previewBytes > 0 ? `${video.durationSec}s` : "—";
}

// ----- per-video glass logo overlay (0010) -----
interface LogoDraft {
  widthPct: number;
  heightPct: number;
  opacity: number;
  bottomPct: number;
  rightPct: number;
}
interface LogoFeedback {
  text: string;
  ok: boolean;
}

/** Video id whose logo panel is open (one at a time). */
const expandedLogoId = ref<string | null>(null);
/** Slider drafts keyed by video id — the 10s list poll never touches these. */
const logoDrafts = ref<Record<string, LogoDraft>>({});
/** Poster blob URLs keyed by video id; null = fetched, no poster yet. */
const logoPosterUrls = ref<Record<string, string | null>>({});
/** Natural poster dimensions keyed by video id, captured on img load so the
 *  preview box can take the poster's true aspect ratio (full frame, no crop). */
const logoPosterDims = ref<Record<string, { w: number; h: number }>>({});
const logoPosterBusy = ref<string | null>(null);
const logoSaving = ref<string | null>(null);
const logoFeedbacks = ref<Record<string, LogoFeedback>>({});

function draftFromVideo(video: AdminVideo): LogoDraft {
  return {
    widthPct: video.logoWidthPct ?? 28,
    heightPct: video.logoHeightPct ?? 13,
    opacity: video.logoOpacity ?? 1,
    bottomPct: video.logoBottomPct ?? 4,
    rightPct: video.logoRightPct ?? 3.5,
  };
}

function onPosterLoad(videoId: string, event: Event) {
  const img = event.target as HTMLImageElement;
  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
    logoPosterDims.value = {
      ...logoPosterDims.value,
      [videoId]: { w: img.naturalWidth, h: img.naturalHeight },
    };
  }
}

/** Preview box = the poster's true frame (processor posters are the full
 *  native frame, never cropped): natural aspect ratio, height capped at
 *  430px with centered width so very tall posters stay usable. Falls back
 *  to 16/9 before the poster loads / when there is none yet. */
function logoPreviewStyle(video: AdminVideo) {
  const dims = logoPosterDims.value[video.id];
  if (!dims) return { aspectRatio: "16 / 9" };
  return {
    aspectRatio: `${dims.w} / ${dims.h}`,
    width: `min(100%, ${Math.round(430 * (dims.w / dims.h))}px)`,
    maxHeight: "430px",
    marginInline: "auto",
  };
}

function logoDraftOf(video: AdminVideo): LogoDraft {
  return logoDrafts.value[video.id] ?? draftFromVideo(video);
}

function logoFeedbackOf(video: AdminVideo): LogoFeedback | null {
  return logoFeedbacks.value[video.id] ?? null;
}

async function toggleLogoPanel(video: AdminVideo) {
  if (expandedLogoId.value === video.id) {
    expandedLogoId.value = null;
    return;
  }
  expandedLogoId.value = video.id;
  if (!logoDrafts.value[video.id]) {
    logoDrafts.value = { ...logoDrafts.value, [video.id]: draftFromVideo(video) };
  }
  await ensurePoster(video);
}

/** Fetches the admin poster preview once per video (shared by the logo and watermark panels). */
async function ensurePoster(video: AdminVideo) {
  if (logoPosterUrls.value[video.id] === undefined && logoPosterBusy.value !== video.id) {
    logoPosterBusy.value = video.id;
    try {
      const url = await fetchVideoPosterObjectUrl(video.id);
      logoPosterUrls.value = { ...logoPosterUrls.value, [video.id]: url };
    } catch (err) {
      if (!handle401(err)) actionError.value = humanError(err);
    } finally {
      logoPosterBusy.value = null;
    }
  }
}

// ----- side-alternating brand watermark (D39, worker 0016) -----
interface WmDraft {
  opacity: number;
  logoPct: number;
  urlPct: number;
  /** Save these values as the default for every video that follows it (all future uploads too). */
  saveAsDefault: boolean;
}

/** Video id whose watermark panel is open (one at a time). */
const expandedWmId = ref<string | null>(null);
/** Slider drafts keyed by video id — the 10s list poll never touches these. */
const wmDrafts = ref<Record<string, WmDraft>>({});
const wmSaving = ref<string | null>(null);
const wmFeedbacks = ref<Record<string, LogoFeedback>>({});

function wmDraftFromVideo(video: AdminVideo): WmDraft {
  const w = video.watermark;
  return {
    opacity: w?.opacity ?? 0.18,
    logoPct: w?.logoPct ?? 22,
    urlPct: w?.urlPct ?? 3,
    saveAsDefault: false,
  };
}

function wmDraftOf(video: AdminVideo): WmDraft {
  return wmDrafts.value[video.id] ?? wmDraftFromVideo(video);
}

async function toggleWmPanel(video: AdminVideo) {
  if (expandedWmId.value === video.id) {
    expandedWmId.value = null;
    return;
  }
  expandedWmId.value = video.id;
  if (!wmDrafts.value[video.id]) {
    wmDrafts.value = { ...wmDrafts.value, [video.id]: wmDraftFromVideo(video) };
  }
  await ensurePoster(video);
}

async function saveWatermark(video: AdminVideo) {
  const draft = wmDrafts.value[video.id];
  if (!draft || wmSaving.value === video.id) return;
  wmSaving.value = video.id;
  delete wmFeedbacks.value[video.id];
  const asDefault = draft.saveAsDefault;
  try {
    const { video: saved } = await patchWatermark(video.id, { ...draft });
    const i = videos.value.findIndex((v) => v.id === saved.id);
    if (i >= 0) videos.value[i] = saved;
    let drafts = { ...wmDrafts.value, [saved.id]: wmDraftFromVideo(saved) };
    if (asDefault) {
      // Every video that follows the default just changed: refresh the list and drop
      // their stale drafts (custom videos keep theirs, they did not move).
      await loadVideos(true);
      drafts = Object.fromEntries(
        Object.entries(drafts).filter(
          ([id]) => id === saved.id || videos.value.find((v) => v.id === id)?.watermark?.custom,
        ),
      );
    }
    wmDrafts.value = drafts;
    wmFeedbacks.value = {
      ...wmFeedbacks.value,
      [saved.id]: {
        text: asDefault
          ? "Default အဖြစ် သိမ်းပြီးပြီ — နောက် video တွေ auto သုံးမယ်"
          : "ဒီ video အတွက်ပဲ သိမ်းပြီးပြီ",
        ok: true,
      },
    };
  } catch (err) {
    if (!handle401(err)) {
      wmFeedbacks.value = {
        ...wmFeedbacks.value,
        [video.id]: { text: humanError(err), ok: false },
      };
    }
  } finally {
    wmSaving.value = null;
  }
}

async function saveLogo(video: AdminVideo) {
  const draft = logoDrafts.value[video.id];
  if (!draft || logoSaving.value === video.id) return;
  logoSaving.value = video.id;
  delete logoFeedbacks.value[video.id];
  try {
    const { video: saved } = await patchLogoOverlay(video.id, { ...draft });
    const i = videos.value.findIndex((v) => v.id === saved.id);
    if (i >= 0) videos.value[i] = saved;
    logoDrafts.value = { ...logoDrafts.value, [saved.id]: draftFromVideo(saved) };
    logoFeedbacks.value = {
      ...logoFeedbacks.value,
      [saved.id]: { text: "သိမ်းပြီးပြီ", ok: true },
    };
  } catch (err) {
    if (!handle401(err)) {
      logoFeedbacks.value = {
        ...logoFeedbacks.value,
        [video.id]: { text: humanError(err), ok: false },
      };
    }
  } finally {
    logoSaving.value = null;
  }
}

onMounted(() => {
  void loadMe();
  pollTimer = window.setInterval(() => {
    if (meState.value === "ok" && !uploading.value) void loadVideos(true);
  }, 10000);
});

onUnmounted(() => {
  if (pollTimer !== undefined) window.clearInterval(pollTimer);
  for (const url of Object.values(logoPosterUrls.value)) {
    if (url) URL.revokeObjectURL(url);
  }
});
</script>

<template>
  <div class="page">
    <header class="topbar">
      <div class="brand">Private School</div>
      <div class="topbar-actions">
        <span class="chip">Admin</span>
        <button
          v-if="meState === 'ok'"
          class="btn btn-ghost btn-small"
          type="button"
          @click="doLogout"
        >
          Logout
        </button>
      </div>
    </header>

    <!-- identity states -->
    <div v-if="meState === 'loading'" class="center-state">
      <p class="hint">Checking…</p>
    </div>

    <div v-else-if="meState === 'login'" class="center-state">
      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="4" y="10" width="16" height="11" rx="3" />
        <path d="M8 10V7a4 4 0 0 1 8 0v1" />
        <circle cx="12" cy="15.5" r="1.6" fill="currentColor" stroke="none" />
      </svg>
      <h2 class="section-title" style="margin-top: 0">Dashboard Login</h2>
      <p class="hint">Password ထည့်ပါ — session က 12 နာရီ အသက်ရှင်မယ်</p>
      <form class="login-form card" @submit.prevent="submitLogin">
        <div class="field">
          <label for="password">Password</label>
          <input
            id="password"
            v-model="password"
            class="input"
            type="password"
            autocomplete="current-password"
            placeholder="••••••••"
            :disabled="loginBusy"
          />
        </div>
        <p v-if="loginErr" class="error-text">{{ loginErr }}</p>
        <button class="btn btn-primary btn-block" type="submit" :disabled="loginBusy || !password">
          <span v-if="loginBusy" class="spinner" aria-hidden="true"></span>
          <span>{{ loginBusy ? "Logging in…" : "Login" }}</span>
        </button>
      </form>
    </div>

    <div v-else-if="meState === 'error'" class="center-state">
      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 3 2.5 20h19L12 3Z" />
        <path d="M12 10v4" />
        <circle cx="12" cy="17.2" r="0.6" fill="currentColor" stroke="none" />
      </svg>
      <h2 class="section-title" style="margin-top: 0">ချိတ်ဆက် မရသေးဘူး</h2>
      <p class="error-text">{{ meError }}</p>
      <button class="btn btn-primary" type="button" @click="loadMe">ထပ်ကြိုးစားရန်</button>
    </div>

    <template v-else>
      <div v-if="me?.dev" class="chip chip-lime" style="margin-bottom: 8px">Dev mode — login bypass</div>

      <!-- Pending payments: confirm / reject (D33) -->
      <PaymentsQueue @unauthorized="handle401(new ApiError(401, 'unauthorized', ''))" />

      <!-- D58: tabs. Payments stay above them on purpose: a pending payment times out in 10 minutes. -->
      <div class="tab-bar" role="tablist">
        <button
          type="button"
          role="tab"
          class="preset"
          :class="{ 'preset-on': tab === 'content' }"
          :aria-selected="tab === 'content'"
          @click="selectTab('content')"
        >
          Content
        </button>
        <button
          type="button"
          role="tab"
          class="preset"
          :class="{ 'preset-on': tab === 'profiles' }"
          :aria-selected="tab === 'profiles'"
          @click="selectTab('profiles')"
        >
          👤 Profiles
        </button>
        <button
          type="button"
          role="tab"
          class="preset"
          :class="{ 'preset-on': tab === 'pre' }"
          :aria-selected="tab === 'pre'"
          @click="selectTab('pre')"
        >
          Pre Profile
        </button>
        <button
          type="button"
          role="tab"
          class="preset"
          :class="{ 'preset-on': tab === 'ticket' }"
          :aria-selected="tab === 'ticket'"
          @click="selectTab('ticket')"
        >
          🎟️ Ticket Show
        </button>
        <button
          type="button"
          role="tab"
          class="preset"
          :class="{ 'preset-on': tab === 'showtime' }"
          :aria-selected="tab === 'showtime'"
          @click="selectTab('showtime')"
        >
          🕘 Showtime
        </button>
        <button
          type="button"
          role="tab"
          class="preset"
          :class="{ 'preset-on': tab === 'lineup' }"
          :aria-selected="tab === 'lineup'"
          @click="selectTab('lineup')"
        >
          🔥 Lineup
        </button>
        <button
          type="button"
          role="tab"
          class="preset"
          :class="{ 'preset-on': tab === 'payment' }"
          :aria-selected="tab === 'payment'"
          @click="selectTab('payment')"
        >
          Payment
        </button>
        <button
          type="button"
          role="tab"
          class="preset"
          :class="{ 'preset-on': tab === 'users' }"
          :aria-selected="tab === 'users'"
          @click="selectTab('users')"
        >
          Users
        </button>
        <button
          type="button"
          role="tab"
          class="preset"
          :class="{ 'preset-on': tab === 'tracking' }"
          :aria-selected="tab === 'tracking'"
          @click="selectTab('tracking')"
        >
          Tracking
        </button>
        <button
          type="button"
          role="tab"
          class="preset"
          :class="{ 'preset-on': tab === 'support' }"
          :aria-selected="tab === 'support'"
          @click="selectTab('support')"
        >
          💬 Support
        </button>
        <button
          type="button"
          role="tab"
          class="preset"
          :class="{ 'preset-on': tab === 'botstats' }"
          :aria-selected="tab === 'botstats'"
          @click="selectTab('botstats')"
        >
          📊 Bot Stats
        </button>
      </div>

      <PreProfilePanel
        v-show="tab === 'pre'"
        :active="tab === 'pre'"
        :profiles="profiles"
        :videos="videos"
        :uploading="uploading"
        @saved="mergeProfile"
        @upload="uploadIntoProfile"
        @unauthorized="handle401(new ApiError(401, 'unauthorized', ''))"
      />
      <UsersPanel
        v-if="seenTabs.users"
        v-show="tab === 'users'"
        :active="tab === 'users'"
        @unauthorized="handle401(new ApiError(401, 'unauthorized', ''))"
      />
      <TrackingPanel
        v-if="seenTabs.tracking"
        v-show="tab === 'tracking'"
        :active="tab === 'tracking'"
        @unauthorized="handle401(new ApiError(401, 'unauthorized', ''))"
      />
      <SupportPanel
        v-if="seenTabs.support"
        v-show="tab === 'support'"
        :active="tab === 'support'"
        @unauthorized="handle401(new ApiError(401, 'unauthorized', ''))"
      />
      <BotStatsPanel
        v-if="seenTabs.botstats"
        v-show="tab === 'botstats'"
        :active="tab === 'botstats'"
        @unauthorized="handle401(new ApiError(401, 'unauthorized', ''))"
      />

      <!-- D129: Profiles tab link tree -->
      <div v-show="tab === 'profiles'">
        <h2 class="section-title">👤 Profiles</h2>
        <div class="card">
          <input v-model="profileSearch" class="input" type="search" placeholder="🔍 Search profile…" aria-label="Search profile" style="margin-bottom: 12px" />
          <p v-if="!shownProfiles.length" class="hint">Profile မတွေ့ပါ</p>
          <div
            v-for="p in shownProfiles"
            :key="p.id"
            style="border-radius: 16px; padding: 13px 15px; margin-bottom: 9px; border: 1.5px solid"
            :style="{
              background: expandedProfileId === p.id ? 'rgba(236,72,153,0.14)' : 'rgba(255,255,255,0.05)',
              borderColor: expandedProfileId === p.id ? '#f472b6' : 'rgba(255,255,255,0.12)',
            }"
          >
            <button
              type="button"
              style="display: flex; align-items: center; gap: 12px; width: 100%; background: none; border: none; color: inherit; cursor: pointer; text-align: left; padding: 0"
              @click="expandedProfileId = expandedProfileId === p.id ? '' : p.id"
            >
              <img v-if="profilePicAbsUrl(p)" :src="profilePicAbsUrl(p) as string" alt="" style="width: 44px; height: 44px; border-radius: 50%; object-fit: cover; flex: none" />
              <span v-else style="width: 44px; height: 44px; border-radius: 50%; flex: none; display: flex; align-items: center; justify-content: center; background: rgba(255,255,255,0.1); font-weight: 800">{{ [...p.name][0] ?? "?" }}</span>
              <span style="flex: 1; min-width: 0">
                <span style="display: block; font-weight: 900; font-size: 16px">{{ p.name }}<span v-if="p.isPre" class="hint"> · Pre</span></span>
                <span class="hint" style="display: block; margin-top: 2px">{{ profileSummary(p) }}</span>
              </span>
              <span style="font-size: 18px; color: #f9a8d4">{{ expandedProfileId === p.id ? "▾" : "▸" }}</span>
            </button>
            <div v-if="expandedProfileId === p.id" style="margin: 12px 0 2px 22px; padding-left: 16px; border-left: 2px solid rgba(244,114,182,0.45)">
              <div v-for="node in [
                ['🎬 Room Videos', `${profileVideos(p, 'room').filter(v => v.isPublished).length} published / ${p.roomVideos ?? profileVideos(p, 'room').length} total${tokenRange(profileVideos(p, 'room'), false)}`],
                ['🎞 Extra Videos', `${p.extraVideos ?? profileVideos(p, 'extra').length}${tokenRange(profileVideos(p, 'extra'), true)} · hover 3s`],
                ['📷 Extra Photos', `${p.extraPhotos ?? 0}`],
                ['🖼 Profile Pic / Background', `${p.picUrl ? 'pic ✓' : 'pic —'} / ${p.bgUrl ? 'bg ✓' : 'bg —'}`],
                ['🕘 Showtime', p.showtimeMin !== null ? fmtShowtime(p.showtimeMin) + ' daily' : '—'],
                ['💬 Bio / Off-Show', `${p.bio ? 'bio set' : 'no bio'} · last seen ${lastSeenText(p)}`],
              ]" :key="node[0]" style="display: flex; justify-content: space-between; gap: 10px; padding: 9px 12px; border-radius: 12px; background: rgba(255,255,255,0.05); margin-bottom: 7px">
                <span style="font-weight: 800; font-size: 14px">{{ node[0] }}</span>
                <span class="hint" style="text-align: right">{{ node[1] }}</span>
              </div>
              <div style="display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap">
                <button type="button" class="btn btn-secondary btn-small" @click="uploadIntoProfile(p.id)">+ Room Video</button>
                <button type="button" class="btn btn-secondary btn-small" @click="openExtraForProfile(p.id)">+ Extra 🎬📷</button>
                <button type="button" class="btn btn-secondary btn-small" @click="editProfileFromTree(p)">✏️ Edit pic/bg</button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div v-show="tab === 'showtime'">
        <h2 class="section-title">🕘 Showtime (နေ့တိုင်း · Asia/Yangon)</h2>
        <div class="card">
          <span class="hint">
            Profile တစ်ခုချင်းရဲ့ show စမယ့်အချိန်ကို သတ်မှတ်ပါ။ Lounge Tonight မှာ countdown ပေါ်ပြီး
            Remind Me နှိပ်ထားသူတွေကို အချိန်နီးရင် bot က အကြောင်းကြားမယ်။
            အချိန်က နေ့တိုင်း အလိုအလျောက် repeat ဖြစ်တယ်။ မသတ်မှတ်ထားရင် ဘာမှမပေါ်ပါ။
          </span>
          <p v-if="showtimeMsg" class="success-text">{{ showtimeMsg }}</p>
          <p v-if="showtimeErr" class="error-text" role="alert">{{ showtimeErr }}</p>
          <div
            v-for="profile in profiles"
            :key="profile.id"
            style="display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid rgba(255,255,255,0.08); flex-wrap: wrap"
          >
            <img
              v-if="profile.picUrl"
              :src="absUrl(profile.picUrl) as string"
              alt=""
              style="width: 44px; height: 44px; border-radius: 50%; object-fit: cover; flex: none"
            />
            <div
              v-else
              style="width: 44px; height: 44px; border-radius: 50%; flex: none; display: flex; align-items: center; justify-content: center; background: rgba(255,255,255,0.1); font-weight: 800"
            >
              {{ profile.name.slice(0, 1) }}
            </div>
            <div style="flex: 1; min-width: 120px">
              <div style="font-weight: 800">{{ profile.name }}</div>
              <div class="hint">လက်ရှိ: {{ fmtShowtime(profile.showtimeMin) }}</div>
            </div>
            <input
              class="input"
              type="time"
              :value="showtimeValue(profile)"
              :disabled="showtimeBusyId !== ''"
              style="max-width: 150px"
              @input="showtimeInputs[profile.id] = ($event.target as HTMLInputElement).value"
            />
            <button
              type="button"
              class="btn btn-secondary btn-small"
              :disabled="showtimeBusyId !== '' || !showtimeValue(profile)"
              @click="saveShowtimeRow(profile)"
            >
              သိမ်းမယ်
            </button>
            <button
              v-if="profile.showtimeMin !== null"
              type="button"
              class="btn btn-secondary btn-small"
              :disabled="showtimeBusyId !== ''"
              @click="saveShowtimeRow(profile, true)"
            >
              Clear
            </button>
          </div>
          <p v-if="profiles.length === 0" class="hint">Profile မရှိသေးပါ။</p>
        </div>
      </div>

      <div v-show="tab === 'lineup'">
        <h2 class="section-title">🔥 Daily Lineup<span v-if="lineupState"> · {{ lineupState.day }} · {{ lineupState.count }} rooms</span></h2>
        <div class="card">
          <span class="hint">
            တစ်နေ့ကို lineup တစ်ခုတည်း — user အားလုံး အတူတူ မြင်ရတယ်။ အားအနည်းဆုံး room တွေ
            နေ့တိုင်း အလိုအလျောက် လဲပြီး နားထားတဲ့ room တွေ ဝင်လာမယ် (score = pay×10 + view×3 + tap)။
            ည ၇ နာရီမှာ bot က broadcast ပို့မယ်။
          </span>
          <p v-if="lineupMsg" class="success-text">{{ lineupMsg }}</p>
          <p v-if="lineupErr" class="error-text" role="alert">{{ lineupErr }}</p>
          <div style="display: flex; gap: 10px; flex-wrap: wrap; margin: 12px 0">
            <button type="button" class="btn btn-secondary btn-small" :disabled="lineupBusy" @click="loadLineup">↻ Refresh</button>
            <button type="button" class="btn btn-primary btn-small" :disabled="lineupBusy" @click="doBroadcast(false)">📣 Broadcast now</button>
            <button type="button" class="btn btn-secondary btn-small" :disabled="lineupBusy" @click="doTestBroadcast">🧪 Test to Admin</button>
            <button type="button" class="btn btn-secondary btn-small" :disabled="lineupBusy" @click="doBroadcast(true)">Force re-send</button>
          </div>
          <p v-if="lineupState?.broadcast" class="hint">
            Broadcast: ပို့ပြီး {{ lineupState.broadcast.sent_count }} · မရောက် {{ lineupState.broadcast.failed_count }}
            <span v-if="lineupState.broadcast.finished_at">· ပြီးပြီ</span><span v-else>· ဆက်ပို့နေဆဲ</span>
          </p>
          <p v-else class="hint">ဒီနေ့ broadcast မပို့ရသေးပါ။</p>
          <h3 style="margin: 16px 0 4px">ဒီနေ့ Lineup</h3>
          <div
            v-for="room in lineupState?.lineup ?? []"
            :key="room.profileId"
            style="display: flex; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid rgba(255,255,255,0.08); flex-wrap: wrap"
          >
            <img v-if="room.picUrl" :src="absUrl(room.picUrl) as string" alt="" style="width: 44px; height: 44px; border-radius: 50%; object-fit: cover; flex: none" />
            <div style="flex: 1; min-width: 160px">
              <div style="font-weight: 800">{{ room.name }} <span v-if="room.isNew" style="color: #a3e635; font-size: 12px">NEW</span></div>
              <div class="hint">
                မနေ့ score {{ room.yesterday.score }} (pay {{ room.yesterday.pays }} · view {{ room.yesterday.views }} · tap {{ room.yesterday.taps }})
                · ဒီနေ့ score {{ room.today.score }} (pay {{ room.today.pays }} · view {{ room.today.views }} · tap {{ room.today.taps }})
              </div>
            </div>
            <select v-model="swapChoice[room.profileId]" class="input" style="max-width: 180px" :disabled="lineupBusy">
              <option value="">လဲမယ့် room ရွေးပါ</option>
              <option v-for="cand in lineupState?.pool ?? []" :key="cand.profileId" :value="cand.profileId">{{ cand.name }}</option>
            </select>
            <button type="button" class="btn btn-secondary btn-small" :disabled="lineupBusy || !swapChoice[room.profileId]" @click="doSwap(room.profileId)">Swap</button>
          </div>
          <h3 style="margin: 16px 0 4px">နားနေတဲ့ Rooms (pool)</h3>
          <div
            v-for="room in lineupState?.pool ?? []"
            :key="room.profileId"
            style="display: flex; align-items: center; gap: 12px; padding: 10px 0; border-bottom: 1px solid rgba(255,255,255,0.08)"
          >
            <img v-if="room.picUrl" :src="absUrl(room.picUrl) as string" alt="" style="width: 36px; height: 36px; border-radius: 50%; object-fit: cover; flex: none" />
            <div style="flex: 1">
              <div style="font-weight: 700">{{ room.name }}</div>
              <div class="hint">မနေ့ score {{ room.yesterday.score }} · ဒီနေ့ score {{ room.today.score }}</div>
            </div>
          </div>
          <p v-if="lineupState && lineupState.lineup.length === 0" class="hint">Lineup မရှိသေးပါ (On Show ပိတ်ထားတာ ဖြစ်နိုင်တယ်)။</p>
        </div>
      </div>

      <div v-show="tab === 'content' || tab === 'ticket'">
      <!-- On Show rooms: global daily lineup (D126) -->
      <h2 class="section-title">On Show rooms</h2>
      <div class="card">
        <label class="wm-default">
          <input v-model="onShowDraft.enabled" type="checkbox" :disabled="onShowBusy" />
          <span>
            On Show စနစ် ဖွင့်မည်
            <small>ပိတ်ရင် room အားလုံး ပွင့်နေမယ်၊ On Show အမှတ်အသားလည်း မပြတော့ဘူး</small>
          </span>
        </label>
        <div class="field">
          <label for="on-show-count">တစ်နေ့ Lineup မှာ ပါမယ့် room အရေအတွက် (X)</label>
          <input
            id="on-show-count"
            v-model.number="onShowDraft.count"
            class="input"
            type="number"
            min="1"
            max="50"
            step="1"
            inputmode="numeric"
            :disabled="onShowBusy || !onShowDraft.enabled"
          />
          <p v-if="!onShowCountValid" class="hint">1 ကနေ 50 ကြား ကိန်းပြည့် ထည့်ပါ</p>
          <p v-else-if="onShowSaved" class="hint">
            အခု video ပါတဲ့ room {{ onShowSaved.rooms }} ခု ရှိတယ်၊ နေ့တိုင်း lineup အသစ် auto ဖြစ်မယ် (Lineup tab မှာ ကြည့်ပါ)
          </p>
        </div>
        <p v-if="onShowErr" class="error-text" role="alert">{{ onShowErr }}</p>
        <p v-if="onShowMsg" class="success-text">{{ onShowMsg }}</p>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="onShowBusy || !onShowDirty || !onShowCountValid"
          @click="saveOnShowSettings"
        >
          <span v-if="onShowBusy" class="spinner" aria-hidden="true"></span>
          သိမ်းမယ်
        </button>
      </div>

      <!-- All-Access Pass price (D120): 24h, all paid shows, ticket excluded -->
      <h2 class="section-title">👑 All-Access Pass</h2>
      <div class="card">
        <div class="field">
          <label for="pass-price">Pass စျေး (token) — 24 နာရီ၊ paid show အားလုံး (Ticket Show မပါ)</label>
          <input
            id="pass-price"
            v-model.number="passDraft"
            class="input"
            type="number"
            min="1"
            max="10000"
            step="1"
            inputmode="numeric"
            :disabled="passBusy"
          />
          <p v-if="!passValid" class="hint">1 ကနေ 10000 ကြား ကိန်းပြည့် ထည့်ပါ</p>
        </div>
        <p v-if="passErr" class="error-text" role="alert">{{ passErr }}</p>
        <p v-if="passMsg" class="success-text">{{ passMsg }}</p>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="passBusy || !passDirty || !passValid"
          @click="savePassSettings"
        >
          <span v-if="passBusy" class="spinner" aria-hidden="true"></span>
          သိမ်းမယ်
        </button>
      </div>

      <!-- More Boost price (D141; D142 fullscreen+sound free), tokens -->
      <h2 class="section-title">🔴 More Token Prices</h2>
      <div class="card">
        <div class="field">
          <label>More tab Boost စျေး (token) — Boost က grid ထိပ် 1 နာရီ pin၊ Fullscreen+Sound က free</label>
          <div style="display: flex; gap: 8px; flex-wrap: wrap">
            <label
              v-for="field in MORE_FIELDS"
              :key="field.key"
              style="display: flex; flex-direction: column; gap: 4px; font-size: 12px"
            >
              {{ field.label }}
              <input
                v-model.number="moreDraft[field.key]"
                class="input"
                style="width: 96px"
                type="number"
                min="1"
                max="10000"
                step="1"
                inputmode="numeric"
                :disabled="moreBusy"
              />
            </label>
          </div>
          <p v-if="!moreValid" class="hint">1 ကနေ 10000 ကြား ကိန်းပြည့် ထည့်ပါ</p>
        </div>
        <p v-if="moreErr" class="error-text" role="alert">{{ moreErr }}</p>
        <p v-if="moreMsg" class="success-text">{{ moreMsg }}</p>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="moreBusy || !moreDirty || !moreValid"
          @click="saveMoreSettings"
        >
          <span v-if="moreBusy" class="spinner" aria-hidden="true"></span>
          သိမ်းမယ်
        </button>
      </div>

      <!-- Daily Check-in streak rewards (D121): Day 1..7 tokens, 7-day cycle -->
      <h2 class="section-title">🔥 Daily Check-in</h2>
      <div class="card">
        <div class="field">
          <label>နေ့အလိုက် reward (token) — Day 1 ကနေ Day 7၊ ပြီးရင် cycle ပြန်စ</label>
          <div style="display: flex; gap: 8px; flex-wrap: wrap">
            <label
              v-for="i in 7"
              :key="i"
              style="display: flex; flex-direction: column; gap: 4px; font-size: 12px"
            >
              Day {{ i }}
              <input
                v-model.number="checkinDraft[i - 1]"
                class="input"
                style="width: 64px"
                type="number"
                min="0"
                max="100"
                step="1"
                inputmode="numeric"
                :disabled="checkinBusy"
              />
            </label>
          </div>
          <p v-if="!checkinValid" class="hint">0 ကနေ 100 ကြား ကိန်းပြည့် 7 လုံး ထည့်ပါ</p>
          <p v-else class="hint">
            တစ်ခါမှ top-up မလုပ်ဖူးသူက Day 1-3 ပဲ ရမယ်၊ Day 4+ က top-up လုပ်ဖူးမှ ပွင့်မယ်
          </p>
        </div>
        <p v-if="checkinErr" class="error-text" role="alert">{{ checkinErr }}</p>
        <p v-if="checkinMsg" class="success-text">{{ checkinMsg }}</p>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="checkinBusy || !checkinDirty || !checkinValid"
          @click="saveCheckinSettings"
        >
          <span v-if="checkinBusy" class="spinner" aria-hidden="true"></span>
          သိမ်းမယ်
        </button>
      </div>

      <!-- First Top-Up Bonus percent (D123): once per user, 100 = x2, 0 = off -->
      <h2 class="section-title">🎁 First Top-Up Bonus</h2>
      <div class="card">
        <div class="field">
          <label for="first-bonus-percent">
            ပထမဆုံး top-up bonus (%) — 100 ဆိုရင် x2၊ 0 ဆိုရင် ပိတ်ထားတယ်၊ user တစ်ယောက် တစ်ခါပဲရမယ်
          </label>
          <input
            id="first-bonus-percent"
            v-model.number="firstBonusDraft"
            class="input"
            type="number"
            min="0"
            max="500"
            step="1"
            inputmode="numeric"
            :disabled="firstBonusBusy"
          />
          <p v-if="!firstBonusValid" class="hint">0 ကနေ 500 ကြား ကိန်းပြည့် ထည့်ပါ</p>
          <p v-else class="hint">
            Membership ဝယ်တာက bonus မရဘူး၊ ဒါပေမယ့် bonus အခွင့်အရေးကိုတော့ သုံးပြီးသား ဖြစ်သွားမယ်
          </p>
        </div>
        <p v-if="firstBonusErr" class="error-text" role="alert">{{ firstBonusErr }}</p>
        <p v-if="firstBonusMsg" class="success-text">{{ firstBonusMsg }}</p>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="firstBonusBusy || !firstBonusDirty || !firstBonusValid"
          @click="saveFirstBonusSettings"
        >
          <span v-if="firstBonusBusy" class="spinner" aria-hidden="true"></span>
          သိမ်းမယ်
        </button>
      </div>

      <!-- STEP 1: profile -->
      <h2 class="section-title">၁ · Profile</h2>
      <div id="profile-panel" class="card" @paste="onProfilePanelPaste">
        <div class="field">
          <label for="profile-select">Profile ရွေးပါ</label>
          <select
            id="profile-select"
            v-model="selectedProfileId"
            class="input"
            :disabled="profileBusy || uploading || extraBusy"
          >
            <option value="">Unassigned (All Videos အောက်မှာ ပေါ်မယ်)</option>
            <option v-for="p in profiles" :key="p.id" :value="p.id">{{ p.name }}</option>
          </select>
        </div>

        <div v-if="legacyPicProfiles.length" class="optimize-box">
          <button
            type="button"
            class="btn btn-secondary btn-small"
            :disabled="optimizeBusy || profileBusy"
            title="ပုံဟောင်းတွေကို WebP (အသေးစား) အဖြစ် တစ်ခါတည်း ပြောင်းမယ်။ ပြီးရင် ဒီခလုတ် ပျောက်သွားမယ်"
            @click="optimizeAllPics"
          >
            <span v-if="optimizeBusy" class="spinner" aria-hidden="true"></span>
            ပုံဟောင်း {{ legacyPicProfiles.length }} ခု WebP ပြောင်းမယ်
          </button>
          <span v-if="optimizeStatus" class="hint">{{ optimizeStatus }}</span>
        </div>

        <div v-if="selectedProfile" class="profile-selected">
          <img
            v-if="profilePicAbsUrl(selectedProfile)"
            :src="profilePicAbsUrl(selectedProfile) as string"
            :alt="selectedProfile.name"
            class="profile-thumb"
          />
          <span v-else class="profile-thumb profile-thumb-empty" aria-hidden="true">
            {{ [...selectedProfile.name][0] ?? "?" }}
          </span>
          <div class="profile-selected-info">
            <strong>{{ selectedProfile.name }}</strong>
            <span class="hint"
              >ဒီ profile အောက်မှာ video upload လုပ်မယ်<span v-if="selectedProfile.label">
                ·
                {{
                  selectedProfile.label === "ai-generation"
                    ? "AI-Generation"
                    : selectedProfile.label === "honors"
                      ? "Honors"
                      : "Classic"
                }}</span
              ></span
            >
          </div>
          <div class="pic-btns">
            <button
              type="button"
              class="btn btn-secondary btn-small"
              :disabled="profileBusy || uploading"
              @click="replacePicInput?.click()"
            >
              ပုံပြောင်း
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-small"
              :disabled="profileBusy || uploading"
              title="ပုံကို copy လုပ်ပြီး ဒီခလုတ်နှိပ်ရင် ချက်ချင်း ပြောင်းမယ်"
              @click="pasteReplacePic"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="14" height="16" rx="3" /><path d="M9 5V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1" /></svg>
              Clipboard
            </button>
          </div>
          <input ref="replacePicInput" type="file" accept="image/*" hidden @change="onReplacePic" />
        </div>

        <div v-if="selectedProfile" class="field" style="margin-top: 16px">
          <label>Background ပုံ (Last Show card)</label>
          <img v-if="selectedProfile.bgUrl" :src="absUrl(selectedProfile.bgUrl) as string" alt="Background" style="max-width: 160px; border-radius: 14px" />
          <div class="pic-tools">
            <button type="button" class="btn btn-secondary btn-small" :disabled="profileBusy || uploading" @click="setBackground(readClipboardImage)">Paste</button>
            <button type="button" class="btn btn-secondary btn-small" :disabled="profileBusy || uploading" @click="bgInput?.click()">ဖိုင်ရွေး</button>
          </div>
          <input ref="bgInput" type="file" accept="image/*" hidden @change="onBgPicked" />
        </div>

        <div class="field" style="margin-top: 16px">
          <label for="new-profile-name">Profile အသစ် အမည်</label>
          <input
            id="new-profile-name"
            v-model="newProfileName"
            class="input"
            type="text"
            maxlength="100"
            placeholder="ဥပမာ Kate"
            autocomplete="off"
            :disabled="profileBusy"
            @keyup.enter.prevent="submitNewProfile"
          />
        </div>

        <div class="field">
          <label for="new-profile-label">Label</label>
          <select
            id="new-profile-label"
            v-model="newProfileLabel"
            class="input"
            :disabled="profileBusy"
          >
            <option value="">Unlabeled</option>
            <option value="ai-generation">AI-Generation</option>
            <option value="classic">Classic</option>
            <option value="honors">Honors</option>
          </select>
        </div>

        <div class="field">
          <button
            type="button"
            class="filepick"
            :disabled="profileBusy"
            @click="newProfilePicInput?.click()"
          >
            <span class="filepick-name">
              {{ newProfilePic ? `${newProfilePic.name} · ${formatSize(newProfilePic.size)}` : "Profile ပုံ ရွေးပါ (optional)" }}
            </span>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 16V4" />
              <path d="m6 10 6-6 6 6" />
              <path d="M4 20h16" />
            </svg>
          </button>
          <input
            id="new-profile-pic"
            ref="newProfilePicInput"
            type="file"
            accept="image/*"
            hidden
            @change="onNewProfilePicChange"
          />
          <div class="pic-tools">
            <button
              type="button"
              class="btn btn-secondary btn-small"
              :disabled="profileBusy"
              @click="pasteNewPic"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="14" height="16" rx="3" /><path d="M9 5V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1" /></svg>
              Clipboard ကနေ ထည့်မယ်
            </button>
            <span class="hint">ပုံ copy လုပ်ပြီး ခလုတ်နှိပ် (သို့) ဒီ panel ထဲမှာ Ctrl+V</span>
          </div>
          <div v-if="newPicPreview" class="pic-preview">
            <img :src="newPicPreview" alt="Selected profile picture preview" class="profile-thumb" />
            <button
              type="button"
              class="btn btn-secondary btn-small"
              :disabled="profileBusy"
              @click="newProfilePic = null"
            >
              ဖယ်ရန်
            </button>
          </div>
        </div>

        <p v-if="profileErr" class="error-text">{{ profileErr }}</p>
        <p v-if="profileMsg" class="success-text">{{ profileMsg }}</p>
        <button
          type="button"
          class="btn btn-secondary btn-block"
          :disabled="profileBusy || !newProfileName.trim()"
          @click="submitNewProfile"
        >
          <span v-if="profileBusy" class="spinner" aria-hidden="true"></span>
          <span>Profile ဖန်တီး</span>
        </button>
      </div>

      <!-- D105: extra media for the selected profile (Off Show tabs) -->
      <div v-if="selectedProfile && !isTicket" id="extra-panel">
        <ExtraMediaPanel
          :profile="selectedProfile"
          :videos="videos"
          :uploading="uploading"
          @unauthorized="handle401(new ApiError(401, 'unauthorized', ''))"
          @busy="extraBusy = $event"
          @refresh-videos="loadVideos(true)"
        />
      </div>

      <!-- STEP 2: video -->
      <h2 class="section-title">၂ · {{ isTicket ? "🎟️ Ticket Show Video Upload" : "🏠 Room Video (အဓိက Show) Upload" }}</h2>
      <form id="upload-form" class="card" @submit.prevent="submit">
        <!-- D130: this form makes the Room MAIN video. Extra goes through the Extra panel. -->
        <div v-if="!isTicket" class="form-warning">
          <p>
            ⚠️ ဒီ form က <strong>Room အဓိက video</strong> ဖြစ်သွားမယ် — အရင် video နေရာကို ယူသွားမယ်။
            <strong>Extra video</strong> တင်ချင်ရင် ဒီမှာ မတင်နဲ့ — Extra panel က
            <strong>"+ Add extra videos"</strong> ကနေ တင်ပါ။ Extra က profile
            <strong>Offline</strong> ဖြစ်ချိန်မှာ ခလုတ် ၃ ခုအောက်မှာပဲ ပြတယ်။
          </p>
          <button
            v-if="selectedProfile"
            type="button"
            class="btn btn-secondary btn-small"
            @click="openExtraForProfile(selectedProfile.id)"
          >
            🎞 Extra panel ကို သွားမယ်
          </button>
        </div>
        <!-- D79: last visual check that the video goes into the right profile -->
        <div v-if="selectedProfile?.markKey" class="field">
          <label>Upload ဝင်မယ့် profile: {{ selectedProfile.name }}</label>
          <MarkImage
            style="max-width: 160px"
            :profile-id="selectedProfile.id"
            :mark-key="selectedProfile.markKey"
            :alt="selectedProfile.name"
          />
        </div>
        <div class="field">
          <label for="title">Title</label>
          <input
            id="title"
            v-model="title"
            class="input"
            type="text"
            maxlength="200"
            placeholder="ဥပမာ hello Kate"
            autocomplete="off"
            :disabled="uploading"
          />
        </div>

        <div v-if="isTicket" class="field">
          <label for="ticket-tokens">Ticket (token)</label>
          <input id="ticket-tokens" v-model="ticketTokens" class="input" type="number" min="1" max="1000" :disabled="uploading" />
          <p class="hint">= {{ (Number(ticketTokens) * 300).toLocaleString() }} MMK · preview မရှိ၊ အပြည့် blur</p>
          <label class="hint" style="display: flex; gap: 8px; margin-top: 10px">
            <input v-model="consent" type="checkbox" :disabled="uploading" />
            ပါဝင်သူအားလုံး အသက်ပြည့်ပြီး သဘောတူကြောင်း အထောက်အထား ရှိပါတယ်
          </label>
        </div>

        <div v-if="!isFree && !isTicket" class="field">
          <label for="price">စျေးနှုန်း (Price)</label>
          <div class="price-row">
            <input
              id="price"
              v-model="price"
              class="input input-price"
              type="number"
              min="1"
              step="1"
              inputmode="numeric"
              placeholder="5100"
              :disabled="uploading"
            />
            <select v-model="currency" class="input" :disabled="uploading" aria-label="Currency">
              <option v-for="c in CURRENCIES" :key="c" :value="c">{{ c }}</option>
            </select>
          </div>
          <p
            v-if="currency === 'MMK' && toInt(price) !== null && (toInt(price) as number) > 0 && (toInt(price) as number) % 300 === 0"
            class="hint"
          >
            = {{ (toInt(price) as number) / 300 }} tk
          </p>
          <TokenPriceAlert
            v-if="currency === 'MMK'"
            :value="toInt(price)"
            @pick="(amount) => (price = amount)"
          />
        </div>

        <div v-if="!isFree && !isTicket" class="field">
          <label for="preview">၃ · Free preview (စက္ကန့်)</label>
          <input
            v-model.number="previewSlider"
            class="range-input"
            type="range"
            min="0"
            :max="PREVIEW_SLIDER_MAX"
            step="5"
            aria-label="Free preview seconds slider"
            :disabled="uploading"
          />
          <input
            id="preview"
            v-model="previewSec"
            class="input"
            type="number"
            min="0"
            :max="PREVIEW_MAX"
            step="1"
            inputmode="numeric"
            :disabled="uploading"
          />
          <p v-if="previewOverSlider" class="hint">
            Slider က {{ PREVIEW_SLIDER_MAX }}s ထိပဲ — number ကို သုံးမယ်
          </p>
          <div class="presets">
            <button
              v-for="p in PRESETS"
              :key="p"
              type="button"
              class="preset"
              :class="{ 'preset-on': toInt(previewSec) === p }"
              :disabled="uploading"
              @click="previewSec = p"
            >
              {{ p }}s
            </button>
          </div>
        </div>

        <div class="field">
          <label for="clip-start">၄ · Thumbnail clip (On Show ပေါ်မှာ ပြမယ်)</label>
          <input
            id="clip-start"
            v-model="clipStart"
            class="input"
            type="text"
            inputmode="text"
            autocomplete="off"
            placeholder="စတင်မယ့် စက္ကန့် (ဥပမာ 85 သို့ 1:25) — အလွတ်ထားရင် clip မပါဘူး"
            :disabled="uploading"
          />
          <p v-if="clipStartInvalid" class="hint">ဥပမာ 85 (စက္ကန့်) သို့ 1:25 (မိနစ်:စက္ကန့်) လို ရိုက်ပါ</p>
          <p v-else-if="clipStartSec !== null" class="hint">
            {{ fmtClock(clipStartSec) }} ({{ clipStartSec }}s) ကနေ {{ clipLen }} စက္ကန့် ဖြတ်မယ်
          </p>
          <div v-if="clipStartSec !== null" class="presets">
            <button
              v-for="n in CLIP_LENGTHS"
              :key="n"
              type="button"
              class="preset"
              :class="{ 'preset-on': clipLen === n }"
              :disabled="uploading"
              @click="clipLen = n"
            >
              {{ n }}s
            </button>
          </div>
        </div>

        <div class="field">
          <label for="video-label">Label</label>
          <select id="video-label" v-model="videoLabel" class="input" :disabled="uploading">
            <option value="ai-generation">AI-Generation</option>
            <option value="classic">Classic</option>
            <option value="honors">Honors</option>
          </select>
        </div>

        <div v-if="isAi" class="field">
          <label v-if="!isTicket">Access</label>
          <div v-if="!isTicket" class="presets">
            <button type="button" class="preset" :class="{ 'preset-on': access === 'paid' }" :disabled="uploading" @click="access = 'paid'">💰 Paid</button>
            <button type="button" class="preset" :class="{ 'preset-on': access === 'free' }" :disabled="uploading" @click="access = 'free'">🎁 Truly Free</button>
          </div>
          <p v-if="isFree" class="hint">ဈေး/preview မလိုဘူး။ အဆုံးထိကြည့်ပြီးရင် 24 နာရီ Off Show ဖြစ်မယ်။</p>
          <label class="hint" style="display: flex; gap: 8px; margin-top: 10px">
            <input v-model="aiDeclared" type="checkbox" :disabled="uploading" />
            <span>AI နဲ့ဖန်တီးထားတာ၊ တကယ့်လူရဲ့ရုပ် မသုံးထားဘူး၊ အသက်မပြည့်ပုံ မပါဘူး</span>
          </label>
        </div>

        <div class="field">
          <label for="file">MP4 ဖိုင်</label>
          <button
            type="button"
            class="filepick"
            :disabled="uploading"
            @click="fileInput?.click()"
          >
            <span class="filepick-name">
              {{ file ? `${file.name} · ${formatSize(file.size)}` : "MP4 ရွေးပါ" }}
            </span>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 16V4" />
              <path d="m6 10 6-6 6 6" />
              <path d="M4 20h16" />
            </svg>
          </button>
          <input
            id="file"
            ref="fileInput"
            type="file"
            accept="video/mp4,.mp4"
            hidden
            @change="onFileChange"
          />
        </div>

        <div v-if="uploading" class="progress-pill" role="progressbar" aria-label="Upload progress">
          <div
            class="progress-fill"
            :class="{ 'progress-fill-indeterminate': progress < 0 }"
            :style="progressFillStyle"
          ></div>
          <div class="progress-labels">
            <span>Uploading</span>
            <span>{{ progress >= 0 ? `${progress}%` : "…%" }}</span>
          </div>
        </div>

        <p v-if="pendingDraftId && !uploading" class="hint">
          Draft <strong>{{ pendingDraftId }}</strong> ဖန်တီးထားပြီးသား — Upload ပြန်နှိပ်ရင်
          အဲဒီ draft ကိုပဲ သုံးမယ် (title/price အပြောင်းအလဲကို ထပ်မသုံးဘူး)။
          <button type="button" class="btn btn-ghost btn-small" @click="newForm">Form အသစ်</button>
        </p>

        <p v-if="formErr" class="error-text">{{ formErr }}</p>
        <p v-if="statusMsg" class="success-text">{{ statusMsg }}</p>

        <button class="btn btn-primary btn-block" type="submit" :disabled="!canSubmit || uploading">
          <span v-if="uploading" class="spinner" aria-hidden="true"></span>
          <span v-else aria-hidden="true">↑</span>
          <span>{{ uploading ? "Uploading…" : priceLabel ? `Upload · ${priceLabel}` : "Upload" }}</span>
        </button>

        <p class="hint" style="margin-top: 14px">
          Paid window: 24 နာရီ (locked) — price ပဲ video တိုင်းမှာ ပြောင်းလို့ရတယ်။
        </p>
      </form>


      <!-- videos list -->
      <h2 class="section-title">
        Videos <span class="chip" style="margin-left: 8px">{{ shownVideos.length }}</span>
      </h2>

      <p v-if="actionError" class="error-text" style="margin-bottom: 12px">{{ actionError }}</p>
      <p v-if="actionOk" class="success-text" style="margin-bottom: 12px">{{ actionOk }}</p>
      <input ref="videoPicInput" type="file" accept="image/*" hidden @change="onVideoPicChange" />
      <input ref="videoBgInput" type="file" accept="image/*" hidden @change="onVideoBgPicked" />

      <div v-if="listError" class="card" style="margin-bottom: 12px">
        <p class="error-text">{{ listError }}</p>
        <button class="btn btn-secondary btn-small" type="button" @click="loadVideos()">ထပ်ကြိုးစားရန်</button>
      </div>

      <p v-if="videosLoading && videos.length === 0" class="hint">Loading…</p>

      <div v-else-if="videos.length === 0" class="card empty-state">
        <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="4" y="10" width="16" height="11" rx="3" />
          <path d="M8 10V7a4 4 0 0 1 8 0v1" />
        </svg>
        <p>Upload ထားတာ မရှိသေးဘူး</p>
      </div>

      <article v-for="video in shownVideos" :key="video.id" class="video-row">
        <div class="video-head">
          <div class="video-head-main">
            <div
              class="video-avatar"
              :class="{ 'video-avatar-none': !video.profileId, 'video-avatar-busy': isPicBusy(video) }"
              :title="profileNameOf(video)"
            >
              <img
                v-if="avatarSrc(video)"
                :src="avatarSrc(video) as string"
                :alt="profileNameOf(video)"
                class="video-avatar-img"
                @error="onAvatarError(avatarSrc(video))"
              />
              <span v-else class="video-avatar-letter" aria-hidden="true">{{ avatarLetter(video) }}</span>
              <span v-if="isPicBusy(video)" class="video-avatar-spin">
                <span class="spinner" aria-hidden="true"></span>
              </span>
            </div>
          <div class="video-head-text">
            <div v-if="editingTitleId === video.id" class="title-edit">
              <input
                :id="`title-${video.id}`"
                v-model="titleDraft"
                class="input"
                maxlength="200"
                aria-label="Video title"
                :disabled="isBusy(video.id)"
                @keydown.enter.prevent="saveTitle(video)"
                @keydown.esc.prevent="cancelEditTitle()"
              />
              <div class="row-actions">
                <button
                  type="button"
                  class="btn btn-primary btn-small"
                  :disabled="isBusy(video.id)"
                  @click="saveTitle(video)"
                >
                  <span v-if="isBusy(video.id)" class="spinner" aria-hidden="true"></span>
                  Save
                </button>
                <button
                  type="button"
                  class="btn btn-secondary btn-small"
                  :disabled="isBusy(video.id)"
                  @click="cancelEditTitle()"
                >
                  Cancel
                </button>
              </div>
            </div>
            <div v-else class="video-title">{{ video.title }}</div>
            <div class="video-meta">
              <template v-if="video.ticketTokens !== null">🎟️ {{ video.ticketTokens }} tk ·</template>
              <template v-else-if="video.access === 'free'">🎁 FREE ·</template>
              <template v-else>{{ video.price.toLocaleString() }} {{ video.currency }} · preview {{ video.previewSec }}s ·</template>
              {{ profileNameOf(video) }} · {{ durationLabel(video) }}
            </div>
            <div v-if="clipBadge(video)" class="video-meta">{{ clipBadge(video) }}</div>
            <div class="video-meta video-id">{{ video.id }}</div>
          </div>
          </div>
          <span class="badge" :class="`badge-${video.displayStatus}`">
            <span v-if="video.displayStatus === 'processing'" class="dot"></span>
            {{ video.displayStatus }}
          </span>
        </div>

        <div v-if="video.job?.status === 'failed' && video.job.errorText" class="job-error">
          <p class="error-text">{{ video.job.errorText }}</p>
        </div>

        <div class="row-actions">
          <button
            v-if="video.job?.status === 'failed'"
            type="button"
            class="btn btn-secondary btn-small"
            :disabled="isBusy(video.job.id)"
            @click="retry(video)"
          >
            <span v-if="isBusy(video.job.id)" class="spinner" aria-hidden="true"></span>
            Retry
          </button>
          <button
            v-if="!video.isPublished"
            type="button"
            class="btn btn-primary btn-small"
            :disabled="!canPublish(video) || isBusy(video.id)"
            :title="canPublish(video) ? '' : 'Processing ပြီးမှ Publish လို့ရမယ်'"
            @click="togglePublish(video)"
          >
            <span v-if="isBusy(video.id)" class="spinner" aria-hidden="true"></span>
            Publish
          </button>
          <button
            v-else
            type="button"
            class="btn btn-secondary btn-small"
            :disabled="isBusy(video.id)"
            @click="togglePublish(video)"
          >
            <span v-if="isBusy(video.id)" class="spinner" aria-hidden="true"></span>
            Unpublish
          </button>
          <button
            v-if="editingTitleId !== video.id"
            type="button"
            class="btn btn-secondary btn-small"
            :disabled="isBusy(video.id)"
            @click="startEditTitle(video)"
          >
            Title ပြင်ရန်
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-small"
            :class="{ 'btn-on': video.fsOrientation === 'landscape' }"
            :aria-pressed="video.fsOrientation === 'landscape'"
            :disabled="isBusy(video.id)"
            title="ဖွင့်ထားရင် Fullscreen နှိပ်တဲ့အခါ screen ကို အလျားလိုက် lock လုပ်မယ် (video ကို မထိဘူး)"
            @click="toggleFsOrientation(video)"
          >
            <span v-if="isBusy(video.id)" class="spinner" aria-hidden="true"></span>
            Landscape FS: {{ video.fsOrientation === "landscape" ? "ON" : "OFF" }}
          </button>
          <button
            v-if="video.label === 'ai-generation' && video.ticketTokens === null"
            type="button"
            class="btn btn-secondary btn-small"
            :class="{ 'btn-on': video.access === 'free' }"
            :disabled="isBusy(video.id)"
            @click="toggleAccess(video)"
          >
            Free: {{ video.access === "free" ? "ON" : "OFF" }}
          </button>
          <div v-if="accessPriceId === video.id" class="access-price-edit">
            <label :for="`access-price-${video.id}`">Paid ပြောင်းမယ် — စျေးနှုန်း (MMK)</label>
            <input
              :id="`access-price-${video.id}`"
              v-model="accessPriceDraft"
              class="input"
              type="number"
              min="1"
              step="1"
              inputmode="numeric"
              placeholder="5100"
              :disabled="isBusy(video.id)"
              @keydown.enter.prevent="saveAccessPrice(video)"
              @keydown.esc.prevent="cancelAccessPrice()"
            />
            <p
              v-if="video.currency === 'MMK' && toInt(accessPriceDraft) !== null && (toInt(accessPriceDraft) as number) > 0 && (toInt(accessPriceDraft) as number) % 300 === 0"
              class="hint"
            >
              = {{ (toInt(accessPriceDraft) as number) / 300 }} tk
            </p>
            <TokenPriceAlert
              v-if="video.currency === 'MMK'"
              :value="toInt(accessPriceDraft)"
              @pick="(amount) => (accessPriceDraft = amount)"
            />
            <div class="row-actions">
              <button
                type="button"
                class="btn btn-primary btn-small"
                :disabled="isBusy(video.id)"
                @click="saveAccessPrice(video)"
              >
                <span v-if="isBusy(video.id)" class="spinner" aria-hidden="true"></span>
                Paid ပြောင်းမယ်
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-small"
                :disabled="isBusy(video.id)"
                @click="cancelAccessPrice()"
              >
                Cancel
              </button>
            </div>
          </div>
          <button
            type="button"
            class="btn btn-secondary btn-small"
            @click="toggleLogoPanel(video)"
          >
            {{ expandedLogoId === video.id ? "Logo ပိတ်ရန်" : "Logo Size" }}
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-small"
            @click="toggleWmPanel(video)"
          >
            {{ expandedWmId === video.id ? "Watermark ပိတ်ရန်" : "Watermark" }}
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-small"
            :disabled="!video.profileId || isPicBusy(video)"
            :title="
              video.profileId
                ? 'ဒီ profile ရဲ့ ပုံကို ပြောင်းမယ် (ဒီ profile ရဲ့ video အားလုံးမှာ ပြောင်းမယ်)'
                : 'ဒီ video ကို profile မသတ်မှတ်ရသေးဘူး (Unassigned)'
            "
            @click="pickProfilePicFor(video)"
          >
            <span v-if="isPicBusy(video)" class="spinner" aria-hidden="true"></span>
            Profile ပုံ ပြောင်း
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-small"
            :disabled="!video.profileId || isPicBusy(video)"
            :title="
              video.profileId
                ? 'ပုံကို copy လုပ်ပြီး ဒီခလုတ်နှိပ်ရင် ချက်ချင်း ပြောင်းမယ် (ဒီ profile ရဲ့ video အားလုံးမှာ ပြောင်းမယ်)'
                : 'ဒီ video ကို profile မသတ်မှတ်ရသေးဘူး (Unassigned)'
            "
            @click="pasteProfilePicFor(video)"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="14" height="16" rx="3" /><path d="M9 5V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v1" /></svg>
            Profile Paste
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-small"
            :class="{ 'btn-on': hasBg(video) }"
            :disabled="!video.profileId || isBusy(`bg:${video.profileId}`)"
            @click="pickBgFor(video)"
          >
            <span v-if="isBusy(`bg:${video.profileId}`)" class="spinner" aria-hidden="true"></span>
            Background ပုံ{{ hasBg(video) ? " ✓" : "" }}
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-small"
            :disabled="!video.profileId || isBusy(`bg:${video.profileId}`)"
            @click="video.profileId && replaceBgForProfile(video.profileId, readClipboardImage)"
          >
            Background Paste
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-small"
            :disabled="!video.profileId"
            title="ဒီ profile ရဲ့ Extra panel ကို သွားမယ်"
            @click="video.profileId && openExtraForProfile(video.profileId)"
          >
            + Add extra videos
          </button>
          <button
            type="button"
            class="btn btn-secondary btn-small"
            :disabled="!video.profileId"
            title="ဒီ profile ရဲ့ Extra panel ကို သွားမယ်"
            @click="video.profileId && openExtraForProfile(video.profileId)"
          >
            + Add extra photo
          </button>
          <button
            v-if="canMoveToExtra(video)"
            type="button"
            class="btn btn-secondary btn-small"
            :disabled="isBusy(video.id)"
            title="ဒီ video ကို Extra ထဲ ရွှေ့မယ်"
            @click="startMoveToExtra(video)"
          >
            🎞 Move to Extra
          </button>
          <div v-if="moveExtraId === video.id" class="access-price-edit">
            <p class="hint" style="margin: 0">
              🎞 ဒီ video က Room အဓိကနေရာက ထွက်သွားပြီး၊ profile
              <strong>Offline</strong> ဖြစ်ချိန်မှာ ခလုတ် ၃ ခုအောက်က Videos tab ထဲမှာပဲ ပြတော့မယ်။
              <template v-if="derivedExtraTokens(video) !== null">
                စျေး = <strong>{{ derivedExtraTokens(video) }} tk</strong>
                ({{ video.price.toLocaleString() }} MMK ÷ 300)
              </template>
            </p>
            <template v-if="derivedExtraTokens(video) === null">
              <label :for="`move-extra-${video.id}`">
                Extra စျေး (token) — လက်ရှိစျေး {{ video.price.toLocaleString() }} {{ video.currency }} က
                300 အတိအကျ မဟုတ်လို့ token နဲ့ သတ်မှတ်ရမယ်
              </label>
              <input
                :id="`move-extra-${video.id}`"
                v-model="moveExtraTokens"
                class="input"
                type="number"
                min="1"
                max="1000"
                step="1"
                inputmode="numeric"
                placeholder="35"
                :disabled="isBusy(video.id)"
                @keydown.enter.prevent="confirmMoveToExtra(video)"
                @keydown.esc.prevent="cancelMoveToExtra()"
              />
            </template>
            <div class="row-actions">
              <button
                type="button"
                class="btn btn-primary btn-small"
                :disabled="isBusy(video.id)"
                @click="confirmMoveToExtra(video)"
              >
                <span v-if="isBusy(video.id)" class="spinner" aria-hidden="true"></span>
                🎞 Extra ထဲ ရွှေ့မယ်
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-small"
                :disabled="isBusy(video.id)"
                @click="cancelMoveToExtra()"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>

        <div v-if="expandedLogoId === video.id && logoDrafts[video.id]" class="logo-panel">
          <div class="logo-preview" :style="logoPreviewStyle(video)">
            <img
              v-if="logoPosterUrls[video.id]"
              class="logo-preview-img"
              :src="logoPosterUrls[video.id] as string"
              alt=""
              @load="onPosterLoad(video.id, $event)"
            />
            <div v-else class="logo-preview-empty">
              {{
                logoPosterBusy === video.id
                  ? "Poster တင်နေသည်…"
                  : "Poster မရှိသေးဘူး — processing ပြီးမှ poster လာမယ်"
              }}
            </div>
            <div
              class="logo-dashed"
              :style="{
                width: `${logoDraftOf(video).widthPct}%`,
                height: `${logoDraftOf(video).heightPct}%`,
                bottom: `${logoDraftOf(video).bottomPct}%`,
                right: `${Math.min(logoDraftOf(video).rightPct, 100 - logoDraftOf(video).widthPct)}%`,
              }"
            >
              <div class="glass-logo-mini" :style="{ opacity: logoDraftOf(video).opacity }">
                <span class="glass-dot" />
                <span class="glass-av">AV</span><span class="glass-live">-LIVE</span>
              </div>
            </div>
          </div>

          <div class="logo-fields">
            <div class="logo-field">
              <label :for="`logo-w-${video.id}`">Width %</label>
              <input
                :id="`logo-w-${video.id}`"
                v-model.number="logoDrafts[video.id]!.widthPct"
                type="range"
                min="10"
                max="50"
                step="1"
              />
              <span class="logo-value">{{ logoDraftOf(video).widthPct }}%</span>
            </div>
            <div class="logo-field">
              <label :for="`logo-h-${video.id}`">Height %</label>
              <input
                :id="`logo-h-${video.id}`"
                v-model.number="logoDrafts[video.id]!.heightPct"
                type="range"
                min="5"
                max="25"
                step="1"
              />
              <span class="logo-value">{{ logoDraftOf(video).heightPct }}%</span>
            </div>
            <div class="logo-field">
              <label :for="`logo-o-${video.id}`">Opacity</label>
              <input
                :id="`logo-o-${video.id}`"
                v-model.number="logoDrafts[video.id]!.opacity"
                type="range"
                min="0.4"
                max="1"
                step="0.05"
              />
              <span class="logo-value">{{ logoDraftOf(video).opacity.toFixed(2) }}</span>
            </div>
            <div class="logo-field">
              <label :for="`logo-b-${video.id}`">Vertical %</label>
              <input
                :id="`logo-b-${video.id}`"
                v-model.number="logoDrafts[video.id]!.bottomPct"
                type="range"
                min="0"
                max="45"
                step="1"
              />
              <span class="logo-value">{{ logoDraftOf(video).bottomPct }}%</span>
            </div>
            <div class="logo-field">
              <label :for="`logo-r-${video.id}`">Horizontal %</label>
              <input
                :id="`logo-r-${video.id}`"
                v-model.number="logoDrafts[video.id]!.rightPct"
                type="range"
                min="0"
                max="100"
                step="1"
              />
              <span class="logo-value">{{ logoDraftOf(video).rightPct }}%</span>
            </div>
          </div>

          <div class="row-actions">
            <button
              type="button"
              class="btn btn-primary btn-small"
              :disabled="logoSaving === video.id"
              @click="saveLogo(video)"
            >
              <span v-if="logoSaving === video.id" class="spinner" aria-hidden="true"></span>
              {{ logoSaving === video.id ? "သိမ်းနေသည်…" : "Logo သိမ်းမည်" }}
            </button>
            <span
              v-if="logoFeedbackOf(video)"
              class="logo-feedback"
              :class="{ 'logo-feedback-error': !logoFeedbackOf(video)!.ok }"
            >
              {{ logoFeedbackOf(video)!.text }}
            </span>
          </div>
          <p class="hint" style="margin-top: 10px">
            Player မှာ အောက်ညာထောင့်မှာ ပြမယ့် AV-LIVE logo size ကို ဒီမှာ ချိန်ညှိပြီး သိမ်းပါ — ပြီးမှ Publish လုပ်ပါ။
          </p>
        </div>

        <div v-if="expandedWmId === video.id && wmDrafts[video.id]" class="logo-panel">
          <div class="wm-state">
            <span class="wm-badge" :class="{ 'wm-badge-custom': video.watermark?.custom }">
              {{ video.watermark?.custom ? "ဒီ video ကိုယ်ပိုင် (custom)" : "Default သုံးနေသည်" }}
            </span>
          </div>
          <div class="logo-preview wm-stage" :style="logoPreviewStyle(video)">
            <img
              v-if="logoPosterUrls[video.id]"
              class="logo-preview-img"
              :src="logoPosterUrls[video.id] as string"
              alt=""
              @load="onPosterLoad(video.id, $event)"
            />
            <div v-else class="logo-preview-empty">
              {{
                logoPosterBusy === video.id
                  ? "Poster တင်နေသည်…"
                  : "Poster မရှိသေးဘူး — processing ပြီးမှ poster လာမယ်"
              }}
            </div>
            <WatermarkMark
              v-for="side in (['left', 'right'] as const)"
              :key="side"
              :side="side"
              :logo-pct="wmDraftOf(video).logoPct"
              :url-pct="wmDraftOf(video).urlPct"
              :url="video.watermark?.url ?? ''"
              :opacity="wmDraftOf(video).opacity"
            />
          </div>

          <div class="logo-fields">
            <div class="logo-field">
              <label :for="`wm-o-${video.id}`">Opacity</label>
              <input
                :id="`wm-o-${video.id}`"
                v-model.number="wmDrafts[video.id]!.opacity"
                type="range"
                min="0.06"
                max="0.4"
                step="0.01"
              />
              <span class="logo-value">{{ Math.round(wmDraftOf(video).opacity * 100) }}%</span>
            </div>
            <div class="logo-field">
              <label :for="`wm-l-${video.id}`">Logo size</label>
              <input
                :id="`wm-l-${video.id}`"
                v-model.number="wmDrafts[video.id]!.logoPct"
                type="range"
                min="12"
                max="36"
                step="1"
              />
              <span class="logo-value">{{ wmDraftOf(video).logoPct }}%</span>
            </div>
            <div class="logo-field">
              <label :for="`wm-u-${video.id}`">URL size</label>
              <input
                :id="`wm-u-${video.id}`"
                v-model.number="wmDrafts[video.id]!.urlPct"
                type="range"
                min="2"
                max="6"
                step="0.5"
              />
              <span class="logo-value">{{ wmDraftOf(video).urlPct }}%</span>
            </div>
          </div>

          <label class="wm-default">
            <input v-model="wmDrafts[video.id]!.saveAsDefault" type="checkbox" />
            <span>
              Default အဖြစ် သတ်မှတ်မည်
              <small>ဖွင့်ပြီး သိမ်းရင် နောက် video အားလုံး ဒီတန်ဖိုးနဲ့ auto — ထပ်ချိန်စရာ မလို</small>
            </span>
          </label>

          <div class="row-actions">
            <button
              type="button"
              class="btn btn-primary btn-small"
              :disabled="wmSaving === video.id"
              @click="saveWatermark(video)"
            >
              <span v-if="wmSaving === video.id" class="spinner" aria-hidden="true"></span>
              {{ wmSaving === video.id ? "သိမ်းနေသည်…" : "Watermark သိမ်းမည်" }}
            </button>
            <span
              v-if="wmFeedbacks[video.id]"
              class="logo-feedback"
              :class="{ 'logo-feedback-error': !wmFeedbacks[video.id]!.ok }"
            >
              {{ wmFeedbacks[video.id]!.text }}
            </span>
          </div>
          <p class="hint" style="margin-top: 10px">
            Player မှာ ဘယ်ဘက် ၂၀ စက္ကန့်၊ ပြီးရင် ညာဘက် ၂၀ စက္ကန့် ပြောင်းပြီး ပေါ်မယ် (အမြင့်က ကြားထဲမှာ random)။
            နမူနာမှာ နှစ်ဖက်လုံး တပြိုင်နက် ပြထားတာပါ။ Default မဖွင့်ရင် ဒီ video တစ်ခုအတွက်ပဲ သိမ်းမယ်။
          </p>
        </div>
      </article>

      <p class="footer-note">
        Processor ကို run မှ queued → ready ဖြစ်မယ် · scripts/process-pending.mjs --once
      </p>
      </div>

      <!-- D59: payment info has its own tab (it is not content). State and loading stay in this component. -->
      <div v-show="tab === 'payment'">
      <!-- payment settings -->
      <h2 class="section-title">ငွေလွှဲ Top Up အချက်အလက်</h2>
      <form class="card" @submit.prevent="savePaymentSettings">
        <div class="field">
          <label for="usdt-address">USDT address (BEP20)</label>
          <input id="usdt-address" v-model="payInfo.usdtAddress" class="input" type="text" maxlength="128" placeholder="0x…" autocomplete="off" :disabled="paySaving" />
        </div>
        <div class="field">
          <label for="usdt-rate">USDT rate (MMK per 1 USDT)</label>
          <input id="usdt-rate" v-model.number="payInfo.usdtRateMmk" class="input" type="number" min="100" max="100000" step="1" :disabled="paySaving" />
          <p class="hint">4500 ဆိုရင် 1 USDT = 15 tokens</p>
        </div>
        <div class="field">
          <label for="btc-address">BTC address</label>
          <input id="btc-address" v-model="payInfo.btcAddress" class="input" type="text" maxlength="128" placeholder="bc1…" autocomplete="off" :disabled="paySaving" />
        </div>

        <div class="field">
          <label for="wave-label">WavePay အမည်</label>
          <input
            id="wave-label"
            v-model="payInfo.waveLabel"
            class="input"
            type="text"
            maxlength="64"
            placeholder="WavePay"
            autocomplete="off"
            :disabled="paySaving"
          />
        </div>

        <div class="field">
          <label for="wave-number">WavePay နံပါတ်</label>
          <input
            id="wave-number"
            v-model="payInfo.waveNumber"
            class="input"
            type="text"
            maxlength="64"
            placeholder="09-xxxxxxxxx"
            autocomplete="off"
            :disabled="paySaving"
          />
        </div>

        <div class="field">
          <label for="pay-instructions">ညွှန်ကြားချက် (Instructions)</label>
          <textarea
            id="pay-instructions"
            v-model="payInfo.instructions"
            class="input"
            rows="3"
            maxlength="1000"
            placeholder="ဥပမာ ငွေလွှဲပြီးရင် txn id ထည့်ပါ"
            :disabled="paySaving"
          />
        </div>

        <p v-if="payError" class="error-text">{{ payError }}</p>
        <p v-if="payMsg" class="success-text">{{ payMsg }}</p>

        <button class="btn btn-primary btn-block" type="submit" :disabled="paySaving || payLoading">
          <span v-if="paySaving" class="spinner" aria-hidden="true"></span>
          <span>{{ paySaving ? "သိမ်းနေသည်…" : "သိမ်းမည်" }}</span>
        </button>

        <p class="hint" style="margin-top: 14px">
          ဒီအချက်အလက်တွေကို mini app Top Up screen မှာ ပြပေးမယ်။
        </p>
      </form>
      </div>
    </template>
  </div>
</template>
