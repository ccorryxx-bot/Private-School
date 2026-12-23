<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { absUrl } from "../api";

const props = defineProps<{ name: string; picUrl: string | null; bgUrl?: string | null }>();

const src = computed(() => props.bgUrl || props.picUrl);
/** Auto fit: an image close to the card's 4:5 fills it; any other shape is shown whole over a blurred copy. */
const fill = ref(true);
watch(src, () => (fill.value = true));

function onLoad(event: Event): void {
  const img = event.target as HTMLImageElement;
  const ratio = img.naturalWidth / img.naturalHeight;
  fill.value = ratio > 0.65 && ratio < 0.95;
}

const LINES = [
  "Some nights are worth waiting for…",
  "Thank you for watching. Stay close 💋",
  "The lights are off, the story is not over ✨",
  "Next time, don't blink 🔥",
];
/** Picked once per card, so it does not change while the user is reading it. */
const line = LINES[Math.floor(Math.random() * LINES.length)];
</script>

<template>
  <section class="last-show">
    <template v-if="src">
      <img v-if="!fill" class="bg blur" :src="absUrl(src)" alt="" />
      <img class="bg" :class="{ whole: !fill }" :src="absUrl(src)" alt="" @load="onLoad" />
    </template>
    <div class="shade">
      <span class="tag">Last Show</span>
      <h2 class="name">{{ name }}</h2>
      <p class="line">{{ line }}</p>
      <slot />
    </div>
  </section>
</template>

<style scoped>
.last-show { position: relative; display: flex; width: 100%; aspect-ratio: 4 / 5; min-height: 340px; flex-shrink: 0; overflow: hidden; border-radius: 22px; background: #15161a; }
.bg { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.blur { filter: blur(24px) brightness(0.6); transform: scale(1.15); }
.whole { object-fit: contain; object-position: center top; }
.shade { position: relative; display: flex; flex: 1; flex-direction: column; justify-content: flex-end; align-items: flex-start; gap: 8px; padding: 18px; min-width: 0; background: linear-gradient(to top, #000 0%, rgba(0, 0, 0, 0.75) 40%, rgba(0, 0, 0, 0.1) 100%); }
.tag { padding: 6px 14px; border-radius: 999px; background: rgba(24, 26, 31, 0.8); color: #fff; font-size: 13px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; }
.name { max-width: 100%; margin: 0; overflow-wrap: anywhere; color: #fff; font-size: 30px; font-weight: 800; line-height: 1.2; }
.line { margin: 0; color: #fff; font-size: 15px; font-style: italic; line-height: 1.5; }
</style>
