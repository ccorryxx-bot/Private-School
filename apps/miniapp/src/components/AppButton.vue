<script setup lang="ts">
import Icon from "./Icon.vue";
import { hapticImpact } from "../telegram";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "destructive";

const props = withDefaults(
  defineProps<{
    variant?: ButtonVariant;
    loading?: boolean;
    disabled?: boolean;
    success?: boolean;
    block?: boolean;
    type?: "button" | "submit";
  }>(),
  { variant: "secondary", loading: false, disabled: false, success: false, block: false, type: "button" },
);

const emit = defineEmits<{ click: [event: MouseEvent] }>();

function onClick(event: MouseEvent): void {
  if (props.disabled || props.loading) return;
  hapticImpact();
  emit("click", event);
}
</script>

<template>
  <button
    :type="type"
    class="btn"
    :class="[
      `btn-${variant}`,
      { 'btn-success': success, 'btn-block': block },
    ]"
    :disabled="disabled || loading"
    @click="onClick"
  >
    <span v-if="loading" class="btn-spinner" aria-hidden="true" />
    <Icon v-else-if="success" name="check" :size="20" />
    <slot />
  </button>
</template>
