<script setup lang="ts">
import Icon from "./Icon.vue";
import { formatK } from "../socialSeed";

defineProps<{ views: number; rating: number }>();
</script>

<template>
  <div
    class="stats"
    :aria-label="`${formatK(views)} views, rating ${rating.toFixed(1)}`"
  >
    <span class="stat">
      <Icon name="eye" :size="17" />
      <span>{{ formatK(views) }} ကြည့်ပြီး</span>
    </span>
    <span class="stat">
      <Icon name="star" :size="17" />
      <span>{{ rating.toFixed(1) }}</span>
    </span>
  </div>
</template>

<style scoped>
.stats {
  display: flex;
  gap: 16px;
  margin-top: 12px;
  flex-wrap: wrap;
  font-size: 14px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.85);
}

.stat {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
</style>
