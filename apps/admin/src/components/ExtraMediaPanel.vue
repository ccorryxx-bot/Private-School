<script setup lang="ts">
/**
 * D105 Extra Videos & Photos admin panel for the selected profile.
 * Extra videos reuse the normal draft -> multipart upload -> processing ->
 * publish pipeline (kind='extra', token price, fixed 3s hover). Extra photos
 * upload as a full JPEG + blurred thumb pair made in the browser; bulk
 * select shares one caption/token price for the batch.
 */
import { computed, onBeforeUnmount, ref, watch } from "vue";
import {
  ApiError,
  createExtraPhoto,
  createExtraVideo,
  fetchExtraPhotoThumbObjectUrl,
  fetchVideoPosterObjectUrl,
  listExtraPhotos,
  patchExtraPhoto,
  patchTokenPrice,
  renameVideo,
  retryJob,
  setPublished,
  uploadFileMultipart,
  type AdminExtraPhoto,
  type AdminProfile,
  type AdminVideo,
} from "../api";
import { makeExtraPhotoPair, readClipboardImage } from "../clipboardImage";

const props = defineProps<{
  profile: AdminProfile;
  videos: AdminVideo[];
  /** Main upload running in App: never run two uploads at once. */
  uploading: boolean;
}>();
const emit = defineEmits<{
  unauthorized: [];
  /** Extra upload busy state, so App can guard profile/tab switches. */
  busy: [busy: boolean];
  /** Ask App to reload the video list (processing status, publish, edits). */
  refreshVideos: [];
}>();

const mode = ref<"video" | "photo" | null>(null);
const err = ref("");
const msg = ref("");
const busy = ref(false);
const busyIds = ref<string[]>([]);

function setBusy(value: boolean): void {
  busy.value = value;
  emit("busy", value);
}

function fail(e: unknown): void {
  if (e instanceof ApiError && e.status === 401) {
    emit("unauthorized");
    return;
  }
  if (e instanceof ApiError) {
    const known: Record<string, string> = {
      bad_token_price: "Token amount မှန်မှန်ထည့်ပါ (video 1–1000, photo 0–1000)",
      consent_declaration_required: "အသက်ပြည့်ပြီး သဘောတူကြောင်း အမှန်ခြစ်ပါ",
      ai_declaration_required: "AI content အတည်ပြုချက် အမှန်ခြစ်ပါ",
      bad_title: "Caption ကို 1–200 characters ထည့်ပါ",
      bad_clip_start_sec: "Hover စတင်ချိန် မှန်မှန်ထည့်ပါ (စက္ကန့်)",
      bad_file: "ပုံဖိုင် ရွေးပါ",
      bad_file_type: "ပုံဖိုင် မမှန်ဘူး — JPG/PNG/WebP ရွေးပါ",
      payload_too_large: "ဖိုင်ကြီးလွန်းပါတယ် (5 MB limit)",
      not_ready: "Processing မပြီးသေးလို့ Publish မရသေးဘူး",
    };
    err.value = known[e.code] ?? e.message;
    return;
  }
  err.value = e instanceof Error ? e.message : "မမျှော်လင့်တဲ့ error ဖြစ်သွားတယ်";
}

function toInt(value: number | string): number | null {
  if (value === "") return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

function fmtDuration(sec: number): string {
  if (!sec || sec <= 1) return "";
  const m = Math.floor(sec / 60);
  return `${m}:${String(sec % 60).padStart(2, "0")}`;
}

// ------------------------------------------------------------- extra videos
const extraVideos = computed(() =>
  props.videos.filter((v) => v.kind === "extra" && v.profileId === props.profile.id),
);

const vCaption = ref("");
const vTokens = ref<number | string>(99);
const vClipStart = ref<number | string>("");
const vConsent = ref(false);
const vAi = ref(false);
const vFile = ref<File | null>(null);
const vFileInput = ref<HTMLInputElement | null>(null);
const vProgress = ref(-1);
const vPendingDraftId = ref<string | null>(null);

const isAiProfile = computed(() => props.profile.label === "ai-generation");

function validateVideo(): string {
  if (!vCaption.value.trim()) return "Caption ထည့်ပါ";
  const t = toInt(vTokens.value);
  if (t === null || t < 1 || t > 1000) return "Token amount 1 မှ 1000 ကြား ထည့်ပါ";
  const start = vClipStart.value === "" ? 0 : toInt(vClipStart.value);
  if (start === null || start < 0 || start > 86400) return "Hover စတင်ချိန် မှန်မှန်ထည့်ပါ (စက္ကန့်)";
  if (!vConsent.value) return "အသက်ပြည့်ပြီး သဘောတူကြောင်း အမှန်ခြစ်ပါ";
  if (isAiProfile.value && !vAi.value) return "AI content အတည်ပြုချက် အမှန်ခြစ်ပါ";
  if (!vFile.value) return "MP4 ဖိုင် ရွေးပါ";
  if (!/\.mp4$/i.test(vFile.value.name)) return "MP4 ဖိုင်ပဲ ရွေးပါ";
  return "";
}

async function submitVideo(): Promise<void> {
  if (busy.value || props.uploading) return;
  err.value = "";
  msg.value = "";
  const problem = validateVideo();
  if (problem) {
    err.value = problem;
    return;
  }
  setBusy(true);
  vProgress.value = -1;
  try {
    let draftId = vPendingDraftId.value;
    if (!draftId) {
      const created = await createExtraVideo(props.profile.id, {
        caption: vCaption.value.trim(),
        tokenPrice: toInt(vTokens.value)!,
        clipStartSec: vClipStart.value === "" ? 0 : toInt(vClipStart.value)!,
        aiDeclared: vAi.value,
      });
      draftId = created.video.id;
      vPendingDraftId.value = draftId;
    }
    await uploadFileMultipart(draftId, vFile.value!, (pct) => {
      vProgress.value = pct;
    });
    vPendingDraftId.value = null;
    vCaption.value = "";
    vFile.value = null;
    vConsent.value = false;
    if (vFileInput.value) vFileInput.value.value = "";
    msg.value = "Extra video upload ပြီးပြီ — processing ပြီးရင် အောက်စာရင်းမှာ Publish နှိပ်ပါ";
    emit("refreshVideos");
  } catch (e) {
    fail(e);
  } finally {
    setBusy(false);
    vProgress.value = -1;
  }
}

// ------------------------------------------------------------- extra photos
const photos = ref<AdminExtraPhoto[]>([]);
const photosLoading = ref(false);
const pCaption = ref("");
const pTokens = ref<number | string>(10);
const pFiles = ref<File[]>([]);
const pFileInput = ref<HTMLInputElement | null>(null);
const pProgress = ref("");

async function loadPhotos(): Promise<void> {
  photosLoading.value = true;
  try {
    photos.value = (await listExtraPhotos(props.profile.id)).photos;
  } catch (e) {
    fail(e);
  } finally {
    photosLoading.value = false;
  }
}

function onPhotoFiles(event: Event): void {
  const input = event.target as HTMLInputElement;
  pFiles.value = Array.from(input.files ?? []).filter((f) => f.type.startsWith("image/"));
}

async function pastePhoto(): Promise<void> {
  try {
    const file = await readClipboardImage();
    pFiles.value = [file];
    err.value = "";
  } catch {
    err.value = "Clipboard မှာ ပုံမတွေ့ဘူး — ပုံ copy လုပ်ပြီး ပြန်နှိပ်ပါ";
  }
}

async function submitPhotos(): Promise<void> {
  if (busy.value || props.uploading) return;
  err.value = "";
  msg.value = "";
  const tokens = toInt(pTokens.value);
  if (tokens === null || tokens < 0 || tokens > 1000) {
    err.value = "Token amount 0 မှ 1000 ကြား ထည့်ပါ (0 = free)";
    return;
  }
  if (pCaption.value.trim().length > 200) {
    err.value = "Caption ကို 200 characters ထက် မကျော်ရဘူး";
    return;
  }
  if (pFiles.value.length === 0) {
    err.value = "ပုံဖိုင် ရွေးပါ (အများကြီး ရွေးလို့ရတယ်)";
    return;
  }
  setBusy(true);
  let done = 0;
  try {
    for (const file of pFiles.value) {
      pProgress.value = `${done + 1} / ${pFiles.value.length} တင်နေတယ်…`;
      const pair = await makeExtraPhotoPair(file);
      await createExtraPhoto(props.profile.id, {
        caption: pCaption.value.trim(),
        tokenPrice: tokens,
        width: pair.width,
        height: pair.height,
        file: pair.full,
        thumb: pair.thumb,
      });
      done += 1;
    }
    pFiles.value = [];
    if (pFileInput.value) pFileInput.value.value = "";
    msg.value = `Extra photo ${done} ပုံ တင်ပြီးပြီ — Off Show tab မှာ တန်းပေါ်မယ်`;
    await loadPhotos();
  } catch (e) {
    fail(e);
    if (done > 0) {
      msg.value = `${done} ပုံ တင်ပြီးပြီ၊ ကျန်တာ error တက်တယ်`;
      await loadPhotos();
    }
  } finally {
    setBusy(false);
    pProgress.value = "";
  }
}

// ------------------------------------------------------------- list actions
async function runAction(id: string, fn: () => Promise<void>): Promise<void> {
  if (busyIds.value.includes(id)) return;
  busyIds.value = [...busyIds.value, id];
  err.value = "";
  try {
    await fn();
  } catch (e) {
    fail(e);
  } finally {
    busyIds.value = busyIds.value.filter((x) => x !== id);
  }
}

const editingId = ref<string | null>(null);
const editCaption = ref("");
const editTokens = ref<number | string>("");

function startEdit(id: string, caption: string, tokens: number): void {
  editingId.value = id;
  editCaption.value = caption;
  editTokens.value = tokens;
}

async function saveVideoEdit(video: AdminVideo): Promise<void> {
  const tokens = toInt(editTokens.value);
  if (!editCaption.value.trim() || tokens === null || tokens < 1 || tokens > 1000) {
    err.value = "Caption နဲ့ token (1–1000) မှန်မှန်ထည့်ပါ";
    return;
  }
  await runAction(video.id, async () => {
    if (editCaption.value.trim() !== video.title) await renameVideo(video.id, editCaption.value.trim());
    if (tokens !== video.ticketTokens) await patchTokenPrice(video.id, tokens);
    editingId.value = null;
    msg.value = "Extra video ပြင်ပြီးပြီ";
    emit("refreshVideos");
  });
}

async function savePhotoEdit(photo: AdminExtraPhoto): Promise<void> {
  const tokens = toInt(editTokens.value);
  if (editCaption.value.trim().length > 200 || tokens === null || tokens < 0 || tokens > 1000) {
    err.value = "Caption နဲ့ token (0–1000) မှန်မှန်ထည့်ပါ";
    return;
  }
  await runAction(photo.id, async () => {
    await patchExtraPhoto(photo.id, { caption: editCaption.value.trim(), tokenPrice: tokens });
    editingId.value = null;
    msg.value = "Extra photo ပြင်ပြီးပြီ";
    await loadPhotos();
  });
}

function toggleVideoPublish(video: AdminVideo): void {
  void runAction(video.id, async () => {
    await setPublished(video.id, !video.isPublished);
    msg.value = video.isPublished ? "Extra video ဖျောက်ထားပြီ" : "Extra video Publish ပြီးပြီ";
    emit("refreshVideos");
  });
}

function togglePhotoPublish(photo: AdminExtraPhoto): void {
  void runAction(photo.id, async () => {
    await patchExtraPhoto(photo.id, { isPublished: !photo.isPublished });
    msg.value = photo.isPublished ? "Extra photo ဖျောက်ထားပြီ" : "Extra photo ပြန်ပြထားပြီ";
    await loadPhotos();
  });
}

function retryVideoJob(video: AdminVideo): void {
  if (!video.job) return;
  void runAction(video.id, async () => {
    await retryJob(video.job!.id);
    msg.value = "Processing ပြန်စထားပြီ";
    emit("refreshVideos");
  });
}

function canPublish(video: AdminVideo): boolean {
  return video.isPublished || video.displayStatus === "ready";
}

// ------------------------------------------------------------- thumbnails
const posterUrls = ref<Record<string, string>>({});
const thumbUrls = ref<Record<string, string>>({});

async function syncPosters(): Promise<void> {
  for (const video of extraVideos.value) {
    if (posterUrls.value[video.id] || !video.posterKey) continue;
    try {
      const url = await fetchVideoPosterObjectUrl(video.id);
      if (url) posterUrls.value = { ...posterUrls.value, [video.id]: url };
    } catch {
      // Poster is decoration in the list; a failure just leaves the placeholder.
    }
  }
}

async function syncThumbs(): Promise<void> {
  for (const photo of photos.value) {
    if (thumbUrls.value[photo.id]) continue;
    try {
      const url = await fetchExtraPhotoThumbObjectUrl(photo.id);
      if (url) thumbUrls.value = { ...thumbUrls.value, [photo.id]: url };
    } catch {
      // Same: placeholder stays.
    }
  }
}

watch(
  () => props.profile.id,
  () => {
    mode.value = null;
    err.value = "";
    msg.value = "";
    vPendingDraftId.value = null;
    editingId.value = null;
    void loadPhotos();
  },
  { immediate: true },
);
watch(extraVideos, () => void syncPosters(), { immediate: true });
watch(photos, () => void syncThumbs());

onBeforeUnmount(() => {
  for (const url of Object.values(posterUrls.value)) URL.revokeObjectURL(url);
  for (const url of Object.values(thumbUrls.value)) URL.revokeObjectURL(url);
  emit("busy", false);
});
</script>

<template>
  <div class="card extra-panel">
    <div class="extra-head">
      <strong>Extra Videos &amp; Photos — {{ profile.name }}</strong>
      <span class="hint">Room Offline ဖြစ်ချိန်မှသာ Off Show tab မှာ ပေါ်မယ်</span>
    </div>
    <div class="row-actions">
      <button
        type="button"
        class="btn btn-secondary btn-small"
        :class="{ 'btn-on': mode === 'video' }"
        :disabled="busy || uploading"
        @click="mode = mode === 'video' ? null : 'video'"
      >
        + Add extra videos
      </button>
      <button
        type="button"
        class="btn btn-secondary btn-small"
        :class="{ 'btn-on': mode === 'photo' }"
        :disabled="busy || uploading"
        @click="mode = mode === 'photo' ? null : 'photo'"
      >
        + Add extra photo
      </button>
    </div>

    <!-- Add extra video -->
    <form v-if="mode === 'video'" class="extra-form" @submit.prevent="submitVideo">
      <div class="field">
        <label for="extra-caption">Caption</label>
        <input id="extra-caption" v-model="vCaption" class="input" type="text" maxlength="200" placeholder="ဥပမာ want you under my table" :disabled="busy" />
      </div>
      <div class="field">
        <label for="extra-tokens">Token amount</label>
        <input id="extra-tokens" v-model="vTokens" class="input" type="number" min="1" max="1000" :disabled="busy" />
        <p class="hint">= {{ ((toInt(vTokens) ?? 0) * 300).toLocaleString() }} MMK · fully paid, hover 3s ပဲ teaser ပါမယ် · တစ်ခါဝယ် အမြဲကြည့်လို့ရ</p>
      </div>
      <div class="field">
        <label for="extra-clip-start">Hover စတင်ချိန် (စက္ကန့်, optional)</label>
        <input id="extra-clip-start" v-model="vClipStart" class="input" type="number" min="0" placeholder="0 (အစကနေ 3s)" :disabled="busy" />
      </div>
      <label class="hint check-row">
        <input v-model="vConsent" type="checkbox" :disabled="busy" />
        ပါဝင်သူအားလုံး အသက်ပြည့်ပြီး သဘောတူကြောင်း အထောက်အထား ရှိပါတယ်
      </label>
      <label v-if="isAiProfile" class="hint check-row">
        <input v-model="vAi" type="checkbox" :disabled="busy" />
        AI နဲ့ဖန်တီးထားတာ၊ တကယ့်လူရဲ့ရုပ် မသုံးထားဘူး၊ အသက်မပြည့်ပုံ မပါဘူး
      </label>
      <div class="field">
        <button type="button" class="filepick" :disabled="busy" @click="vFileInput?.click()">
          <span class="filepick-name">{{ vFile ? vFile.name : "MP4 ရွေးပါ" }}</span>
          <span aria-hidden="true">↑</span>
        </button>
        <input ref="vFileInput" type="file" accept="video/mp4,.mp4" hidden @change="vFile = ($event.target as HTMLInputElement).files?.[0] ?? null" />
      </div>
      <div v-if="busy && vProgress >= 0" class="progress-pill" role="progressbar" aria-label="Upload progress">
        <div class="progress-fill" :style="`transform: scaleX(${vProgress / 100})`"></div>
        <div class="progress-labels"><span>Uploading</span><span>{{ vProgress }}%</span></div>
      </div>
      <p v-if="vPendingDraftId && !busy" class="hint">Draft ဖန်တီးထားပြီးသား — Upload ပြန်နှိပ်ရင် အဲဒီ draft ကိုပဲ သုံးမယ်။</p>
      <button class="btn btn-primary btn-block" type="submit" :disabled="busy || uploading">
        <span v-if="busy" class="spinner" aria-hidden="true"></span>
        <span>{{ busy ? "Uploading…" : "Upload extra video" }}</span>
      </button>
    </form>

    <!-- Add extra photos (bulk) -->
    <form v-if="mode === 'photo'" class="extra-form" @submit.prevent="submitPhotos">
      <div class="field">
        <label for="extra-photo-caption">Caption (batch တစ်ခုလုံး တူမယ်, optional)</label>
        <input id="extra-photo-caption" v-model="pCaption" class="input" type="text" maxlength="200" placeholder="ဥပမာ MERRY CHRISTMAS" :disabled="busy" />
      </div>
      <div class="field">
        <label for="extra-photo-tokens">Token amount (တစ်ပုံချင်း)</label>
        <input id="extra-photo-tokens" v-model="pTokens" class="input" type="number" min="0" max="1000" :disabled="busy" />
        <p class="hint">0 = free teaser · locked photo က blur ပြပြီး token ပေးမှ clear မြင်ရမယ်</p>
      </div>
      <div class="field">
        <button type="button" class="filepick" :disabled="busy" @click="pFileInput?.click()">
          <span class="filepick-name">{{ pFiles.length ? `${pFiles.length} ပုံ ရွေးထားတယ်` : "ပုံရွေးပါ (အများကြီး ရွေးလို့ရတယ်)" }}</span>
          <span aria-hidden="true">↑</span>
        </button>
        <input ref="pFileInput" type="file" accept="image/*" multiple hidden @change="onPhotoFiles" />
        <div class="row-actions">
          <button type="button" class="btn btn-secondary btn-small" :disabled="busy" @click="pastePhoto">Clipboard ကနေ ထည့်မယ်</button>
        </div>
      </div>
      <p v-if="pProgress" class="hint">{{ pProgress }}</p>
      <button class="btn btn-primary btn-block" type="submit" :disabled="busy || uploading">
        <span v-if="busy" class="spinner" aria-hidden="true"></span>
        <span>{{ busy ? "တင်နေတယ်…" : "Upload extra photos" }}</span>
      </button>
    </form>

    <p v-if="err" class="error-text" role="alert">{{ err }}</p>
    <p v-if="msg" class="success-text">{{ msg }}</p>

    <!-- Extra video list -->
    <template v-if="extraVideos.length">
      <h3 class="extra-sub">Extra Videos <span class="chip">{{ extraVideos.length }}</span></h3>
      <article v-for="video in extraVideos" :key="video.id" class="extra-row">
        <img v-if="posterUrls[video.id]" :src="posterUrls[video.id]" alt="" class="extra-thumb" />
        <span v-else class="extra-thumb extra-thumb-empty" aria-hidden="true">▶</span>
        <div class="extra-row-main">
          <strong>{{ video.title }}</strong>
          <span class="hint">
            {{ video.ticketTokens }} tk<span v-if="fmtDuration(video.durationSec)"> · {{ fmtDuration(video.durationSec) }}</span>
            · hover {{ video.clipStartSec ?? 0 }}s+3s{{ video.hasClip ? " ✓" : " …" }}
          </span>
          <span class="badge" :class="`badge-${video.displayStatus}`">{{ video.displayStatus }}</span>
          <span v-if="video.job?.status === 'failed'" class="job-error">{{ video.job.errorText }}</span>
        </div>
        <div v-if="editingId === video.id" class="extra-edit">
          <input v-model="editCaption" class="input" type="text" maxlength="200" aria-label="Caption" />
          <input v-model="editTokens" class="input" type="number" min="1" max="1000" aria-label="Token amount" />
          <div class="row-actions">
            <button type="button" class="btn btn-primary btn-small" :disabled="busyIds.includes(video.id)" @click="saveVideoEdit(video)">သိမ်းမယ်</button>
            <button type="button" class="btn btn-ghost btn-small" @click="editingId = null">Cancel</button>
          </div>
        </div>
        <div v-else class="row-actions">
          <button
            type="button"
            class="btn btn-secondary btn-small"
            :disabled="busyIds.includes(video.id) || !canPublish(video)"
            @click="toggleVideoPublish(video)"
          >
            {{ video.isPublished ? "Unpublish" : "Publish" }}
          </button>
          <button type="button" class="btn btn-secondary btn-small" :disabled="busyIds.includes(video.id)" @click="startEdit(video.id, video.title, video.ticketTokens ?? 0)">
            Caption / Token ပြင်
          </button>
          <button
            v-if="video.job?.status === 'failed'"
            type="button"
            class="btn btn-secondary btn-small"
            :disabled="busyIds.includes(video.id)"
            @click="retryVideoJob(video)"
          >
            Retry processing
          </button>
        </div>
      </article>
    </template>

    <!-- Extra photo list -->
    <template v-if="photos.length">
      <h3 class="extra-sub">Extra Photos <span class="chip">{{ photos.length }}</span></h3>
      <div class="extra-grid">
        <article v-for="photo in photos" :key="photo.id" class="extra-card">
          <img v-if="thumbUrls[photo.id]" :src="thumbUrls[photo.id]" alt="" class="extra-card-img" />
          <span v-else class="extra-card-img extra-thumb-empty" aria-hidden="true">▦</span>
          <strong class="extra-card-caption">{{ photo.caption || "(caption မရှိ)" }}</strong>
          <span class="hint">{{ photo.tokens === 0 ? "Free" : `${photo.tokens} tk` }} · {{ photo.isPublished ? "published" : "hidden" }}</span>
          <div v-if="editingId === photo.id" class="extra-edit">
            <input v-model="editCaption" class="input" type="text" maxlength="200" aria-label="Caption" />
            <input v-model="editTokens" class="input" type="number" min="0" max="1000" aria-label="Token amount" />
            <div class="row-actions">
              <button type="button" class="btn btn-primary btn-small" :disabled="busyIds.includes(photo.id)" @click="savePhotoEdit(photo)">သိမ်းမယ်</button>
              <button type="button" class="btn btn-ghost btn-small" @click="editingId = null">Cancel</button>
            </div>
          </div>
          <div v-else class="row-actions">
            <button type="button" class="btn btn-secondary btn-small" :disabled="busyIds.includes(photo.id)" @click="togglePhotoPublish(photo)">
              {{ photo.isPublished ? "Hide" : "Publish" }}
            </button>
            <button type="button" class="btn btn-secondary btn-small" :disabled="busyIds.includes(photo.id)" @click="startEdit(photo.id, photo.caption, photo.tokens)">
              ပြင်
            </button>
          </div>
        </article>
      </div>
    </template>
    <p v-else-if="photosLoading" class="hint">Photos loading…</p>
  </div>
</template>

<style scoped>
.extra-panel {
  margin-top: 16px;
}
.extra-head {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-bottom: 10px;
}
.extra-form {
  margin-top: 14px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.check-row {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  margin: 8px 0;
}
.extra-sub {
  margin: 18px 0 10px;
  font-size: 15px;
}
.extra-row {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  padding: 10px 0;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
  flex-wrap: wrap;
}
.extra-thumb {
  width: 72px;
  height: 54px;
  object-fit: cover;
  border-radius: 10px;
  flex: none;
}
.extra-thumb-empty {
  display: grid;
  place-items: center;
  background: rgba(255, 255, 255, 0.07);
  color: #9a858e;
}
.extra-row-main {
  flex: 1;
  min-width: 160px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  align-items: flex-start;
}
.extra-edit {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 200px;
  flex: 1;
}
.extra-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: 12px;
}
.extra-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.extra-card-img {
  width: 100%;
  aspect-ratio: 4 / 5;
  object-fit: cover;
  border-radius: 12px;
}
.extra-card-caption {
  font-size: 13px;
  overflow-wrap: anywhere;
}
</style>
