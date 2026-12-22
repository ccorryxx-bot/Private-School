<script setup lang="ts">
defineProps<{ size?: number; beat?: boolean }>();
</script>

<template>
  <svg class="coin" :class="{ live: beat }" :width="size ?? 20" :height="size ?? 20" viewBox="0 0 96 96" aria-hidden="true">
    <circle v-if="beat" class="ring" cx="48" cy="48" r="44" fill="none" stroke="#FF2D78" stroke-width="5" />
    <circle cx="48" cy="48" r="44" fill="#FF2D78" />
    <circle cx="48" cy="48" r="37" fill="#C9165A" />
    <g :class="{ beat }">
      <path d="M48 72C30 60 22 50 22 40c0-8 6-14 14-14 5 0 10 3 12 8 2-5 7-8 12-8 8 0 14 6 14 14 0 10-8 20-26 32Z" fill="#FFE3EE" />
      <path d="M43 37 59 46 43 55Z" fill="#C9165A" stroke="#C9165A" stroke-width="3" stroke-linejoin="round" />
    </g>
  </svg>
</template>

<style scoped>
.coin { flex: none; vertical-align: middle; overflow: visible; }
.beat, .ring { transform-origin: 48px 48px; }
.beat { animation: beat 2s ease-in-out infinite; }
.ring { opacity: 0; animation: ring 2s ease-out infinite; }
@keyframes beat { 12% { transform: scale(1.18); } 24% { transform: scale(1); } 36% { transform: scale(1.12); } 48% { transform: scale(1); } }
@keyframes ring { 0% { transform: scale(1); opacity: 0.9; } 60%, 100% { transform: scale(1.4); opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .beat, .ring { animation: none; } }
</style>
