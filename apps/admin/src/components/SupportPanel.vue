<script setup lang="ts">
import { onUnmounted, ref, watch } from "vue";
import {
  ApiError,
  getSupportConversations,
  getSupportThread,
  type SupportConversation,
  type SupportThreadResponse,
} from "../api";

/**
 * D145 Support tab: review support chat history grouped by user (latest
 * first). Search by username / id / message text; click a user for the full
 * thread. Read-only — replies still happen via /paysupport in the bot.
 */
const props = defineProps<{ active: boolean }>();
const emit = defineEmits<{ unauthorized: [] }>();

const q = ref("");
const conversations = ref<SupportConversation[]>([]);
const serverNow = ref(0);
const loading = ref(false);
const error = ref("");
const selectedId = ref<number | null>(null);
const thread = ref<SupportThreadResponse | null>(null);
const threadLoading = ref(false);
let seq = 0;
let debounce: number | undefined;

/** Asia/Yangon wall time, e.g. "28 Dec, 13:27". */
function fmtYangon(sec: number): string {
  return new Date(sec * 1000).toLocaleString("en-GB", {
    timeZone: "Asia/Yangon",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function nameOf(c: { username: string | null; displayName: string | null; tgId: number }): string {
  if (c.displayName && c.username) return `${c.displayName} (@${c.username})`;
  if (c.username) return `@${c.username}`;
  if (c.displayName) return c.displayName;
  return `User ${c.tgId}`;
}

async function load(): Promise<void> {
  const mine = ++seq;
  loading.value = true;
  try {
    const res = await getSupportConversations(q.value);
    if (mine !== seq) return;
    conversations.value = res.conversations;
    serverNow.value = res.serverNow;
    error.value = "";
  } catch (err) {
    if (mine !== seq) return;
    if (err instanceof ApiError && err.status === 401) {
      emit("unauthorized");
      return;
    }
    error.value = "Support history ဖတ်လို့မရဘူး။ ပြန်ကြိုးစားပါ";
  } finally {
    if (mine === seq) loading.value = false;
  }
}

async function openThread(tgId: number): Promise<void> {
  if (selectedId.value === tgId) {
    selectedId.value = null;
    thread.value = null;
    return;
  }
  selectedId.value = tgId;
  thread.value = null;
  threadLoading.value = true;
  try {
    const res = await getSupportThread(tgId);
    if (selectedId.value !== tgId) return;
    thread.value = res;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      emit("unauthorized");
      return;
    }
    error.value = "Thread ဖတ်လို့မရဘူး။ ပြန်ကြိုးစားပါ";
  } finally {
    threadLoading.value = false;
  }
}

watch(
  () => props.active,
  (active) => {
    if (active) void load();
  },
  { immediate: true },
);
watch(q, () => {
  window.clearTimeout(debounce);
  debounce = window.setTimeout(() => void load(), 350);
});
onUnmounted(() => window.clearTimeout(debounce));
</script>

<template>
  <div>
    <h2 class="section-title">💬 Support</h2>
    <div class="card">
      <div style="display: flex; gap: 10px; margin-bottom: 12px">
        <input
          v-model="q"
          class="input"
          type="search"
          placeholder="🔍 Search username / id / message…"
          aria-label="Search support conversations"
          style="flex: 1"
        />
        <button type="button" class="btn" :disabled="loading" @click="load">↻ Refresh</button>
      </div>
      <p v-if="error" class="error-text">{{ error }}</p>
      <p v-else-if="loading && !conversations.length" class="hint">Loading…</p>
      <p v-else-if="!conversations.length" class="hint">
        Support conversation မရှိသေးပါ — user တစ်ယောက် Lounge က Support မှာ စကားပြောရင် ဒီမှာ ပေါ်လာမယ်။
      </p>

      <div
        v-for="c in conversations"
        :key="c.tgId"
        style="border-radius: 16px; padding: 13px 15px; margin-bottom: 9px; border: 1.5px solid"
        :style="{
          background: selectedId === c.tgId ? 'rgba(236,72,153,0.14)' : 'rgba(255,255,255,0.05)',
          borderColor: selectedId === c.tgId ? '#f472b6' : 'rgba(255,255,255,0.12)',
        }"
      >
        <button
          type="button"
          style="display: block; width: 100%; background: none; border: none; color: inherit; cursor: pointer; text-align: left; padding: 0"
          @click="openThread(c.tgId)"
        >
          <span style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap">
            <span style="font-weight: 900; font-size: 16px">{{ nameOf(c) }}</span>
            <span class="hint">id {{ c.tgId }}</span>
            <span
              v-if="c.escalationCount > 0"
              style="background: #dc2626; color: #fff; font-size: 11px; font-weight: 800; border-radius: 999px; padding: 2px 8px"
            >
              ⚠ Escalation ×{{ c.escalationCount }}
            </span>
            <span class="hint" style="margin-left: auto">{{ fmtYangon(c.lastAt) }} Yangon</span>
          </span>
          <span class="hint" style="display: block; margin-top: 4px">
            {{ c.messageCount }} messages · {{ c.lastRole === "user" ? "User" : "Assistant" }}:
            {{ c.lastContent.length > 110 ? `${c.lastContent.slice(0, 110)}…` : c.lastContent }}
          </span>
        </button>

        <div v-if="selectedId === c.tgId" style="margin-top: 12px">
          <p v-if="threadLoading" class="hint">Loading thread…</p>
          <p v-else-if="thread && !thread.messages.length" class="hint">Message မရှိပါ</p>
          <div v-else-if="thread" style="display: flex; flex-direction: column; gap: 8px">
            <div
              v-for="m in thread.messages"
              :key="m.id"
              :style="{
                alignSelf: m.role === 'user' ? 'flex-end' : 'flex-start',
                maxWidth: '82%',
                padding: '9px 13px',
                borderRadius: '16px',
                background: m.role === 'user' ? '#ff2d78' : 'rgba(255,255,255,0.1)',
                color: '#fff',
              }"
            >
              <div style="white-space: pre-wrap; word-break: break-word; font-size: 14.5px; line-height: 1.45">
                {{ m.content }}
              </div>
              <div style="font-size: 11px; opacity: 0.75; margin-top: 4px">
                {{ m.role === "user" ? "User" : `Assistant · ${m.kind}` }} · {{ fmtYangon(m.createdAt) }}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
