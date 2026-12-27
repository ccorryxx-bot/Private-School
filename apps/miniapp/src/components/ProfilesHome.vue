<script setup lang="ts">
import TokenCoin from "./TokenCoin.vue";
import { balanceTokens } from "../lib/tokens";
import { computed } from "vue";
import BrandLogo from "./BrandLogo.vue";
import Icon from "./Icon.vue";
import { absUrl, type ContentLabel, type ProfileGroup } from "../api";
import { LABEL_META, effectiveProfileLabel } from "../labels";
import { SOCIAL_PROOF_CONFIG, getProfileSocialStats, resolveOnShowIds } from "../socialSeed";

const props = defineProps<{ profiles: ProfileGroup[]; balanceMmk: number }>();
const emit = defineEmits<{ open: [profile: ProfileGroup]; topup: [] }>();

const LABEL_ORDER: (ContentLabel | null)[] = ["ai-generation", "classic", "honors", null];
const NEW_WINDOW_SEC = 7 * 86400;

interface LabelSection {
  key: ContentLabel | null;
  title: string;
  profiles: ProfileGroup[];
  videoCount: number;
  isNew: boolean;
}

function labelOf(p: ProfileGroup): ContentLabel | null {
  return effectiveProfileLabel(p);
}

/** D74: a card says FREE only while it has a free video this viewer can watch right now. */
function hasOpenFree(p: ProfileGroup): boolean {
  const nowSec = Date.now() / 1000;
  return p.videos.some((v) => v.access === "free" && (v.freeLockedUntil ?? 0) <= nowSec);
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

const sections = computed<LabelSection[]>(() => {
  const byLabel = new Map<ContentLabel | null, ProfileGroup[]>(
    LABEL_ORDER.map((key) => [key, []]),
  );
  for (const p of props.profiles) {
    const key = effectiveProfileLabel(p);
    byLabel.get(key)?.push(p);
  }

  // NEW badge: the section holding the most recently added video overall,
  // only when that video is within the last 7 days (createdAt from payload).
  const nowSec = Math.floor(Date.now() / 1000);
  let newestAt = -1;
  let newestLabel: ContentLabel | null = null;
  for (const p of props.profiles) {
    const key = effectiveProfileLabel(p);
    for (const v of p.videos) {
      const ca = v.createdAt ?? 0;
      if (ca > newestAt) {
        newestAt = ca;
        newestLabel = key;
      }
    }
  }
  const newLabel: ContentLabel | null =
    newestAt > 0 && nowSec - newestAt <= NEW_WINDOW_SEC ? newestLabel : null;
  const hasNew = newestAt > 0 && nowSec - newestAt <= NEW_WINDOW_SEC;

  const result: LabelSection[] = [];
  for (const key of LABEL_ORDER) {
    const list = byLabel.get(key) ?? [];
    // Empty sections hidden, except Honors which shows its placeholder note.
    if (list.length === 0 && key !== "honors") continue;
    result.push({
      key,
      title: key ? LABEL_META[key].sectionTitle : "Others",
      profiles: list,
      videoCount: list.reduce((sum, p) => sum + (p.videoCount ?? p.videos.length), 0),
      isNew: hasNew && key === newLabel,
    });
  }
  return result;
});

function countText(s: LabelSection): string {
  const pn = s.profiles.length;
  const vn = s.videoCount;
  return `${pn} ${plural(pn, "profile", "profiles")} · ${vn} ${plural(vn, "video", "videos")}`;
}

const showRatings = SOCIAL_PROOF_CONFIG.enabled && SOCIAL_PROOF_CONFIG.showProfileRatings;

function statsOf(p: ProfileGroup) {
  return getProfileSocialStats(p);
}

const onShowIds = computed(() => resolveOnShowIds(props.profiles));

function isOnShow(p: ProfileGroup): boolean {
  return showRatings && onShowIds.value.has(p.id);
}

function initial(name: string): string {
  return [...name][0] ?? "?";
}

function onKeydown(event: KeyboardEvent, p: ProfileGroup): void {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    emit("open", p);
  }
}
</script>

<template>
  <div class="screen">
    <div class="profiles-header">
      <h1 class="brand-heading"><BrandLogo /></h1>
      <button type="button" class="chip balance-chip" @click="emit('topup')">
        <TokenCoin :size="24" beat />
        <span>{{ balanceTokens(props.balanceMmk) }} Token</span>
      </button>
    </div>

    <p v-if="props.profiles.length === 0" class="state-text">ဗီဒီယို မရှိသေးဘူး</p>

    <div v-else class="label-sections">
      <section v-for="s in sections" :key="s.key ?? 'others'" class="label-section">
        <div class="section-head">
          <span
            class="section-badge"
            :style="{
              color: s.key ? LABEL_META[s.key].color : '#d1d5db',
              borderColor: s.key ? LABEL_META[s.key].color : 'rgba(255, 255, 255, 0.35)',
            }"
            aria-hidden="true"
          >
            <Icon :name="s.key ? LABEL_META[s.key].icon : 'tag'" :size="18" />
          </span>
          <h2 class="section-title">{{ s.title }}</h2>
          <span v-if="s.isNew" class="new-badge">NEW</span>
          <span v-if="s.profiles.length > 0" class="section-count">{{ countText(s) }}</span>
        </div>

        <div v-if="s.key === 'honors' && s.profiles.length === 0" class="honors-placeholder">
          <span class="honors-badge" aria-hidden="true"><Icon name="trophy" :size="26" /></span>
          <div class="honors-text">
            <div class="honors-title">Honors</div>
            <div class="honors-sub">Premium curated collection</div>
          </div>
        </div>

        <div v-if="s.profiles.length > 0" class="profiles-grid">
          <button
            v-for="p in s.profiles"
            :key="p.id"
            type="button"
            class="profile-card"
            @click="emit('open', p)"
            @keydown="onKeydown($event, p)"
          >
            <span class="profile-thumb" :class="{ 'is-on-show': isOnShow(p) }">
              <img
                v-if="p.picUrl"
                :src="absUrl(p.picUrl)"
                :alt="p.name"
                class="profile-pic"
                loading="lazy"
              />
              <span v-else class="profile-pic-fallback" aria-hidden="true">{{ initial(p.name) }}</span>
              <span
                v-if="labelOf(p)"
                class="chip profile-label-chip"
                :style="{
                  color: LABEL_META[labelOf(p)!].color,
                  borderColor: LABEL_META[labelOf(p)!].color,
                }"
              ><Icon :name="LABEL_META[labelOf(p)!].icon" :size="11" />{{ LABEL_META[labelOf(p)!].chipText }}</span>
              <span v-if="hasOpenFree(p)" class="chip profile-free-chip">FREE</span>
              <span class="chip profile-count-chip">{{ p.videoCount }} {{ plural(p.videoCount, "Video", "Videos") }}</span>
            </span>
            <span v-if="showRatings" class="profile-meta">
              <span class="profile-name-row">
                <span class="profile-name">{{ p.name }}</span>
                <span v-if="p.videos.some((v) => v.ticketTokens)" class="on-show-pill">Ticket Show</span>
                <span v-else-if="isOnShow(p)" class="on-show-pill"><span class="on-show-dot" aria-hidden="true"></span>On Show</span>
                <span v-if="p.isNew" class="new-badge">NEW</span>
              </span>
              <span class="profile-rating">
                <b>{{ statsOf(p).rating.toFixed(1) }}</b>
                <Icon name="star" :size="14" class="rating-star" />
                <span>{{ statsOf(p).ratingCount }} ratings</span>
                <span class="rating-chevron" aria-hidden="true">›</span>
              </span>
            </span>
          </button>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.profiles-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 18px;
}

.brand-heading {
  margin: 4px 0 0;
  line-height: 0;
  flex: 0 1 auto;
  min-width: 0;
  width: clamp(120px, 44vw, 172px);
  max-width: 100%;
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

.label-section {
  margin-top: 26px;
}

.label-section:first-child {
  margin-top: 0;
}

.section-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
}

.section-badge {
  width: 32px;
  height: 32px;
  border-radius: 10px;
  border: 2px solid;
  background: rgba(255, 255, 255, 0.06);
  display: flex;
  align-items: center;
  justify-content: center;
  flex: none;
}

.section-title {
  font-size: 19px;
  font-weight: 700;
  color: var(--text);
  margin: 0;
  letter-spacing: 0.01em;
}

.new-badge {
  font-size: 11px;
  font-weight: 800;
  letter-spacing: 0.06em;
  color: #0a0f05;
  background: var(--lime);
  padding: 3px 8px;
  border-radius: 999px;
  flex: none;
}

.section-count {
  margin-left: auto;
  font-size: 13px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.62);
  white-space: nowrap;
}

.honors-placeholder {
  display: flex;
  align-items: center;
  gap: 14px;
  border: 2px solid rgba(227, 179, 65, 0.35);
  background: rgba(227, 179, 65, 0.07);
  border-radius: var(--radius-card);
  padding: 18px;
}

.honors-badge {
  width: 52px;
  height: 52px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(227, 179, 65, 0.14);
  border: 2px solid rgba(227, 179, 65, 0.45);
  color: #e3b341;
  flex: none;
}

.honors-title {
  font-size: 17px;
  font-weight: 700;
  color: var(--text);
}

.honors-sub {
  font-size: 14px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.72);
  margin-top: 2px;
}

.profiles-grid {
  display: grid;
  /* minmax(0, ...), not 1fr: a long nowrap name beside the On Show pill must
     truncate, never widen its column (D69). */
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 18px 14px;
  --on-show: #e11d48;
}

.profile-card {
  position: relative;
  display: block;
  border: none;
  background: none;
  padding: 0;
  cursor: pointer;
  font-family: inherit;
  text-align: left;
  color: var(--text);
  transition: transform 150ms var(--ease-out);
}

.profile-thumb {
  position: relative;
  display: block;
  aspect-ratio: 4 / 5;
  border-radius: var(--radius-card);
  background: var(--surface-deep);
  overflow: hidden;
}

.profile-thumb.is-on-show {
  box-shadow: 0 0 0 2px var(--on-show);
}

.profile-card:active {
  transform: scale(0.98);
}

.profile-pic {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.profile-pic-fallback {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #0a0b0e;
  color: rgba(255, 255, 255, 0.9);
  font-size: 56px;
  font-weight: 700;
  line-height: 1.4;
}

.profile-label-chip {
  position: absolute;
  bottom: 8px;
  left: 8px;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.01em;
  padding: 4px 6px;
  border: 2px solid;
  background: rgba(10, 11, 14, 0.72);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  white-space: nowrap;
}

/* Top-left corner (D76). Solid fill so it reads at a glance over any picture. */
.profile-free-chip {
  position: absolute;
  top: 8px;
  left: 8px;
  font-size: 11px;
  font-weight: 900;
  letter-spacing: 0.06em;
  padding: 3px 8px;
  background: var(--lime);
  color: #0a0b0e;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.5);
}

.profile-count-chip {
  position: absolute;
  top: 8px;
  right: 8px;
  font-size: 11.5px;
  font-weight: 700;
  padding: 4px 7px;
  white-space: nowrap;
}

.profile-meta {
  display: block;
  margin: 9px 2px 0;
}

.profile-name-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.profile-name {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 15px;
  font-weight: 700;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.on-show-pill {
  position: relative;
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  background: var(--on-show);
  color: #fff;
  font-size: 11px;
  font-weight: 800;
  line-height: 1;
  white-space: nowrap;
}

.on-show-pill::after {
  content: "";
  position: absolute;
  inset: -2px;
  border-radius: inherit;
  border: 2px solid var(--on-show);
  animation: on-show-pulse 1.6s ease-out infinite;
  pointer-events: none;
}

.on-show-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #fff;
  animation: on-show-blink 1.2s ease-in-out infinite;
}

.profile-rating {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 3px;
  font-size: 13px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.62);
}

.profile-rating b {
  color: var(--text);
  font-weight: 700;
}

.rating-star {
  color: var(--amber);
  fill: currentColor;
  flex: none;
}

.rating-chevron {
  font-size: 16px;
  line-height: 1;
}

@keyframes on-show-pulse {
  0% {
    transform: scale(1);
    opacity: 0.9;
  }
  100% {
    transform: scale(1.14);
    opacity: 0;
  }
}

@keyframes on-show-blink {
  50% {
    opacity: 0.3;
  }
}

@media (prefers-reduced-motion: reduce) {
  .on-show-pill::after,
  .on-show-dot {
    animation: none;
  }
}
</style>
