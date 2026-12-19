<script setup lang="ts">
import { onUnmounted, ref, watch } from "vue";
import { ApiError, getUsers, type UserFilter, type UsersResponse } from "../api";

/**
 * Users tab (D58): who is in the system and what state they are in. Read-only: search by id, @username
 * or name; filter all / buyers (has an active video) / banned; newest first, 25 per page.
 */
const props = defineProps<{ active: boolean }>();
const emit = defineEmits<{ unauthorized: [] }>();

const LIMIT = 25;
const FILTERS: Array<{ v: UserFilter; label: string }> = [
  { v: "all", label: "အားလုံး" },
  { v: "buyers", label: "ဝယ်ထားသူ" },
  { v: "banned", label: "Banned" },
];

const q = ref("");
const filter = ref<UserFilter>("all");
const offset = ref(0);
const data = ref<UsersResponse | null>(null);
const error = ref("");
const loading = ref(false);
let seq = 0;
let debounce: number | undefined;

function fmtMmk(n: number): string {
  return `${n.toLocaleString("en-US")} MMK`;
}

function fmtDate(sec: number): string {
  return new Date(sec * 1000).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

/** "5m", "3h", "2d" relative to the server clock (the admin PC may drift). */
function ago(sec: number, now: number): string {
  const d = Math.max(0, now - sec);
  if (d < 90) return "ခုနကပဲ";
  if (d < 5400) return `${Math.round(d / 60)}m`;
  if (d < 129_600) return `${Math.round(d / 3600)}h`;
  return `${Math.round(d / 86_400)}d`;
}

async function load(): Promise<void> {
  const mine = ++seq;
  loading.value = true;
  try {
    const res = await getUsers(q.value, filter.value, LIMIT, offset.value);
    if (mine !== seq) return; // a newer request superseded this one
    data.value = res;
    error.value = "";
  } catch (err) {
    if (mine !== seq) return;
    if (err instanceof ApiError && err.status === 401) {
      emit("unauthorized");
      return;
    }
    error.value = "User list ဖတ်လို့မရဘူး။ ပြန်ကြိုးစားပါ";
  } finally {
    if (mine === seq) loading.value = false;
  }
}

function setFilter(v: UserFilter): void {
  filter.value = v;
  offset.value = 0;
  void load();
}

function page(delta: number): void {
  offset.value = Math.max(0, offset.value + delta * LIMIT);
  void load();
}

watch(q, () => {
  window.clearTimeout(debounce);
  debounce = window.setTimeout(() => {
    offset.value = 0;
    void load();
  }, 350);
});

watch(
  () => props.active,
  (on) => {
    if (on) void load();
  },
  { immediate: true },
);

onUnmounted(() => window.clearTimeout(debounce));
</script>

<template>
  <div>
    <h2 class="section-title">Users</h2>

    <div v-if="data" class="stat-grid">
      <div class="stat">
        <div class="stat-num">{{ data.summary.total }}</div>
        <div class="stat-label">user အားလုံး</div>
      </div>
      <div class="stat">
        <div class="stat-num stat-good">{{ data.summary.new24h }}</div>
        <div class="stat-label">၂၄ နာရီအတွင်း အသစ် ({{ data.summary.new7d }} / ၇ ရက်)</div>
      </div>
      <div class="stat">
        <div class="stat-num">{{ data.summary.withActive }}</div>
        <div class="stat-label">video ဝယ်ထားသူ (active)</div>
      </div>
      <div class="stat">
        <div class="stat-num" :class="data.summary.banned > 0 ? 'stat-bad' : ''">{{ data.summary.banned }}</div>
        <div class="stat-label">Banned</div>
      </div>
      <div class="stat">
        <div class="stat-num" :class="data.summary.pendingTopups > 0 ? 'stat-bad' : ''">
          {{ data.summary.pendingTopups }}
        </div>
        <div class="stat-label">Pending top-up</div>
      </div>
      <div class="stat">
        <div class="stat-num" style="font-size: 20px">{{ fmtMmk(data.summary.balanceTotalMmk) }}</div>
        <div class="stat-label">wallet balance စုစုပေါင်း</div>
      </div>
    </div>

    <div class="toolbar">
      <input
        v-model="q"
        class="input"
        type="search"
        inputmode="search"
        autocomplete="off"
        placeholder="Telegram id / @username / နာမည် ရှာရန်"
        aria-label="Search users"
      />
    </div>
    <div class="presets" style="margin-top: 8px">
      <button
        v-for="f in FILTERS"
        :key="f.v"
        type="button"
        class="preset"
        :class="{ 'preset-on': filter === f.v }"
        @click="setFilter(f.v)"
      >
        {{ f.label }}
      </button>
    </div>

    <p v-if="error" class="error-text" style="margin-top: 12px">{{ error }}</p>
    <div v-if="!data && !error" class="empty-state"><p class="hint">Loading…</p></div>

    <template v-if="data">
      <p v-if="data.users.length === 0" class="empty-state">ကိုက်ညီတဲ့ user မရှိဘူး</p>

      <div v-for="u in data.users" :key="u.tgId" class="card list-card" style="margin-top: 10px">
        <div class="line">
          <strong>
            {{ u.firstName ?? "—" }}
            <span v-if="u.username" class="meta">@{{ u.username }}</span>
          </strong>
          <span class="line" style="gap: 6px">
            <span v-if="u.banned" class="badge badge-failed">Banned</span>
            <span v-if="u.activeVideos > 0" class="badge badge-ready">ဝယ်ထား</span>
            <span v-if="!u.ageConfirmed" class="badge badge-draft">age မအတည်ပြု</span>
          </span>
        </div>
        <div class="meta" style="margin-top: 4px">
          id {{ u.tgId }} · ဝင်ရောက်ချိန် {{ fmtDate(u.firstSeenAt) }}
          <template v-if="u.lastWatchAt"> · နောက်ဆုံးကြည့် {{ ago(u.lastWatchAt, data.serverNow) }}</template>
          <template v-if="u.botId"> · bot {{ u.botId }}</template>
        </div>
        <div class="meta" style="color: var(--text); margin-top: 4px">
          Balance {{ fmtMmk(u.balanceMmk) }} · Top-up စုစုပေါင်း {{ fmtMmk(u.toppedUpMmk) }} · Video
          {{ u.activeVideos }} active<template v-if="u.pendingVideos > 0"> / {{ u.pendingVideos }} pending</template>
        </div>
      </div>

      <div class="pager">
        <button class="btn btn-secondary btn-small" type="button" :disabled="offset === 0 || loading" @click="page(-1)">
          ← ရှေ့
        </button>
        <span class="meta">
          {{ data.matching === 0 ? 0 : offset + 1 }}–{{ offset + data.users.length }} / {{ data.matching }}
        </span>
        <button
          class="btn btn-secondary btn-small"
          type="button"
          :disabled="offset + data.users.length >= data.matching || loading"
          @click="page(1)"
        >
          နောက် →
        </button>
      </div>
    </template>
  </div>
</template>
