<script setup lang="ts">
import Icon from "./Icon.vue";

/**
 * Transient top alert. The owner (App.vue) hides it after 5 s; tapping dismisses
 * it early. The thin bar drains over the same 5 s so the auto-dismiss is visible.
 */
defineProps<{ title: string; body: string }>();
const emit = defineEmits<{ close: [] }>();
</script>

<template>
  <div class="toast-wrap" role="alert" aria-live="assertive">
    <button type="button" class="alert-toast" @click="emit('close')">
      <Icon name="alert" :size="24" />
      <span class="toast-text">
        <strong class="toast-title">{{ title }}</strong>
        <span class="toast-body">{{ body }}</span>
      </span>
      <i class="toast-bar" aria-hidden="true" />
    </button>
  </div>
</template>

<style scoped>
.toast-wrap {
  position: fixed;
  z-index: 1000;
  top: calc(12px + env(safe-area-inset-top, 0px));
  left: 16px;
  right: 16px;
  pointer-events: none;
}

.alert-toast {
  position: relative;
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 14px 16px 18px;
  overflow: hidden;
  text-align: left;
  font-family: inherit;
  color: var(--text);
  background: rgba(24, 26, 31, 0.96);
  border: 2px solid var(--danger);
  border-radius: 24px;
  pointer-events: auto;
  animation: toast-in 0.35s var(--ease-out) both;
}

.alert-toast svg {
  flex: none;
  margin-top: 2px;
  color: var(--danger);
}

.toast-text {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.toast-title {
  font-size: 17px;
  font-weight: 700;
}

.toast-body {
  font-size: 15px;
  line-height: 1.5;
  color: rgba(255, 255, 255, 0.86);
}

.toast-bar {
  position: absolute;
  left: 0;
  bottom: 0;
  height: 4px;
  width: 100%;
  background: var(--danger);
  transform-origin: left;
  animation: toast-drain 5s linear forwards;
}

@keyframes toast-in {
  from {
    opacity: 0;
    transform: translateY(-16px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes toast-drain {
  from { transform: scaleX(1); }
  to { transform: scaleX(0); }
}

@media (prefers-reduced-motion: reduce) {
  .alert-toast,
  .toast-bar {
    animation: none;
  }
}
</style>
