<script setup lang="ts">
import { onUnmounted, ref, watch } from "vue";
import { ApiError, getBotStats, type BotStatsBot, type BotStatsResponse, type BotStatsUser } from "../api";

/**
 * D156 Bot Stats tab + D157 per-bot split: bot user counts (total / joined
 * today Yangon / 7d / 30d / payers / age-confirmed), per-bot cards
 * attributing users to the bot they first arrived through (click = filter
 * the recent list), latest joined users with join times + via-bot badge.
 * /start records the user server-side, so main-bot starters count before
 * app open; third-party bots' users appear once they open the mini app.
 */
const props = defineProps<{ active: boolean }>();
const emit = defineEmits<{ unauthorized: [] }>();

const q = ref("");
const botFilter = ref<number | null>(null);
const data = ref<BotStatsResponse | null>(null);
const loading = ref(false);
const error = ref("");
let seq = 0;
let debounce: number | undefined;

/** Asia/Yangon wall time with year, e.g. "28 Dec 2026, 17:58". */
function fmtYangon(sec: number): string {
  return new Date(sec * 1000).toLocaleString("en-GB", {
    timeZone: "Asia/Yangon",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function botName(b: BotStatsBot): string {
  if (b.isMain) return "Main bot";
  if (b.botId === 0) return "Unknown source";
  return b.username ? `@${b.username}` : `Bot ${b.botId}`;
}

function viaLabel(u: BotStatsUser): string | null {
  if (!u.viaBot) return null;
  if (u.viaBot.isMain) return "via Main bot";
  return u.viaBot.username ? `via @${u.viaBot.username}` : `via bot ${u.viaBot.id}`;
}

function pickBot(id: number | null): void {
  botFilter.value = botFilter.value === id ? null : id;
  void load();
}

function nameOf(u: BotStatsUser): string {
  if (u.firstName && u.username) return `${u.firstName} (@${u.username})`;
  if (u.username) return `@${u.username}`;
  if (u.firstName) return u.firstName;
  return `User ${u.tgId}`;
}

async function load(): Promise<void> {
  const mine = ++seq;
  loading.value = true;
  try {
    const res = await getBotStats(q.value, botFilter.value);
    if (mine !== seq) return;
    data.value = res;
    error.value = "";
  } catch (err) {
    if (mine !== seq) return;
    if (err instanceof ApiError && err.status === 401) {
      emit("unauthorized");
      return;
    }
    error.value = "Bot stats ဖတ်လို့မရဘူး။ ပြန်ကြိုးစားပါ";
  } finally {
    if (mine === seq) loading.value = false;
  }
}

watch(
  () => props.active,
  (active) => {
    if (active) void load();
  },
  { immediate: true },
);
watch(q, () => {
  window.clearTimeout(debounce);
  debounce = window.setTimeout(() => void load(), 350);
});
onUnmounted(() => window.clearTimeout(debounce));
</script>

<template>
  <div>
    <h2 class="section-title">📊 Bot Stats</h2>
    <div class="card">
      <div style="display: flex; gap: 10px; margin-bottom: 12px">
        <input
          v-model="q"
          class="input"
          type="search"
          placeholder="🔍 Search username / id…"
          aria-label="Search bot users"
          style="flex: 1"
        />
        <button type="button" class="btn" :disabled="loading" @click="load">↻ Refresh</button>
      </div>
      <p v-if="error" class="error-text">{{ error }}</p>
      <p v-else-if="loading && !data" class="hint">Loading…</p>

      <template v-if="data">
        <div
          style="display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 10px; margin-bottom: 16px"
        >
          <div
            v-for="card in [
              { label: '👥 Total users', value: data.summary.total },
              { label: '🆕 Joined today', value: data.summary.joinedToday },
              { label: '📅 Joined 7 days', value: data.summary.joined7d },
              { label: '🗓 Joined 30 days', value: data.summary.joined30d },
              { label: '💰 Payers', value: data.summary.payers },
              { label: '🔞 Age confirmed', value: data.summary.ageConfirmed },
            ]"
            :key="card.label"
            style="background: rgba(255,255,255,0.05); border: 1.5px solid rgba(255,255,255,0.12); border-radius: 16px; padding: 13px 15px"
          >
            <div style="font-size: 26px; font-weight: 900">{{ card.value.toLocaleString() }}</div>
            <div class="hint">{{ card.label }}</div>
          </div>
        </div>

        <h3 style="margin: 0 0 10px">🤖 By bot (first arrival)</h3>
        <div style="display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 8px">
          <button
            type="button"
            class="btn"
            :style="botFilter === null ? 'border-color: #ff2d78; color: #ff2d78' : ''"
            @click="pickBot(null)"
          >
            All bots
          </button>
          <button
            v-for="b in data.bots"
            :key="b.botId"
            type="button"
            style="text-align: left; background: rgba(255,255,255,0.05); border-radius: 16px; padding: 11px 15px; cursor: pointer; color: inherit"
            :style="
              botFilter === b.botId
                ? 'border: 2px solid #ff2d78'
                : 'border: 1.5px solid rgba(255,255,255,0.12)'
            "
            @click="pickBot(b.botId)"
          >
            <div style="font-weight: 900; font-size: 15.5px">
              {{ botName(b) }}
              <span
                style="font-size: 11px; font-weight: 800; border-radius: 999px; padding: 2px 8px; color: #fff"
                :style="b.status === 'active' ? 'background: #16a34a' : 'background: #6b7280'"
              >
                {{ b.status }}
              </span>
            </div>
            <div class="hint">
              👥 {{ b.totalUsers.toLocaleString() }} · 🆕 today {{ b.joinedToday.toLocaleString() }} · 💰
              {{ b.payers.toLocaleString() }} payers
            </div>
            <div class="hint">
              {{ b.lastJoinAt ? `Last join ${fmtYangon(b.lastJoinAt)} Yangon` : "No joins yet" }}
            </div>
          </button>
        </div>
        <p class="hint" style="margin: 0 0 16px">
          Third-party bot တွေရဲ့ /start ကို track လုပ်မရပါ (webhook က သူတို့ဟာ) — user က mini app
          ဖွင့်တဲ့အချိန်မှ ဒီမှာ ပေါ်လာမယ်။
        </p>

        <h3 style="margin: 0 0 10px">🕘 Recent joined (latest {{ data.users.length }})</h3>
        <p v-if="!data.users.length" class="hint">
          User မတွေ့ပါ — bot မှာ /start နှိပ်တဲ့သူတွေ ဒီမှာ ဝင်လာတဲ့အချိန်နဲ့ ပေါ်လာမယ်။
        </p>
        <div
          v-for="u in data.users"
          :key="u.tgId"
          style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap; background: rgba(255,255,255,0.05); border: 1.5px solid rgba(255,255,255,0.12); border-radius: 16px; padding: 11px 15px; margin-bottom: 8px"
        >
          <span style="font-weight: 900; font-size: 15.5px">{{ nameOf(u) }}</span>
          <span class="hint">id {{ u.tgId }}</span>
          <span
            v-if="u.payer"
            style="background: #16a34a; color: #fff; font-size: 11px; font-weight: 800; border-radius: 999px; padding: 2px 8px"
          >
            💰 Payer
          </span>
          <span v-if="u.ageConfirmed" class="hint">18+ ✓</span>
          <span
            v-if="viaLabel(u)"
            style="background: rgba(255,45,120,0.18); color: #ff8fbf; font-size: 11px; font-weight: 800; border-radius: 999px; padding: 2px 8px"
          >
            {{ viaLabel(u) }}
          </span>
          <span class="hint">🪙 {{ u.balanceTokens.toLocaleString() }} tk</span>
          <span class="hint" style="margin-left: auto">{{ fmtYangon(u.firstSeenAt) }} Yangon</span>
        </div>
      </template>
    </div>
  </div>
</template>
