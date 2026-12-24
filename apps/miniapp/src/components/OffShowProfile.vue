<script setup lang="ts">
/**
 * D100 Off Show profile (option A, Reference Lounge). Full-bleed hero with
 * exactly three token actions: Offline Tip (yellow primary, reuses the tip
 * sheet), First Access 10 tk, Love Note 5 tk. D105: below the three buttons,
 * the paid Extra Videos/Photos tabs (OffShowExtras) — the page scrolls, the
 * hero keeps the profile picture, empty tabs stay hidden (never shown as 0).
 */
import { computed, ref } from "vue";
import {
  absUrl,
  ApiError,
  submitFirstAccess,
  submitLoveNote,
  type ProfileGroup,
} from "../api";
import { attractionLine, getProfileSocialStats } from "../socialSeed";
import { TOKEN_MMK } from "../lib/tokens";
import { hapticError, hapticSelection, hapticSuccess } from "../telegram";
import OffShowExtras, { type PendingExtra } from "./OffShowExtras.vue";

const props = defineProps<{
  profile: ProfileGroup;
  allProfileIds: string[];
  balanceMmk: number;
  /** D105: extras tab + pending unlock restored after a Top Up trip. */
  extrasTab?: "videos" | "photos";
  resumePending?: PendingExtra | null;
}>();
const emit = defineEmits<{
  back: [];
  tip: [];
  topup: [pending: PendingExtra | null];
  balance: [balanceMmk: number];
  extrasTab: [tab: "videos" | "photos"];
  pendingConsumed: [];
}>();

const FIRST_ACCESS_TK = 10;
const LOVE_NOTE_TK = 5;
const NOTE_MAX = 200;

const src = computed(() => props.profile.bgUrl || props.profile.picUrl);
const stats = computed(() => getProfileSocialStats(props.profile));
const line = computed(() => attractionLine(props.profile, props.allProfileIds));

const lastSeen = computed(() => {
  const at = props.profile.lastSeenAt;
  if (!at) return null;
  const sec = Math.max(0, Math.floor(Date.now() / 1000) - at);
  if (sec < 90) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} minute${min === 1 ? "" : "s"} ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} hour${hr === 1 ? "" : "s"} ago`;
  const day = Math.floor(hr / 24);
  return `${day} day${day === 1 ? "" : "s"} ago`;
});

const firstAccessOn = ref(props.profile.firstAccess === true);
const busy = ref(false);
const toast = ref("");
const noteOpen = ref(false);
const noteText = ref("");

function showToast(text: string): void {
  toast.value = text;
}

async function buyFirstAccess(): Promise<void> {
  hapticSelection();
  if (busy.value) return;
  if (firstAccessOn.value) {
    showToast("First Access is already on for her.");
    return;
  }
  if (props.balanceMmk < FIRST_ACCESS_TK * TOKEN_MMK) {
    emit("topup", null);
    return;
  }
  busy.value = true;
  try {
    const res = await submitFirstAccess(props.profile.id);
    firstAccessOn.value = true;
    emit("balance", res.balanceMmk);
    hapticSuccess();
    showToast(
      res.already
        ? "First Access is already on for her."
        : "First Access on. You'll hear it first when she posts.",
    );
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) emit("topup", null);
    else {
      hapticError();
      showToast("Couldn't set First Access. Try again.");
    }
  } finally {
    busy.value = false;
  }
}

async function sendNote(): Promise<void> {
  const text = noteText.value.trim();
  if (busy.value || !text) return;
  if (props.balanceMmk < LOVE_NOTE_TK * TOKEN_MMK) {
    noteOpen.value = false;
    emit("topup", null);
    return;
  }
  busy.value = true;
  try {
    const res = await submitLoveNote(props.profile.id, text);
    emit("balance", res.balanceMmk);
    noteOpen.value = false;
    noteText.value = "";
    hapticSuccess();
    showToast(`Note sent. ${props.profile.name} reads it before her next show.`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      noteOpen.value = false;
      emit("topup", null);
    } else {
      hapticError();
      showToast("Couldn't send the note. Try again.");
    }
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="offshow">
    <div class="hero">
    <img v-if="src" class="bg" :src="absUrl(src)" alt="" />
    <div class="shade">
      <div class="top">
        <button type="button" class="back" aria-label="Back" @click="emit('back')">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
            <path d="M15 5l-7 7 7 7" />
          </svg>
        </button>
        <span class="offchip">
          <span class="gdot" aria-hidden="true" />
          <b>OFFLINE</b>
          <template v-if="lastSeen"><span>·</span><span>Last seen {{ lastSeen }}</span></template>
        </span>
      </div>

      <div class="spacer" />
      <h2 class="name">{{ profile.name }}</h2>
      <div class="meta">
        <svg class="star" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 2.5l2.9 6 6.6.9-4.8 4.6 1.2 6.5L12 17.4l-5.9 3.1 1.2-6.5L2.5 9.4l6.6-.9z" />
        </svg>
        <span>{{ stats.rating.toFixed(1) }}</span>
        <span>{{ stats.ratingCount }} ratings</span>
        <span class="sep">·</span>
        <span>Private room</span>
      </div>
      <p class="attract">{{ line }}</p>

      <p v-if="toast" class="toast" role="status">{{ toast }}</p>

      <div class="actions">
        <button type="button" class="act yellow" @click="hapticSelection(); emit('tip')">
          <svg class="bob" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <rect x="3.5" y="8" width="17" height="4" rx="1" />
            <path d="M5.5 12v8.5h13V12M12 8v12.5M12 8s-4.5.2-4.5-2.4C7.5 3.4 12 3.8 12 8zm0 0s4.5.2 4.5-2.4C16.5 3.4 12 3.8 12 8z" />
          </svg>
          Offline Tip
        </button>
        <button
          type="button"
          class="act glass"
          :class="{ on: firstAccessOn }"
          :disabled="busy"
          @click="buyFirstAccess"
        >
          <svg class="swing" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z" />
            <path d="M10 21h4" />
          </svg>
          {{ firstAccessOn ? "First Access on" : "First Access" }}
          <span v-if="!firstAccessOn" class="price">10 tk</span>
        </button>
        <button
          type="button"
          class="act glass icononly"
          aria-label="Love Note, 5 tokens"
          @click="hapticSelection(); noteOpen = true"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v8a1.5 1.5 0 0 1-1.5 1.5H12l-4.5 4v-4H5.5A1.5 1.5 0 0 1 4 13.5z" />
            <path d="M8 8.5h8M8 11.5h5" />
          </svg>
        </button>
      </div>

    </div>
    </div>

    <OffShowExtras
      :profile-id="profile.id"
      :profile-name="profile.name"
      :balance-mmk="balanceMmk"
      :initial-tab="extrasTab"
      :resume-pending="resumePending"
      @topup="emit('topup', $event)"
      @balance="emit('balance', $event)"
      @tab="emit('extrasTab', $event)"
      @pending-consumed="emit('pendingConsumed')"
    />

    <button type="button" class="backrooms" @click="emit('back')">Back to rooms</button>

    <template v-if="noteOpen">
      <div class="scrim" @click="noteOpen = false" />
      <div class="sheet" role="dialog" aria-label="Love Note">
        <h3>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v8a1.5 1.5 0 0 1-1.5 1.5H12l-4.5 4v-4H5.5A1.5 1.5 0 0 1 4 13.5z" />
            <path d="M8 8.5h8M8 11.5h5" />
          </svg>
          Love Note · 5 tk
        </h3>
        <p>She reads it before her next show. No reply promised — but your name stays with her.</p>
        <textarea
          v-model="noteText"
          :maxlength="NOTE_MAX"
          rows="3"
          :placeholder="`Write something sweet to ${profile.name}…`"
          aria-label="Love note text"
        />
        <div class="count">{{ [...noteText].length }} / {{ NOTE_MAX }}</div>
        <div class="row">
          <button type="button" class="cancel" @click="noteOpen = false">Cancel</button>
          <button
            type="button"
            class="confirm"
            :disabled="busy || !noteText.trim()"
            @click="sendNote"
          >
            Send · 5 tk
          </button>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.offshow {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  border-radius: 22px;
  background: #000;
  color: #fff;
  scrollbar-width: none;
}
.offshow::-webkit-scrollbar {
  display: none;
}
.hero {
  position: relative;
  flex: none;
  display: flex;
  min-height: 72dvh;
  overflow: hidden;
  border-radius: 22px;
  background: #15161a;
}
.bg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.shade {
  position: relative;
  flex: 1;
  display: flex;
  flex-direction: column;
  padding: 16px;
  min-width: 0;
  background: linear-gradient(
    to top,
    #000 0%,
    rgba(0, 0, 0, 0.72) 42%,
    rgba(0, 0, 0, 0.12) 72%,
    rgba(0, 0, 0, 0.3) 100%
  );
}
.top {
  display: flex;
  align-items: center;
  gap: 10px;
}
.back {
  flex: none;
  width: 42px;
  height: 42px;
  border-radius: 50%;
  border: none;
  background: rgba(0, 0, 0, 0.5);
  color: #fff;
  display: grid;
  place-items: center;
  cursor: pointer;
}
.back svg {
  width: 20px;
  height: 20px;
}
.offchip {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  background: rgba(10, 8, 10, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: var(--radius-pill);
  padding: 8px 13px;
  font-size: 12.5px;
  font-weight: 700;
  color: #e8dde1;
}
.offchip b {
  letter-spacing: 0.07em;
}
.gdot {
  width: 8px;
  height: 8px;
  flex: none;
  border-radius: 50%;
  background: #8d7d84;
}
.spacer {
  flex: 1;
  min-height: 90px;
}
.name {
  margin: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  font-size: 38px;
  font-weight: 900;
  line-height: 1.12;
  text-shadow: 0 2px 18px rgba(0, 0, 0, 0.6);
}
.meta {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  margin-top: 8px;
  font-size: 13.5px;
  font-weight: 700;
  color: #f0e4e8;
}
.meta .star {
  width: 16px;
  height: 16px;
  color: #ffc21a;
}
.meta .sep {
  color: #9a858e;
}
.attract {
  margin: 12px 0 0;
  font-size: 15px;
  line-height: 1.62;
  color: #f6eef1;
  text-shadow: 0 1px 10px rgba(0, 0, 0, 0.7);
}
.toast {
  margin: 14px 0 0;
  padding: 10px 13px;
  border-radius: 14px;
  background: rgba(255, 46, 126, 0.16);
  border: 1px solid rgba(255, 92, 147, 0.45);
  color: #ffd3e4;
  font-size: 13px;
  font-weight: 700;
  line-height: 1.5;
}
.actions {
  display: flex;
  gap: 8px;
  align-items: stretch;
  margin-top: 16px;
  position: relative;
  z-index: 2;
}
.act {
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
  font: inherit;
  border: none;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 7px;
  border-radius: var(--radius-pill);
  padding: 14px 15px;
  font-size: 14px;
  font-weight: 900;
  color: #fff;
  transition: transform 150ms var(--ease-out);
}
.act:active {
  transform: scale(0.96);
}
.act:disabled {
  opacity: 0.65;
}
.act svg {
  width: 19px;
  height: 19px;
  flex: none;
}
.act.yellow {
  flex: 1;
  background: linear-gradient(135deg, #ffd23f, #ffb300);
  color: #231a00;
  box-shadow: 0 8px 24px rgba(255, 194, 26, 0.4);
}
.act.glass {
  background: rgba(255, 255, 255, 0.16);
  backdrop-filter: blur(6px);
}
.act.glass.on {
  background: rgba(255, 46, 126, 0.28);
  border: 1px solid rgba(255, 92, 147, 0.6);
  color: #ffd3e4;
}
.act.icononly {
  padding: 14px 16px;
}
.act .price {
  opacity: 0.75;
  font-size: 12px;
  font-weight: 800;
}
.bob {
  animation: bob 1.9s ease-in-out infinite;
}
@keyframes bob {
  50% {
    transform: translateY(-2.5px) rotate(-4deg);
  }
}
.swing {
  animation: swing 2.4s ease-in-out infinite;
  transform-origin: top center;
}
@keyframes swing {
  0%,
  100% {
    transform: rotate(0);
  }
  12% {
    transform: rotate(11deg);
  }
  26% {
    transform: rotate(-9deg);
  }
  40% {
    transform: rotate(5deg);
  }
  54% {
    transform: rotate(0);
  }
}
.backrooms {
  margin-top: 18px;
  flex: none;
  width: 100%;
  font: inherit;
  border: none;
  cursor: pointer;
  border-radius: var(--radius-pill);
  padding: 15px;
  font-size: 15px;
  font-weight: 900;
  background: rgba(255, 255, 255, 0.13);
  color: #fff;
}
.scrim {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: rgba(0, 0, 0, 0.45);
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
  padding: 18px 18px calc(18px + env(safe-area-inset-bottom, 0px));
  animation: sheet-up 320ms var(--ease-out);
}
@keyframes sheet-up {
  from {
    transform: translateY(105%);
  }
}
.sheet h3 {
  margin: 0;
  font-size: 17px;
  display: flex;
  gap: 9px;
  align-items: center;
}
.sheet h3 svg {
  width: 21px;
  height: 21px;
  color: #ff5c93;
}
.sheet p {
  font-size: 13.5px;
  line-height: 1.6;
  color: #d8c6ce;
  margin: 9px 0 0;
}
.sheet textarea {
  width: 100%;
  margin-top: 13px;
  font: inherit;
  font-size: 14.5px;
  line-height: 1.55;
  color: #fff;
  background: rgba(255, 255, 255, 0.06);
  border: 1.5px solid rgba(255, 92, 147, 0.38);
  border-radius: 16px;
  padding: 12px 14px;
  outline: none;
  resize: none;
}
.sheet textarea:focus {
  border-color: var(--pink);
}
.sheet .count {
  text-align: right;
  font-size: 11.5px;
  color: #9a858e;
  margin-top: 5px;
}
.sheet .row {
  display: flex;
  gap: 9px;
  margin-top: 13px;
}
.sheet .row button {
  flex: 1;
  font: inherit;
  border: none;
  cursor: pointer;
  border-radius: var(--radius-pill);
  padding: 14px;
  font-weight: 900;
  font-size: 14px;
}
.sheet .cancel {
  background: rgba(255, 255, 255, 0.1);
  color: #fff;
}
.sheet .confirm {
  background: linear-gradient(135deg, var(--pink), #c2183a);
  color: #fff;
}
.sheet .confirm:disabled {
  opacity: 0.5;
}
@media (prefers-reduced-motion: reduce) {
  .bob,
  .swing,
  .sheet {
    animation: none;
  }
}
</style>
