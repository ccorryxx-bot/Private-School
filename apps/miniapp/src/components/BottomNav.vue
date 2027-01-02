<script setup lang="ts">
import Icon from "./Icon.vue";
import { hapticSelection } from "../telegram";

/**
 * D115 bottom nav (owner picked option A), D124 adds My Shows, D135 adds
 * More: Rooms / Lounge / My Shows / Free / Tokens (D159 label).
 * Top-level destinations only — App hides it inside rooms and payment
 * flows so the stage and the wall keep the whole screen.
 */
export type NavTab = "rooms" | "lounge" | "myshows" | "more" | "tokens";

defineProps<{ active: NavTab }>();
const emit = defineEmits<{ select: [tab: NavTab] }>();

const TABS: { id: NavTab; label: string; icon: "home" | "sparkles" | "ticket" | "live" | "wallet" }[] = [
  { id: "rooms", label: "Rooms", icon: "home" },
  { id: "lounge", label: "Lounge", icon: "sparkles" },
  { id: "myshows", label: "My Shows", icon: "ticket" },
  { id: "more", label: "Free", icon: "live" },
  { id: "tokens", label: "Tokens", icon: "wallet" },
];

function pick(tab: NavTab): void {
  hapticSelection();
  emit("select", tab);
}
</script>

<template>
  <div class="nav-spacer" aria-hidden="true" />
  <nav class="bottom-nav" aria-label="Main">
    <button
      v-for="t in TABS"
      :key="t.id"
      type="button"
      class="nav-item"
      :class="{ active: active === t.id }"
      :aria-current="active === t.id ? 'page' : undefined"
      @click="pick(t.id)"
    >
      <span class="nav-icon">
        <Icon :name="t.icon" :size="21" />
        <span v-if="t.id === 'lounge'" class="live-dot" aria-hidden="true" />
      </span>
      <span class="nav-label">{{ t.label }}</span>
    </button>
  </nav>
</template>

<style scoped>
.nav-spacer {
  height: calc(96px + env(safe-area-inset-bottom, 0px));
  flex: none;
}

.bottom-nav {
  position: fixed;
  left: 14px;
  right: 14px;
  bottom: calc(12px + env(safe-area-inset-bottom, 0px));
  z-index: 30;
  display: flex;
  gap: 4px;
  padding: 8px 6px;
  border-radius: 26px;
  background: rgba(20, 21, 27, 0.92);
  border: 2px solid rgba(255, 255, 255, 0.12);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
}

.nav-item {
  flex: 1;
  min-height: 56px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  border: none;
  border-radius: 19px;
  background: transparent;
  color: rgba(255, 255, 255, 0.66);
  font-family: inherit;
  cursor: pointer;
  touch-action: manipulation;
  transition: transform 150ms var(--ease-out), background 150ms var(--ease-out), color 150ms var(--ease-out);
}

.nav-item:active {
  transform: scale(0.97);
}

.nav-item.active {
  background: linear-gradient(135deg, #ec4899, #be185d);
  color: #fff;
}

.nav-icon {
  position: relative;
  display: flex;
  line-height: 0;
}

.live-dot {
  position: absolute;
  top: -3px;
  right: -8px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #4ade80;
  box-shadow: 0 0 0 2px rgba(20, 21, 27, 0.92);
  animation: live-pulse 1.8s ease-in-out infinite;
}

.nav-label {
  font-size: 11.5px;
  white-space: nowrap;
  font-weight: 800;
  line-height: 1.2;
}

@keyframes live-pulse {
  50% {
    opacity: 0.35;
  }
}

@media (prefers-reduced-motion: reduce) {
  .live-dot {
    animation: none;
  }
}
</style>
