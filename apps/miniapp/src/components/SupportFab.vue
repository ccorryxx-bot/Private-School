<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { sendSupportChat } from "../api";
import {
  SUPPORT_CHIPS,
  SUPPORT_GREETING,
  TERMS_SECTIONS,
  capSupportHistory,
  supportSheetViewport,
  type SupportTurn,
} from "../lib/support";
import { hapticError } from "../telegram";

/**
 * D143 Support FAB (owner mockup A): pink ? button bottom-right above the
 * nav, Lounge top-level only (mounted by LoungeView). Tap opens the support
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
    <button type="button" class="support-fab" aria-label="Support" @click="open = true">
      <span class="support-fab-q" aria-hidden="true">?</span>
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
            @click="send(chip)"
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
  right: 18px;
  bottom: calc(96px + env(safe-area-inset-bottom, 0px));
  z-index: 40;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
}
.support-fab {
  width: 60px;
  height: 60px;
  border-radius: 50%;
  border: none;
  background: #ff2d78;
  color: #fff;
  cursor: pointer;
  box-shadow: 0 8px 24px rgba(255, 45, 120, 0.45);
  touch-action: manipulation;
}
.support-fab:active {
  transform: scale(0.96);
}
.support-fab-q {
  font-size: 30px;
  font-weight: 800;
  line-height: 1;
}
.support-fab-label {
  font-size: 12px;
  font-weight: 700;
  color: rgba(255, 255, 255, 0.72);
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
  .support-sheet {
    animation: none;
  }
}
</style>
