<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import Icon from "./Icon.vue";
import AppButton from "./AppButton.vue";
import type { CatalogVideo } from "../api";
import { priceTokens } from "../lib/tokens";

const props = withDefaults(
  defineProps<{ video: CatalogVideo | null; intervalMs?: number }>(),
  { intervalMs: 3000 },
);

const emit = defineEmits<{ open: [video: CatalogVideo]; topup: [] }>();

interface PromoSlide {
  icon: "star" | "wallet" | "play";
  accent: "amber" | "lime";
  heading: string;
  sub: string;
  benefits: string[];
  ctaLabel: string;
}

const slides = computed<PromoSlide[]>(() => [
  {
    icon: "star",
    accent: "amber",
    heading: "Go Premium",
    sub: "Unlock This Video",
    benefits: [
      "Full ကြည့်ရှုခွင့်",
      "သက်တမ်းအတွင်း Replay",
      "Resume ဆက်ကြည့်",
    ],
    ctaLabel: props.video ? `Unlock Now — ${priceTokens(props.video.price)}/tk` : "Unlock Now",
  },
  {
    icon: "wallet",
    accent: "lime",
    heading: "Wallet Top-Up",
    sub: "Token balance",
    benefits: [
      "Tokens ready",
      "တစ်ချက်တည်း Unlock",
      "Balance ဖြင့် အမြန်ဖွင့်",
    ],
    ctaLabel: "Top Up Wallet",
  },
  {
    icon: "play",
    accent: "lime",
    heading: "More Videos",
    sub: "In this room",
    benefits: [
      "Catalog တွင် ရွေးချယ်စရာများ",
      "Token price ရှင်းလင်း",
      "Progress Bar ဖြင့် မှတ်သား",
    ],
    ctaLabel: "More Videos",
  },
]);

const index = ref(0);
const prevIndex = computed(() => (index.value - 1 + slides.value.length) % slides.value.length);
const paused = ref(false);
let timer: number | null = null;

function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

onMounted(() => {
  if (prefersReducedMotion()) return;
  timer = window.setInterval(() => {
    if (document.hidden || paused.value) return;
    index.value = (index.value + 1) % slides.value.length;
  }, props.intervalMs);
});

onBeforeUnmount(() => {
  if (timer !== null) window.clearInterval(timer);
});

function onCta(slideIdx: number): void {
  if (slideIdx === 0) {
    if (props.video) emit("open", props.video);
  } else if (slideIdx === 1) {
    emit("topup");
  } else {
    window.scrollTo({ top: document.body.scrollHeight, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  }
}
</script>

<template>
  <section
    class="promo"
    aria-label="Highlights"
    @mouseenter="paused = true"
    @mouseleave="paused = false"
    @focusin="paused = true"
    @focusout="paused = false"
  >
    <!-- All slides share ONE grid cell, so the box is always as tall as the
         tallest slide. Swapping slides never changes the page height, which is
         what made the sticky CTA below jump (the old out-in Transition removed
         the card for a moment). -->
    <div class="promo-stack">
      <article
        v-for="(s, i) in slides"
        :key="s.heading"
        class="promo-card"
        :class="{ 'is-active': i === index, 'is-prev': i === prevIndex }"
        :aria-hidden="i !== index"
        :inert="i !== index || undefined"
      >
        <div class="promo-top">
          <span class="badge" :class="`badge-${s.accent}`" aria-hidden="true">
            <Icon :name="s.icon" :size="26" />
          </span>
          <div class="promo-head">
            <h3 class="promo-heading">{{ s.heading }}</h3>
            <p class="promo-sub">{{ s.sub }}</p>
          </div>
        </div>
        <ul class="promo-benefits">
          <li v-for="b in s.benefits" :key="b">
            <Icon name="check" :size="17" />
            <span>{{ b }}</span>
          </li>
        </ul>
        <AppButton variant="primary" class="promo-cta" @click="onCta(i)">
          {{ s.ctaLabel }}
        </AppButton>
      </article>
    </div>
    <div class="promo-dots">
      <button
        v-for="(s, i) in slides"
        :key="s.heading"
        type="button"
        class="dot"
        :class="{ active: i === index }"
        :aria-label="`Highlight ${i + 1}: ${s.heading}`"
        :aria-current="i === index"
        @click="index = i"
      />
    </div>
  </section>
</template>

<style scoped>
.promo-card {
  min-height: 212px;
  display: flex;
  flex-direction: column;
  background: var(--surface-deep);
  border: 2px solid rgba(255, 255, 255, 0.14);
  border-radius: var(--radius-card);
  padding: 16px;
}

.promo-top {
  display: flex;
  align-items: center;
  gap: 12px;
}

.badge {
  flex: none;
  width: 52px;
  height: 52px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  border: 2px solid var(--amber);
  background: var(--amber-soft);
  color: var(--amber);
  box-shadow: 0 0 26px rgba(255, 194, 26, 0.45);
}

.badge-lime {
  border-color: var(--lime);
  background: rgba(163, 230, 53, 0.12);
  color: var(--lime);
  box-shadow: 0 0 26px rgba(163, 230, 53, 0.4);
}

.promo-head {
  min-width: 0;
}

.promo-heading {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  line-height: 1.35;
}

.promo-sub {
  margin: 2px 0 0;
  font-size: 14px;
  color: rgba(255, 255, 255, 0.85);
  line-height: 1.5;
}

.promo-benefits {
  list-style: none;
  margin: 14px 0 16px;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  flex: 1;
}

.promo-benefits li {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.5;
}

.promo-benefits li svg {
  flex: none;
  color: var(--lime);
  margin-top: 3px;
}

.promo-cta {
  align-self: flex-start;
  min-height: 48px;
}

.promo-dots {
  display: flex;
  justify-content: center;
  gap: 8px;
  margin-top: 10px;
}

.dot {
  width: 10px;
  height: 10px;
  min-width: 44px;
  min-height: 44px;
  padding: 0;
  border: none;
  background: transparent;
  position: relative;
  cursor: pointer;
}

.dot::after {
  content: "";
  position: absolute;
  left: 50%;
  top: 50%;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  transform: translate(-50%, -50%);
  background: rgba(255, 255, 255, 0.35);
  transition: background-color 200ms var(--ease-out), transform 200ms var(--ease-out);
}

.dot.active::after {
  background: var(--lime);
  transform: translate(-50%, -50%) scale(1.25);
}

/* Stacked slides: the box keeps the height of the tallest slide. */
.promo-stack {
  display: grid;
}

.promo-card {
  grid-area: 1 / 1;
  opacity: 0;
  visibility: hidden;
  transform: translateX(28px) scale(0.98);
  transition:
    opacity 200ms var(--ease-out),
    transform 350ms var(--ease-out),
    visibility 0s linear 350ms;
}

.promo-card.is-prev {
  transform: translateX(-28px) scale(0.98);
}

.promo-card.is-active {
  opacity: 1;
  visibility: visible;
  transform: none;
  transition:
    opacity 300ms var(--ease-out) 120ms,
    transform 350ms var(--ease-out),
    visibility 0s;
}

@media (prefers-reduced-motion: reduce) {
  .promo-card,
  .promo-card.is-active {
    transition: none;
  }
}
</style>
