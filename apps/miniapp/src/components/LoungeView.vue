<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import TokenCoin from "./TokenCoin.vue";
import Icon from "./Icon.vue";
import {
  absUrl,
  fetchLounge,
  voteLoungePoll,
  ApiError,
  type LoungeActivity,
  type LoungeData,
} from "../api";
import { balanceTokens } from "../lib/tokens";
import { hapticError, hapticSuccess } from "../telegram";

/**
 * D115 Lounge screen: Tonight board, anonymized Activity, Daily Poll.
 * English copy (owner call). Every number here is real server data —
 * a quiet day shows 0% and an empty activity card, never invented life.
 */
const props = defineProps<{ balanceMmk: number }>();
const emit = defineEmits<{
  openProfile: [profileId: string];
  topup: [];
  authExpired: [];
}>();

const data = ref<LoungeData | null>(null);
const loading = ref(true);
const error = ref<string | null>(null);
const voting = ref<string | null>(null);
const voteError = ref<string | null>(null);

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    data.value = await fetchLounge();
  } catch (err) {
    if (err instanceof ApiError && err.code === "auth_expired") {
      emit("authExpired");
      return;
    }
    error.value = "Could not load the Lounge. Try again.";
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void load();
});

async function vote(profileId: string): Promise<void> {
  if (!data.value || voting.value) return;
  if (data.value.poll.myVote === profileId) return;
  voting.value = profileId;
  voteError.value = null;
  try {
    const res = await voteLoungePoll(profileId);
    data.value = { ...data.value, poll: res.poll };
    hapticSuccess();
  } catch (err) {
    if (err instanceof ApiError && err.code === "auth_expired") {
      emit("authExpired");
      return;
    }
    voteError.value = "Vote did not go through. Try again.";
    hapticError();
  } finally {
    voting.value = null;
  }
}

function activityText(a: LoungeActivity): string {
  switch (a.kind) {
    case "ticket":
      return `Someone got a ticket for ${a.profileName}`;
    case "tip":
      return `Someone sent a tip to ${a.profileName}`;
    case "extra-unlock":
      return `Someone unlocked extras from ${a.profileName}`;
    case "new-extra":
      return `New extras from ${a.profileName}`;
    default:
      return `Someone unlocked ${a.profileName}'s room`;
  }
}

function ago(createdAt: number): string {
  const sec = Math.max(0, Math.floor(Date.now() / 1000) - createdAt);
  if (sec < 3600) return `${Math.max(1, Math.floor(sec / 60))}m`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

const goalPct = computed(() => {
  const poll = data.value?.poll;
  if (!poll || poll.goal <= 0) return 0;
  return Math.min(100, Math.round((poll.totalVotes / poll.goal) * 100));
});

function initial(name: string): string {
  return [...name][0] ?? "?";
}
</script>

<template>
  <div class="screen lounge">
    <div class="lounge-header">
      <div>
        <h1 class="lounge-title">Lounge</h1>
        <p class="lounge-sub"><span class="live-dot" aria-hidden="true" />Tonight · People are here</p>
      </div>
      <button type="button" class="chip balance-chip" @click="emit('topup')">
        <TokenCoin :size="24" beat />
        <span>{{ balanceTokens(props.balanceMmk) }} Token</span>
      </button>
    </div>

    <div v-if="loading" class="center-col">
      <div class="progress-pill" style="width: 240px">
        <div class="progress-pill-fill" />
        <div class="progress-pill-label">Loading</div>
      </div>
    </div>

    <div v-else-if="error" class="center-col">
      <div class="state-icon-pill"><Icon name="alert" :size="40" /></div>
      <p class="state-text">{{ error }}</p>
      <button type="button" class="retry-btn" @click="load">
        <Icon name="refresh" :size="18" /> Try again
      </button>
    </div>

    <template v-else-if="data">
      <!-- Tonight board -->
      <section class="lcard">
        <h2 class="lcard-title">TONIGHT</h2>
        <p v-if="data.tonight.length === 0" class="quiet">No rooms on show right now. Check back tonight.</p>
        <button
          v-for="t in data.tonight"
          :key="`${t.kind}-${t.profileId}`"
          type="button"
          class="tonight-row"
          @click="emit('openProfile', t.profileId)"
        >
          <span class="avatar" :class="{ ticket: t.kind === 'ticket' }">
            <img v-if="t.picUrl" :src="absUrl(t.picUrl)" :alt="t.name" />
            <span v-else>{{ initial(t.name) }}</span>
          </span>
          <span class="tonight-meta">
            <span class="tonight-name">{{ t.name }}</span>
            <span class="tonight-kind">
              <template v-if="t.kind === 'ticket'">Ticket Show · {{ t.ticketTokens }} tk</template>
              <template v-else><span class="live-dot small" aria-hidden="true" />On Show now</template>
            </span>
          </span>
          <span class="enter-pill">Enter ›</span>
        </button>
      </section>

      <!-- Activity -->
      <section class="lcard">
        <h2 class="lcard-title">ACTIVITY</h2>
        <p v-if="data.activity.length === 0" class="quiet">Quiet for now. Be the first tonight.</p>
        <div v-for="(a, i) in data.activity" :key="i" class="activity-row">
          <span class="activity-text">{{ activityText(a) }}</span>
          <time>{{ ago(a.createdAt) }}</time>
        </div>
      </section>

      <!-- Daily Poll -->
      <section v-if="data.poll.options.length > 0" class="lcard">
        <h2 class="lcard-title">DAILY POLL</h2>
        <p class="poll-question">{{ data.poll.question }}</p>
        <button
          v-for="o in data.poll.options"
          :key="o.profileId"
          type="button"
          class="poll-option"
          :class="{ mine: data.poll.myVote === o.profileId }"
          :disabled="voting !== null"
          @click="vote(o.profileId)"
        >
          <span class="poll-bar" :style="{ width: `${o.percent}%` }" aria-hidden="true" />
          <span class="poll-name">
            {{ o.name }}
            <Icon v-if="data.poll.myVote === o.profileId" name="check" :size="16" />
          </span>
          <span class="poll-pct">{{ voting === o.profileId ? "…" : `${o.percent}%` }}</span>
        </button>
        <p v-if="voteError" class="vote-error">{{ voteError }}</p>
        <p class="goal-text">
          Collective Goal · {{ data.poll.totalVotes }}/{{ data.poll.goal }} votes tonight
        </p>
        <div class="goal-track" aria-hidden="true">
          <div class="goal-fill" :style="{ width: `${goalPct}%` }" />
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.lounge {
  padding-bottom: 24px;
}

.lounge-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 18px;
}

.lounge-title {
  margin: 0;
  font-size: 30px;
  font-weight: 900;
  line-height: 1.2;
}

.lounge-sub {
  margin: 4px 0 0;
  font-size: 14px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.72);
  display: flex;
  align-items: center;
  gap: 7px;
}

.live-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #4ade80;
  flex: none;
  animation: live-pulse 1.8s ease-in-out infinite;
}

.live-dot.small {
  width: 7px;
  height: 7px;
  display: inline-block;
  margin-right: 6px;
  vertical-align: 1px;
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

.lcard {
  background: rgba(255, 255, 255, 0.06);
  border: 2px solid rgba(255, 255, 255, 0.11);
  border-radius: var(--radius-card);
  padding: 18px;
  margin-bottom: 14px;
}

.lcard-title {
  margin: 0 0 14px;
  font-size: 13px;
  font-weight: 900;
  letter-spacing: 0.12em;
  color: #f9a8d4;
}

.quiet {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.72);
  line-height: 1.6;
}

.tonight-row {
  display: flex;
  align-items: center;
  gap: 13px;
  width: 100%;
  min-height: 64px;
  padding: 8px 0;
  border: none;
  background: none;
  color: var(--text);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  touch-action: manipulation;
}

.tonight-row + .tonight-row {
  border-top: 2px solid rgba(255, 255, 255, 0.07);
}

.tonight-row:active {
  transform: scale(0.99);
}

.avatar {
  width: 52px;
  height: 52px;
  border-radius: 50%;
  flex: none;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(145deg, #ec4899, #7c3aed);
  border: 2px solid #f472b6;
  font-size: 21px;
  font-weight: 900;
}

.avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.tonight-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.tonight-name {
  font-size: 16px;
  font-weight: 800;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tonight-kind {
  font-size: 13.5px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.68);
  line-height: 1.45;
}

.enter-pill {
  flex: none;
  font-size: 13px;
  font-weight: 900;
  color: #fff;
  background: linear-gradient(135deg, #ec4899, #be185d);
  padding: 9px 15px;
  border-radius: 999px;
}

.activity-row {
  display: flex;
  gap: 12px;
  align-items: baseline;
  padding: 8px 0;
  font-size: 14.5px;
  font-weight: 600;
  line-height: 1.55;
  color: rgba(255, 255, 255, 0.9);
}

.activity-row + .activity-row {
  border-top: 2px solid rgba(255, 255, 255, 0.07);
}

.activity-text {
  flex: 1;
  min-width: 0;
}

.activity-row time {
  flex: none;
  font-size: 13px;
  color: rgba(255, 255, 255, 0.5);
}

.poll-question {
  margin: 0 0 14px;
  font-size: 17px;
  font-weight: 800;
  line-height: 1.5;
}

.poll-option {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 52px;
  padding: 12px 16px;
  margin-bottom: 9px;
  border: 2px solid rgba(255, 255, 255, 0.15);
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.05);
  color: var(--text);
  font-family: inherit;
  font-size: 15.5px;
  font-weight: 800;
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  touch-action: manipulation;
}

.poll-option:active {
  transform: scale(0.99);
}

.poll-option.mine {
  border-color: #f472b6;
}

.poll-option:disabled {
  opacity: 0.75;
}

.poll-bar {
  position: absolute;
  inset: 0 auto 0 0;
  background: rgba(236, 72, 153, 0.3);
  transition: width 300ms var(--ease-out);
}

.poll-name {
  position: relative;
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 7px;
}

.poll-pct {
  position: relative;
  flex: none;
  color: #f9a8d4;
}

.vote-error {
  margin: 4px 0 0;
  font-size: 14px;
  font-weight: 700;
  color: var(--danger);
}

.goal-text {
  margin: 14px 0 0;
  font-size: 13.5px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.68);
}

.goal-track {
  height: 10px;
  margin-top: 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.13);
  overflow: hidden;
}

.goal-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #ec4899, #f59e0b);
  transition: width 300ms var(--ease-out);
}

.retry-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 48px;
  padding: 10px 22px;
  border: 2px solid rgba(255, 255, 255, 0.25);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.07);
  color: var(--text);
  font-family: inherit;
  font-size: 15px;
  font-weight: 800;
  cursor: pointer;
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
