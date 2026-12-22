<script setup lang="ts">
/** Locked Ticket Show: blurred loop only, token button, no preview and no duration. */
import { onBeforeUnmount, onMounted, ref } from "vue";
import { absUrl, fetchPlay, type CatalogVideo } from "../api";
import TokenCoin from "./TokenCoin.vue";

const props = defineProps<{
  video: CatalogVideo;
  name: string;
  picUrl: string | null;
  balanceTokens: string;
  loading: boolean;
  error: string | null;
}>();
defineEmits<{ back: []; buy: [] }>();

const blurUrl = ref("");
let alive = true;

onMounted(async () => {
  try {
    const info = await fetchPlay(props.video.id);
    if (alive) blurUrl.value = absUrl(info.blurUrl);
  } catch {
    // The blurred poster stays; buying does not depend on the loop.
  }
});
onBeforeUnmount(() => {
  alive = false;
});
</script>

<template>
  <div class="room">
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
    <button type="button" class="back" @click="$emit('back')">‹ Back</button>
    <div class="wall">
      <p class="invite"><b>{{ name }}</b> invites you to Ticket Show</p>
      <img v-if="picUrl" class="avatar" :src="absUrl(picUrl)" :alt="name" />
      <span class="badge">Ticket Show</span>
      <button type="button" class="get" :disabled="loading" @click="$emit('buy')">
        <TokenCoin :size="22" />
        {{ loading ? "Opening…" : `Get Ticket ${video.ticketTokens} tk` }}
      </button>
      <p class="balance">Balance · {{ balanceTokens }} Token</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
    </div>
  </div>
</template>

<style scoped>
.room {
  position: fixed;
  inset: 0;
  overflow: hidden;
  background: #000;
  color: #fff;
}
.bg {
  width: 100%;
  height: 100%;
  object-fit: cover;
  pointer-events: none;
  filter: brightness(0.7);
}
.back {
  position: absolute;
  top: calc(12px + env(safe-area-inset-top, 0px));
  left: 12px;
  min-height: 48px;
  padding: 0 18px;
  border: 0;
  border-radius: 99px;
  background: rgba(24, 26, 31, 0.72);
  color: #fff;
  font: inherit;
  font-weight: 700;
}
.wall {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  padding: 24px;
  text-align: center;
  pointer-events: none;
}
.wall > * {
  pointer-events: auto;
}
.invite {
  margin: 0;
  font-size: 18px;
  font-weight: 700;
}
.invite b {
  color: #ffc21a;
}
.avatar {
  width: 96px;
  height: 96px;
  border-radius: 50%;
  object-fit: cover;
}
.badge {
  padding: 4px 12px;
  border-radius: 8px;
  background: #e5383b;
  font-size: 13px;
  font-weight: 800;
}
.get {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  width: min(100%, 320px);
  min-height: 54px;
  border: 0;
  border-radius: 99px;
  background: #ffd21f;
  color: #000;
  font: inherit;
  font-size: 17px;
  font-weight: 800;
}
.get:active {
  transform: scale(0.97);
}
.get:disabled {
  opacity: 0.6;
}
.balance,
.error {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}
.error {
  color: #ff8a8a;
}
</style>
