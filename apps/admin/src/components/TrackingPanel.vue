<script setup lang="ts">
import { onUnmounted, ref, watch } from "vue";
import { ApiError, getTracking, type TrackingEvent, type TrackingResponse } from "../api";

/**
 * Tracking tab (D58): what the beacon in the mini app (D51) reports. How many people open the app,
 * how many get in, how long it takes, and why some cannot. Read-only. Refreshes itself every 30 s
 * while this tab is the one on screen, and stops when it is not.
 */
const props = defineProps<{ active: boolean }>();
const emit = defineEmits<{ unauthorized: [] }>();

const POLL_MS = 30_000;
const WINDOWS = [
  { h: 1, label: "1 နာရီ" },
  { h: 6, label: "6 နာရီ" },
  { h: 24, label: "24 နာရီ" },
  { h: 72, label: "3 ရက်" },
  { h: 168, label: "7 ရက်" },
];
const FILTERS: Array<{ v: string; label: string }> = [
  { v: "", label: "အားလုံး" },
  { v: "problems", label: "ပြဿနာများ" },
  { v: "boot", label: "boot" },
  { v: "ready", label: "ready" },
  { v: "slow_boot", label: "slow_boot" },
  { v: "boot_error", label: "boot_error" },
  { v: "api_fail", label: "api_fail" },
  { v: "res_fail", label: "res_fail" },
  { v: "js_error", label: "js_error" },
];
const EV_HELP: Record<TrackingEvent, string> = {
  boot: "ဝင်လာတယ် (visit)",
  ready: "login ပြီး သုံးလို့ရပြီ",
  slow_boot: "၁၀ စက္ကန့်ကျော်လည်း မတက်သေး",
  res_fail: "script / CSS load မရ",
  js_error: "JavaScript error",
  boot_error: "login မအောင် (ပြန်ကြိုးစားပြီးနောက်)",
  api_fail: "server က အဖြေ လုံးဝမပြန် (network / domain)",
};

const hours = ref(24);
const evFilter = ref("");
const data = ref<TrackingResponse | null>(null);
const error = ref("");
const loading = ref(false);
let timer: number | undefined;
let seq = 0;

function badgeClass(ev: TrackingEvent): string {
  if (ev === "ready") return "badge-ready";
  if (ev === "boot") return "badge-queued";
  if (ev === "slow_boot") return "badge-processing";
  return "badge-failed";
}

function fmtTime(sec: number): string {
  return new Date(sec * 1000).toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function fmtMs(ms: number | null): string {
  if (ms === null) return "—";
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function pct(ready: number, visits: number): number {
  return visits > 0 ? Math.min(100, Math.round((1000 * ready) / visits) / 10) : 0;
}

async function load(): Promise<void> {
  if (loading.value) return;
  loading.value = true;
  const mine = ++seq;
  try {
    const res = await getTracking(hours.value, -new Date().getTimezoneOffset(), evFilter.value);
    if (mine !== seq) return;
    data.value = res;
    error.value = "";
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      emit("unauthorized");
      return;
    }
    error.value = "Tracking data ဖတ်လို့မရဘူး။ ပြန်ကြိုးစားပါ";
  } finally {
    loading.value = false;
  }
}

function setHours(h: number): void {
  hours.value = h;
  void load();
}

function setFilter(v: string): void {
  evFilter.value = v;
  void load();
}

function stop(): void {
  if (timer !== undefined) window.clearInterval(timer);
  timer = undefined;
}

watch(
  () => props.active,
  (on) => {
    stop();
    if (on) {
      void load();
      timer = window.setInterval(() => void load(), POLL_MS);
    }
  },
  { immediate: true },
);

onUnmounted(stop);
</script>

<template>
  <div>
    <h2 class="section-title">Tracking</h2>
    <p class="hint">
      mini app ထဲက beacon (D51) ပို့တာ၊ ၃၀ စက္ကန့်တစ်ခါ ကိုယ့်ဘာသာ refresh လုပ်တယ်။
    </p>

    <div class="presets">
      <button
        v-for="w in WINDOWS"
        :key="w.h"
        type="button"
        class="preset"
        :class="{ 'preset-on': hours === w.h }"
        @click="setHours(w.h)"
      >
        {{ w.label }}
      </button>
    </div>

    <p v-if="error" class="error-text" style="margin-top: 12px">{{ error }}</p>

    <div v-if="!data && !error" class="empty-state"><p class="hint">Loading…</p></div>

    <template v-if="data">
      <div class="stat-grid">
        <div class="stat">
          <div class="stat-num">{{ data.totals.visits }}</div>
          <div class="stat-label">ဝင်လာမှု (visits)</div>
        </div>
        <div class="stat">
          <div
            class="stat-num"
            :class="data.totals.successPct === null ? '' : data.totals.successPct >= 90 ? 'stat-good' : 'stat-bad'"
          >
            {{ data.totals.successPct === null ? "—" : `${data.totals.successPct}%` }}
          </div>
          <div class="stat-label">အောင်မြင်စွာ ဝင်နိုင် ({{ data.totals.ready }} / {{ data.totals.visits }})</div>
        </div>
        <div class="stat">
          <div class="stat-num">{{ data.totals.users }}</div>
          <div class="stat-label">user အရေအတွက် (ready ဖြစ်သူ)</div>
        </div>
        <div class="stat">
          <div class="stat-num" :class="data.totals.problems > 0 ? 'stat-bad' : 'stat-good'">
            {{ data.totals.problems }}
          </div>
          <div class="stat-label">ပြဿနာ event</div>
        </div>
        <div class="stat">
          <div class="stat-num">{{ fmtMs(data.totals.p50Ms) }}</div>
          <div class="stat-label">ဝင်ချိန် အလယ် (median)</div>
        </div>
        <div class="stat">
          <div class="stat-num">{{ fmtMs(data.totals.p90Ms) }}</div>
          <div class="stat-label">ဝင်ချိန် နှေးဆုံး ၁၀% (p90)</div>
        </div>
      </div>
      <p v-if="data.totals.late > 0" class="hint" style="margin-top: 8px">
        {{ data.totals.late }} event က user offline ဖြစ်နေလို့ နောက်မှ ရောက်လာတာ (late)။
      </p>
      <p class="hint" style="margin-top: 8px">
        မှတ်ချက်: HTML ကိုယ်တိုင် လုံးဝမပွင့်တဲ့သူကို ဒီမှာ မမြင်ရဘူး (JavaScript မပြေးလို့)။
      </p>

      <h2 class="section-title">ရက်အလိုက် (နောက်ဆုံး ၁၄ ရက်)</h2>
      <p v-if="data.days.length === 0" class="hint">data မရှိသေးဘူး</p>
      <div v-for="d in data.days" :key="d.day" class="card list-card">
        <div class="line">
          <strong>{{ d.day }}</strong>
          <span class="meta">{{ d.ready }} / {{ d.visits }} ဝင်နိုင် · {{ pct(d.ready, d.visits) }}%</span>
        </div>
        <div class="bar" :class="{ 'bar-bad': pct(d.ready, d.visits) < 90 }">
          <i :style="{ width: `${pct(d.ready, d.visits)}%` }"></i>
        </div>
      </div>

      <h2 class="section-title">Domain အလိုက်</h2>
      <p v-if="data.domains.length === 0" class="hint">data မရှိသေးဘူး</p>
      <div v-for="d in data.domains" :key="d.host ?? 'unknown'" class="card list-card">
        <div class="line">
          <strong>{{ d.host ?? "(မသိ)" }}</strong>
          <span class="meta">{{ d.ready }} / {{ d.visits }} ဝင်နိုင် · {{ pct(d.ready, d.visits) }}%</span>
        </div>
        <div class="bar" :class="{ 'bar-bad': pct(d.ready, d.visits) < 90 }">
          <i :style="{ width: `${pct(d.ready, d.visits)}%` }"></i>
        </div>
      </div>

      <h2 class="section-title">ဘာကြောင့် ဝင်မရတာလဲ</h2>
      <p class="hint">
        slow_boot detail: <code>fcss</code> Google Fonts CSS · <code>fwoff</code> font ဖိုင် ·
        <code>tgjs</code> telegram script · <code>app</code> app bundle (1 = ပြီးပြီ, 0 = မပြီးသေး)
      </p>
      <p v-if="data.failures.length === 0" class="hint" style="margin-top: 10px">ဒီအချိန်အတွင်း ပြဿနာ မရှိဘူး ✓</p>
      <div v-for="(f, i) in data.failures" :key="i" class="card list-card" style="margin-top: 10px">
        <div class="line">
          <span class="badge" :class="badgeClass(f.ev)">{{ f.ev }}</span>
          <strong>× {{ f.n }}</strong>
        </div>
        <div class="meta" style="margin-top: 6px">{{ EV_HELP[f.ev] }}</div>
        <div class="meta">
          {{ f.host ?? "(host မသိ)" }}
          <template v-if="f.net"> · {{ f.net }}</template>
          <template v-if="f.online !== null"> · {{ f.online ? "online" : "offline" }}</template>
          · နောက်ဆုံး {{ fmtTime(f.lastAt) }}
        </div>
        <div v-if="f.detail" class="meta" style="color: var(--text)">{{ f.detail }}</div>
      </div>

      <h2 class="section-title">နောက်ဆုံး event များ</h2>
      <div class="presets" style="margin-top: 0">
        <button
          v-for="f in FILTERS"
          :key="f.v"
          type="button"
          class="preset"
          :class="{ 'preset-on': evFilter === f.v }"
          @click="setFilter(f.v)"
        >
          {{ f.label }}
        </button>
      </div>
      <p v-if="data.recent.length === 0" class="hint" style="margin-top: 10px">event မရှိသေးဘူး</p>
      <div v-for="r in data.recent" :key="r.id" class="card list-card" style="margin-top: 10px">
        <div class="line">
          <span class="badge" :class="badgeClass(r.ev)">{{ r.ev }}</span>
          <span class="meta">{{ fmtTime(r.at) }}</span>
        </div>
        <div class="meta" style="margin-top: 6px">
          {{ r.host ?? "(host မသိ)" }}
          <template v-if="r.ms !== null"> · {{ fmtMs(r.ms) }}</template>
          <template v-if="r.net"> · {{ r.net }}</template>
          <template v-if="r.online !== null"> · {{ r.online ? "online" : "offline" }}</template>
          <template v-if="r.late"> · late</template>
          <template v-if="r.country || r.colo"> · {{ [r.country, r.colo].filter(Boolean).join("/") }}</template>
          <template v-if="r.tgId"> · tg {{ r.tgId }}</template>
          · #{{ r.sid.slice(0, 6) }}
        </div>
        <div v-if="r.detail" class="meta" style="color: var(--text)">{{ r.detail }}</div>
      </div>
    </template>
  </div>
</template>
