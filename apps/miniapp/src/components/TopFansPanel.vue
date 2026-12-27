<script setup lang="ts">
import type { LeaderboardEntry } from "../api";
import LeaderboardRows from "./LeaderboardRows.vue";

/**
 * D122 Top Fans panel (owner mockup A): this profile's top 3 tippers of
 * the Yangon week, above the public comments. Real tips only — the
 * parent hides it entirely on an empty week.
 */
defineProps<{ entries: LeaderboardEntry[] }>();
</script>

<template>
  <section class="top-fans" aria-label="Top Fans this week">
    <h3 class="top-fans-title">👑 Top Fans This Week</h3>
    <LeaderboardRows :entries="entries" />
    <p class="top-fans-foot">Tip to climb the board 💸</p>
  </section>
</template>

<style scoped>
.top-fans {
  margin: 12px 16px 0;
  padding: 14px;
  border-radius: 18px;
  background: linear-gradient(150deg, rgba(251, 191, 36, 0.16), rgba(88, 28, 72, 0.4));
  border: 2px solid rgba(251, 191, 36, 0.55);
}

.top-fans-title {
  margin: 0 0 10px;
  font-size: 15px;
  font-weight: 900;
  color: #fff;
}

.top-fans-foot {
  margin: 4px 0 0;
  text-align: center;
  font-size: 12.5px;
  font-weight: 700;
  color: rgba(255, 255, 255, 0.65);
}
</style>
