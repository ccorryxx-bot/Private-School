<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import BrandLogo from "./BrandLogo.vue";
import Icon from "./Icon.vue";
import { hapticImpact, hapticSuccess } from "../telegram";

/**
 * Age gate (UI-only, locked decision: the server never blocks on it).
 * Shown on every load. Hold the pill to confirm, then the gate "unlocks":
 * the card fades, the brand logo flies to the profiles header, and the dim
 * blur clears over the already-mounted catalog (the signature moment).
 *
 * Parent contract: on `confirm` do the work, then set `ready` (catalog is
 * mounted) or set `error` (gate resets so the person can retry). On `done`
 * remove this component. The backdrop is decorative only, never real data.
 */
const props = defineProps<{ error: string | null; ready: boolean }>();
const emit = defineEmits<{ confirm: []; decline: []; done: [] }>();

const HOLD_MS = 800;
const RELEASE_FACTOR = 2.5;
const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

type Phase = "idle" | "confirming" | "reveal";
const phase = ref<Phase>("idle");
const progress = ref(0);
const holding = ref(false);
const disclaimerOpen = ref(false);
const pct = computed(() => Math.round(progress.value * 100));

const rootEl = ref<HTMLElement | null>(null);
const logoWrap = ref<HTMLElement | null>(null);

let raf = 0;
let last = 0;
let timer = 0;
let cloneEl: SVGElement | null = null;
let targetEl: SVGElement | null = null;

function reducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

function tick(now: number): void {
  const dt = Math.min(now - last, 64);
  last = now;
  if (phase.value !== "idle") {
    raf = 0;
    return;
  }
  const step = holding.value ? dt / HOLD_MS : -dt / (HOLD_MS / RELEASE_FACTOR);
  progress.value = Math.max(0, Math.min(1, progress.value + step));
  if (progress.value >= 1) {
    raf = 0;
    complete();
    return;
  }
  raf = holding.value || progress.value > 0 ? requestAnimationFrame(tick) : 0;
}

function startHold(): void {
  if (phase.value !== "idle" || holding.value) return;
  holding.value = true;
  hapticImpact();
  last = performance.now();
  if (!raf) raf = requestAnimationFrame(tick);
}

function endHold(): void {
  if (!holding.value) return;
  holding.value = false;
  if (!raf && progress.value > 0 && phase.value === "idle") {
    last = performance.now();
    raf = requestAnimationFrame(tick);
  }
}

function onPointerDown(event: PointerEvent): void {
  try {
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  } catch {
    // capture unavailable — pointerup on the button still ends the hold
  }
  startHold();
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.repeat) return;
  startHold();
}

function complete(): void {
  holding.value = false;
  phase.value = "confirming";
  hapticSuccess();
  emit("confirm");
}

watch(
  () => props.error,
  (message) => {
    // A failed confirm resets the gate so the hold can be retried.
    if (message && phase.value === "confirming") {
      phase.value = "idle";
      progress.value = 0;
    }
  },
);

watch(
  () => props.ready,
  (isReady) => {
    if (isReady) void reveal();
  },
);

function restoreTarget(): void {
  if (targetEl) targetEl.style.visibility = "";
  targetEl = null;
  cloneEl?.remove();
  cloneEl = null;
}

async function reveal(): Promise<void> {
  phase.value = "reveal";
  if (reducedMotion()) {
    timer = window.setTimeout(() => emit("done"), 200);
    return;
  }
  // Wait for the profiles header to be laid out under the gate.
  await nextTick();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

  const root = rootEl.value;
  const logo = logoWrap.value?.querySelector("svg") ?? null;
  const target = document.querySelector<SVGElement>(".profiles-header .brand-logo");
  if (root && logo && target) {
    const rootRect = root.getBoundingClientRect();
    const from = logo.getBoundingClientRect();
    const to = target.getBoundingClientRect();
    const clone = logo.cloneNode(true) as SVGElement;
    clone.style.cssText =
      `position:absolute;display:block;margin:0;transform-origin:0 0;` +
      `left:${from.left - rootRect.left}px;top:${from.top - rootRect.top}px;` +
      `width:${from.width}px;height:${from.height}px;z-index:2`;
    root.appendChild(clone);
    logo.style.visibility = "hidden";
    target.style.visibility = "hidden";
    cloneEl = clone;
    targetEl = target;
    const scale = from.width > 0 ? to.width / from.width : 1;
    clone.animate(
      [
        { transform: "translate(0px, 0px) scale(1)" },
        { transform: `translate(${to.left - from.left}px, ${to.top - from.top}px) scale(${scale})` },
      ],
      { duration: 560, easing: EASE, fill: "forwards" },
    );
  }

  document.querySelectorAll<HTMLElement>(".profile-card").forEach((el, i) => {
    if (i >= 8) return;
    el.animate([{ transform: "translateY(14px)" }, { transform: "none" }], {
      duration: 420,
      delay: 200 + i * 70,
      easing: EASE,
      fill: "backwards",
    });
  });

  timer = window.setTimeout(() => {
    restoreTarget();
    emit("done");
  }, 760);
}

onBeforeUnmount(() => {
  if (raf) cancelAnimationFrame(raf);
  window.clearTimeout(timer);
  restoreTarget();
});
</script>

<template>
  <div
    ref="rootEl"
    class="age-gate"
    :class="{ reveal: phase === 'reveal' }"
    role="dialog"
    aria-modal="true"
    aria-labelledby="age-gate-title"
  >
    <div class="blob b1" aria-hidden="true" />
    <div class="blob b2" aria-hidden="true" />
    <div class="blob b3" aria-hidden="true" />

    <div class="card" :class="{ gone: phase === 'reveal' }">
      <div ref="logoWrap" class="logo-wrap"><BrandLogo /></div>
      <div class="chip-18">18+</div>
      <h2 id="age-gate-title" class="title">အသက် ၁၈ နှစ် ပြည့်ပြီလား?</h2>
      <p class="sub">အရွယ်ရောက်သူများအတွက်သာ</p>

      <div class="disclaimer">
        <p class="disclaimer-title">DISCLAIMER</p>
        <p v-if="!disclaimerOpen" class="disclaimer-text">
          Videos are curated from third-party webcam platforms. Recording or redistribution is
          strictly prohibited.
        </p>
        <p v-else class="disclaimer-text">
          All videos featured in this application are curated from third-party webcam platforms.
          Unauthorized recording, downloading, copying, or redistribution of content is strictly
          prohibited. Users assume full responsibility for any unauthorized use or distribution.
        </p>
        <button
          type="button"
          class="disclaimer-toggle"
          :aria-expanded="disclaimerOpen"
          @click="disclaimerOpen = !disclaimerOpen"
        >
          {{ disclaimerOpen ? "Show less ▴" : "Read full disclaimer ▾" }}
        </button>
      </div>

      <button
        type="button"
        class="hold"
        :class="{ on: holding, ok: phase !== 'idle' }"
        aria-label="ဖိထားပြီး ဝင်မယ်"
        @pointerdown.prevent="onPointerDown"
        @pointerup="endHold"
        @pointercancel="endHold"
        @lostpointercapture="endHold"
        @contextmenu.prevent
        @keydown.space.prevent="onKeyDown"
        @keydown.enter.prevent="onKeyDown"
        @keyup.space="endHold"
        @keyup.enter="endHold"
      >
        <span class="fill" :style="{ width: pct + '%' }" />
        <span class="hold-row">
          <span>{{ phase === "idle" ? "ဖိထားပါ · ဝင်မယ်" : "ဝင်နေပြီ" }}</span>
          <span v-if="phase === 'idle'">{{ pct }}%</span>
          <Icon v-else name="check" :size="20" />
        </span>
      </button>

      <p v-if="props.error" class="err" role="alert">{{ props.error }}</p>

      <button type="button" class="decline" :disabled="phase !== 'idle'" @click="emit('decline')">
        မပြည့်သေးဘူး
      </button>

      <p class="accept-note">By entering you accept the disclaimer</p>
    </div>
  </div>
</template>

<style scoped>
.age-gate {
  --pink: #ff2e7e;
  position: fixed;
  inset: 0;
  z-index: 60;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 16px;
  overflow: hidden;
  background-color: rgba(0, 0, 0, 0.72);
  -webkit-backdrop-filter: blur(14px);
  backdrop-filter: blur(14px);
  transition:
    background-color 700ms var(--ease-out),
    backdrop-filter 700ms var(--ease-out),
    -webkit-backdrop-filter 700ms var(--ease-out);
}

.age-gate.reveal {
  background-color: rgba(0, 0, 0, 0);
  -webkit-backdrop-filter: blur(0px);
  backdrop-filter: blur(0px);
  pointer-events: none;
}

.blob {
  position: absolute;
  border-radius: 28px;
  filter: blur(40px);
  transition: opacity 500ms var(--ease-out);
}
.b1 { left: -60px; top: 12%; width: 260px; height: 320px; background: #2b3340; }
.b2 { right: -60px; top: 42%; width: 240px; height: 300px; background: #4a2236; }
.b3 { left: 8%; bottom: 6%; width: 260px; height: 220px; background: #25342f; }
.reveal .blob { opacity: 0; }

.card {
  position: relative;
  z-index: 1;
  width: 100%;
  max-width: 360px;
  max-height: calc(100dvh - 32px);
  overflow-y: auto;
  overscroll-behavior: contain;
  box-sizing: border-box;
  padding: 28px 24px 22px;
  border-radius: 32px;
  background: var(--surface);
  -webkit-backdrop-filter: blur(24px);
  backdrop-filter: blur(24px);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  text-align: center;
  transition:
    opacity 260ms ease-out,
    transform 260ms ease-out;
}
.card.gone { opacity: 0; transform: scale(0.94); }

.logo-wrap { width: 136px; }

.chip-18 {
  height: 32px;
  padding: 0 14px;
  border-radius: var(--radius-pill);
  border: 2px solid #fff;
  display: flex;
  align-items: center;
  font-size: 15px;
  font-weight: 700;
}

.title { margin: 0; font-size: 24px; font-weight: 700; line-height: 1.5; }
.sub { margin: 0; font-size: 16px; line-height: 1.7; color: var(--text); }

.hold {
  position: relative;
  width: 100%;
  height: 60px;
  margin-top: 8px;
  padding: 0;
  border-radius: var(--radius-pill);
  border: 2px solid transparent;
  background:
    linear-gradient(var(--surface-deep), var(--surface-deep)) padding-box,
    linear-gradient(90deg, var(--amber), var(--pink)) border-box;
  color: #fff;
  font: inherit;
  overflow: hidden;
  cursor: pointer;
  touch-action: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  transition: transform 120ms var(--ease-out);
}
.hold.on { transform: scale(0.97); }
.hold:focus-visible { outline: 2px solid #fff; outline-offset: 3px; }

.fill {
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  background: linear-gradient(90deg, rgba(255, 194, 26, 0.38), rgba(255, 46, 126, 0.55));
  border-right: 4px solid var(--pink);
}
.fill[style*="width: 0%"] { border-right-width: 0; }
.hold.ok .fill { background: var(--pink); }

.hold-row {
  position: relative;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 22px;
  font-size: 17px;
  font-weight: 700;
  pointer-events: none;
}

.err {
  margin: 0;
  color: var(--danger);
  font-size: 15px;
  font-weight: 600;
}

.decline {
  width: 100%;
  height: 52px;
  border-radius: var(--radius-pill);
  border: 2px solid var(--pink);
  background: var(--surface);
  color: #fff;
  font: inherit;
  font-size: 16px;
  font-weight: 700;
  cursor: pointer;
  transition: transform 120ms var(--ease-out);
}
.decline:active:not(:disabled) { transform: scale(0.97); }
.decline:disabled { opacity: 0.5; }

.disclaimer {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}
.disclaimer-title {
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  letter-spacing: 0.14em;
  color: var(--amber);
}
.disclaimer-text {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.55;
  color: rgba(255, 255, 255, 0.72);
}
.disclaimer-toggle {
  padding: 6px 10px;
  border: 0;
  background: none;
  color: var(--pink);
  font: inherit;
  font-size: 14.5px;
  font-weight: 700;
  cursor: pointer;
}
.accept-note {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: rgba(255, 255, 255, 0.6);
}

@media (prefers-reduced-motion: reduce) {
  .age-gate, .card, .hold, .decline, .blob { transition: none; }
}
</style>
