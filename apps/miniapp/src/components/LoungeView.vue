<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import TokenCoin from "./TokenCoin.vue";
import Icon from "./Icon.vue";
import LeaderboardRows from "./LeaderboardRows.vue";
import SupportFab from "./SupportFab.vue";
import {
  absUrl,
  type ProfileGroup,
  claimLoungeCheckin,
  fetchLounge,
  remindLoungeShow,
  superVoteLoungePoll,
  voteLoungePoll,
  ApiError,
  type LoungeActivity,
  type LoungeData,
  type PassInfo,
} from "../api";
import { balanceTokens } from "../lib/tokens";
import { hapticError, hapticSuccess } from "../telegram";

/**
 * D115 Lounge screen: Tonight board, anonymized Activity, Daily Poll.
 * D119: Countdown Hero (owner mockup A) on top of Tonight when an
 * admin-set showtime exists, with a bot-reminder toggle.
 * D121: Daily Check-in streak card (owner mockup A) above the poll;
 * D122: Top Tippers leaderboard card (owner mockup B), hidden on an
 * empty week; names arrive masked from the Worker.
 * Day 4+ rewards are gated until the first top-up.
 * English copy (owner call). Every number here is real server data —
 * a quiet day shows 0% and an empty activity card, never invented life.
 */
const props = defineProps<{
  balanceMmk: number;
  resumeBoost?: string | null;
  pass?: PassInfo;
  /** D159: tonight's assigned room (matches the Rooms hero); only this
   * Tonight row is Enter-clickable. Null = no assignment (list fallback). */
  assignedProfileId?: string | null;
  assignedProfile?: ProfileGroup | null;
}>();
const emit = defineEmits<{
  openProfile: [profileId: string];
  topup: [];
  topupBoost: [profileId: string];
  balance: [balanceMmk: number];
  boostResumed: [];
  buyPass: [];
  authExpired: [];
}>();

const data = ref<LoungeData | null>(null);
const loading = ref(true);
const error = ref<string | null>(null);
const voting = ref<string | null>(null);
const voteError = ref<string | null>(null);
/** D116 Super Vote confirm sheet (B Boost My Pick). */
const boostConfirmOpen = ref(false);
const boosting = ref(false);
const boostError = ref<string | null>(null);

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    data.value = await fetchLounge();
    // Paid return from Top Up: reopen the boost confirm, never auto-debit.
    if (props.resumeBoost && data.value.poll.myVote === props.resumeBoost) {
      boostConfirmOpen.value = true;
      emit("boostResumed");
    }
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

/** D159: Tonight rows with the assigned room guaranteed present + first. */
const tonightRows = computed(() => {
  const rows = data.value?.tonight ?? [];
  const assignedId = props.assignedProfileId ?? null;
  if (!assignedId) return rows;
  if (rows.some((t) => t.profileId === assignedId)) {
    return [...rows].sort((a, b) =>
      a.profileId === assignedId ? -1 : b.profileId === assignedId ? 1 : 0,
    );
  }
  const p = props.assignedProfile;
  if (!p || p.id !== assignedId) return rows;
  return [
    {
      profileId: p.id,
      name: p.name,
      picUrl: p.picUrl,
      kind: "on-show" as const,
      isNew: p.isNew,
      ticketTokens: null,
      showtimeMin: null,
      startsAt: null,
      remindSet: false,
    },
    ...rows,
  ];
});
/** D159: only the assigned room opens from Tonight; no assignment = all open. */
function tonightEnterable(profileId: string): boolean {
  return !props.assignedProfileId || profileId === props.assignedProfileId;
}

const myPick = computed(
  () => data.value?.poll.options.find((o) => o.profileId === data.value?.poll.myVote) ?? null,
);
const boostLeft = computed(() => {
  const sv = data.value?.poll.superVote;
  return sv ? Math.max(0, sv.maxPerDay - sv.myBoosts) : 0;
});
const canAffordBoost = computed(
  () => props.balanceMmk >= (data.value?.poll.superVote.tokens ?? 5) * 300,
);

function openBoostConfirm(): void {
  if (!data.value) return;
  if (!myPick.value) {
    voteError.value = "Pick one first, then boost your pick.";
    hapticError();
    return;
  }
  if (boostLeft.value <= 0) return;
  boostError.value = null;
  boostConfirmOpen.value = true;
}

async function confirmBoost(): Promise<void> {
  if (!data.value || !myPick.value || boosting.value) return;
  boosting.value = true;
  boostError.value = null;
  try {
    const res = await superVoteLoungePoll(myPick.value.profileId);
    data.value = { ...data.value, poll: res.poll };
    emit("balance", res.balanceMmk);
    boostConfirmOpen.value = false;
    hapticSuccess();
  } catch (err) {
    if (err instanceof ApiError && err.code === "auth_expired") {
      emit("authExpired");
      return;
    }
    if (err instanceof ApiError && err.code === "insufficient_balance") {
      if (typeof err.balanceMmk === "number") emit("balance", err.balanceMmk);
      boostError.value = "Not enough tokens.";
    } else if (err instanceof ApiError && err.code === "boost_limit") {
      boostError.value = "Boost limit reached for today.";
      void load();
    } else {
      boostError.value = "Boost did not go through. Try again.";
    }
    hapticError();
  } finally {
    boosting.value = false;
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
    case "pass":
      return "Someone got the All-Access Pass";
    case "boost":
      return `Someone boosted ${a.profileName} in today's poll`;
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

/** D119 Countdown Hero tick (1s, cleaned up on unmount). */
const nowSec = ref(Math.floor(Date.now() / 1000));
let tickTimer: ReturnType<typeof setInterval> | null = null;
let reloadedForStartsAt: number | null = null;
const reminding = ref(false);
const remindError = ref<string | null>(null);

onMounted(() => {
  tickTimer = setInterval(() => {
    nowSec.value = Math.floor(Date.now() / 1000);
    const next = data.value?.nextShow;
    // Show just started: reload once so the hero rolls to the next show.
    if (next && next.startsAt <= nowSec.value && reloadedForStartsAt !== next.startsAt) {
      reloadedForStartsAt = next.startsAt;
      void load();
    }
  }, 1000);
});

onUnmounted(() => {
  if (tickTimer !== null) clearInterval(tickTimer);
  tickTimer = null;
});

/** D120 pass card: App's live pass state wins over the lounge payload. */
const passInfo = computed<PassInfo>(
  () => props.pass ?? data.value?.pass ?? { priceTokens: 99, activeUntil: null },
);
const passLeftText = computed(() => {
  const until = passInfo.value.activeUntil;
  if (until === null || until <= nowSec.value) return null;
  const left = until - nowSec.value;
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const sec = left % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")} left`;
});

const countdownText = computed(() => {
  const next = data.value?.nextShow;
  if (!next) return "";
  const left = Math.max(0, next.startsAt - nowSec.value);
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const sec = left % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
    : `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
});

/** "9:00 PM" label for a showtime minute (Asia/Yangon wall clock). */
function showtimeLabel(showtimeMin: number): string {
  const h24 = Math.floor(showtimeMin / 60);
  const minute = showtimeMin % 60;
  const suffix = h24 < 12 ? "AM" : "PM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(minute).padStart(2, "0")} ${suffix}`;
}

async function toggleRemind(): Promise<void> {
  const next = data.value?.nextShow;
  if (!data.value || !next || reminding.value) return;
  const before = next.remindSet;
  reminding.value = true;
  remindError.value = null;
  // Optimistic flip (hero + tonight row), rolled back on error.
  const apply = (value: boolean) => {
    if (!data.value?.nextShow) return;
    data.value = {
      ...data.value,
      nextShow: { ...data.value.nextShow, remindSet: value },
      tonight: data.value.tonight.map((t) =>
        t.profileId === next.profileId ? { ...t, remindSet: value } : t,
      ),
    };
  };
  apply(!before);
  try {
    const res = await remindLoungeShow(next.profileId);
    apply(res.remindSet);
    hapticSuccess();
  } catch (err) {
    apply(before);
    if (err instanceof ApiError && err.code === "auth_expired") {
      emit("authExpired");
      return;
    }
    remindError.value = "Reminder did not go through. Try again.";
    hapticError();
  } finally {
    reminding.value = false;
  }
}

/** D121 Daily Check-in claim (optimistic, rolled back on error). */
/** D122 leaderboard footer: own rank pressure, or the invite to join. */
const leaderboardFooter = computed(() => {
  const lb = data.value?.leaderboard;
  if (!lb || lb.top.length === 0) return "";
  if (!lb.me) return "Tip in any room to join the board 💸";
  if (lb.me.rank === 1) return "You are #1 👑 — defend your crown";
  return `You are #${lb.me.rank} — ${lb.me.toNext} tk to reach #${lb.me.rank - 1}`;
});

const claiming = ref(false);
const claimError = ref<string | null>(null);

/** Cells before today in the cycle that are already collected. */
const checkinDoneCount = computed(() => {
  const c = data.value?.checkin;
  if (!c) return 0;
  return c.claimedToday || c.gatedToday ? c.streakDay : c.streakDay - 1;
});
/** Day 4+ and never topped up: today's reward needs a first top-up. */
const checkinGated = computed(() => {
  const c = data.value?.checkin;
  return !!c && !c.hasToppedUp && c.streakDay > 3 && !c.claimedToday;
});

async function claimCheckin(): Promise<void> {
  if (!data.value || claiming.value || !data.value.checkin.canClaim) return;
  const before = data.value.checkin;
  claiming.value = true;
  claimError.value = null;
  data.value = {
    ...data.value,
    checkin: { ...before, claimedToday: true, gatedToday: false, canClaim: false },
  };
  try {
    const res = await claimLoungeCheckin();
    if (data.value) data.value = { ...data.value, checkin: res.checkin };
    emit("balance", res.balanceMmk);
    hapticSuccess();
  } catch (err) {
    if (data.value) data.value = { ...data.value, checkin: before };
    if (err instanceof ApiError && err.code === "auth_expired") {
      emit("authExpired");
      return;
    }
    claimError.value = "Check-in did not go through. Try again.";
    hapticError();
  } finally {
    claiming.value = false;
  }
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
      <!-- D120 All-Access Pass gold card (placement A) -->
      <section class="pass-card">
        <div class="pass-eyebrow">👑 ALL-ACCESS PASS</div>
        <div class="pass-headline">Every Paid Show · 24 Hours</div>
        <p class="pass-sub">
          <template v-if="passLeftText">✓ Pass Active · {{ passLeftText }}</template>
          <template v-else>All paid shows unlocked. Ticket Shows not included.</template>
        </p>
        <button type="button" class="pass-btn" @click="emit('buyPass')">
          {{ passLeftText ? `Extend +24h · ${passInfo.priceTokens} tk` : `Get Pass · ${passInfo.priceTokens} tk` }}
        </button>
      </section>

      <!-- Tonight board -->
      <section class="lcard">
        <h2 class="lcard-title">TONIGHT</h2>
        <!-- D119 Countdown Hero (mockup A): only when a showtime is set. -->
        <div v-if="data.nextShow" class="hero">
          <span class="avatar hero-avatar">
            <img v-if="data.nextShow.picUrl" :src="absUrl(data.nextShow.picUrl)" :alt="data.nextShow.name" />
            <span v-else>{{ initial(data.nextShow.name) }}</span>
          </span>
          <div class="hero-name">{{ data.nextShow.name }}</div>
          <div class="hero-sub">Next show starts in</div>
          <div class="hero-countdown">{{ countdownText }}</div>
          <div class="hero-when">
            {{ showtimeLabel(data.nextShow.showtimeMin) }} ·
            {{ data.nextShow.kind === "ticket" ? `Ticket Show · ${data.nextShow.ticketTokens} tk` : "Paid Show" }}
          </div>
          <button
            type="button"
            class="remind-btn"
            :class="{ set: data.nextShow.remindSet }"
            :disabled="reminding"
            @click="toggleRemind"
          >
            {{ data.nextShow.remindSet ? "✓ Reminder Set" : "🔔 Remind Me" }}
          </button>
          <p v-if="remindError" class="vote-error">{{ remindError }}</p>
        </div>
        <p v-if="tonightRows.length === 0" class="quiet">No rooms on show right now. Check back tonight.</p>
        <button
          v-for="t in tonightRows"
          :key="`${t.kind}-${t.profileId}`"
          type="button"
          class="tonight-row"
          :class="{ locked: !tonightEnterable(t.profileId) }"
          :disabled="!tonightEnterable(t.profileId)"
          :aria-label="tonightEnterable(t.profileId) ? `Enter ${t.name}` : `${t.name} opens tomorrow`"
          @click="emit('openProfile', t.profileId)"
        >
          <span class="avatar" :class="{ ticket: t.kind === 'ticket' }">
            <img v-if="t.picUrl" :src="absUrl(t.picUrl)" :alt="t.name" />
            <span v-else>{{ initial(t.name) }}</span>
          </span>
          <span class="tonight-meta">
            <span class="tonight-name">{{ t.name }}</span>
            <span class="tonight-kind">
              <template v-if="!tonightEnterable(t.profileId)">🔒 Opens tomorrow</template>
              <template v-else-if="t.kind === 'ticket'">{{ props.assignedProfileId ? 'Your room tonight · ' : '' }}Ticket Show · {{ t.ticketTokens }} tk</template>
              <template v-else-if="t.kind === 'pick'">{{ props.assignedProfileId ? '★ Your room tonight' : "★ Tonight's Pick" }} · On Show now</template>
              <template v-else><span class="live-dot small" aria-hidden="true" />{{ props.assignedProfileId ? 'Your room tonight · ' : '' }}On Show now</template>
            </span>
          </span>
          <span v-if="t.isNew && tonightEnterable(t.profileId)" class="new-chip">NEW</span>
          <span v-if="t.showtimeMin !== null && tonightEnterable(t.profileId)" class="time-chip">🕘 {{ showtimeLabel(t.showtimeMin) }}</span>
          <span v-if="tonightEnterable(t.profileId)" class="enter-pill">Enter ›</span>
          <span v-else class="tomorrow-pill">Tomorrow</span>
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

      <!-- D122 Top Tippers leaderboard (mockup B); empty week hides it. -->
      <section v-if="(data.leaderboard?.top.length ?? 0) > 0" class="lcard">
        <h2 class="lcard-title">🏆 TOP TIPPERS THIS WEEK</h2>
        <LeaderboardRows :entries="data.leaderboard.top" />
        <p class="lb-footer">{{ leaderboardFooter }}</p>
      </section>

      <!-- D121 Daily Check-in streak (mockup A) -->
      <section class="streak-card">
        <div class="streak-top">
          <span class="streak-title">🔥 Daily Check-in</span>
          <span class="streak-count">{{ data.checkin.streakDay }}-day streak</span>
        </div>
        <div class="streak-days">
          <div
            v-for="(reward, i) in data.checkin.rewards"
            :key="i"
            class="streak-day"
            :class="{
              done: i < checkinDoneCount && !(data.checkin.gatedToday && i === data.checkin.streakDay - 1),
              today: i === data.checkin.streakDay - 1,
              gated: data.checkin.gatedToday && i === data.checkin.streakDay - 1,
            }"
          >
            <span class="streak-icon">
              <template v-if="i < checkinDoneCount && !(data.checkin.gatedToday && i === data.checkin.streakDay - 1)">✓</template>
              <template v-else-if="i === 6">🎁</template>
              <template v-else>🪙</template>
            </span>
            <span class="streak-reward">+{{ reward }}</span>
            <span class="streak-label">Day {{ i + 1 }}</span>
          </div>
        </div>
        <button
          v-if="data.checkin.claimedToday"
          type="button"
          class="streak-btn claimed"
          disabled
        >
          ✓ Claimed +{{ data.checkin.todayReward }} tk — come back tomorrow
        </button>
        <button
          v-else-if="data.checkin.gatedToday"
          type="button"
          class="streak-btn"
          @click="emit('topup')"
        >
          🔒 Top up once to unlock Day 4+ rewards
        </button>
        <button
          v-else
          type="button"
          class="streak-btn"
          :disabled="claiming"
          @click="claimCheckin"
        >
          {{ claiming ? "Claiming…" : `Claim +${data.checkin.todayReward} tk` }}
        </button>
        <p v-if="checkinGated && !data.checkin.gatedToday" class="streak-hint">
          Day 4+ rewards unlock after your first top-up — claim now to keep the streak.
        </p>
        <p v-if="claimError" class="vote-error">{{ claimError }}</p>
      </section>

      <!-- Daily Poll -->
      <section v-if="data.poll.options.length > 0" class="lcard">
        <h2 class="lcard-title">DAILY POLL</h2>
        <p class="poll-question">{{ data.poll.question }}</p>
        <p class="poll-sub">Winner opens first tomorrow</p>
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
        <button
          type="button"
          class="boost-btn"
          :class="{ dim: !myPick || boostLeft <= 0 }"
          @click="openBoostConfirm"
        >
          <template v-if="boostLeft <= 0">Boost limit reached today · {{ data.poll.superVote.maxPerDay }}/{{ data.poll.superVote.maxPerDay }}</template>
          <template v-else-if="myPick">⚡ Boost {{ myPick.name }} · +{{ data.poll.superVote.votes }} votes · {{ data.poll.superVote.tokens }} tk</template>
          <template v-else>⚡ Vote first, then boost your pick</template>
        </button>
        <p v-if="data.poll.superVote.myBoosts > 0" class="boost-used">
          You boosted {{ data.poll.superVote.myBoosts }}/{{ data.poll.superVote.maxPerDay }} today
        </p>
        <p v-if="voteError" class="vote-error">{{ voteError }}</p>
        <p class="goal-text">
          Collective Goal · {{ data.poll.totalVotes }}/{{ data.poll.goal }} votes tonight
        </p>
        <div class="goal-track" aria-hidden="true">
          <div class="goal-fill" :style="{ width: `${goalPct}%` }" />
        </div>
      </section>
    </template>

    <!-- D116 Super Vote confirm sheet -->
    <div v-if="boostConfirmOpen && data && myPick" class="sheet-backdrop" @click.self="boostConfirmOpen = false">
      <div class="sheet" role="dialog" aria-modal="true" aria-label="Super Vote">
        <div class="sheet-grab" aria-hidden="true" />
        <h2 class="sheet-title">⚡ Super Vote</h2>
        <p class="sheet-text">
          Boost <b>{{ myPick.name }}</b> by <b>+{{ data.poll.superVote.votes }} votes</b> in today's poll.
          Winner opens first tomorrow.
        </p>
        <div class="sheet-row">
          <span>Price</span><b>{{ data.poll.superVote.tokens }} tk</b>
        </div>
        <div class="sheet-row">
          <span>Your balance</span><b>{{ balanceTokens(props.balanceMmk) }} tk</b>
        </div>
        <div class="sheet-row">
          <span>Boosts left today</span><b>{{ boostLeft }}/{{ data.poll.superVote.maxPerDay }}</b>
        </div>
        <p v-if="boostError" class="vote-error">{{ boostError }}</p>
        <button
          v-if="canAffordBoost"
          type="button"
          class="boost-btn sheet-cta"
          :disabled="boosting"
          @click="confirmBoost"
        >
          {{ boosting ? "Boosting…" : `Boost ${myPick.name} · ${data.poll.superVote.tokens} tk` }}
        </button>
        <button
          v-else
          type="button"
          class="boost-btn sheet-cta"
          @click="boostConfirmOpen = false; emit('topupBoost', myPick.profileId)"
        >
          Not enough tokens · Go to Top Up
        </button>
        <button type="button" class="sheet-cancel" :disabled="boosting" @click="boostConfirmOpen = false">
          Cancel
        </button>
      </div>
    </div>
    <!-- D143 Support FAB: Lounge top-level only (this view unmounts in rooms). -->
    <SupportFab />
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

.pass-card {
  text-align: center;
  padding: 20px 18px 18px;
  margin-bottom: 14px;
  border-radius: var(--radius-card);
  background: linear-gradient(140deg, #78350f, #451a03 55%, #1c0a00);
  border: 2px solid #fbbf24;
  box-shadow: 0 14px 40px rgba(251, 191, 36, 0.28);
}
.pass-eyebrow {
  font-size: 11px;
  font-weight: 900;
  letter-spacing: 0.22em;
  color: #fde68a;
}
.pass-headline { margin-top: 6px; font-size: 24px; font-weight: 900; line-height: 1.3; }
.pass-sub {
  margin: 6px 0 0;
  font-size: 13.5px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.78);
  font-variant-numeric: tabular-nums;
}
.pass-btn {
  width: 100%;
  min-height: 54px;
  margin-top: 14px;
  border: none;
  border-radius: 999px;
  background: linear-gradient(135deg, #fbbf24, #d97706);
  color: #201400;
  font-family: inherit;
  font-size: 16px;
  font-weight: 900;
  cursor: pointer;
  touch-action: manipulation;
  transition: transform 150ms var(--ease-out);
}
.pass-btn:active { transform: scale(0.98); }

.streak-card {
  padding: 18px;
  margin-bottom: 14px;
  border-radius: var(--radius-card);
  background: linear-gradient(150deg, rgba(251, 191, 36, 0.2), rgba(88, 28, 72, 0.45));
  border: 2px solid rgba(251, 191, 36, 0.65);
}
.streak-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.streak-title { font-size: 17px; font-weight: 900; }
.streak-count { font-weight: 900; color: #fbbf24; font-variant-numeric: tabular-nums; }
.streak-days {
  display: flex;
  gap: 7px;
  margin: 14px 0;
}
.streak-day {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 10px 2px;
  border-radius: 14px;
  border: 2px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.04);
}
.streak-day.done {
  border-color: #22c55e;
  background: rgba(34, 197, 94, 0.14);
}
.streak-day.today {
  border-color: #fbbf24;
  background: rgba(251, 191, 36, 0.16);
}
.streak-day.gated {
  border-color: rgba(255, 255, 255, 0.35);
  background: rgba(255, 255, 255, 0.08);
}
.streak-icon { font-size: 15px; line-height: 1.2; }
.streak-reward { font-weight: 900; font-size: 13px; }
.streak-label { font-size: 10.5px; color: rgba(255, 255, 255, 0.55); }
.streak-btn {
  width: 100%;
  min-height: 52px;
  border: none;
  border-radius: 999px;
  background: linear-gradient(135deg, #fbbf24, #d97706);
  color: #201400;
  font-family: inherit;
  font-size: 15px;
  font-weight: 900;
  cursor: pointer;
  touch-action: manipulation;
  transition: transform 150ms var(--ease-out);
}
.streak-btn:active:not(:disabled) { transform: scale(0.98); }
.streak-btn.claimed {
  background: linear-gradient(135deg, #22c55e, #15803d);
  color: #fff;
  cursor: default;
}
.streak-hint {
  margin: 10px 0 0;
  font-size: 12.5px;
  font-weight: 600;
  text-align: center;
  color: rgba(255, 255, 255, 0.72);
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

.lb-footer {
  margin: 6px 0 0;
  text-align: center;
  font-size: 13.5px;
  font-weight: 800;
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

.tonight-row:active:not(:disabled) {
  transform: scale(0.99);
}

/* D159: non-assigned Tonight rows are tomorrow silhouettes, not doors. */
.tonight-row.locked {
  cursor: default;
  opacity: 0.62;
}
.tonight-row.locked .avatar img {
  filter: blur(3px) grayscale(0.7) brightness(0.75);
}
.tonight-row.locked .avatar {
  border-color: rgba(255, 255, 255, 0.25);
}
.tomorrow-pill {
  flex: none;
  font-size: 13px;
  font-weight: 900;
  color: rgba(255, 255, 255, 0.72);
  background: rgba(255, 255, 255, 0.1);
  border: 2px solid rgba(255, 255, 255, 0.18);
  padding: 7px 13px;
  border-radius: 999px;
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

.hero {
  text-align: center;
  padding: 20px 18px 18px;
  margin-bottom: 14px;
  border-radius: 20px;
  background: linear-gradient(150deg, rgba(236, 72, 153, 0.32), rgba(88, 28, 72, 0.55));
  border: 2px solid #f472b6;
}

.hero-avatar {
  width: 64px;
  height: 64px;
  margin: 0 auto 8px;
  font-size: 26px;
}

.hero-name {
  font-size: 18px;
  font-weight: 900;
  line-height: 1.35;
}

.hero-sub {
  margin-top: 2px;
  font-size: 13.5px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.75);
}

.hero-countdown {
  margin: 4px 0 2px;
  font-size: 38px;
  font-weight: 900;
  letter-spacing: 0.06em;
  color: #fbbf24;
  font-variant-numeric: tabular-nums;
  line-height: 1.2;
}

.hero-when {
  font-size: 13.5px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.82);
}

.remind-btn {
  width: 100%;
  min-height: 52px;
  margin-top: 14px;
  border: none;
  border-radius: 999px;
  background: linear-gradient(135deg, #ec4899, #be185d);
  color: #fff;
  font-family: inherit;
  font-size: 15.5px;
  font-weight: 900;
  cursor: pointer;
  touch-action: manipulation;
  transition: transform 150ms var(--ease-out), opacity 150ms var(--ease-out);
}

.remind-btn:active {
  transform: scale(0.98);
}

.remind-btn.set {
  background: linear-gradient(135deg, #16a34a, #15803d);
}

.remind-btn:disabled {
  opacity: 0.75;
}

.new-chip {
  flex: none;
  font-size: 11px;
  font-weight: 900;
  letter-spacing: 0.06em;
  color: #0a0f05;
  background: var(--lime, #a3e635);
  padding: 4px 9px;
  border-radius: 999px;
}
.time-chip {
  flex: none;
  font-size: 12px;
  font-weight: 900;
  color: #fbbf24;
  background: rgba(0, 0, 0, 0.55);
  border: 2px solid rgba(251, 191, 36, 0.65);
  padding: 4px 10px;
  border-radius: 999px;
  white-space: nowrap;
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

.poll-sub {
  margin: -8px 0 14px;
  font-size: 13.5px;
  font-weight: 700;
  color: #f9a8d4;
}

.boost-btn {
  width: 100%;
  min-height: 56px;
  margin-top: 4px;
  border: none;
  border-radius: 999px;
  background: linear-gradient(135deg, #ec4899, #be185d);
  color: #fff;
  font-family: inherit;
  font-size: 16px;
  font-weight: 900;
  cursor: pointer;
  touch-action: manipulation;
  transition: transform 150ms var(--ease-out), opacity 150ms var(--ease-out);
}

.boost-btn:active {
  transform: scale(0.98);
}

.boost-btn.dim {
  background: rgba(255, 255, 255, 0.1);
  color: rgba(255, 255, 255, 0.72);
}

.boost-btn:disabled {
  opacity: 0.7;
}

.boost-used {
  margin: 10px 0 0;
  text-align: center;
  font-size: 13.5px;
  font-weight: 700;
  color: rgba(255, 255, 255, 0.68);
}

.sheet-backdrop {
  position: fixed;
  inset: 0;
  z-index: 40;
  background: rgba(0, 0, 0, 0.62);
  display: flex;
  align-items: flex-end;
}

.sheet {
  width: 100%;
  padding: 12px 20px calc(20px + env(safe-area-inset-bottom, 0px));
  border-radius: 28px 28px 0 0;
  background: #17181f;
  border-top: 2px solid rgba(244, 114, 182, 0.55);
  animation: sheet-up 220ms var(--ease-out);
}

.sheet-grab {
  width: 44px;
  height: 5px;
  margin: 0 auto 16px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.28);
}

.sheet-title {
  margin: 0 0 8px;
  font-size: 22px;
  font-weight: 900;
}

.sheet-text {
  margin: 0 0 16px;
  font-size: 15.5px;
  font-weight: 600;
  line-height: 1.65;
  color: rgba(255, 255, 255, 0.88);
}

.sheet-row {
  display: flex;
  justify-content: space-between;
  padding: 10px 0;
  border-top: 2px solid rgba(255, 255, 255, 0.08);
  font-size: 15px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.78);
}

.sheet-row b {
  color: #fff;
}

.sheet-cta {
  margin-top: 16px;
}

.sheet-cancel {
  width: 100%;
  min-height: 50px;
  margin-top: 8px;
  border: none;
  background: none;
  color: rgba(255, 255, 255, 0.72);
  font-family: inherit;
  font-size: 15px;
  font-weight: 800;
  cursor: pointer;
}

@keyframes sheet-up {
  from {
    transform: translateY(28px);
    opacity: 0;
  }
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
