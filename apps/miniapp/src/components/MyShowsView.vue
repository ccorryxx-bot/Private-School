<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import Icon from "./Icon.vue";
import { absUrl, type CatalogVideo, type PassInfo, type ProfileGroup } from "../api";
import { deriveMyShows, formatCountdown, formatTimeLeft, urgency } from "../lib/myShows";

/**
 * D124 My Shows (owner mockup A, bottom-nav tab): individually bought shows
 * with time left, soonest expiry first. Pass/membership coverage is a header
 * banner, not list rows. Data derives from the catalog App already holds —
 * no extra fetch; App refreshes the catalog on tab entry.
 */
const props = defineProps<{
  videos: CatalogVideo[];
  profiles: ProfileGroup[];
  pass: PassInfo;
  memberUntil: number | null;
  error: string | null;
}>();
const emit = defineEmits<{
  open: [video: CatalogVideo];
  browse: [];
  retry: [];
}>();

const nowSec = ref(Math.floor(Date.now() / 1000));
let timer: number | null = null;
onMounted(() => {
  timer = window.setInterval(() => {
    nowSec.value = Math.floor(Date.now() / 1000);
  }, 1000);
});
onBeforeUnmount(() => {
  if (timer !== null) window.clearInterval(timer);
});

const shows = computed(() => deriveMyShows(props.videos, props.profiles, nowSec.value));
const passLeft = computed(() =>
  props.pass.activeUntil !== null && props.pass.activeUntil > nowSec.value
    ? props.pass.activeUntil - nowSec.value
    : null,
);
const memberLeft = computed(() =>
  props.memberUntil !== null && props.memberUntil > nowSec.value
    ? props.memberUntil - nowSec.value
    : null,
);
const covered = computed(() => passLeft.value !== null || memberLeft.value !== null);

function initial(name: string): string {
  return [...name][0]?.toUpperCase() ?? "?";
}
</script>

<template>
  <div class="screen myshows">
    <h1 class="ms-title">🎟 My Shows</h1>

    <div v-if="error" class="center-col">
      <div class="state-icon-pill"><Icon name="alert" :size="40" /></div>
      <p class="state-text">{{ error }}</p>
      <button type="button" class="retry-btn" @click="emit('retry')">
        <Icon name="refresh" :size="18" /> Try again
      </button>
    </div>

    <template v-else>
      <p v-if="passLeft !== null" class="cover-banner">
        👑 All-Access Pass active · {{ formatCountdown(passLeft) }} left
      </p>
      <p v-if="memberLeft !== null" class="cover-banner">
        ⭐ Membership active · {{ formatCountdown(memberLeft) }} left
      </p>

      <template v-if="shows.length > 0">
        <div v-for="show in shows" :key="show.video.id" class="show-row">
          <span class="avatar">
            <img v-if="show.picUrl" :src="absUrl(show.picUrl)" :alt="show.name" />
            <span v-else>{{ initial(show.name) }}</span>
          </span>
          <div class="show-mid">
            <div class="show-name">{{ show.name }}{{ show.ticket ? " · Ticket" : "" }}</div>
            <div
              v-if="show.expiresAt !== null"
              class="show-left"
              :class="urgency(show.expiresAt - nowSec)"
            >
              ⏳ {{ formatTimeLeft(show.expiresAt - nowSec) }} left
            </div>
            <div v-else class="show-left ok">⏳ 24h starts when you watch</div>
          </div>
          <button type="button" class="watch-btn" @click="emit('open', show.video)">Watch</button>
        </div>
        <p class="ms-foot">Expired shows disappear automatically</p>
      </template>

      <div v-else class="center-col empty">
        <div class="state-icon-pill"><Icon name="ticket" :size="40" /></div>
        <h2 class="state-title">No shows yet</h2>
        <p class="state-text">
          <template v-if="covered">
            Your {{ passLeft !== null ? "pass" : "membership" }} covers every paid show —
            pick any room and watch.
          </template>
          <template v-else>Shows you buy will appear here with their time left.</template>
        </p>
        <button type="button" class="browse-btn" @click="emit('browse')">Browse Rooms</button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.myshows {
  padding: 18px 16px 8px;
  overflow-y: auto;
}

.ms-title {
  margin: 0 0 14px;
  font-size: 22px;
  font-weight: 900;
}

.cover-banner {
  margin: 0 0 14px;
  padding: 13px 16px;
  border-radius: 16px;
  background: linear-gradient(140deg, rgba(251, 191, 36, 0.22), rgba(88, 28, 72, 0.45));
  border: 1.5px solid rgba(251, 191, 36, 0.65);
  font-weight: 800;
  font-size: 14px;
  font-variant-numeric: tabular-nums;
}

.show-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 13px 14px;
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.12);
  margin-bottom: 10px;
}

.avatar {
  flex: none;
  width: 48px;
  height: 48px;
  border-radius: 50%;
  border: 2px solid #f472b6;
  background: linear-gradient(135deg, #581c48, #241036);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  font-weight: 900;
  font-size: 19px;
}

.avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.show-mid {
  flex: 1;
  min-width: 0;
}

.show-name {
  font-weight: 900;
  font-size: 15.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.show-left {
  font-size: 13px;
  font-weight: 800;
  margin-top: 2px;
  font-variant-numeric: tabular-nums;
}

.show-left.ok {
  color: #4ade80;
}

.show-left.soon {
  color: #fbbf24;
}

.show-left.urgent {
  color: #f87171;
}

.watch-btn {
  flex: none;
  border: none;
  border-radius: 999px;
  padding: 11px 18px;
  min-height: 44px;
  background: linear-gradient(135deg, #ec4899, #be185d);
  color: #fff;
  font-family: inherit;
  font-weight: 900;
  font-size: 14px;
  cursor: pointer;
  touch-action: manipulation;
  transition: transform 150ms var(--ease-out);
}

.watch-btn:active {
  transform: scale(0.97);
}

.ms-foot {
  margin: 4px 0 0;
  text-align: center;
  font-size: 12.5px;
  color: rgba(255, 255, 255, 0.5);
}

.empty {
  padding-top: 48px;
}

.browse-btn {
  margin-top: 16px;
  border: none;
  border-radius: 999px;
  padding: 14px 28px;
  min-height: 48px;
  background: linear-gradient(135deg, #ec4899, #be185d);
  color: #fff;
  font-family: inherit;
  font-weight: 900;
  font-size: 15px;
  cursor: pointer;
  touch-action: manipulation;
}

.retry-btn {
  margin-top: 14px;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  border: 2px solid rgba(255, 255, 255, 0.25);
  border-radius: 999px;
  padding: 11px 20px;
  background: transparent;
  color: #fff;
  font-family: inherit;
  font-weight: 800;
  cursor: pointer;
}
</style>
