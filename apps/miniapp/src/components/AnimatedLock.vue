<script setup lang="ts">
/**
 * Price-chip lock with the "tease" animation (D44): the shackle lifts and
 * snaps shut every 3.6s (about 0.9s of motion, the rest is still). Same
 * geometry as the `lock` entry in Icon.vue so it matches the icon set.
 * The pivot is set in viewBox units (not `transform-box: fill-box`), so it
 * does not depend on WebView support for fill-box.
 */
defineProps<{ size?: number }>();
</script>

<template>
  <svg
    :width="size ?? 14"
    :height="size ?? 14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    <path d="M6 11h12v8.5H6z" />
    <path class="shackle" d="M8.5 11V7.5a3.5 3.5 0 0 1 7 0V11" />
    <path d="M12 14.8h.01" />
    <path d="M19.3 3.2l1.7 1.7" />
  </svg>
</template>

<style scoped>
.shackle {
  transform-origin: 8.5px 11px;
  animation: lock-tease 3.6s ease-in-out infinite;
}

@keyframes lock-tease {
  0%, 66%, 100% { transform: none; }
  74%, 84% { transform: translateY(-2px) rotate(-24deg); }
  92% { transform: translateY(0) rotate(3deg); }
}

@media (prefers-reduced-motion: reduce) {
  .shackle { animation: none; }
}
</style>
