<script setup lang="ts">
import { shownLength, trimFor } from "../lib/trim";
import TokenCoin from "./TokenCoin.vue";
import { balanceTokens } from "../lib/tokens";
import { computed, ref, onBeforeUnmount } from "vue";
import Icon from "./Icon.vue";
import AnimatedLock from "./AnimatedLock.vue";
import AppButton from "./AppButton.vue";
import ReactionBar from "./ReactionBar.vue";
import StatsStrip from "./StatsStrip.vue";
import RecentActivity from "./RecentActivity.vue";
import PromoSpotlight from "./PromoSpotlight.vue";
import LastShowCard from "./LastShowCard.vue";
import ThumbClip from "./ThumbClip.vue";
import MoreLikeThis from "./MoreLikeThis.vue";
import { absUrl, type CatalogVideo, type ContentLabel } from "../api";
import { LABEL_META, effectiveVideoLabel } from "../labels";
import {
  SOCIAL_PROOF_CONFIG,
  buildActivityItems,
  getVideoSocialStats,
} from "../socialSeed";

const props = withDefaults(
  defineProps<{
    videos: CatalogVideo[];
    balanceMmk: number;
    title?: string;
    showBack?: boolean;
    /** Owning profile label (0009); card chip falls back to it per video. */
    profileLabel?: ContentLabel | null;
    /** The open profile is "On Show": every poster gets the breathing play toggle. */
    onShow?: boolean;
    /** The open profile is NOT On Show: unbought videos are closed (D61). */
    offShow?: boolean;
    /** Admins open every room (the server agrees: it never answers show_over to an admin). */
    adminBypass?: boolean;
    /** Profile picture, background of the Last Show card. */
    picUrl?: string | null;
    bgUrl?: string | null;
  }>(),
  { title: "ဗီဒီယိုများ", showBack: false, profileLabel: null, onShow: false, offShow: false, adminBypass: false, picUrl: null, bgUrl: null },
);
const emit = defineEmits<{ open: [video: CatalogVideo]; topup: []; back: [] }>();

function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

function fmtPrice(v: CatalogVideo): string {
  if (v.ticketTokens) return `${v.ticketTokens} tk`;
  if (v.access === "free") return "FREE";
  return `${v.price.toLocaleString("en-US")} MMK`;
}

function labelOf(v: CatalogVideo): ContentLabel | null {
  return effectiveVideoLabel(v, props.profileLabel);
}

function remainingHours(expiresAt: number | null): number | null {
  if (!expiresAt) return null;
  const left = expiresAt - Math.floor(Date.now() / 1000);
  return left > 0 ? Math.max(1, Math.ceil(left / 3600)) : null;
}

function stateChip(v: CatalogVideo): { icon: "lock" | "clock" | "check" | "alert"; label: string; cls: string } {
  if (v.access === "free" && v.state !== "active") {
    return isFreeLocked(v)
      ? { icon: "clock", label: "ကြည့်ပြီးပြီ", cls: "" }
      : { icon: "check", label: "အခမဲ့", cls: "chip-lime" };
  }
  switch (v.state) {
    case "pending":
      return { icon: "clock", label: "စစ်ဆေးနေသည်", cls: "" };
    case "active": {
      const h = remainingHours(v.expiresAt);
      return { icon: "check", label: h ? `ကြည့်နိုင်သည် · ${h} နာရီ ကျန်` : "ကြည့်နိုင်သည်", cls: "chip-lime" };
    }
    case "expired":
      return { icon: "clock", label: "သက်တမ်းကုန်ပြီ", cls: "chip-amber" };
    case "rejected":
      return { icon: "alert", label: "ငြင်းပယ်ခံရသည်", cls: "chip-danger" };
    default:
      return { icon: "lock", label: "ဝယ်ရန်", cls: "" };
  }
}

function progressPct(v: CatalogVideo): number {
  if (!v.durationSec || v.positionSec <= 2) return 0;
  const trim = trimFor(v.id);
  const length = shownLength(trim, v.durationSec);
  return length ? Math.min(100, Math.max(0, ((v.positionSec - trim.head) / length) * 100)) : 0;
}

/** Paid / awaiting-approval videos stay watchable even when the room is closed. */
const OPENABLE_WHEN_CLOSED = new Set(["active", "pending"]);

/** Ticks once a second so the countdown moves and the card reopens by itself. */
const nowSec = ref(Math.floor(Date.now() / 1000));
const clockTimer = window.setInterval(() => (nowSec.value = Math.floor(Date.now() / 1000)), 1000);
onBeforeUnmount(() => window.clearInterval(clockTimer));

function isFreeLocked(v: CatalogVideo): boolean {
  return (v.freeLockedUntil ?? 0) > nowSec.value;
}

function backIn(v: CatalogVideo): string {
  const left = Math.max(0, (v.freeLockedUntil ?? 0) - nowSec.value);
  return [Math.floor(left / 3600), Math.floor(left / 60) % 60, left % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

function isClosed(v: CatalogVideo): boolean {
  if (v.ticketTokens) return false;
  // Free videos ignore the room rotation: only their own post-watch lock closes them.
  if (v.access === "free" && v.state !== "active" && v.state !== "pending") return isFreeLocked(v);
  return props.offShow && !props.adminBypass && !OPENABLE_WHEN_CLOSED.has(v.state);
}

/** In an Off Show room the closed videos are not listed at all: the Last Show card stands for them.
 *  Bought, pending and free videos stay. */
function isHidden(v: CatalogVideo): boolean {
  return props.offShow && v.access !== "free" && isClosed(v);
}

/** The single way into a video from this screen, so a closed room cannot be bypassed from a button. */
function openVideo(v: CatalogVideo): void {
  if (isClosed(v)) return;
  emit("open", v);
}

function onKeydown(event: KeyboardEvent, v: CatalogVideo): void {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    openVideo(v);
  }
}

const social = SOCIAL_PROOF_CONFIG;

function statsFor(v: CatalogVideo) {
  return getVideoSocialStats(v);
}

const firstVideo = computed(() => props.videos[0] ?? null);
const activityItems = computed(() => (firstVideo.value ? buildActivityItems(firstVideo.value) : []));
const moreVideos = computed(() => props.videos.slice(1));
const firstClosed = computed(() => (firstVideo.value ? isClosed(firstVideo.value) : false));

const ctaLabel = computed(() => {
  const v = firstVideo.value;
  if (!v) return "";
  if (v.state === "active") return "ကြည့်ရန်";
  if (v.access === "free") return "အခမဲ့ ကြည့်ရန်";
  return "အခြေအနေကြည့်ရန်";
});

// Locked state: "Unlock" (pink) + the price, shown as two spans in the template.
const ctaLocked = computed(() => firstVideo.value?.state === "locked" && firstVideo.value.access !== "free");
const ctaPrice = computed(() => (firstVideo.value ? `— ${fmtPrice(firstVideo.value)}` : ""));
</script>

<template>
  <div class="screen">
    <div class="catalog-header">
      <div class="catalog-title-row">
        <button
          v-if="props.showBack"
          type="button"
          class="surface catalog-back"
          @click="emit('back')"
        >
          <Icon name="back" :size="20" />
          <span>နောက်သို့</span>
        </button>
        <h1 class="screen-title">{{ props.title }}</h1>
      </div>
      <button type="button" class="chip balance-chip" @click="emit('topup')">
        <TokenCoin :size="24" beat />
        <span>{{ balanceTokens(props.balanceMmk) }} Token</span>
      </button>
    </div>

    <p v-if="props.videos.length === 0" class="state-text">ဗီဒီယို မရှိသေးဘူး</p>

    <div v-else class="catalog-list">
      <LastShowCard v-if="props.offShow && !props.adminBypass" :name="props.title" :pic-url="props.picUrl" :bg-url="props.bgUrl" />
      <template v-for="(v, idx) in props.videos" :key="v.id">
      <article
        v-if="!isHidden(v)"
        class="card"
        data-clip-host
        role="button"
        tabindex="0"
        :class="{ 'is-closed': isClosed(v) }"
        :aria-disabled="isClosed(v) || undefined"
        @click="openVideo(v)"
        @keydown="onKeydown($event, v)"
      >
        <div class="card-poster">
          <img
            v-if="v.posterUrl"
            :src="absUrl(v.posterUrl)"
            :alt="v.title"
            class="card-poster-img"
            loading="lazy"
          />
          <div v-else class="card-poster-fallback">
            <Icon name="play" :size="40" />
            <span class="card-poster-title">{{ v.title }}</span>
          </div>
          <ThumbClip
            v-if="(props.onShow || v.ticketTokens) && v.clipUrl && v.posterUrl"
            :src="absUrl(v.clipUrl)"
          />
          <span
            v-if="labelOf(v)"
            class="chip card-label-chip"
            :style="{
              color: LABEL_META[labelOf(v)!].color,
              borderColor: LABEL_META[labelOf(v)!].color,
            }"
          ><Icon :name="LABEL_META[labelOf(v)!].icon" :size="12" />{{ LABEL_META[labelOf(v)!].chipText }}</span>
          <span v-if="v.ticketTokens" class="chip chip-amber ticket-chip">Ticket Show</span>
          <span
            v-if="props.onShow && v.posterUrl"
            class="surface show-toggle"
            aria-hidden="true"
          ><Icon name="play" :size="24" /></span>
          <span v-if="idx === 0 && social.enabled" class="poster-float" aria-hidden="true">❤️</span>
          <span v-if="idx === 0 && social.enabled" class="poster-float f2" aria-hidden="true">🔥</span>
          <span v-if="idx === 0 && social.enabled" class="poster-float f3" aria-hidden="true">😮</span>
          <div v-if="isClosed(v)" class="off-show-cover">
            <span class="off-show-tag"><span class="off-show-dot" aria-hidden="true"></span>Off Show</span>
            <span v-if="isFreeLocked(v)" class="off-show-tag">Back in {{ backIn(v) }}</span>
          </div>
          <span class="chip card-state-chip" :class="stateChip(v).cls">
            <Icon :name="stateChip(v).icon" :size="14" />
            {{ stateChip(v).label }}
          </span>
          <div v-if="progressPct(v) > 0" class="card-progress">
            <div class="card-progress-fill" :style="{ width: `${progressPct(v)}%` }" />
          </div>
        </div>

        <div class="card-body">
          <div class="card-title">{{ v.title }}</div>
          <div class="card-meta">
            <span v-if="!v.ticketTokens">{{ fmtDuration(shownLength(trimFor(v.id), v.durationSec)) }}</span>
            <span v-if="!v.ticketTokens && v.previewSec > 0">· Preview {{ v.previewSec }} စက္ကန့်</span>
            <span class="card-price">{{ fmtPrice(v) }}</span>
          </div>
          <ReactionBar
            v-if="social.enabled && social.showReactions"
            :reactions="statsFor(v).reactions"
          />
          <StatsStrip
            v-if="social.enabled && social.showStats"
            :views="statsFor(v).views"
            :rating="statsFor(v).rating"
          />
        </div>
      </article>

      <div
        v-if="idx === 0 && social.enabled && (social.showTicker || social.showPromo) && !firstClosed && v.access !== 'free' && !v.ticketTokens"
        class="social-below-first"
      >
        <RecentActivity
          v-if="social.showTicker"
          :items="activityItems"
          :interval-ms="social.tickerIntervalMs"
        />
        <PromoSpotlight
          v-if="social.showPromo"
          :video="firstVideo"
          :interval-ms="social.promoIntervalMs"
          @open="openVideo($event)"
          @topup="emit('topup')"
        />
      </div>
      </template>

      <MoreLikeThis
        v-if="social.enabled && social.showMoreLikeThis && !props.offShow"
        :videos="moreVideos"
        @open="openVideo($event)"
      />
    </div>

    <div
      v-if="social.enabled && social.showStickyCta && firstVideo && !firstClosed"
      class="catalog-cta"
    >
      <AppButton :variant="social.enabled && social.showPromo ? 'secondary' : 'primary'" block @click="openVideo(firstVideo)">
        <Icon v-if="firstVideo.state === 'active'" name="play" :size="20" />
        <AnimatedLock v-else :size="20" />
        <span v-if="ctaLocked"><span class="cta-unlock">Unlock</span> {{ ctaPrice }}</span>
        <span v-else>{{ ctaLabel }}</span>
      </AppButton>
    </div>
  </div>
</template>

<style scoped>
.catalog-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 18px;
}

.catalog-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.catalog-title-row .screen-title {
  margin-bottom: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.catalog-back {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 44px;
  padding: 0 16px 0 10px;
  border: none;
  color: var(--text);
  font-size: 15px;
  font-weight: 700;
  cursor: pointer;
  font-family: inherit;
  flex: none;
}

.balance-chip {
  min-height: 44px;
  padding: 8px 16px;
  font-size: 15px;
  font-weight: 700;
  border: 2px solid transparent;
  cursor: pointer;
  font-family: inherit;
  color: var(--text);
  flex: none;
  margin-top: 2px;
}

.balance-chip:active {
  transform: scale(0.97);
}

.catalog-list {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.card {
  cursor: pointer;
  border-radius: var(--radius-card);
  background: var(--surface-deep);
  overflow: hidden;
  transition: transform 150ms var(--ease-out);
}

.card:active {
  transform: scale(0.985);
}

.card-poster {
  position: relative;
  aspect-ratio: 16 / 9;
  background: #0a0b0e;
}

.card-poster-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.card-poster-fallback {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: rgba(255, 255, 255, 0.85);
  padding: 16px;
  text-align: center;
}

.card-poster-title {
  font-size: 17px;
  font-weight: 700;
  line-height: 1.45;
}

/* "On Show" profile: the same glass toggle as the player controls, slowly
   warming to red and back. The whole card is the tap target (it opens the video). */
.show-toggle {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 52px;
  height: 52px;
  margin: -26px 0 0 -26px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text);
  pointer-events: none;
  z-index: 2;
  animation: show-warm 2.6s ease-in-out infinite;
}

@keyframes show-warm {
  0%,
  100% {
    background: var(--surface);
  }
  50% {
    background: rgba(225, 29, 72, 0.88);
  }
}

@media (prefers-reduced-motion: reduce) {
  .show-toggle {
    animation: none;
    background: rgba(225, 29, 72, 0.7);
  }
}

/* Off Show room (D61, option C): blurred poster, a grey "Off Show" tag (the quiet opposite of
   the red On Show dot) and the message. The card stays visible but cannot be opened. */
.card.is-closed {
  cursor: default;
}

.off-show-cover {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 9px;
  padding: 0 10%;
  text-align: center;
  background: rgba(0, 0, 0, 0.5);
  -webkit-backdrop-filter: blur(10px) saturate(0.5);
  backdrop-filter: blur(10px) saturate(0.5);
}

.off-show-tag {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 11px;
  border-radius: var(--radius-pill);
  background: rgba(255, 255, 255, 0.14);
  color: #d9d9d9;
  font-size: 11px;
  font-weight: 800;
  line-height: 1;
}

.off-show-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #8a8a8a;
}


.card-state-chip {
  position: absolute;
  left: 10px;
  bottom: 10px;
}

.card-label-chip {
  position: absolute;
  top: 10px;
  left: 10px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.03em;
  padding: 4px 7px;
  white-space: nowrap;
  border: 2px solid;
  background: rgba(10, 11, 14, 0.72);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}

.card-progress {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 4px;
  background: rgba(255, 255, 255, 0.18);
}

.card-progress-fill {
  height: 100%;
  background: var(--lime);
}

.card-body {
  padding: 12px 14px 14px;
}

.card-title {
  font-size: 17px;
  font-weight: 700;
  line-height: 1.45;
  margin-bottom: 4px;
}

.card-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 14px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.85);
}

.card-price {
  margin-left: auto;
  font-size: 16px;
  font-weight: 700;
  color: var(--text);
}

.poster-float {
  position: absolute;
  right: 16px;
  bottom: 56px;
  z-index: 2;
  font-size: 20px;
  pointer-events: none;
  animation: poster-float 3.2s ease-out infinite;
}

.poster-float.f2 {
  right: 44px;
  font-size: 16px;
  animation-delay: 1s;
}

.poster-float.f3 {
  right: 8px;
  font-size: 15px;
  animation-delay: 2s;
}

@keyframes poster-float {
  0% {
    transform: translateY(10px) scale(0.8);
    opacity: 0;
  }
  15% {
    opacity: 1;
  }
  100% {
    transform: translateY(-90px) scale(1.15);
    opacity: 0;
  }
}

.social-below-first {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.cta-unlock {
  color: var(--pink);
  font-weight: 700;
}

.catalog-cta {
  position: sticky;
  bottom: calc(12px + env(safe-area-inset-bottom, 0px));
  z-index: 5;
  margin-top: 18px;
  padding: 10px;
  border-radius: var(--radius-pill);
  background: rgba(0, 0, 0, 0.55);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
}
.ticket-chip {
  position: absolute;
  top: 10px;
  right: 10px;
}
</style>
