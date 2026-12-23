<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import { ApiError, createProfile, uploadProfilePic, type AdminProfile, type AdminVideo, type ContentLabel } from "../api";
import { ClipboardImageError, fitProfilePic, imageFromPasteEvent, readClipboardImage } from "../clipboardImage";
import MarkImage from "./MarkImage.vue";

const props = defineProps<{ active: boolean; profiles: AdminProfile[]; videos: AdminVideo[]; uploading: boolean }>();
const emit = defineEmits<{ saved: [profile: AdminProfile]; upload: [profileId: string]; unauthorized: [] }>();

const name = ref("");
const label = ref<ContentLabel | "">("");
const mark = ref<File | null>(null);
const preview = ref<string | null>(null);
const search = ref("");
const busy = ref(false);
const error = ref("");
const message = ref("");
const picker = ref<HTMLInputElement | null>(null);
/** Card whose mark is being replaced through the file picker; null = the new-profile slot. */
const pickTarget = ref<string | null>(null);

const counts = computed(() => {
  const map = new Map<string, number>();
  for (const v of props.videos) if (v.profileId) map.set(v.profileId, (map.get(v.profileId) ?? 0) + 1);
  return map;
});

/** Empty (waiting for a video) profiles first, newest first. */
const cards = computed(() => {
  const q = search.value.trim().toLowerCase();
  return props.profiles
    .filter((p) => p.name.toLowerCase().includes(q))
    .sort((a, b) => Number(counts.value.has(a.id)) - Number(counts.value.has(b.id)) || b.createdAt - a.createdAt);
});

watch(mark, (file, _old, onCleanup) => {
  preview.value = file ? URL.createObjectURL(file) : null;
  const url = preview.value;
  if (url) onCleanup(() => URL.revokeObjectURL(url));
});

function fail(err: unknown) {
  if (err instanceof ApiError && err.status === 401) return emit("unauthorized");
  if (err instanceof ClipboardImageError) {
    error.value = {
      unsupported: "ဒီ browser မှာ Paste ခလုတ် မရဘူး — Ctrl+V နှိပ်ပါ",
      denied: "Clipboard ဖတ်ခွင့် ပြုပါ (သို့) Ctrl+V နှိပ်ပါ",
      empty: "Clipboard ထဲမှာ ပုံမရှိဘူး",
      bad_image: "ဒီပုံကို ဖတ်မရဘူး",
    }[err.code];
    return;
  }
  error.value = err instanceof Error ? err.message : "Error ဖြစ်သွားတယ်";
}

/** One busy guard for every action, so a double tap cannot create or upload twice. */
async function run(task: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  message.value = "";
  try {
    await task();
  } catch (err) {
    fail(err);
  } finally {
    busy.value = false;
  }
}

/** New-profile slot when target is null, otherwise replaces that card's mark at once. */
async function useImage(target: string | null, getFile: () => Promise<File>) {
  await run(async () => {
    const file = await fitProfilePic(await getFile());
    if (!target) {
      mark.value = file;
      return;
    }
    emit("saved", (await uploadProfilePic(target, file, "mark")).profile);
    message.value = "Mark ပုံ သိမ်းပြီးပြီ";
  });
}

function pick(target: string | null) {
  pickTarget.value = target;
  picker.value?.click();
}

function onPicked(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) void useImage(pickTarget.value, async () => file);
}

async function create() {
  const clean = name.value.trim();
  if (!clean) return;
  await run(async () => {
    const { profile } = await createProfile(clean, label.value || null);
    emit("saved", profile);
    name.value = "";
    const file = mark.value;
    mark.value = null;
    if (file) {
      try {
        emit("saved", (await uploadProfilePic(profile.id, file, "mark")).profile);
      } catch (err) {
        // The card exists already: say so, and let the owner paste onto the card (no duplicate profile).
        fail(err);
        error.value = `Card ဆောက်ပြီးပေမယ့် Mark ပုံ မတက်ဘူး — card ပေါ်မှာ ပြန်ထည့်ပါ (${error.value})`;
        return;
      }
    }
    message.value = `"${profile.name}" card ဆောက်ပြီးပြီ`;
  });
}

/** Ctrl+V while this tab is open goes to the new-profile slot; text pastes normally. */
function onPaste(event: ClipboardEvent) {
  const file = imageFromPasteEvent(event);
  if (!file) return;
  event.preventDefault();
  void useImage(null, async () => file);
}

watch(
  () => props.active,
  (on) => (on ? window.addEventListener("paste", onPaste) : window.removeEventListener("paste", onPaste)),
  { immediate: true },
);
onUnmounted(() => window.removeEventListener("paste", onPaste));
</script>

<template>
  <section>
    <h2 class="section-title">Pre Profile အသစ်</h2>
    <form class="card" @submit.prevent="create">
      <div class="field">
        <label for="pre-name">အမည်</label>
        <input id="pre-name" v-model="name" class="input" maxlength="100" autocomplete="off" :disabled="busy" />
      </div>
      <div class="field">
        <label for="pre-label">Label</label>
        <select id="pre-label" v-model="label" class="input" :disabled="busy">
          <option value="">Unlabeled</option>
          <option value="ai-generation">AI-Generation</option>
          <option value="classic">Classic</option>
          <option value="honors">Honors</option>
        </select>
      </div>
      <div class="field">
        <label>Mark ပုံ (admin ပဲ မြင်ရမယ်)</label>
        <div class="tools">
          <button type="button" class="btn btn-secondary btn-small" :disabled="busy" @click="useImage(null, readClipboardImage)">Paste</button>
          <button type="button" class="btn btn-secondary btn-small" :disabled="busy" @click="pick(null)">ဖိုင်ရွေး</button>
          <button v-if="mark" type="button" class="btn btn-ghost btn-small" :disabled="busy" @click="mark = null">ဖယ်ရန်</button>
        </div>
        <p class="hint">ပုံ copy လုပ်ပြီး Ctrl+V လည်း ရတယ်</p>
        <img v-if="preview" :src="preview" alt="Mark preview" class="preview" />
      </div>
      <p v-if="error" class="error-text" role="alert">{{ error }}</p>
      <p v-if="message" class="success-text">{{ message }}</p>
      <button class="btn btn-primary btn-block" type="submit" :disabled="busy || !name.trim()">
        <span v-if="busy" class="spinner" aria-hidden="true"></span>
        <span>Card ဆောက်မယ်</span>
      </button>
    </form>

    <input ref="picker" type="file" accept="image/*" hidden @change="onPicked" />

    <h2 class="section-title">Profile Cards <span class="chip">{{ profiles.length }}</span></h2>
    <input v-model="search" class="input" type="search" placeholder="အမည်နဲ့ ရှာရန်" aria-label="Search profiles" />
    <div class="grid">
      <article v-for="p in cards" :key="p.id" class="card item">
        <MarkImage :profile-id="p.id" :mark-key="p.markKey" :alt="p.name" />
        <strong class="name">{{ p.name }}</strong>
        <span class="hint">{{ counts.get(p.id) ? `video ${counts.get(p.id)} ခု` : "video မရှိသေး" }}</span>
        <button type="button" class="btn btn-primary btn-small" :disabled="uploading" @click="emit('upload', p.id)">↑ Video တင်</button>
        <div class="tools">
          <button type="button" class="btn btn-secondary btn-small" :disabled="busy" @click="useImage(p.id, readClipboardImage)">Paste</button>
          <button type="button" class="btn btn-secondary btn-small" :disabled="busy" @click="pick(p.id)">ဖိုင်</button>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.tools { display: flex; flex-wrap: wrap; gap: 8px; }
.preview { max-width: 100%; max-height: 240px; margin-top: 8px; border-radius: 14px; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 12px; margin-top: 12px; }
.item { display: flex; flex-direction: column; gap: 8px; padding: 10px; margin: 0; min-width: 0; }
.name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
