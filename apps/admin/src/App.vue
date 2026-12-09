<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import {
  ApiError,
  createVideo,
  getMe,
  getPaymentSettings,
  listVideos,
  login as apiLogin,
  logout as clearSession,
  retryJob,
  setPublished,
  updatePaymentSettings,
  uploadFileMultipart,
  type AdminMe,
  type AdminVideo,
  type PaymentInfo,
} from "./api";

const PRESETS = [15, 30, 60, 90];
const CURRENCIES = ["MMK", "USD", "THB", "SGD"];
const PREVIEW_MAX = 86400;

type MeState = "loading" | "login" | "ok" | "error";
const meState = ref<MeState>("loading");
const me = ref<AdminMe | null>(null);
const meError = ref("");
const password = ref("");
const loginBusy = ref(false);
const loginErr = ref("");

const videos = ref<AdminVideo[]>([]);
const videosLoading = ref(false);
const listError = ref("");
const actionError = ref("");

const title = ref("");
const price = ref<number | string>("");
const currency = ref("MMK");
const previewSec = ref<number | string>(30);
const file = ref<File | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);
const uploading = ref(false);
const progress = ref(-1);
const formErr = ref("");
const statusMsg = ref("");
const pendingDraftId = ref<string | null>(null);
const busyIds = ref<string[]>([]);

const payInfo = ref<PaymentInfo>({
  kbzLabel: "",
  kbzNumber: "",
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
      case "bad_price":
        return "စျေးနှုန်း မှန်မှန်ထည့်ပါ";
      case "bad_preview_sec":
        return "Preview စက္ကန့် မှန်မှန်ထည့်ပါ (0–86400)";
      case "bad_currency":
        return "Currency ကို 3–5 letters ထည့်ပါ";
      case "bad_settings":
        return "ငွေလွှဲ အချက်အလက် မမှန်ဘူး (label/number က 64 characters, instructions က 1000 characters ထက် မကျော်ရဘူး)";
      default:
        return err.message;
    }
  }
  return err instanceof Error ? err.message : "မမျှော်လင့်တဲ့ error ဖြစ်သွားတယ်";
}

function validateForm(): string {
  if (!title.value.trim()) return "Title ထည့်ပါ";
  const p = toInt(price.value);
  if (p === null || p <= 0) return "စျေးနှုန်း မှန်မှန်ထည့်ပါ (0 ထက် ကြီးတဲ့ integer)";
  const pv = toInt(previewSec.value);
  if (pv === null || pv < 0 || pv > PREVIEW_MAX) return "Preview စက္ကန့် မှန်မှန်ထည့်ပါ (0–86400)";
  if (!file.value) return "MP4 ဖိုင် ရွေးပါ";
  if (!/\.mp4$/i.test(file.value.name)) return "MP4 ဖိုင်ပဲ ရွေးပါ";
  return "";
}

const canSubmit = computed(() => validateForm() === "");

const priceLabel = computed(() => {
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
    await loadPaymentSettings();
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

function doLogout() {
  clearSession();
  password.value = "";
  loginErr.value = "";
  me.value = null;
  meState.value = "login";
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
  file.value = null;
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
        price: toInt(price.value) as number,
        currency: currency.value,
        previewSec: toInt(previewSec.value) as number,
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

function canPublish(video: AdminVideo): boolean {
  return video.isPublished || video.displayStatus === "ready";
}

function durationLabel(video: AdminVideo): string {
  return video.previewBytes > 0 ? `${video.durationSec}s` : "—";
}

onMounted(() => {
  void loadMe();
  pollTimer = window.setInterval(() => {
    if (meState.value === "ok" && !uploading.value) void loadVideos(true);
  }, 10000);
});

onUnmounted(() => {
  if (pollTimer !== undefined) window.clearInterval(pollTimer);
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

      <!-- upload form -->
      <h2 class="section-title">Video အသစ် Upload</h2>
      <form class="card" @submit.prevent="submit">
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

        <div class="field">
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
              placeholder="5000"
              :disabled="uploading"
            />
            <select v-model="currency" class="input" :disabled="uploading" aria-label="Currency">
              <option v-for="c in CURRENCIES" :key="c" :value="c">{{ c }}</option>
            </select>
          </div>
        </div>

        <div class="field">
          <label for="preview">Free preview (စက္ကန့်)</label>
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

      <!-- payment settings -->
      <h2 class="section-title">ငွေလွှဲ Top Up အချက်အလက်</h2>
      <form class="card" @submit.prevent="savePaymentSettings">
        <div class="field">
          <label for="kbz-label">KBZPay အမည်</label>
          <input
            id="kbz-label"
            v-model="payInfo.kbzLabel"
            class="input"
            type="text"
            maxlength="64"
            placeholder="KBZPay"
            autocomplete="off"
            :disabled="paySaving"
          />
        </div>

        <div class="field">
          <label for="kbz-number">KBZPay နံပါတ်</label>
          <input
            id="kbz-number"
            v-model="payInfo.kbzNumber"
            class="input"
            type="text"
            maxlength="64"
            placeholder="09-xxxxxxxxx"
            autocomplete="off"
            :disabled="paySaving"
          />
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

      <!-- videos list -->
      <h2 class="section-title">
        Videos <span class="chip" style="margin-left: 8px">{{ videos.length }}</span>
      </h2>

      <p v-if="actionError" class="error-text" style="margin-bottom: 12px">{{ actionError }}</p>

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

      <article v-for="video in videos" :key="video.id" class="video-row">
        <div class="video-head">
          <div>
            <div class="video-title">{{ video.title }}</div>
            <div class="video-meta">
              {{ video.price.toLocaleString() }} {{ video.currency }} · preview {{ video.previewSec }}s ·
              {{ durationLabel(video) }}
            </div>
            <div class="video-meta video-id">{{ video.id }}</div>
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
        </div>
      </article>

      <p class="footer-note">
        Processor ကို run မှ queued → ready ဖြစ်မယ် · scripts/process-pending.mjs --once
      </p>
    </template>
  </div>
</template>
