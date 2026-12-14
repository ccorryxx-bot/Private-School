<script setup lang="ts">
import { onBeforeUnmount, reactive, ref } from "vue";
import type { VideoReactions } from "../api";
import { formatK } from "../socialSeed";

const props = defineProps<{ reactions: VideoReactions }>();

type ReactionKind = keyof VideoReactions;

const DEFS: { kind: ReactionKind; emoji: string; label: string }[] = [
  { kind: "heart", emoji: "❤️", label: "Heart reactions" },
  { kind: "fire", emoji: "🔥", label: "Fire reactions" },
  { kind: "wow", emoji: "😮", label: "Wow reactions" },
];

const liked = reactive<Record<ReactionKind, boolean>>({ heart: false, fire: false, wow: false });
const bursts = ref<{ id: number; kind: ReactionKind }[]>([]);
const timers = new Set<number>();
let burstSeq = 0;

function displayCount(kind: ReactionKind): number {
  return props.reactions[kind] + (liked[kind] ? 1 : 0);
}

function toggle(kind: ReactionKind): void {
  liked[kind] = !liked[kind];
  if (!liked[kind]) return;
  const id = ++burstSeq;
  bursts.value = [...bursts.value, { id, kind }];
  const t = window.setTimeout(() => {
    bursts.value = bursts.value.filter((b) => b.id !== id);
    timers.delete(t);
  }, 850);
  timers.add(t);
}

onBeforeUnmount(() => {
  for (const t of timers) window.clearTimeout(t);
  timers.clear();
});
</script>

<template>
  <div class="reactions">
    <button
      v-for="def in DEFS"
      :key="def.kind"
      type="button"
      class="react"
      :class="{ liked: liked[def.kind] }"
      :aria-pressed="liked[def.kind]"
      :aria-label="`${def.label}: ${displayCount(def.kind)}`"
      @click.stop="toggle(def.kind)"
      @keydown.stop
    >
      <span aria-hidden="true">{{ def.emoji }}</span>
      <span>{{ formatK(displayCount(def.kind)) }}</span>
      <span
        v-for="burst in bursts.filter((b) => b.kind === def.kind)"
        :key="burst.id"
        class="float-emoji"
        aria-hidden="true"
      >{{ def.emoji }}</span>
    </button>
  </div>
</template>

<style scoped>
.reactions {
  display: flex;
  gap: 8px;
  margin-top: 14px;
  flex-wrap: wrap;
}

.react {
  position: relative;
  flex: 1 1 0;
  min-width: 64px;
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 8px 6px;
  border-radius: var(--radius-pill);
  border: 2px solid rgba(255, 255, 255, 0.18);
  background: var(--surface);
  color: var(--text);
  font-size: 15px;
  font-weight: 700;
  cursor: pointer;
  font-family: inherit;
  transition: transform 150ms var(--ease-out), border-color 150ms var(--ease-out), background-color 150ms var(--ease-out);
}

button.react:active {
  transform: scale(0.96);
}

.react.liked {
  border-color: var(--lime);
  background: rgba(163, 230, 53, 0.14);
}

.float-emoji {
  position: absolute;
  right: 8px;
  top: -4px;
  font-size: 18px;
  pointer-events: none;
  animation: reaction-float 0.8s ease-out forwards;
}

@keyframes reaction-float {
  from {
    opacity: 1;
    transform: translateY(0) scale(0.8);
  }
  to {
    opacity: 0;
    transform: translateY(-36px) scale(1.15);
  }
}
</style>
