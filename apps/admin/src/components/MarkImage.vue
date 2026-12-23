<script setup lang="ts">
import { ref, watch } from "vue";
import { fetchProfileMarkObjectUrl } from "../api";

const props = defineProps<{ profileId: string; markKey: string | null; alt: string }>();
const url = ref<string | null>(null);
const failed = ref(false);

watch(
  () => [props.profileId, props.markKey] as const,
  async ([id, key], _old, onCleanup) => {
    let stale = false;
    let made: string | null = null;
    onCleanup(() => {
      stale = true;
      if (made) URL.revokeObjectURL(made);
    });
    url.value = null;
    failed.value = false;
    if (!key) return;
    try {
      const next = await fetchProfileMarkObjectUrl(id);
      if (stale) {
        if (next) URL.revokeObjectURL(next);
        return;
      }
      made = url.value = next;
      failed.value = !next;
    } catch {
      if (!stale) failed.value = true;
    }
  },
  { immediate: true },
);
</script>

<template>
  <div class="mark">
    <img v-if="url" :src="url" :alt="alt" />
    <span v-else>{{ failed ? "ပုံ ဖွင့်မရ" : markKey ? "…" : "Mark ပုံ မရှိ" }}</span>
  </div>
</template>

<style scoped>
.mark { aspect-ratio: 3 / 4; display: grid; place-items: center; overflow: hidden; border-radius: 14px; background: #101216; }
.mark img { width: 100%; height: 100%; object-fit: contain; }
.mark span { padding: 8px; text-align: center; font-size: 14px; }
</style>
