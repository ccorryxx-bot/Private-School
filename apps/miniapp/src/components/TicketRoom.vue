<script setup lang="ts">
/**
 * Locked Ticket Show room page (D106 Pink Spotlight wall + D107 room page):
 * not fullscreen — like the paid-show room, the blurred stage sits on top and
 * the Live Lounge comment box sits under it, so the room feels inhabited
 * before the ticket is bought. Wall: pink-glow avatar ring, invite line, the
 * show caption as her quote, watching stack, on-air timer, one pink Get
 * Ticket button. No preview, no duration, no balance line (owner call).
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import {
  ApiError,
  absUrl,
  fetchComments,
  fetchPlay,
  postComment,
  type CatalogVideo,
  type CommentItem,
} from "../api";
import { COMMENT_MAX_LEN, ENTRY_STAGE_SEC, SOCIAL_PROOF_CONFIG, maskName } from "../socialSeed";
import { useWatchingCount } from "../lib/watching";
import ActivityTicker from "./ActivityTicker.vue";

const props = defineProps<{
  video: CatalogVideo;
  name: string;
  picUrl: string | null;
  userName: string | null;
  loading: boolean;
  error: string | null;
}>();
defineEmits<{ back: []; buy: [] }>();

const blurUrl = ref("");
let alive = true;

/** D107: random-walk watching count — settles, sometimes dips, never jumps. */
const watchingNow = useWatchingCount();
/** On-air clock: the show is already running when the room opens. */
const onAirSec = ref(90 + Math.floor(Math.random() * 150));
const enteredSec = ref(0);
const onAir = computed(() => {
  const m = Math.floor(onAirSec.value / 60);
  return `${String(m).padStart(2, "0")}:${String(onAirSec.value % 60).padStart(2, "0")}`;
});
/** Welcome lines on entry, then the locked-room unlock nudge (D98 stages). */
const broadcastStage = computed<1 | 4>(() => (enteredSec.value < ENTRY_STAGE_SEC ? 1 : 4));
let clockTimer: number | undefined;

/* ---------- Live Lounge comments (same flow as the paid-show room) ---------- */
const comments = ref<CommentItem[]>([]);
const draft = ref("");
const posting = ref(false);
const commentError = ref("");
let nextTempCommentId = 0;

const ownName = computed(() => props.userName?.trim() || "Guest");
const ownInitial = computed(() => ([...ownName.value][0] ?? "G").toUpperCase());
const commentPlaceholder = computed(() => `Say something nice to ${props.name}…`);
const commentIdentityLabel = computed(() => `Comment as ${maskName(ownName.value)}`);
const quickChips = computed(() => [
  `Hi ${props.name}`,
  "Can't wait for the show",
  "You look amazing tonight",
]);
const commentInput = ref<HTMLInputElement | null>(null);

function pickChip(text: string): void {
  draft.value = text;
  commentInput.value?.focus();
}

const canSendComment = computed(() => draft.value.trim().length > 0 && !posting.value);

async function loadComments(): Promise<void> {
  try {
    const res = await fetchComments(props.video.id);
    comments.value = res.comments;
  } catch {
    // Older worker without the comments route: creator broadcasts still fill the feed.
  }
}

async function submitComment(): Promise<void> {
  const text = draft.value.trim().slice(0, COMMENT_MAX_LEN);
  if (!text || posting.value) return;
  posting.value = true;
  commentError.value = "";
  const tempId = --nextTempCommentId;
  comments.value = [
    ...comments.value,
    {
      id: tempId,
      username: ownName.value,
      text,
      createdAt: Math.floor(Date.now() / 1000),
      mine: true,
    },
  ];
  draft.value = "";
  try {
    const res = await postComment(props.video.id, text);
    comments.value = comments.value.map((c) =>
      c.id === tempId
        ? { ...res.comment, id: tempId, username: res.comment.username || ownName.value, mine: true }
        : c,
    );
  } catch (err) {
    comments.value = comments.value.filter((c) => c.id !== tempId);
    if (!draft.value) draft.value = text;
    commentError.value =
      err instanceof ApiError && err.status === 429
        ? "Slow down a second."
        : err instanceof ApiError && err.status === 400
          ? "Check that comment."
          : "Couldn't post. Try again.";
  } finally {
    posting.value = false;
  }
}

onMounted(async () => {
  clockTimer = window.setInterval(() => {
    onAirSec.value += 1;
    enteredSec.value += 1;
  }, 1000);
  void loadComments();
  try {
    const info = await fetchPlay(props.video.id);
    if (alive) blurUrl.value = absUrl(info.blurUrl);
  } catch {
    // The blurred poster stays; buying does not depend on the loop.
  }
});
onBeforeUnmount(() => {
  alive = false;
  window.clearInterval(clockTimer);
});
</script>

<template>
  <div class="room">
    <section class="stage">
      <video
        class="bg"
        :src="blurUrl || undefined"
        :poster="video.posterUrl ? absUrl(video.posterUrl) : undefined"
        autoplay
        muted
        loop
        playsinline
        disablepictureinpicture
      />
      <div class="shade" aria-hidden="true" />
      <button type="button" class="back" @click="$emit('back')">‹ Back</button>
      <div class="wall">
        <p class="invite"><b>{{ name }}</b> invites you to Ticket Show</p>
        <div class="card">
          <div class="avatar-wrap">
            <div class="ring">
              <img v-if="picUrl" class="avatar" :src="absUrl(picUrl)" :alt="name" />
              <span v-else class="avatar avatar-fallback" aria-hidden="true">{{ name.slice(0, 1) }}</span>
            </div>
            <span class="show-badge">SHOW</span>
          </div>
          <p v-if="video.title" class="caption">“{{ video.title }}”</p>
        </div>
        <div class="watching">
          <span class="faces" aria-hidden="true">
            <span class="face f1" /><span class="face f2" /><span class="face f3" /><span class="face f4" />
          </span>
          <span>{{ watchingNow }} people already watching</span>
        </div>
        <p class="timer">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
            <circle cx="12" cy="13" r="8" /><path d="M12 9v4l2.5 2.5M9 2.5h6" />
          </svg>
          The show is on: <b>{{ onAir }}</b>
        </p>
        <button type="button" class="get" :disabled="loading" @click="$emit('buy')">
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M3 9V7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a2.5 2.5 0 0 0 0 5v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2.5 2.5 0 0 0 0-5zm11-2v2h2V7h-2zm0 4v2h2v-2h-2zm0 4v2h2v-2h-2z" />
          </svg>
          {{ loading ? "Opening…" : `Get Ticket ${video.ticketTokens} tk` }}
        </button>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
      </div>
    </section>

    <ActivityTicker
      v-if="SOCIAL_PROOF_CONFIG.enabled && SOCIAL_PROOF_CONFIG.showTicker"
      class="room-public"
      :creator-name="name"
      :stage="broadcastStage"
      :comments="comments"
      :video-id="video.id"
    />

    <div class="dock">
      <div v-if="!draft" class="quick-chips">
        <button
          v-for="chip in quickChips"
          :key="chip"
          type="button"
          class="quick-chip"
          @click="pickChip(chip)"
        >
          {{ chip }}
        </button>
      </div>
      <form class="comment-bar" @submit.prevent="submitComment">
        <span class="own-avatar" aria-hidden="true">{{ ownInitial }}</span>
        <span class="comment-field">
          <svg class="field-heart" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
          </svg>
          <input
            ref="commentInput"
            v-model="draft"
            class="comment-input"
            type="text"
            :placeholder="commentPlaceholder"
            :maxlength="COMMENT_MAX_LEN"
            autocomplete="off"
            enterkeyhint="send"
            :aria-label="commentIdentityLabel"
          />
        </span>
        <button
          type="submit"
          class="send-btn"
          :disabled="!canSendComment"
          aria-label="Send comment"
        >
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M3.4 20.4l17.8-7.5c.8-.35.8-1.45 0-1.8L3.4 3.6c-.66-.29-1.39.2-1.39.91L2 9.12c0 .5.37.93.87.99L17 12 2.87 13.88c-.5.07-.87.5-.87 1l.01 4.61c0 .72.73 1.2 1.39.91z" />
          </svg>
        </button>
      </form>
      <p v-if="commentError" class="comment-error" role="status">{{ commentError }}</p>
    </div>
  </div>
</template>

<style scoped>
.room {
  background: #000;
  color: #fff;
  padding-bottom: calc(16px + env(safe-area-inset-bottom, 0px));
}
.stage {
  position: relative;
  height: min(64dvh, 580px);
  min-height: 486px;
  overflow: hidden;
  background: #000;
}
.bg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  pointer-events: none;
  /* D108: the blur loop alone read too clear — blur + darken it under a
     smooth black layer so the wall card carries the stage. */
  filter: blur(10px) brightness(0.55) saturate(0.9);
  transform: scale(1.12);
}
.shade {
  position: absolute;
  inset: 0;
  background:
    radial-gradient(90% 55% at 50% 38%, rgba(255, 46, 126, 0.13), transparent 70%),
    linear-gradient(to bottom, rgba(0, 0, 0, 0.62), rgba(0, 0, 0, 0.42) 38%, rgba(0, 0, 0, 0.58) 68%, rgba(0, 0, 0, 0.86));
  pointer-events: none;
}
.back {
  position: absolute;
  top: calc(12px + env(safe-area-inset-top, 0px));
  left: 12px;
  z-index: 3;
  min-height: 48px;
  padding: 0 18px;
  border: 0;
  border-radius: 99px;
  background: rgba(24, 26, 31, 0.72);
  color: #fff;
  font: inherit;
  font-weight: 700;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
}
.wall {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 11px;
  padding: 20px 24px;
  text-align: center;
  pointer-events: none;
}
.wall > * {
  pointer-events: auto;
}
.card {
  position: relative;
  width: min(100%, 360px);
  margin-top: 46px;
  padding: 54px 18px 18px;
  border: 1.5px solid rgba(255, 92, 147, 0.65);
  border-radius: 20px;
  background: rgba(16, 9, 13, 0.58);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  box-shadow: 0 18px 44px rgba(0, 0, 0, 0.5);
}
.avatar-wrap {
  position: absolute;
  top: -46px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  flex-direction: column;
  align-items: center;
}
.show-badge {
  margin-top: -11px;
  z-index: 2;
  padding: 3px 11px;
  border-radius: 6px;
  background: linear-gradient(135deg, #ff2e7e, #c2183a);
  color: #fff;
  font-size: 10px;
  font-weight: 900;
  letter-spacing: 1.6px;
  box-shadow: 0 4px 14px rgba(255, 46, 126, 0.5);
}
.ring {
  padding: 4px;
  border-radius: 50%;
  background: conic-gradient(from 210deg, #ff2e7e, #ffb3cd, #ff2e7e);
  box-shadow: 0 0 38px rgba(255, 46, 126, 0.55);
  animation: ring-in 480ms var(--ease-out) both;
}
.avatar {
  display: block;
  width: 80px;
  height: 80px;
  border-radius: 50%;
  object-fit: cover;
  border: 3px solid #1c0f16;
  /* Dark backing: a half-loaded photo must not show the pink ring through it. */
  background: #241019;
}
.avatar-fallback {
  display: grid;
  place-items: center;
  background: linear-gradient(140deg, #ffb3cd, #ff2e7e 60%, #8f1446);
  font-size: 34px;
  font-weight: 900;
}
.invite {
  margin: 2px 0 0;
  font-size: 16.5px;
  font-weight: 700;
  text-shadow: 0 2px 14px rgba(0, 0, 0, 0.7);
}
.invite b {
  color: #ff5c93;
}
.caption {
  margin: 0;
  max-width: 330px;
  font-size: 18px;
  font-weight: 900;
  line-height: 1.4;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  text-shadow: 0 2px 16px rgba(0, 0, 0, 0.75);
}
.watching {
  display: flex;
  align-items: center;
  gap: 9px;
  font-size: 13.5px;
  font-weight: 700;
  color: #f3dbe4;
  text-shadow: 0 1px 10px rgba(0, 0, 0, 0.7);
}
.faces {
  display: flex;
}
.face {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  border: 2px solid rgba(20, 10, 16, 0.9);
  margin-left: -8px;
}
.face:first-child {
  margin-left: 0;
}
.f1 { background: linear-gradient(140deg, #e5b7c9, #c98aa5); }
.f2 { background: linear-gradient(140deg, #b98fa3, #8f6b7d); }
.f3 { background: linear-gradient(140deg, #f2d3df, #d9a3ba); }
.f4 { background: linear-gradient(140deg, #9a7d8c, #6e5563); }
.timer {
  margin: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13.5px;
  font-weight: 700;
  color: #e8ccd6;
  text-shadow: 0 1px 10px rgba(0, 0, 0, 0.7);
}
.timer svg {
  width: 16px;
  height: 16px;
  color: #ff5c93;
}
.timer b {
  color: #fff;
  font-variant-numeric: tabular-nums;
}
.get {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  width: min(100%, 330px);
  min-height: 56px;
  margin-top: 2px;
  border: 0;
  border-radius: 99px;
  background: linear-gradient(135deg, #ff2e7e, #c2183a);
  color: #fff;
  font: inherit;
  font-size: 17px;
  font-weight: 900;
  box-shadow: 0 10px 28px rgba(255, 46, 126, 0.48);
  cursor: pointer;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
}
.get svg {
  width: 24px;
  height: 24px;
}
.get:active {
  transform: scale(0.97);
}
.get:disabled {
  opacity: 0.6;
}
.error {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: #ff8a8a;
}
.room-public {
  margin: 12px 16px 0;
}
/* Comment dock: same Live Lounge pieces as the paid-show room (D98). */
.dock {
  position: sticky;
  bottom: 0;
  z-index: 10;
  margin-top: 10px;
  padding: 10px 16px calc(12px + env(safe-area-inset-bottom, 0px));
  background: linear-gradient(180deg, rgba(0, 0, 0, 0), #000 22%);
}
.quick-chips {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 8px;
  animation: chips-in 300ms var(--ease-out);
}
@keyframes chips-in {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
}
.quick-chip {
  font: inherit;
  font-size: 12px;
  font-weight: 700;
  color: #ffb3cb;
  background: rgba(255, 46, 126, 0.12);
  border: 1px solid rgba(255, 92, 147, 0.4);
  border-radius: var(--radius-pill);
  padding: 6px 12px;
  cursor: pointer;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
}
.quick-chip:active {
  background: rgba(255, 46, 126, 0.32);
  transform: scale(0.96);
}
.comment-bar {
  display: flex;
  align-items: center;
  gap: 9px;
}
.own-avatar {
  flex: none;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 14px;
  font-weight: 900;
  color: #ff8fb4;
  background: rgba(255, 255, 255, 0.07);
  border: 1.5px solid rgba(255, 92, 147, 0.55);
}
.comment-field {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 46px;
  border-radius: var(--radius-pill);
  border: 1.5px solid rgba(255, 92, 147, 0.38);
  background: rgba(255, 255, 255, 0.06);
  padding: 0 16px;
  transition:
    border-color 200ms var(--ease-out),
    box-shadow 200ms var(--ease-out);
}
.comment-field:focus-within {
  border-color: var(--pink);
  box-shadow: 0 0 0 4px rgba(255, 46, 126, 0.18);
}
.field-heart {
  flex: none;
  width: 16px;
  height: 16px;
  color: #ff5c93;
}
.comment-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: none;
  color: var(--text);
  font: inherit;
  font-size: 13.5px;
  font-weight: 600;
  outline: none;
  padding: 0;
}
.comment-input::placeholder {
  color: rgba(255, 255, 255, 0.55);
  font-weight: 500;
}
.send-btn {
  flex: none;
  width: 46px;
  height: 46px;
  border-radius: 50%;
  border: none;
  background: linear-gradient(135deg, var(--pink), #c2183a);
  color: #fff;
  cursor: pointer;
  display: grid;
  place-items: center;
  box-shadow: 0 6px 18px rgba(255, 46, 126, 0.38);
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
}
.send-btn svg {
  width: 19px;
  height: 19px;
}
.send-btn:active {
  transform: scale(0.92);
}
.send-btn:disabled {
  opacity: 0.45;
  box-shadow: none;
}
.comment-error {
  margin: 6px 2px 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--danger);
}
@keyframes ring-in {
  from {
    opacity: 0;
    transform: scale(0.82);
  }
}
@media (prefers-reduced-motion: reduce) {
  .ring,
  .quick-chips {
    animation: none;
  }
}
</style>
