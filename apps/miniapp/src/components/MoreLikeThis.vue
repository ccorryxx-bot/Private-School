<script setup lang="ts">
import Icon from "./Icon.vue";
import { absUrl, type CatalogVideo } from "../api";
import { formatK, getVideoSocialStats } from "../socialSeed";
import { priceTokens } from "../lib/tokens";

const props = defineProps<{ videos: CatalogVideo[] }>();
const emit = defineEmits<{ open: [video: CatalogVideo] }>();

function metaLine(v: CatalogVideo): string {
  return `${formatK(getVideoSocialStats(v).views)} views · ${v.ticketTokens ? `${v.ticketTokens} tk` : v.access === "free" ? "FREE" : `${priceTokens(v.price)}/tk`}`;
}
</script>

<template>
  <section v-if="props.videos.length >= 2" class="more-like-this" aria-label="More like this">
    <h2 class="more-heading">ထပ်ကြည့်ရန်</h2>
    <div class="more-row">
      <button
        v-for="v in props.videos"
        :key="v.id"
        type="button"
        class="mini"
        @click="emit('open', v)"
      >
        <span class="thumb">
          <img v-if="v.posterUrl" :src="absUrl(v.posterUrl)" :alt="v.title" class="thumb-img" loading="lazy" />
          <Icon v-else name="play" :size="22" />
        </span>
        <span class="mini-title">{{ v.title }}</span>
        <span class="mini-meta">{{ metaLine(v) }}</span>
      </button>
    </div>
  </section>
</template>

<style scoped>
.more-heading {
  font-size: 17px;
  font-weight: 700;
  margin: 0 0 10px;
}

.more-row {
  display: flex;
  gap: 10px;
  overflow-x: auto;
  padding-bottom: 4px;
  scrollbar-width: none;
}

.more-row::-webkit-scrollbar {
  display: none;
}

.mini {
  flex: none;
  width: 128px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}

.thumb {
  height: 72px;
  border-radius: 12px;
  background: var(--surface-deep);
  border: 2px solid rgba(255, 255, 255, 0.1);
  display: grid;
  place-items: center;
  overflow: hidden;
  color: rgba(255, 255, 255, 0.85);
}

.thumb-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.mini-title {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mini-meta {
  font-size: 12px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.75);
}
</style>
