<script setup lang="ts">
import Icon from "./Icon.vue";
import { absUrl, type CatalogVideo } from "../api";

const props = withDefaults(
  defineProps<{ videos: CatalogVideo[]; balanceMmk: number; title?: string; showBack?: boolean }>(),
  { title: "ဗီဒီယိုများ", showBack: false },
);
const emit = defineEmits<{ open: [video: CatalogVideo]; topup: []; back: [] }>();

function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

function fmtPrice(v: CatalogVideo): string {
  return `${v.price.toLocaleString("en-US")} ${v.currency}`;
}

function remainingHours(expiresAt: number | null): number | null {
  if (!expiresAt) return null;
  const left = expiresAt - Math.floor(Date.now() / 1000);
  return left > 0 ? Math.max(1, Math.ceil(left / 3600)) : null;
}

function stateChip(v: CatalogVideo): { icon: "lock" | "clock" | "check" | "alert"; label: string; cls: string } {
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
  return Math.min(100, (v.positionSec / v.durationSec) * 100);
}

function onKeydown(event: KeyboardEvent, v: CatalogVideo): void {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    emit("open", v);
  }
}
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
        <Icon name="wallet" :size="16" />
        <span>လက်ကျန် {{ props.balanceMmk.toLocaleString("en-US") }} MMK</span>
      </button>
    </div>

    <p v-if="props.videos.length === 0" class="state-text">ဗီဒီယို မရှိသေးဘူး</p>

    <div v-else class="catalog-list">
      <article
        v-for="v in props.videos"
        :key="v.id"
        class="card"
        role="button"
        tabindex="0"
        @click="emit('open', v)"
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
            <span>{{ fmtDuration(v.durationSec) }}</span>
            <span v-if="v.previewSec > 0">· အခမဲ့ {{ v.previewSec }} စက္ကန့်</span>
            <span class="card-price">{{ fmtPrice(v) }}</span>
          </div>
        </div>
      </article>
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

.card-state-chip {
  position: absolute;
  left: 10px;
  bottom: 10px;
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
</style>
