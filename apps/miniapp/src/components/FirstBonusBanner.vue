<script setup lang="ts">
/** D123 First Top-Up Bonus banner (mockup A): gold card above the packs,
 * shown only while the server says the user is eligible. */
defineProps<{ percent: number }>();
</script>

<template>
  <div class="first-bonus" role="note">
    <b>🎁 FIRST TOP-UP {{ percent === 100 ? "x2" : `+${percent}%` }}</b>
    <small>{{ percent === 100 ? "Double tokens" : `${percent}% extra tokens` }} on your first purchase — one time only</small>
  </div>
</template>

<style scoped>
.first-bonus {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  margin-bottom: 12px;
  padding: 16px;
  border: 2px solid #fbbf24;
  border-radius: 18px;
  background: linear-gradient(140deg, #78350f, #451a03);
  color: #fff;
  text-align: center;
}
.first-bonus b {
  font-size: 19px;
  font-weight: 900;
  color: #fde68a;
}
.first-bonus small {
  font-size: 13px;
  color: rgba(255, 255, 255, 0.8);
}
</style>
