<script setup lang="ts">
import type { LeaderboardEntry } from "../api";

/** D122 shared leaderboard rows (Lounge top 5, room Top Fans top 3). */
defineProps<{ entries: LeaderboardEntry[] }>();

const MEDALS = ["🥇", "🥈", "🥉"];
</script>

<template>
  <div
    v-for="e in entries"
    :key="e.rank"
    class="lb-row"
    :class="{ me: e.isMe }"
  >
    <span class="lb-rank">{{ MEDALS[e.rank - 1] ?? e.rank }}</span>
    <span class="lb-name">{{ e.name }}</span>
    <span class="lb-tokens">{{ e.tokens.toLocaleString() }} tk</span>
  </div>
</template>

<style scoped>
.lb-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 11px 14px;
  border-radius: 14px;
  margin-bottom: 8px;
  background: rgba(255, 255, 255, 0.05);
  border: 2px solid rgba(255, 255, 255, 0.1);
}

.lb-row.me {
  background: rgba(236, 72, 153, 0.18);
  border-color: #f472b6;
}

.lb-rank {
  width: 30px;
  text-align: center;
  font-size: 18px;
  font-weight: 900;
  color: rgba(255, 255, 255, 0.75);
}

.lb-name {
  flex: 1;
  min-width: 0;
  font-size: 15px;
  font-weight: 900;
  color: #fff;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lb-tokens {
  font-size: 15px;
  font-weight: 900;
  color: #fbbf24;
  font-variant-numeric: tabular-nums;
}
</style>
