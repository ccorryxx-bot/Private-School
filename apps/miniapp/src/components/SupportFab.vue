<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { recordSupportChip, sendSupportChat } from "../api";
import {
  SUPPORT_CHIP_REPLIES,
  SUPPORT_CHIPS,
  SUPPORT_GREETING,
  TERMS_SECTIONS,
  capSupportHistory,
  supportSheetViewport,
  type SupportChip,
  type SupportTurn,
} from "../lib/support";
import { hapticError } from "../telegram";

/**
 * D143 Support FAB (owner mockup A): bottom-right above the nav, Lounge
 * top-level only (mounted by LoungeView). Tap opens the support
 * chat sheet (mockup B sheet) with Terms inside. Chat is Workers AI on the
 * Worker; this component keeps turns in memory only.
 *
 * D144: sheet is full-height and sized to the visual viewport so the input
 * stays above the keyboard (Telegram Android keeps 100dvh full-height under
 * the keyboard); background scroll locks while open, X exits.
 */
const open = ref(false);
const showTerms = ref(false);
const sending = ref(false);
const draft = ref("");
const turns = ref<SupportTurn[]>([{ role: "assistant", content: SUPPORT_GREETING }]);
const listEl = ref<HTMLElement | null>(null);
const vvHeight = ref<number | null>(null);
const vvOffsetTop = ref(0);

const sheetStyle = computed(() => {
  const vp = supportSheetViewport(
    vvHeight.value === null ? null : { height: vvHeight.value, offsetTop: vvOffsetTop.value },
    typeof window === "undefined" ? 0 : window.innerHeight,
  );
  return {
    height: vp.height > 0 ? `${vp.height}px` : "100dvh",
    transform: vp.offsetTop > 0 ? `translateY(${vp.offsetTop}px)` : undefined,
  };
});

function syncViewport(): void {
  const vv = window.visualViewport;
  vvHeight.value = vv ? vv.height : null;
  vvOffsetTop.value = vv ? vv.offsetTop : 0;
  void scrollDown();
}

function lockBackgroundScroll(lock: boolean): void {
  document.documentElement.classList.toggle("support-scroll-lock", lock);
  document.body.classList.toggle("support-scroll-lock", lock);
}

watch(open, (isOpen) => {
  lockBackgroundScroll(isOpen);
  const vv = window.visualViewport;
  if (isOpen) {
    syncViewport();
    vv?.addEventListener("resize", syncViewport);
    vv?.addEventListener("scroll", syncViewport);
    void scrollDown();
  } else {
    vv?.removeEventListener("resize", syncViewport);
    vv?.removeEventListener("scroll", syncViewport);
    vvHeight.value = null;
    vvOffsetTop.value = 0;
  }
});

onBeforeUnmount(() => {
  lockBackgroundScroll(false);
  const vv = window.visualViewport;
  vv?.removeEventListener("resize", syncViewport);
  vv?.removeEventListener("scroll", syncViewport);
});

function closeSheet(): void {
  open.value = false;
}

async function scrollDown(): Promise<void> {
  await nextTick();
  if (listEl.value) listEl.value.scrollTop = listEl.value.scrollHeight;
}

/**
 * D153: chip taps are canned auto-replies — no AI call, instant answer.
 * The exchange is recorded for the admin Support tab (best-effort).
 * Only typed input goes through send() to the AI.
 */
function sendChip(chip: SupportChip): void {
  if (sending.value) return;
  turns.value.push({ role: "user", content: chip });
  turns.value.push({ role: "assistant", content: SUPPORT_CHIP_REPLIES[chip] });
  void recordSupportChip(chip).catch(() => undefined);
  void scrollDown();
}

async function send(text: string): Promise<void> {
  const message = text.trim();
  if (!message || sending.value) return;
  const history = capSupportHistory(turns.value.slice(1));
  turns.value.push({ role: "user", content: message });
  draft.value = "";
  sending.value = true;
  void scrollDown();
  try {
    const { reply } = await sendSupportChat(message, history);
    turns.value.push({ role: "assistant", content: reply });
  } catch {
    hapticError();
    turns.value.push({
      role: "assistant",
      content: "Connection problem. Try again, or send /paysupport in the bot chat for payment help.",
    });
  } finally {
    sending.value = false;
    void scrollDown();
  }
}
</script>

<template>
  <div v-if="!open" class="support-fab-wrap">
    <!-- D145 Blob Buddy (owner picked B): animated full-body character. -->
    <button type="button" class="support-fab" aria-label="Support" @click="open = true">
      <span class="blob" aria-hidden="true">
        <span class="blob-spark s1">✦</span>
        <span class="blob-spark s2">✦</span>
        <span class="blob-head">
          <span class="blob-band"></span>
          <span class="blob-ear l"></span>
          <span class="blob-ear r"></span>
          <span class="blob-face">
            <span class="blob-eye l"></span>
            <span class="blob-eye r"></span>
            <span class="blob-cheek l"></span>
            <span class="blob-cheek r"></span>
            <span class="blob-smile"></span>
          </span>
          <span class="blob-mic"><i></i></span>
        </span>
        <span class="blob-body">
          <span class="blob-arm l"></span>
          <span class="blob-belly"><i></i></span>
          <span class="blob-arm r"></span>
          <span class="blob-foot l"></span>
          <span class="blob-foot r"></span>
        </span>
        <span class="blob-shadow"></span>
      </span>
    </button>
    <span class="support-fab-label">Support</span>
  </div>

  <div v-if="open" class="support-backdrop" @click.self="closeSheet" @touchmove.prevent>
    <div class="support-sheet" role="dialog" aria-label="Support" :style="sheetStyle">
      <div class="support-head">
        <h2>Support</h2>
        <button type="button" class="support-terms-link" @click="showTerms = !showTerms">
          {{ showTerms ? "Chat" : "Terms" }}
        </button>
        <button type="button" class="support-close" aria-label="Close support" @click="closeSheet">✕</button>
      </div>

      <div v-if="showTerms" class="support-terms" @touchmove.stop>
        <h3>Terms &amp; Refunds</h3>
        <section v-for="s in TERMS_SECTIONS" :key="s.title">
          <h4>{{ s.title }}</h4>
          <p>{{ s.body }}</p>
        </section>
      </div>

      <template v-else>
        <div ref="listEl" class="support-list" @touchmove.stop>
          <div
            v-for="(t, i) in turns"
            :key="i"
            class="support-msg"
            :class="t.role === 'user' ? 'mine' : 'theirs'"
          >
            {{ t.content }}
          </div>
          <div v-if="sending" class="support-msg theirs typing">…</div>
        </div>
        <div class="support-chips">
          <button
            v-for="chip in SUPPORT_CHIPS"
            :key="chip"
            type="button"
            class="support-chip"
            :disabled="sending"
            @click="sendChip(chip)"
          >
            {{ chip }}
          </button>
        </div>
        <form class="support-form" @submit.prevent="send(draft)">
          <input
            v-model="draft"
            class="support-input"
            type="text"
            maxlength="500"
            placeholder="Type a message…"
            aria-label="Support message"
          />
          <button type="submit" class="support-send" :disabled="sending || !draft.trim()" aria-label="Send">
            ➤
          </button>
        </form>
      </template>
    </div>
  </div>
</template>

<style scoped>
.support-fab-wrap {
  position: fixed;
  right: 14px;
  bottom: calc(92px + env(safe-area-inset-bottom, 0px));
  z-index: 40;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  pointer-events: none;
}
.support-fab {
  pointer-events: auto;
  width: 76px;
  min-height: 88px;
  padding: 0;
  border: none;
  background: none;
  cursor: pointer;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
}
.support-fab:active .blob {
  transform: scale(0.94);
}
.support-fab-label {
  font-size: 12px;
  font-weight: 700;
  color: rgba(255, 255, 255, 0.72);
  text-shadow: 0 1px 6px rgba(0, 0, 0, 0.8);
}
/* D145 Blob Buddy: pink blob head looking left/right, headphones + gold mic,
   pink body with black belly + pulsing gold light, waving arm, feet. */
.blob {
  position: relative;
  display: block;
  width: 68px;
  margin: 0 auto;
  animation: blob-bob 2.8s ease-in-out infinite;
}
.blob-head {
  position: relative;
  display: block;
  width: 58px;
  height: 54px;
  margin: 0 auto;
  background: radial-gradient(circle at 35% 28%, #ff8fbf, #ff2d78 62%, #c2185b);
  border-radius: 48% 52% 46% 54% / 52% 48% 54% 46%;
  animation: blob-turn 3.6s ease-in-out infinite;
  transform-origin: 50% 90%;
  z-index: 2;
}
.blob-face {
  position: absolute;
  left: 9px;
  right: 9px;
  top: 13px;
  bottom: 8px;
  background: #14060d;
  border-radius: 46% 54% 50% 50% / 54% 52% 48% 46%;
  animation: blob-look 3.6s ease-in-out infinite;
}
.blob-eye {
  position: absolute;
  top: 12px;
  width: 7px;
  height: 10px;
  border-radius: 4px;
  background: #ff6eb1;
  animation: blob-blink 3.4s infinite;
}
.blob-eye.l { left: 9px; }
.blob-eye.r { right: 9px; }
.blob-cheek {
  position: absolute;
  top: 25px;
  width: 9px;
  height: 5px;
  border-radius: 50%;
  background: rgba(255, 110, 177, 0.55);
}
.blob-cheek.l { left: 3px; }
.blob-cheek.r { right: 3px; }
.blob-smile {
  position: absolute;
  left: 50%;
  top: 22px;
  width: 16px;
  height: 9px;
  margin-left: -8px;
  border-bottom: 3px solid #fff;
  border-radius: 50%;
}
.blob-band {
  position: absolute;
  left: 5px;
  right: 5px;
  top: -6px;
  height: 27px;
  border: 4px solid #111;
  border-bottom: none;
  border-radius: 32px 32px 0 0;
}
.blob-ear {
  position: absolute;
  top: 20px;
  width: 12px;
  height: 23px;
  background: #111;
  border: 3px solid #ff2d78;
  border-radius: 7px;
  z-index: 3;
}
.blob-ear.l { left: -8px; }
.blob-ear.r { right: -8px; }
.blob-mic {
  position: absolute;
  right: 0;
  bottom: 9px;
  width: 19px;
  height: 4px;
  background: #111;
  border-radius: 2px;
  transform: rotate(-18deg);
  z-index: 3;
}
.blob-mic i {
  position: absolute;
  left: -5px;
  top: -3px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #ffc53d;
  box-shadow: 0 0 8px #ffc53d;
}
.blob-body {
  position: relative;
  display: block;
  width: 42px;
  height: 33px;
  margin: -4px auto 0;
  background: radial-gradient(circle at 40% 25%, #ff8fbf, #e91e63 70%);
  border-radius: 46% 54% 42% 42% / 58% 58% 40% 40%;
}
.blob-belly {
  position: absolute;
  left: 50%;
  top: 8px;
  width: 22px;
  height: 18px;
  margin-left: -11px;
  background: #14060d;
  border-radius: 50%;
}
.blob-belly i {
  position: absolute;
  left: 50%;
  top: 4px;
  width: 9px;
  height: 9px;
  margin-left: -4px;
  border-radius: 50%;
  background: #ffc53d;
  box-shadow: 0 0 8px #ffc53d;
  animation: blob-pulse 1.8s ease-in-out infinite;
}
.blob-arm {
  position: absolute;
  top: 5px;
  width: 9px;
  height: 22px;
  background: #e91e63;
  border-radius: 5px;
}
.blob-arm.l {
  left: -12px;
  transform-origin: 50% 4px;
  animation: blob-wave 3.6s ease-in-out infinite;
}
.blob-arm.r {
  right: -12px;
  transform: rotate(-24deg);
}
.blob-foot {
  position: absolute;
  bottom: -7px;
  width: 16px;
  height: 9px;
  background: #111;
  border: 2px solid #ff2d78;
  border-radius: 6px;
}
.blob-foot.l { left: 1px; }
.blob-foot.r { right: 1px; }
.blob-shadow {
  display: block;
  width: 46px;
  height: 8px;
  margin: 8px auto 0;
  background: rgba(0, 0, 0, 0.55);
  border-radius: 50%;
  animation: blob-shadow 2.8s ease-in-out infinite;
}
.blob-spark {
  position: absolute;
  color: #ffc53d;
  font-size: 11px;
  z-index: 4;
  animation: blob-spark 1.8s ease-in-out infinite;
}
.blob-spark.s1 { left: -2px; top: 0; }
.blob-spark.s2 { right: -2px; top: 14px; animation-delay: 0.7s; }
@keyframes blob-bob {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-5px); }
}
@keyframes blob-turn {
  0%, 100% { transform: rotate(-6deg) translateX(-3px); }
  25%, 75% { transform: rotate(0) translateX(0); }
  50% { transform: rotate(6deg) translateX(3px); }
}
@keyframes blob-look {
  0%, 100% { transform: translateX(-4px); }
  50% { transform: translateX(4px); }
}
@keyframes blob-blink {
  0%, 46%, 54%, 100% { transform: scaleY(1); }
  50% { transform: scaleY(0.12); }
}
@keyframes blob-wave {
  0%, 55%, 100% { transform: rotate(24deg); }
  65% { transform: rotate(62deg); }
  75% { transform: rotate(30deg); }
  85% { transform: rotate(62deg); }
}
@keyframes blob-pulse {
  0%, 100% { transform: scale(1); opacity: 1; }
  50% { transform: scale(1.35); opacity: 0.75; }
}
@keyframes blob-shadow {
  0%, 100% { transform: scaleX(1); opacity: 0.8; }
  50% { transform: scaleX(0.78); opacity: 0.5; }
}
@keyframes blob-spark {
  0%, 100% { opacity: 0.25; transform: scale(0.7) rotate(0); }
  50% { opacity: 1; transform: scale(1.25) rotate(25deg); }
}
.support-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(0, 0, 0, 0.62);
  overscroll-behavior: none;
  touch-action: none;
}
.support-sheet {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  width: 100%;
  height: 100dvh;
  display: flex;
  flex-direction: column;
  background: #171221;
  padding: calc(12px + env(safe-area-inset-top, 0px) + var(--tg-safe-area-inset-top, 0px) + var(--tg-content-safe-area-inset-top, 0px))
    16px calc(12px + env(safe-area-inset-bottom, 0px));
  animation: support-up 220ms ease-out;
}
@keyframes support-up {
  from {
    transform: translateY(28px);
    opacity: 0;
  }
}
.support-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 12px;
}
.support-head h2 {
  flex: 1;
  margin: 0;
  font-size: 21px;
  color: #fff;
}
.support-terms-link {
  border: none;
  background: none;
  color: #ff2d78;
  font-family: inherit;
  font-size: 15px;
  font-weight: 800;
  cursor: pointer;
  min-height: 44px;
}
.support-close {
  width: 44px;
  height: 44px;
  border: none;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.1);
  color: #fff;
  font-size: 17px;
  cursor: pointer;
}
.support-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 2px;
}
.support-msg {
  max-width: 82%;
  padding: 11px 14px;
  border-radius: 18px;
  font-size: 15px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
}
.support-msg.theirs {
  align-self: flex-start;
  background: #262036;
  color: #fff;
  border-bottom-left-radius: 6px;
}
.support-msg.mine {
  align-self: flex-end;
  background: #ff2d78;
  color: #fff;
  border-bottom-right-radius: 6px;
}
.support-chips {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-bottom: 12px;
}
.support-chip {
  min-height: 40px;
  padding: 8px 14px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: rgba(24, 26, 31, 0.72);
  color: #fff;
  font-family: inherit;
  font-size: 14px;
  font-weight: 700;
  cursor: pointer;
}
.support-form {
  flex: none;
  display: flex;
  gap: 10px;
}
.support-input {
  flex: 1;
  min-height: 50px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.22);
  background: #100d1a;
  color: #fff;
  font-family: inherit;
  font-size: 15px;
  padding: 0 18px;
  outline: none;
}
.support-send {
  width: 50px;
  height: 50px;
  border-radius: 50%;
  border: none;
  background: #ff2d78;
  color: #fff;
  font-size: 19px;
  cursor: pointer;
}
.support-send:disabled,
.support-chip:disabled {
  opacity: 0.45;
}
.support-terms {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  padding: 8px 2px 4px;
  color: rgba(255, 255, 255, 0.88);
}
.support-terms h3 {
  color: #fff;
  margin: 6px 0 12px;
  font-size: 19px;
}
.support-terms h4 {
  color: #fff;
  margin: 16px 0 4px;
  font-size: 15px;
}
.support-terms p {
  margin: 0;
  font-size: 14.5px;
  line-height: 1.55;
}
:global(html.support-scroll-lock),
:global(body.support-scroll-lock) {
  overflow: hidden;
  overscroll-behavior: none;
}
@media (prefers-reduced-motion: reduce) {
  .support-sheet,
  .blob,
  .blob-head,
  .blob-face,
  .blob-eye,
  .blob-arm.l,
  .blob-belly i,
  .blob-shadow,
  .blob-spark {
    animation: none;
  }
}
</style>
