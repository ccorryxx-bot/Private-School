<script setup lang="ts">
/**
 * D105 Extra Videos & Photos on the Off Show profile: Videos/Photos tabs
 * with counts under the three token actions, reference-style grid (blurred
 * locked card, token overlay, caption, duration), 3s hover clip teaser,
 * confirm-before-debit sheet, photo lightbox. The server only answers while
 * the room is Offline for this viewer (403 extra_offline_only otherwise) —
 * then this section renders nothing. Insufficient tokens go to the Top Up
 * page (D101, no popup outside the live room) and the pending item's confirm
 * sheet reopens after a paid return; nothing auto-debits.
 */
import { computed, onMounted, ref, watch } from "vue";
import {
  absUrl,
  ApiError,
  fetchProfileExtras,
  submitBuy,
  unlockExtraPhoto,
  type ExtraPhoto,
  type ExtraVideo,
} from "../api";
import { TOKEN_MMK } from "../lib/tokens";
import { hapticError, hapticSelection, hapticSuccess } from "../telegram";
import ExtraPlayer from "./ExtraPlayer.vue";
import ThumbClip from "./ThumbClip.vue";
import TokenCoin from "./TokenCoin.vue";

export interface PendingExtra {
  kind: "video" | "photo";
  id: string;
  tab: "videos" | "photos";
}

const props = defineProps<{
  profileId: string;
  profileName: string;
  balanceMmk: number;
  /** Tab to open on (restored after a Top Up trip). */
  initialTab?: "videos" | "photos";
  /** Item whose confirm sheet reopens after a paid Top Up return. */
  resumePending?: PendingExtra | null;
}>();
const emit = defineEmits<{
  topup: [pending: PendingExtra];
  balance: [balanceMmk: number];
  tab: [tab: "videos" | "photos"];
  pendingConsumed: [];
}>();

const loading = ref(true);
const hidden = ref(false);
const loadError = ref(false);
const member = ref(false);
const videos = ref<ExtraVideo[]>([]);
const photos = ref<ExtraPhoto[]>([]);
const tab = ref<"videos" | "photos">(props.initialTab ?? "videos");
const toast = ref("");
const busy = ref(false);

const confirmVideo = ref<ExtraVideo | null>(null);
const confirmPhoto = ref<ExtraPhoto | null>(null);
const playing = ref<ExtraVideo | null>(null);
const lightboxIndex = ref<number | null>(null);

const hasVideos = computed(() => videos.value.length > 0);
const hasPhotos = computed(() => photos.value.length > 0);
const balanceTokens = computed(() => Math.floor(props.balanceMmk / TOKEN_MMK));
const lightboxPhoto = computed(() =>
  lightboxIndex.value === null ? null : (photos.value[lightboxIndex.value] ?? null),
);

function fmtDuration(sec: number): string {
  if (!sec) return "";
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

async function load(): Promise<void> {
  loading.value = true;
  loadError.value = false;
  try {
    const res = await fetchProfileExtras(props.profileId);
    member.value = res.member;
    videos.value = res.videos;
    photos.value = res.photos;
    hidden.value = false;
    if (tab.value === "videos" && !hasVideos.value && hasPhotos.value) tab.value = "photos";
    if (tab.value === "photos" && !hasPhotos.value && hasVideos.value) tab.value = "videos";
    resumeConfirm();
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) {
      hidden.value = true;
    } else {
      loadError.value = true;
    }
  } finally {
    loading.value = false;
  }
}

/** After a paid Top Up return: reopen the pending confirm, never auto-debit. */
function resumeConfirm(): void {
  const pending = props.resumePending;
  if (!pending) return;
  emit("pendingConsumed");
  tab.value = pending.tab;
  if (pending.kind === "video") {
    const video = videos.value.find((v) => v.id === pending.id);
    if (video && !video.unlocked) confirmVideo.value = video;
  } else {
    const photo = photos.value.find((p) => p.id === pending.id);
    if (photo && !photo.unlocked) confirmPhoto.value = photo;
  }
}

function selectTab(next: "videos" | "photos"): void {
  hapticSelection();
  tab.value = next;
  emit("tab", next);
}

function tapVideo(video: ExtraVideo): void {
  hapticSelection();
  if (video.unlocked) {
    playing.value = video;
    return;
  }
  confirmVideo.value = video;
}

function tapPhoto(photo: ExtraPhoto, index: number): void {
  hapticSelection();
  lightboxIndex.value = index;
  void photo;
}

async function confirmBuyVideo(): Promise<void> {
  const video = confirmVideo.value;
  if (!video || busy.value) return;
  if (props.balanceMmk < video.tokens * TOKEN_MMK) {
    confirmVideo.value = null;
    emit("topup", { kind: "video", id: video.id, tab: "videos" });
    return;
  }
  busy.value = true;
  try {
    const res = await submitBuy(video.id);
    emit("balance", res.balanceMmk);
    video.owned = true;
    video.unlocked = true;
    confirmVideo.value = null;
    hapticSuccess();
    playing.value = video;
  } catch (err) {
    if (err instanceof ApiError && (err.status === 402 || err.code === "insufficient_balance")) {
      confirmVideo.value = null;
      emit("topup", { kind: "video", id: video.id, tab: "videos" });
    } else if (err instanceof ApiError && err.status === 409) {
      video.unlocked = true;
      confirmVideo.value = null;
      playing.value = video;
    } else if (err instanceof ApiError && err.code === "extra_offline_only") {
      confirmVideo.value = null;
      toast.value = "Her room is on show now — extras come back when she's offline.";
      void load();
    } else {
      hapticError();
      toast.value = "Couldn't unlock. Try again.";
    }
  } finally {
    busy.value = false;
  }
}

async function confirmBuyPhoto(): Promise<void> {
  const photo = confirmPhoto.value;
  if (!photo || busy.value) return;
  if (props.balanceMmk < photo.tokens * TOKEN_MMK) {
    confirmPhoto.value = null;
    emit("topup", { kind: "photo", id: photo.id, tab: "photos" });
    return;
  }
  busy.value = true;
  try {
    const res = await unlockExtraPhoto(photo.id);
    emit("balance", res.balanceMmk);
    photo.owned = true;
    photo.unlocked = true;
    photo.fullUrl = res.fullUrl;
    confirmPhoto.value = null;
    hapticSuccess();
    const index = photos.value.findIndex((p) => p.id === photo.id);
    if (index >= 0) lightboxIndex.value = index;
  } catch (err) {
    if (err instanceof ApiError && err.status === 402) {
      confirmPhoto.value = null;
      emit("topup", { kind: "photo", id: photo.id, tab: "photos" });
    } else if (err instanceof ApiError && err.code === "extra_offline_only") {
      confirmPhoto.value = null;
      toast.value = "Her room is on show now — extras come back when she's offline.";
      void load();
    } else {
      hapticError();
      toast.value = "Couldn't unlock. Try again.";
    }
  } finally {
    busy.value = false;
  }
}

let touchStartX: number | null = null;
function onTouchStart(event: TouchEvent): void {
  touchStartX = event.touches[0]?.clientX ?? null;
}
function onTouchEnd(event: TouchEvent): void {
  if (touchStartX === null || lightboxIndex.value === null) return;
  const dx = (event.changedTouches[0]?.clientX ?? touchStartX) - touchStartX;
  touchStartX = null;
  if (Math.abs(dx) < 48) return;
  stepLightbox(dx < 0 ? 1 : -1);
}
function stepLightbox(delta: number): void {
  if (lightboxIndex.value === null || photos.value.length === 0) return;
  hapticSelection();
  lightboxIndex.value =
    (lightboxIndex.value + delta + photos.value.length) % photos.value.length;
}

watch(
  () => props.profileId,
  () => {
    videos.value = [];
    photos.value = [];
    confirmVideo.value = null;
    confirmPhoto.value = null;
    playing.value = null;
    lightboxIndex.value = null;
    void load();
  },
);
onMounted(() => void load());
</script>

<template>
  <section v-if="!hidden && (loading || loadError || hasVideos || hasPhotos)" class="extras">
    <p v-if="toast" class="toast" role="status">{{ toast }}</p>

    <div v-if="loading" class="skeleton" aria-hidden="true">
      <span v-for="n in 4" :key="n" class="skel-card" />
    </div>
    <div v-else-if="loadError" class="load-error">
      <p>Extras couldn't load.</p>
      <button type="button" class="retry" @click="load">Try again</button>
    </div>
    <template v-else>
      <nav class="tabs" aria-label="Extra media">
        <button
          v-if="hasVideos"
          type="button"
          class="tab"
          :class="{ on: tab === 'videos' }"
          :aria-selected="tab === 'videos'"
          @click="selectTab('videos')"
        >
          Videos <span class="count">{{ videos.length }}</span>
        </button>
        <button
          v-if="hasPhotos"
          type="button"
          class="tab"
          :class="{ on: tab === 'photos' }"
          :aria-selected="tab === 'photos'"
          @click="selectTab('photos')"
        >
          Photos <span class="count">{{ photos.length }}</span>
        </button>
        <span v-if="member" class="member-chip">Fan Club unlocked</span>
      </nav>

      <!-- Videos grid (reference style) -->
      <div v-if="tab === 'videos'" class="grid videos-grid">
        <article v-for="video in videos" :key="video.id" class="card">
          <button
            type="button"
            class="media"
            data-clip-host
            :aria-label="video.unlocked ? `Watch ${video.caption}` : `Unlock ${video.caption} for ${video.tokens} tokens`"
            @click="tapVideo(video)"
          >
            <img
              v-if="video.posterUrl"
              class="poster"
              :class="{ locked: !video.unlocked }"
              :src="absUrl(video.posterUrl)"
              alt=""
              loading="lazy"
            />
            <ThumbClip v-if="video.clipUrl" :src="absUrl(video.clipUrl)" />
            <span v-if="!video.unlocked" class="token-overlay">
              <TokenCoin :size="22" beat />
              <b>{{ video.tokens }} tk</b>
            </span>
            <span v-else class="unlocked-chip">{{ video.owned ? "Unlocked" : "Fan Club" }}</span>
            <span v-if="fmtDuration(video.durationSec)" class="duration">{{ fmtDuration(video.durationSec) }}</span>
          </button>
          <p class="caption">{{ video.caption }}</p>
        </article>
      </div>

      <!-- Photos grid -->
      <div v-else class="grid photos-grid">
        <article v-for="(photo, index) in photos" :key="photo.id" class="card">
          <button
            type="button"
            class="media photo-media"
            :aria-label="photo.unlocked ? `View photo ${photo.caption}` : `Unlock photo for ${photo.tokens} tokens`"
            @click="tapPhoto(photo, index)"
          >
            <img
              class="poster"
              :class="{ locked: !photo.unlocked }"
              :src="absUrl(photo.unlocked && photo.fullUrl ? photo.fullUrl : photo.thumbUrl)"
              alt=""
              loading="lazy"
            />
            <span v-if="!photo.unlocked" class="token-overlay">
              <TokenCoin :size="20" beat />
              <b>{{ photo.tokens }} tk</b>
            </span>
            <span v-else-if="photo.tokens === 0" class="unlocked-chip">Free</span>
          </button>
          <p v-if="photo.caption" class="caption">{{ photo.caption }}</p>
        </article>
      </div>
    </template>

    <!-- Confirm before debit -->
    <template v-if="confirmVideo || confirmPhoto">
      <div class="scrim" @click="confirmVideo = null; confirmPhoto = null" />
      <div class="sheet" role="dialog" aria-label="Unlock extra">
        <p class="sheet-caption">{{ confirmVideo?.caption || confirmPhoto?.caption || profileName }}</p>
        <h3>
          <TokenCoin :size="24" beat />
          Unlock for {{ confirmVideo?.tokens ?? confirmPhoto?.tokens }} tk?
        </h3>
        <p class="sheet-sub">
          Yours forever — watch anytime. Balance {{ balanceTokens }} Token.
        </p>
        <div class="row">
          <button type="button" class="cancel" :disabled="busy" @click="confirmVideo = null; confirmPhoto = null">
            Cancel
          </button>
          <button
            type="button"
            class="confirm"
            :disabled="busy"
            @click="confirmVideo ? confirmBuyVideo() : confirmBuyPhoto()"
          >
            {{ busy ? "Unlocking…" : `Unlock · ${confirmVideo?.tokens ?? confirmPhoto?.tokens} tk` }}
          </button>
        </div>
      </div>
    </template>

    <!-- Photo lightbox -->
    <div
      v-if="lightboxPhoto"
      class="lightbox"
      role="dialog"
      aria-label="Extra photo"
      @touchstart.passive="onTouchStart"
      @touchend.passive="onTouchEnd"
    >
      <img
        class="lightbox-img"
        :class="{ locked: !lightboxPhoto.unlocked }"
        :src="absUrl(lightboxPhoto.unlocked && lightboxPhoto.fullUrl ? lightboxPhoto.fullUrl : lightboxPhoto.thumbUrl)"
        :alt="lightboxPhoto.caption"
      />
      <div class="lightbox-top">
        <button type="button" class="round" aria-label="Close" @click="lightboxIndex = null">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
        <span class="lightbox-count">{{ (lightboxIndex ?? 0) + 1 }} / {{ photos.length }}</span>
      </div>
      <button
        v-if="photos.length > 1"
        type="button"
        class="round nav prev"
        aria-label="Previous photo"
        @click="stepLightbox(-1)"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
      </button>
      <button
        v-if="photos.length > 1"
        type="button"
        class="round nav next"
        aria-label="Next photo"
        @click="stepLightbox(1)"
      >
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M9 5l7 7-7 7" /></svg>
      </button>
      <div class="lightbox-bottom">
        <p v-if="lightboxPhoto.caption" class="lightbox-caption">{{ lightboxPhoto.caption }}</p>
        <button
          v-if="!lightboxPhoto.unlocked"
          type="button"
          class="unlock-btn"
          @click="confirmPhoto = lightboxPhoto"
        >
          <TokenCoin :size="20" beat /> Unlock · {{ lightboxPhoto.tokens }} tk
        </button>
      </div>
    </div>

    <ExtraPlayer
      v-if="playing"
      :video="playing"
      :profile-name="profileName"
      @close="playing = null"
    />
  </section>
</template>

<style scoped>
.extras {
  padding: 18px 2px 6px;
  color: #fff;
}
.toast {
  margin: 0 0 12px;
  padding: 10px 13px;
  border-radius: 14px;
  background: rgba(255, 46, 126, 0.16);
  border: 1px solid rgba(255, 92, 147, 0.45);
  color: #ffd3e4;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.5;
}
.skeleton {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px 12px;
}
.skel-card {
  aspect-ratio: 4 / 3;
  border-radius: 14px;
  background: linear-gradient(100deg, #17181d 40%, #22242c 50%, #17181d 60%);
  background-size: 200% 100%;
  animation: shimmer 1.4s linear infinite;
}
@keyframes shimmer {
  to {
    background-position: -200% 0;
  }
}
.load-error {
  display: flex;
  align-items: center;
  gap: 12px;
  font-weight: 700;
  color: #d8c6ce;
}
.retry {
  font: inherit;
  font-weight: 900;
  border: none;
  border-radius: var(--radius-pill);
  padding: 10px 18px;
  background: rgba(255, 255, 255, 0.13);
  color: #fff;
  cursor: pointer;
}
.tabs {
  display: flex;
  align-items: center;
  gap: 22px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.14);
  margin-bottom: 16px;
}
.tab {
  font: inherit;
  background: none;
  border: none;
  cursor: pointer;
  padding: 10px 2px;
  font-size: 16px;
  font-weight: 800;
  color: #9a858e;
  border-bottom: 3px solid transparent;
  margin-bottom: -1px;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
}
.tab.on {
  color: #fff;
  border-bottom-color: #fff;
}
.tab .count {
  color: #8d7d84;
  font-weight: 700;
  margin-left: 3px;
}
.member-chip {
  margin-left: auto;
  font-size: 11.5px;
  font-weight: 900;
  color: #ffd3e4;
  background: rgba(255, 46, 126, 0.2);
  border: 1px solid rgba(255, 92, 147, 0.5);
  border-radius: var(--radius-pill);
  padding: 5px 10px;
}
.grid {
  display: grid;
  gap: 16px 12px;
}
.videos-grid {
  grid-template-columns: 1fr 1fr;
}
.photos-grid {
  grid-template-columns: repeat(3, 1fr);
  gap: 12px 8px;
}
.card {
  min-width: 0;
}
.media {
  position: relative;
  display: block;
  width: 100%;
  aspect-ratio: 4 / 3;
  border: none;
  padding: 0;
  border-radius: 14px;
  overflow: hidden;
  background: #17181d;
  cursor: pointer;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
}
.photo-media {
  aspect-ratio: 3 / 4;
}
.poster {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  pointer-events: none;
}
.poster.locked {
  filter: blur(6px) brightness(0.82);
  transform: scale(1.12);
}
.token-overlay {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  background: rgba(10, 8, 10, 0.62);
  backdrop-filter: blur(5px);
  border-radius: 16px;
  padding: 10px 14px;
  color: #fff;
  font-size: 15px;
  pointer-events: none;
}
.unlocked-chip {
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 2;
  font-size: 11px;
  font-weight: 900;
  color: #0d1a05;
  background: #a3e635;
  border-radius: var(--radius-pill);
  padding: 4px 9px;
  pointer-events: none;
}
.duration {
  position: absolute;
  right: 8px;
  bottom: 8px;
  z-index: 2;
  font-size: 11.5px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  background: rgba(10, 8, 10, 0.72);
  border-radius: 8px;
  padding: 3px 7px;
  pointer-events: none;
}
.caption {
  margin: 8px 2px 0;
  font-size: 13.5px;
  font-weight: 700;
  line-height: 1.4;
  color: #f6eef1;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.scrim {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: rgba(0, 0, 0, 0.55);
}
.sheet {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 71;
  background: #141014;
  border-top: 1px solid rgba(255, 92, 147, 0.45);
  border-radius: 24px 24px 0 0;
  padding: 20px 18px calc(20px + env(safe-area-inset-bottom, 0px));
  animation: sheet-up 320ms var(--ease-out);
  color: #fff;
}
@keyframes sheet-up {
  from {
    transform: translateY(105%);
  }
}
.sheet-caption {
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  color: #d8c6ce;
  overflow-wrap: anywhere;
}
.sheet h3 {
  margin: 8px 0 0;
  font-size: 20px;
  display: flex;
  gap: 9px;
  align-items: center;
}
.sheet-sub {
  margin: 8px 0 0;
  font-size: 13.5px;
  line-height: 1.6;
  color: #d8c6ce;
}
.sheet .row {
  display: flex;
  gap: 9px;
  margin-top: 16px;
}
.sheet .row button {
  flex: 1;
  font: inherit;
  border: none;
  cursor: pointer;
  border-radius: var(--radius-pill);
  padding: 15px;
  font-weight: 900;
  font-size: 14.5px;
}
.sheet .cancel {
  background: rgba(255, 255, 255, 0.1);
  color: #fff;
}
.sheet .confirm {
  background: linear-gradient(135deg, var(--pink), #c2183a);
  color: #fff;
}
.sheet .confirm:disabled,
.sheet .cancel:disabled {
  opacity: 0.55;
}
.lightbox {
  position: fixed;
  inset: 0;
  z-index: 65;
  background: #000;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
}
.lightbox-img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  pointer-events: none;
}
.lightbox-img.locked {
  width: 100%;
  height: 100%;
  object-fit: cover;
  filter: blur(14px) brightness(0.8);
  transform: scale(1.12);
}
.lightbox-top {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: calc(14px + env(safe-area-inset-top, 0px)) 16px 10px;
  background: linear-gradient(to bottom, rgba(0, 0, 0, 0.65), transparent);
}
.lightbox-count {
  font-weight: 800;
  font-size: 13px;
  color: #d8c6ce;
}
.round {
  flex: none;
  width: 42px;
  height: 42px;
  border-radius: 50%;
  border: none;
  background: rgba(10, 8, 10, 0.6);
  color: #fff;
  display: grid;
  place-items: center;
  cursor: pointer;
}
.round svg {
  width: 20px;
  height: 20px;
}
.nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
}
.nav.prev {
  left: 10px;
}
.nav.next {
  right: 10px;
}
.lightbox-bottom {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 14px 16px calc(20px + env(safe-area-inset-bottom, 0px));
  background: linear-gradient(to top, rgba(0, 0, 0, 0.75), transparent);
}
.lightbox-caption {
  margin: 0;
  font-weight: 800;
  text-align: center;
  overflow-wrap: anywhere;
}
.unlock-btn {
  font: inherit;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  border: none;
  cursor: pointer;
  border-radius: var(--radius-pill);
  padding: 15px 26px;
  font-weight: 900;
  font-size: 15px;
  background: linear-gradient(135deg, var(--pink), #c2183a);
  color: #fff;
}
@media (prefers-reduced-motion: reduce) {
  .skel-card,
  .sheet {
    animation: none;
  }
}
</style>
