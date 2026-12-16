<script setup lang="ts">
/**
 * Dashboard preview of the player's side-alternating watermark: the AV-LIVE
 * logo plus the app host, sized in container-query units (% of the preview
 * frame width) exactly like the player sizes it in % of the video frame width.
 * The parent frame must set `container-type: inline-size`.
 */
defineProps<{
  side: "left" | "right";
  logoPct: number;
  urlPct: number;
  url: string;
  opacity: number;
}>();
</script>

<template>
  <div class="wm-mark" :style="{ left: side === 'left' ? '20%' : '80%', opacity }">
    <svg
      class="wm-mark-logo"
      :style="{ width: `${logoPct}cqw` }"
      viewBox="0 0 276 100"
      role="img"
      aria-label="AV-LIVE"
      focusable="false"
    >
      <rect x="2" y="16" width="108" height="68" rx="14" fill="#ff2e7e" />
      <text
        x="56"
        y="68"
        text-anchor="middle"
        font-size="50"
        font-weight="700"
        fill="#ffffff"
        font-family="Georgia, 'Times New Roman', serif"
        textLength="76"
        lengthAdjust="spacingAndGlyphs"
      >
        AV
      </text>
      <text
        x="122"
        y="68"
        font-size="54"
        font-weight="700"
        fill="#ffffff"
        font-family="Georgia, 'Times New Roman', serif"
        textLength="148"
        lengthAdjust="spacingAndGlyphs"
      >
        -LIVE
      </text>
    </svg>
    <span v-if="url" class="wm-mark-url" :style="{ fontSize: `${urlPct}cqw` }">{{ url }}</span>
  </div>
</template>

<style scoped>
.wm-mark {
  position: absolute;
  top: 50%;
  transform: translate(-50%, -50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.3em;
  pointer-events: none;
}

.wm-mark-logo {
  display: block;
  height: auto;
}

.wm-mark-url {
  color: #ffffff;
  font-weight: 500;
  line-height: 1.25;
  letter-spacing: 0.02em;
  white-space: nowrap;
  text-shadow: 0 0 3px rgba(0, 0, 0, 0.55);
}
</style>
