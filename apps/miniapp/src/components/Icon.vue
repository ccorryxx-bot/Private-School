<script setup lang="ts">
/**
 * Custom icon set: 24px grid, 2px stroke, rounded caps, currentColor.
 * Signature touch repeated across the set: a small notch tick in the
 * top-right corner (refresh carries its own arrowhead there instead).
 */
const NOTCH = `<path d="M19.3 3.2l1.7 1.7"/>`;

const PATHS: Record<string, string> = {
  play: `<path d="M8 5v14l11-7z" fill="currentColor" stroke="none"/>${NOTCH}`,
  pause: `<path d="M8 5h3v14H8zM13 5h3v14h-3z" fill="currentColor" stroke="none"/>${NOTCH}`,
  lock: `<path d="M6 11h12v8.5H6z"/><path d="M8.5 11V7.5a3.5 3.5 0 0 1 7 0V11"/><path d="M12 14.8h.01"/>${NOTCH}`,
  clock: `<circle cx="12" cy="12.5" r="7.5"/><path d="M12 8.6v3.9l2.8 1.8"/>${NOTCH}`,
  check: `<path d="M4.5 12.8l4.8 4.8L19.5 7.2"/>${NOTCH}`,
  x: `<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>${NOTCH}`,
  alert: `<path d="M12 4L20.5 19.5h-17z"/><path d="M12 10.2v3.8M12 16.9h.01"/>${NOTCH}`,
  back: `<path d="M14.5 5L7.5 12l7 7"/>${NOTCH}`,
  refresh: `<path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 3v4.5h-4.5"/>`,
  muted: `<path d="M4 9.5v5h3.5L13 19V5L7.5 9.5H4z"/><path d="M16 9.8l4.5 4.5M20.5 9.8l-4.5 4.5"/>${NOTCH}`,
  eye: `<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>${NOTCH}`,
  home: `<path d="M4.5 11L12 4l7.5 7"/><path d="M6.5 9.5V20h11V9.5"/><path d="M10 20v-5h4v5"/>${NOTCH}`,
  ticket: `<path d="M3.5 8.5A1.5 1.5 0 0 1 5 7h14a1.5 1.5 0 0 1 1.5 1.5v1.7a2.8 2.8 0 0 0 0 3.6v1.7A1.5 1.5 0 0 1 19 17H5a1.5 1.5 0 0 1-1.5-1.5v-1.7a2.8 2.8 0 0 0 0-3.6z"/><path d="M14.5 7.5v2M14.5 11v2M14.5 14.5v2"/>${NOTCH}`,
  wallet: `<rect x="3.5" y="6" width="17" height="12.5" rx="2.5"/><path d="M3.5 9.5h17"/><path d="M16.5 14.2h.01"/>${NOTCH}`,
  star: `<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/>${NOTCH}`,
  expand: `<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>`,
  compress: `<path d="M9.5 4v5.5H4M14.5 4v5.5H20M9.5 20v-5.5H4M14.5 20v-5.5H20"/>`,
  sparkles: `<path d="M11 3.5l1.7 5.3 5.3 1.7-5.3 1.7L11 17.5l-1.7-5.3L4 10.5l5.3-1.7z"/><path d="M18.8 14.8l.8 2.4 2.4.8-2.4.8-.8 2.4-.8-2.4-2.4-.8 2.4-.8z"/>${NOTCH}`,
  clapper: `<rect x="3.5" y="10" width="17" height="9.5" rx="2"/><path d="M4.2 10L5.7 4.5h15.1l-1.2 5.5"/><path d="M8.8 4.5L7.8 10M13.3 4.5L12.3 10M17.8 4.5L16.8 10"/>`,
  trophy: `<path d="M7.5 4h9v4.5a4.5 4.5 0 0 1-9 0z"/><path d="M7.5 5.2H5c0 2.4 1.1 3.9 2.9 4.2M16.5 5.2H19c0 2.4-1.1 3.9-2.9 4.2"/><path d="M12 13v2.8"/><path d="M9.3 15.8h5.4l.8 4.2H8.5z"/>`,
  copy: `<rect x="9" y="9" width="11" height="11" rx="3"/><path d="M5 15V6.5A2.5 2.5 0 0 1 7.5 4H16"/>${NOTCH}`,
  shield: `<path d="M12 3.5l7 3v5.2c0 4.6-3 7.6-7 9.3-4-1.7-7-4.7-7-9.3V6.5z"/><path d="M9 12.2l2.2 2.2 4-4.4"/>${NOTCH}`,
  tag: `<path d="M4 4h7.6L20 12.4a2.1 2.1 0 0 1 0 3L15.5 20a2.1 2.1 0 0 1-3 0L4 11.6z"/><circle cx="8.2" cy="8.2" r="1.1"/>${NOTCH}`,
  // D135 More tab: live ring + dot, as in the approved mockup.
  live: `<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="2.6" fill="currentColor" stroke="none"/>`,
};

defineProps<{
  name: keyof typeof PATHS;
  size?: number;
}>();
</script>

<template>
  <svg
    :width="size ?? 22"
    :height="size ?? 22"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    focusable="false"
    v-html="PATHS[name]"
  />
</template>
