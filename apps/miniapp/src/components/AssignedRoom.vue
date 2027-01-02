<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import TokenCoin from "./TokenCoin.vue";
import BrandLogo from "./BrandLogo.vue";
import { absUrl, type ProfileGroup } from "../api";
import { balanceTokens, priceTokens } from "../lib/tokens";
import { useWatchingCount } from "../lib/watching";
import { track } from "../lib/track";

/**
 * D158 1-user-1-room, A Full Hero (owner picked): one assigned room fills
 * the Rooms tab — LIVE feel, doors-close countdown to Yangon midnight,
 * value chips, Watch For, one skip a day, tomorrow silhouettes (not
 * tappable). No MMK on this wall (owner invariant); duration is text only,
 * never a seek bar. Preview seconds are untouched.
 */
const props = defineProps<{
  profile: ProfileGroup;
  tomorrow: ProfileGroup[];
  skipsLeft: number;
  balanceMmk: number;
}>();
const emit = defineEmits<{ open: [profile: ProfileGroup]; skip: []; topup: [] }>();

const watching = useWatchingCount();

const video = computed(
  () =>
    props.profile.videos.find((v) => v.access === "paid" && !v.ticketTokens) ??
    props.profile.videos[0] ??
    null,
);
const durationText = computed(() => {
  const sec = video.value?.durationSec ?? 0;
  if (!sec) return "";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
});

/** Milliseconds until the next Asia/Yangon midnight (UTC+6:30, no DST). */
function msToYangonMidnight(nowMs: number): number {
  const offsetMs = 6.5 * 3600 * 1000;
  const yangon = new Date(nowMs + offsetMs);
  const nextMidnightUtc =
    Date.UTC(yangon.getUTCFullYear(), yangon.getUTCMonth(), yangon.getUTCDate() + 1) - offsetMs;
  return Math.max(0, nextMidnightUtc - nowMs);
}
const nowMs = ref(Date.now());
let timer: number | undefined;
onMounted(() => {
  timer = window.setInterval(() => (nowMs.value = Date.now()), 1000);
});
onBeforeUnmount(() => window.clearInterval(timer));
const countdown = computed(() => {
  const total = Math.floor(msToYangonMidnight(nowMs.value) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
});

function onWatch(): void {
  track("watch_for_click", props.profile.id);
  emit("open", props.profile);
}
function initial(name: string): string {
  return [...name][0] ?? "?";
}
</script>

<template>
  <div class="screen assigned">
    <div class="assigned-head">
      <h1 class="brand-heading"><BrandLogo /></h1>
      <button type="button" class="chip balance-chip" @click="emit('topup')">
        <TokenCoin :size="24" beat />
        <span>{{ balanceTokens(props.balanceMmk) }} Token</span>
      </button>
    </div>

    <div class="hero">
      <img
        v-if="profile.bgUrl || profile.picUrl"
        :src="absUrl(profile.bgUrl ?? profile.picUrl!)"
        :alt="profile.name"
        class="hero-img"
      />
      <span v-else class="hero-fallback" aria-hidden="true">{{ initial(profile.name) }}</span>
      <span class="live-badge"><span class="live-dot" aria-hidden="true"></span>LIVE</span>
      <span class="watching-chip">{{ watching }} watching</span>
      <span v-if="profile.isNew" class="new-badge">NEW</span>
    </div>

    <div class="name-row">
      <h2 class="room-name">{{ profile.name }}</h2>
      <span class="doors">Doors close {{ countdown }}</span>
    </div>

    <div class="chips">
      <span v-if="durationText" class="value-chip">Full show {{ durationText }}</span>
      <span class="value-chip">24h rewatch</span>
      <span class="value-chip">My Shows</span>
    </div>

    <button v-if="video" type="button" class="watch-btn" @click="onWatch">
      <TokenCoin :size="24" />
      <span>Watch For {{ priceTokens(video.price) }} tk</span>
    </button>
    <p class="unlock-note">Unlock once · watch again for 24h</p>

    <button
      v-if="skipsLeft > 0"
      type="button"
      class="skip-btn"
      @click="emit('skip')"
    >
      Skip tonight ({{ skipsLeft }} left)
    </button>
    <p v-else class="skip-done">Tonight's room is set</p>

    <template v-if="tomorrow.length">
      <h3 class="tomorrow-title">TOMORROW</h3>
      <div class="tomorrow-row" aria-hidden="true">
        <span v-for="p in tomorrow.slice(0, 3)" :key="p.id" class="silhouette">
          <img v-if="p.picUrl" :src="absUrl(p.picUrl)" alt="" class="silhouette-img" loading="lazy" />
          <span class="silhouette-q">?</span>
        </span>
      </div>
    </template>
  </div>
</template>

<style scoped>
.assigned-head { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; margin-bottom:14px; }
.brand-heading { margin:4px 0 0; line-height:0; width:clamp(120px,44vw,172px); }
.balance-chip { min-height:44px; padding:8px 16px; font-size:15px; font-weight:700; border:2px solid transparent; cursor:pointer; font-family:inherit; color:var(--text); flex:none; margin-top:2px; }
.hero { position:relative; aspect-ratio:4/4.4; max-height:52dvh; width:100%; border-radius:24px; overflow:hidden; background:#1a0f1e; box-shadow:0 0 0 2px #e11d48; }
.hero-img { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; display:block; }
.hero-fallback { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; font-size:96px; font-weight:700; color:rgba(255,255,255,.9); }
.live-badge { position:absolute; top:14px; left:14px; display:inline-flex; align-items:center; gap:6px; padding:5px 12px; border-radius:999px; background:#e11d48; color:#fff; font-size:13px; font-weight:900; letter-spacing:.06em; }
.live-dot { width:8px; height:8px; border-radius:50%; background:#fff; animation:live-blink 1.2s ease-in-out infinite; }
.watching-chip { position:absolute; top:14px; right:14px; padding:6px 12px; border-radius:999px; background:rgba(10,11,14,.72); backdrop-filter:blur(8px); color:#fff; font-size:13px; font-weight:700; }
.new-badge { position:absolute; bottom:14px; left:14px; font-size:11px; font-weight:800; letter-spacing:.06em; color:#0a0f05; background:var(--lime); padding:3px 8px; border-radius:999px; }
.name-row { display:flex; align-items:baseline; justify-content:space-between; gap:10px; margin-top:16px; }
.room-name { margin:0; font-size:28px; font-weight:800; color:var(--text); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.doors { flex:none; font-size:14px; font-weight:800; color:#ff5c7a; font-variant-numeric:tabular-nums; }
.chips { display:flex; flex-wrap:wrap; gap:8px; margin-top:12px; }
.value-chip { padding:7px 13px; border-radius:999px; background:rgba(255,197,61,.12); border:2px solid rgba(255,197,61,.4); color:#ffc53d; font-size:13.5px; font-weight:800; }
.watch-btn { display:flex; align-items:center; justify-content:center; gap:10px; width:100%; min-height:60px; margin-top:16px; border:none; border-radius:18px; background:linear-gradient(135deg,#ff2d78,#e11d48); color:#fff; font-size:21px; font-weight:900; font-family:inherit; cursor:pointer; }
.watch-btn:active { transform:scale(.98); }
.unlock-note { margin:9px 0 0; text-align:center; font-size:14px; font-weight:600; color:rgba(255,255,255,.66); }
.skip-btn { display:block; margin:12px auto 0; padding:10px 18px; border:none; background:none; color:rgba(255,255,255,.72); font-size:15px; font-weight:700; font-family:inherit; cursor:pointer; }
.skip-done { margin:12px 0 0; text-align:center; font-size:14px; font-weight:600; color:rgba(255,255,255,.5); }
.tomorrow-title { margin:20px 0 10px; font-size:13px; font-weight:800; letter-spacing:.14em; color:rgba(255,255,255,.55); }
.tomorrow-row { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:10px; }
.silhouette { position:relative; aspect-ratio:1/1.05; border-radius:16px; overflow:hidden; background:#12121c; display:block; }
.silhouette-img { position:absolute; inset:0; width:100%; height:100%; object-fit:cover; filter:blur(14px) brightness(.45); transform:scale(1.15); }
.silhouette-q { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; font-size:26px; font-weight:900; color:rgba(255,255,255,.75); }
@keyframes live-blink { 50% { opacity:.3; } }
@media (prefers-reduced-motion: reduce) { .live-dot { animation:none; } }
</style>
