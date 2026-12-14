<script setup lang="ts">
/**
 * AV-LIVE glass logo overlay (Option B "Dark Glass Minimal", owner-approved
 * 2026-12-15). A pure UI overlay rendered by PlayerView over the video
 * stage — never burned into the video file. The box is sized as a
 * percentage of the stage from the per-video logo values (migration 0010);
 * lettering matches the header BrandLogo. backdrop-filter degrades to the
 * semi-opaque fill on WebViews without support, so the mark stays readable
 * either way. Glass variant only — the header keeps the pink SVG BrandLogo.
 */
const props = defineProps<{
  widthPct: number;
  heightPct: number;
  opacity: number;
  /** Distance from the stage bottom edge, % of stage height (0011); 0 = flush. */
  bottomPct: number;
}>();
</script>

<template>
  <div
    class="glass-logo"
    aria-hidden="true"
    :style="{
      width: `${props.widthPct}%`,
      height: `${props.heightPct}%`,
      opacity: props.opacity,
      bottom: `${props.bottomPct}%`,
    }"
  >
    <div class="glass-logo-inner">
      <span class="glass-dot" />
      <span class="glass-av">AV</span><span class="glass-live">-LIVE</span>
    </div>
  </div>
</template>

<style scoped>
.glass-logo {
  position: absolute;
  right: 3.5%;
  /* bottom comes from the per-video prop (0% = flush with the stage bottom). */
  z-index: 4;
  display: flex;
  overflow: hidden;
  pointer-events: none;
  background: rgba(8, 8, 14, 0.42);
  -webkit-backdrop-filter: blur(12px) saturate(1.2);
  backdrop-filter: blur(12px) saturate(1.2);
  border: 1px solid rgba(255, 255, 255, 0.28);
  border-radius: 10px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
  /* Inner text scales off this box (container units resolve on descendants). */
  container-type: size;
}

/* Fallback size first: WebViews without container units keep a readable logo. */
.glass-logo-inner {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.38em;
  margin: auto;
  padding: 0 0.55em;
  white-space: nowrap;
  font-family: Georgia, "Times New Roman", Times, serif;
  font-weight: 700;
  line-height: 1;
  font-size: 15px;
  font-size: 38cqh;
}

.glass-dot {
  flex: none;
  width: 0.42em;
  height: 0.42em;
  border-radius: 50%;
  background: #ff2e7e;
  box-shadow: 0 0 6px 2px rgba(255, 46, 126, 0.75);
}

.glass-av {
  color: #ff2e7e;
  text-shadow: 0 1px 6px rgba(0, 0, 0, 0.45);
}

.glass-live {
  color: #ffffff;
  letter-spacing: 0.18em;
  text-shadow: 0 1px 6px rgba(0, 0, 0, 0.45);
}
</style>
