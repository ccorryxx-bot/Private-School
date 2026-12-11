<script setup lang="ts">
import BrandLogo from "./BrandLogo.vue";
import Icon from "./Icon.vue";
import { absUrl, type ProfileGroup } from "../api";

const props = defineProps<{ profiles: ProfileGroup[]; balanceMmk: number }>();
const emit = defineEmits<{ open: [profile: ProfileGroup]; topup: [] }>();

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
        <Icon name="wallet" :size="16" />
        <span>လက်ကျန် {{ props.balanceMmk.toLocaleString("en-US") }} MMK</span>
      </button>
    </div>

    <p v-if="props.profiles.length === 0" class="state-text">ဗီဒီယို မရှိသေးဘူး</p>

    <div v-else class="profiles-grid">
      <button
        v-for="p in props.profiles"
        :key="p.id"
        type="button"
        class="profile-card"
        @click="emit('open', p)"
        @keydown="onKeydown($event, p)"
      >
        <img
          v-if="p.picUrl"
          :src="absUrl(p.picUrl)"
          :alt="p.name"
          class="profile-pic"
          loading="lazy"
        />
        <span v-else class="profile-pic-fallback" aria-hidden="true">{{ initial(p.name) }}</span>
        <span class="chip profile-count-chip">{{ p.videoCount }} ဗီဒီယို</span>
        <span class="chip profile-name-chip">{{ p.name }}</span>
      </button>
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
  width: clamp(132px, 52vw, 206px);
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

.profiles-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}

.profile-card {
  position: relative;
  aspect-ratio: 4 / 5;
  border: none;
  border-radius: var(--radius-card);
  background: var(--surface-deep);
  overflow: hidden;
  cursor: pointer;
  padding: 0;
  font-family: inherit;
  text-align: left;
  transition: transform 150ms var(--ease-out);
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

.profile-count-chip {
  position: absolute;
  top: 10px;
  right: 10px;
  font-size: 14px;
  font-weight: 700;
}

.profile-name-chip {
  position: absolute;
  left: 10px;
  bottom: 10px;
  max-width: calc(100% - 20px);
  font-size: 15px;
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
