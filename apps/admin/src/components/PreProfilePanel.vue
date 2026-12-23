<script setup lang="ts">
import { computed, onUnmounted, reactive, ref, watch } from "vue";
import { ApiError, createProfile, uploadProfilePic, type AdminProfile, type AdminVideo, type ContentLabel } from "../api";
import { ClipboardImageError, fitBackground, fitProfilePic, imageFromPasteEvent, isLowResBackground, readClipboardImage } from "../clipboardImage";
import MarkImage from "./MarkImage.vue";

const props = defineProps<{ active: boolean; profiles: AdminProfile[]; videos: AdminVideo[]; uploading: boolean }>();
const emit = defineEmits<{ saved: [profile: AdminProfile]; upload: [profileId: string]; unauthorized: [] }>();

const name = ref("");
const label = ref<ContentLabel | "">("");
type Kind = "pic" | "mark" | "bg";
const SLOTS: { kind: Kind; title: string }[] = [
  { kind: "pic", title: "Official Profile ပုံ (user မြင်ရမယ်)" },
  { kind: "mark", title: "Mark ပုံ (admin ပဲ မြင်ရမယ်)" },
  { kind: "bg", title: "Background ပုံ (Last Show card)" },
];
const files = reactive<Record<Kind, File | null>>({ pic: null, mark: null, bg: null });
const previews = reactive<Record<Kind, string | null>>({ pic: null, mark: null, bg: null });
/** Where the next Ctrl+V goes. Shown with an outline, changed by tapping a slot. */
const activeSlot = ref<Kind>("pic");
const search = ref("");
const busy = ref(false);
const error = ref("");
const message = ref("");
const picker = ref<HTMLInputElement | null>(null);
/** File picker destination: a new-profile slot, or the card whose mark is replaced. */
const pickTarget = ref<{ kind: Kind } | { cardId: string }>({ kind: "pic" });

const preProfiles = computed(() => props.profiles.filter((p) => p.isPre));

const counts = computed(() => {
  const map = new Map<string, number>();
  for (const v of props.videos) if (v.profileId) map.set(v.profileId, (map.get(v.profileId) ?? 0) + 1);
  return map;
});

/** Empty (waiting for a video) profiles first, newest first. */
const cards = computed(() => {
  const q = search.value.trim().toLowerCase();
  return preProfiles.value
    .filter((p) => p.name.toLowerCase().includes(q))
    .sort((a, b) => Number(counts.value.has(a.id)) - Number(counts.value.has(b.id)) || b.createdAt - a.createdAt);
});

for (const { kind } of SLOTS) {
  watch(
    () => files[kind],
    (file, _old, onCleanup) => {
      const url = file ? URL.createObjectURL(file) : null;
      previews[kind] = url;
      if (url) onCleanup(() => URL.revokeObjectURL(url));
    },
  );
}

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

/** Fills a new-profile slot, then points Ctrl+V at the other slot if it is still empty. */
async function fillSlot(kind: Kind, getFile: () => Promise<File>) {
  activeSlot.value = kind;
  await run(async () => {
    const file = await (kind === "bg" ? fitBackground : fitProfilePic)(await getFile());
    files[kind] = file;
    if (kind === "bg" && (await isLowResBackground(file))) message.value = "ပုံက အကျယ် 720px အောက်မို့ နည်းနည်း ဝါးနိုင်တယ်";
    const next = SLOTS.find((s) => !files[s.kind]);
    if (next) activeSlot.value = next.kind;
  });
}

/** Replaces one card's mark at once. */
async function replaceMark(cardId: string, getFile: () => Promise<File>) {
  await run(async () => {
    emit("saved", (await uploadProfilePic(cardId, await fitProfilePic(await getFile()), "mark")).profile);
    message.value = "Mark ပုံ သိမ်းပြီးပြီ";
  });
}

function pick(target: { kind: Kind } | { cardId: string }) {
  pickTarget.value = target;
  picker.value?.click();
}

function onPicked(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  const target = pickTarget.value;
  if ("kind" in target) void fillSlot(target.kind, async () => file);
  else void replaceMark(target.cardId, async () => file);
}

async function create() {
  const clean = name.value.trim();
  if (!clean || busy.value) return;
  if (!files.mark) {
    activeSlot.value = "mark";
    window.alert("mark image ထည့်ပါ bro");
    return;
  }
  await run(async () => {
    const { profile } = await createProfile(clean, label.value || null, true);
    emit("saved", profile);
    const chosen = { ...files };
    name.value = "";
    files.pic = files.mark = files.bg = null;
    activeSlot.value = "pic";
    const failed: string[] = [];
    for (const { kind } of SLOTS) {
      const file = chosen[kind];
      if (!file) continue;
      try {
        emit("saved", (await uploadProfilePic(profile.id, file, kind)).profile);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return emit("unauthorized");
        failed.push({ pic: "Official ပုံ", mark: "Mark ပုံ", bg: "Background ပုံ" }[kind]);
      }
    }
    // The card exists already: name what is missing so the owner does not create a duplicate.
    if (failed.length) error.value = `Card ဆောက်ပြီးပေမယ့် ${failed.join(", ")} မတက်ဘူး — card ကို ထပ်မဆောက်ပါနဲ့`;
    else message.value = `"${profile.name}" card ဆောက်ပြီးပြီ`;
  });
}

/** Ctrl+V while this tab is open goes to the new-profile slot; text pastes normally. */
function onPaste(event: ClipboardEvent) {
  const file = imageFromPasteEvent(event);
  if (!file) return;
  event.preventDefault();
  void fillSlot(activeSlot.value, async () => file);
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
      <div class="slots">
        <div
          v-for="slot in SLOTS"
          :key="slot.kind"
          class="slot"
          :class="{ 'slot-on': activeSlot === slot.kind }"
          @click="activeSlot = slot.kind"
        >
          <strong>{{ slot.title }}</strong>
          <img v-if="previews[slot.kind]" :src="previews[slot.kind] as string" :alt="slot.title" class="preview" />
          <div class="tools">
            <button type="button" class="btn btn-secondary btn-small" :disabled="busy" @click.stop="fillSlot(slot.kind, readClipboardImage)">Paste</button>
            <button type="button" class="btn btn-secondary btn-small" :disabled="busy" @click.stop="pick({ kind: slot.kind })">ဖိုင်ရွေး</button>
            <button v-if="files[slot.kind]" type="button" class="btn btn-ghost btn-small" :disabled="busy" @click.stop="files[slot.kind] = null">ဖယ်ရန်</button>
          </div>
        </div>
      </div>
      <p class="hint">အကွက်ကို နှိပ်ရွေးပြီး Ctrl+V — ဘောင်ပြထားတဲ့ အကွက်ထဲ ဝင်မယ်</p>
      <p v-if="error" class="error-text" role="alert">{{ error }}</p>
      <p v-if="message" class="success-text">{{ message }}</p>
      <button class="btn btn-primary btn-block" type="submit" :disabled="busy || !name.trim()">
        <span v-if="busy" class="spinner" aria-hidden="true"></span>
        <span>Card ဆောက်မယ်</span>
      </button>
    </form>

    <input ref="picker" type="file" accept="image/*" hidden @change="onPicked" />

    <h2 class="section-title">Profile Cards <span class="chip">{{ preProfiles.length }}</span></h2>
    <input v-model="search" class="input" type="search" placeholder="အမည်နဲ့ ရှာရန်" aria-label="Search profiles" />
    <div class="grid">
      <article v-for="p in cards" :key="p.id" class="card item">
        <MarkImage :profile-id="p.id" :mark-key="p.markKey" :alt="p.name" />
        <strong class="name">{{ p.name }}</strong>
        <span class="hint">{{ counts.get(p.id) ? `video ${counts.get(p.id)} ခု` : "video မရှိသေး" }}</span>
        <button type="button" class="btn btn-primary btn-small" :disabled="uploading" @click="emit('upload', p.id)">↑ Video တင်</button>
        <div class="tools">
          <button type="button" class="btn btn-secondary btn-small" :disabled="busy" @click="replaceMark(p.id, readClipboardImage)">Paste</button>
          <button type="button" class="btn btn-secondary btn-small" :disabled="busy" @click="pick({ cardId: p.id })">ဖိုင်</button>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.tools { display: flex; flex-wrap: wrap; gap: 8px; }
.slots { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
.slot { display: flex; flex-direction: column; gap: 8px; padding: 12px; border: 2px solid transparent; border-radius: 16px; background: rgba(255, 255, 255, 0.05); cursor: pointer; min-width: 0; }
.slot-on { border-color: #a3e635; }
.preview { max-width: 100%; max-height: 200px; object-fit: contain; border-radius: 14px; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 12px; margin-top: 12px; }
.item { display: flex; flex-direction: column; gap: 8px; padding: 10px; margin: 0; min-width: 0; }
.name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
