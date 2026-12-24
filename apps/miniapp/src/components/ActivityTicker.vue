<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { CommentItem } from "../api";
import {
  BROADCAST_INTERVAL_MS,
  PUBLIC_FEED_CAP,
  broadcastLines,
  formatK,
  seededWatchingCount,
  type ActivityItem,
  type BroadcastStage,
} from "../socialSeed";

const props = withDefaults(
  defineProps<{
    /** Legacy catalog activity pool (CatalogView); used when there is no creator feed. */
    items?: ActivityItem[];
    /** Real, Worker-persisted comments (PlayerView). */
    comments?: CommentItem[];
    /** Creator name for broadcast rows; null = catalog activity mode. */
    creatorName?: string | null;
    stage?: BroadcastStage;
    videoId?: string;
    watchingCount?: number;
    intervalMs?: number;
    maxRows?: number;
    /** Fullscreen: rows only (no card, tabs or pinned line), two at a time. */
    compact?: boolean;
  }>(),
  {
    items: () => [],
    comments: () => [],
    creatorName: null,
    stage: 1,
    videoId: "",
    intervalMs: BROADCAST_INTERVAL_MS,
    maxRows: PUBLIC_FEED_CAP,
  },
);

type Tab = "public" | "private" | "watching";

interface FeedRow {
  key: string;
  kind: "creator" | "user";
  name: string;
  text: string;
  mine: boolean;
  commentId?: number;
}

const tab = ref<Tab>("public");
const rows = ref<FeedRow[]>([]);
const seenComments = new Set<number>();
let rowSeq = 0;
let lastCreatorText = "";
let broadcastTimer: number | null = null;
/** Creator lines arrive at a random 10-30 s gap. */
const GAP_MIN_MS = 10_000;
const GAP_MAX_MS = 30_000;
const VISIBLE_ROWS = 4;
const visibleRows = computed(() => rows.value.slice(props.compact ? -2 : -VISIBLE_ROWS));
let itemTimer: number | null = null;
let itemCursor = 0;

/** Avatar initial for lounge rows (creator + commenters). */
function initial(name: string): string {
  return ([...name.trim()][0] ?? "?").toUpperCase();
}

const isCreatorMode = computed(() => Boolean(props.creatorName));
const pinnedText = computed(() =>
  props.creatorName ? (broadcastLines(props.stage)[0] ?? "") : "",
);
const watching = computed(
  () => props.watchingCount ?? seededWatchingCount(props.videoId || "public"),
);

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function appendRow(row: FeedRow): void {
  rows.value.push(row);
  if (rows.value.length > props.maxRows) {
    rows.value.splice(0, rows.value.length - props.maxRows);
  }
}

function pushCreatorLine(text: string): void {
  if (!text) return;
  lastCreatorText = text;
  appendRow({
    key: `b-${++rowSeq}`,
    kind: "creator",
    name: props.creatorName ?? "Creator",
    text,
    mine: false,
  });
}

function nextCreatorLine(): string {
  const lines = broadcastLines(props.stage);
  if (lines.length === 0) return "";
  if (lines.length === 1) return lines[0]!;
  const candidates = lines.filter((line) => line !== lastCreatorText);
  return candidates[Math.floor(Math.random() * candidates.length)] ?? lines[0]!;
}

function syncComments(list: CommentItem[]): void {
  const ids = new Set(list.map((c) => c.id));
  const before = rows.value.length;
  rows.value = rows.value.filter((row) => row.commentId === undefined || ids.has(row.commentId));
  let changed = rows.value.length !== before;
  for (const c of list) {
    const name = c.username || "Guest";
    if (seenComments.has(c.id)) {
      const row = rows.value.find((r) => r.commentId === c.id);
      if (row && (row.name !== name || row.text !== c.text)) {
        row.name = name;
        row.text = c.text;
        changed = true;
      }
      continue;
    }
    seenComments.add(c.id);
    appendRow({
      key: `c-${c.id}`,
      kind: "user",
      name,
      text: c.text,
      mine: c.mine,
      commentId: c.id,
    });
    changed = true;
  }
}

watch(
  () => props.comments,
  (list) => syncComments(list),
  { deep: true },
);

function scheduleCreatorLine(): void {
  const gap = GAP_MIN_MS + Math.random() * (GAP_MAX_MS - GAP_MIN_MS);
  broadcastTimer = window.setTimeout(() => {
    if (!document.hidden) pushCreatorLine(nextCreatorLine());
    scheduleCreatorLine();
  }, gap);
}

onMounted(() => {
  if (isCreatorMode.value) {
    const lines = broadcastLines(props.stage);
    // Start with a full feed so it does not sit half empty until the first tick.
    for (let i = 0; i < VISIBLE_ROWS; i++) pushCreatorLine(nextCreatorLine());
    syncComments(props.comments);
    scheduleCreatorLine();
    return;
  }

  // Catalog activity fallback: rows are the seeded recent-activity lines.
  props.items.slice(0, props.maxRows).forEach((it, i) => {
    appendRow({
      key: `a-${i}`,
      kind: "user",
      name: it.maskedName,
      text: it.text,
      mine: false,
    });
  });
  if (props.items.length > 0) {
    itemCursor = props.items.length;
    itemTimer = window.setInterval(() => {
      if (document.hidden) return;
      const it = props.items[itemCursor % props.items.length];
      if (it) {
        appendRow({
          key: `a-${++rowSeq}`,
          kind: "user",
          name: it.maskedName,
          text: it.text,
          mine: false,
        });
      }
      itemCursor++;
    }, props.intervalMs);
  }
});

onBeforeUnmount(() => {
  if (broadcastTimer !== null) window.clearTimeout(broadcastTimer);
  if (itemTimer !== null) window.clearInterval(itemTimer);
});
</script>

<template>
  <div class="livebox" :class="compact ? 'compact' : 'lounge'" role="region" aria-label="Public feed">
    <!-- D98 Live Lounge: segmented Public/Private + separate watching chip,
         pink identity SVGs (globe pulse / lock wiggle / eye blink). -->
    <div v-if="!compact" class="idbar">
      <div class="seg" role="tablist" aria-label="Feed tabs">
        <button
          type="button"
          class="tab"
          :class="{ active: tab === 'public' }"
          role="tab"
          :aria-selected="tab === 'public'"
          @click="tab = 'public'"
        >
          <svg class="ic ic-globe" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3z" />
          </svg>
          Public
        </button>
        <button
          type="button"
          class="tab"
          :class="{ active: tab === 'private' }"
          role="tab"
          :aria-selected="tab === 'private'"
          @click="tab = 'private'"
        >
          <svg class="ic ic-lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <rect x="5" y="11" width="14" height="9" rx="2.5" fill="currentColor" stroke="none" />
            <path d="M8 11V8a4 4 0 0 1 8 0v3" />
          </svg>
          Private
        </button>
      </div>
      <button
        type="button"
        class="watching-chip"
        :class="{ active: tab === 'watching' }"
        role="tab"
        :aria-selected="tab === 'watching'"
        :aria-label="`${formatK(watching)} watching now`"
        @click="tab = 'watching'"
      >
        <span class="live-dot" aria-hidden="true" />
        <svg class="ic ic-eye" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
          <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />
        </svg>
        {{ formatK(watching) }}
      </button>
    </div>

    <template v-if="compact || tab === 'public'">
      <div v-if="pinnedText && !compact" class="feed-pinned">
        <span class="avatar creator" aria-hidden="true">{{ initial(creatorName ?? "C") }}</span>
        <span class="row-main">
          <span class="row-name creator">
            {{ creatorName }}<span class="pin-tag">pinned</span>
          </span>
          <span class="feed-text">{{ pinnedText }}</span>
        </span>
      </div>
      <TransitionGroup
        tag="div"
        name="stack"
        class="feed optB-feed"
        role="log"
        aria-live="polite"
        aria-label="Public messages"
      >
        <div v-for="row in visibleRows" :key="row.key" class="feed-item">
        <div
          class="feed-row"
          :class="{ user: row.kind === 'user', you: row.mine }"
        >
          <!-- Lounge (in-page): avatar + name line + message, room to breathe. -->
          <template v-if="!compact">
            <span
              class="avatar"
              :class="{ creator: row.kind === 'creator', you: row.mine }"
              aria-hidden="true"
            >{{ initial(row.name) }}</span>
            <span class="row-main">
              <span
                class="row-name"
                :class="{ creator: row.kind === 'creator', you: row.mine }"
              >{{ row.name }}</span>
              <span class="feed-text">{{ row.text }}</span>
            </span>
          </template>
          <!-- Compact (fullscreen overlay): one-line badge rows, unchanged. -->
          <template v-else-if="row.kind === 'creator'">
            <span class="creator-badge rounded">
              <span class="cam" aria-hidden="true">▶</span>{{ row.name }}
            </span>
            <span class="feed-text">{{ row.text }}</span>
          </template>
          <template v-else>
            <span class="feed-text">
              <span class="uname">{{ row.name }}</span>{{ row.text }}
            </span>
          </template>
        </div>
        </div>
      </TransitionGroup>
    </template>
    <div v-else-if="tab === 'private'" class="tab-note">
      <svg class="note-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <rect x="5" y="11" width="14" height="9" rx="2.5" fill="currentColor" stroke="none" />
        <path d="M8 11V8a4 4 0 0 1 8 0v3" />
      </svg>
      Private room opens after unlock.
    </div>
    <div v-else class="tab-note">
      <svg class="note-ic ic-eye" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
        <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />
      </svg>
      <strong>{{ formatK(watching) }} watching now</strong>
    </div>
  </div>
</template>

<style scoped>
/* D98 Live Lounge: no card box — identity bar + avatar rows on black. */
.lounge {
  padding: 2px 2px 4px;
}

.idbar {
  display: flex;
  gap: 8px;
  align-items: stretch;
  margin-bottom: 16px;
}

.seg {
  flex: 1;
  display: flex;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.1);
  border-radius: var(--radius-pill, 99px);
  padding: 4px;
}

.tab {
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 9px 4px;
  border-radius: var(--radius-pill, 99px);
  font-size: 13.5px;
  font-weight: 800;
  color: var(--muted);
  background: none;
  border: none;
  font-family: inherit;
  cursor: pointer;
  transition:
    background 250ms var(--ease-out),
    color 250ms var(--ease-out),
    box-shadow 250ms var(--ease-out);
}

.tab .ic,
.watching-chip .ic {
  width: 16px;
  height: 16px;
  flex: none;
  color: #ff8fb4;
}

.tab.active {
  color: #fff;
  background: linear-gradient(135deg, var(--pink), #c2183a);
  box-shadow: 0 5px 16px rgba(255, 46, 126, 0.4);
}

.tab.active .ic,
.watching-chip.active .ic {
  color: #fff;
}

/* Identity icon life: globe breathes, lock wiggles on entry, eye blinks. */
.ic-globe {
  animation: ic-pulse 1.8s ease-in-out infinite;
}

.tab.active .ic-lock {
  animation: ic-wiggle 500ms var(--ease-out);
}

.ic-eye {
  animation: ic-blink 3.4s ease-in-out infinite;
  transform-origin: center;
}

@keyframes ic-pulse {
  0%,
  100% {
    transform: scale(1);
  }
  50% {
    transform: scale(1.14);
  }
}

@keyframes ic-wiggle {
  25% {
    transform: rotate(-9deg);
  }
  60% {
    transform: rotate(7deg);
  }
}

@keyframes ic-blink {
  0%,
  92%,
  100% {
    transform: scaleY(1);
  }
  95% {
    transform: scaleY(0.15);
  }
}

.watching-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0 14px;
  border-radius: var(--radius-pill, 99px);
  background: var(--pink-soft);
  border: 1px solid rgba(255, 92, 147, 0.45);
  color: #ffb3cb;
  font-family: inherit;
  font-size: 13.5px;
  font-weight: 900;
  cursor: pointer;
  transition:
    background 250ms var(--ease-out),
    color 250ms var(--ease-out);
}

.watching-chip.active {
  color: #fff;
  background: linear-gradient(135deg, var(--pink), #c2183a);
  border-color: transparent;
}

.live-dot {
  width: 7px;
  height: 7px;
  flex: none;
  border-radius: 50%;
  background: var(--pink);
  animation: dot-pulse 1.6s ease-out infinite;
}

.watching-chip.active .live-dot {
  background: #fff;
}

@keyframes dot-pulse {
  0% {
    box-shadow: 0 0 0 0 rgba(255, 46, 126, 0.55);
  }
  70% {
    box-shadow: 0 0 0 7px rgba(255, 46, 126, 0);
  }
  100% {
    box-shadow: 0 0 0 0 rgba(255, 46, 126, 0);
  }
}

.feed-pinned {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin-bottom: 16px;
  padding: 10px 12px;
  border-left: 3px solid var(--pink);
  border-radius: 0 14px 14px 0;
  background: linear-gradient(90deg, rgba(255, 46, 126, 0.16), transparent);
}

.avatar {
  flex: none;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 14px;
  font-weight: 900;
  color: #ffb3cb;
  background: rgba(255, 255, 255, 0.07);
  border: 1.5px solid rgba(255, 92, 147, 0.45);
}

.avatar.creator {
  color: #fff;
  border-color: transparent;
  background: linear-gradient(135deg, var(--pink), #8e1230);
  box-shadow: 0 4px 12px rgba(255, 46, 126, 0.35);
}

.avatar.you {
  color: var(--lime);
  border-color: rgba(163, 230, 53, 0.55);
}

.row-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.row-name {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  font-weight: 900;
  color: var(--orange);
}

.row-name.creator {
  color: #ff8fb4;
}

.row-name.you {
  color: var(--lime);
}

.pin-tag {
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: #ffb3cb;
  background: rgba(255, 46, 126, 0.18);
  border-radius: 99px;
  padding: 2px 7px;
}

.feed {
  display: flex;
  flex-direction: column;
  position: relative;
  gap: 16px;
  overflow: hidden;
}

.feed-row {
  flex-shrink: 0;
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 12.5px;
  line-height: 1.45;
  font-weight: 600;
  color: var(--text);
  transform-origin: left bottom;
  transition:
    transform 450ms var(--ease-out),
    opacity 450ms var(--ease-out);
}

.feed-item {
  flex-shrink: 0;
}

/* Shrink stack: newest row is full size, older rows shrink, fade, then hide. */
.compact .feed-item:nth-last-child(2) .feed-row {
  opacity: 0.75;
  transform: scale(0.95);
}

.compact .feed-item:nth-last-child(3) .feed-row {
  opacity: 0.5;
  transform: scale(0.9);
}

.compact .feed-item:nth-last-child(4) .feed-row {
  opacity: 0.25;
  transform: scale(0.85);
}

.compact .feed-item:nth-last-child(n + 5) .feed-row {
  opacity: 0;
  transform: scale(0.8);
}

.stack-move,
.stack-enter-active {
  transition:
    transform 450ms var(--ease-out),
    opacity 450ms var(--ease-out);
}

/* The oldest row slides up under the pinned message and disappears. */
.stack-leave-active {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  transition:
    transform 450ms var(--ease-out),
    opacity 450ms var(--ease-out);
}

.stack-leave-to {
  opacity: 0;
  transform: translateY(-24px) scale(0.8);
}

.stack-enter-from {
  opacity: 0;
  transform: translateY(20px);
}

.lounge .feed-row {
  gap: 10px;
  font-size: 14px;
  line-height: 1.55;
}

.creator-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px 2px 4px;
  border-radius: 6px;
  background: #c2183a;
  color: var(--text);
  font-size: 10.5px;
  font-weight: 800;
  margin-top: 1px;
  white-space: nowrap;
}

.creator-badge.rounded {
  border-radius: 99px;
}

.creator-badge .cam {
  width: 13px;
  height: 13px;
  border-radius: 3px;
  background: var(--text);
  color: #c2183a;
  display: inline-grid;
  place-items: center;
  font-size: 8px;
}

.feed-text {
  min-width: 0;
  overflow-wrap: anywhere;
}

.feed-row.user .uname {
  color: var(--orange);
  font-weight: 800;
  margin-right: 4px;
}

.feed-row.you .uname {
  color: var(--lime);
  font-weight: 800;
  margin-right: 4px;
}

.tab-note {
  text-align: center;
  padding: 26px 18px 30px;
  font-size: 13.5px;
  line-height: 1.55;
  font-weight: 600;
  color: var(--muted);
}

.tab-note strong {
  color: var(--text);
  font-size: 16px;
}

.note-ic {
  display: block;
  width: 30px;
  height: 30px;
  margin: 0 auto 10px;
  color: #ff5c93;
}

.compact {
  overflow: hidden;
}

.compact .feed {
  height: 100%;
  justify-content: flex-end;
  gap: 6px;
  overflow: hidden;
}

.compact .feed-row {
  font-size: 11.5px;
  line-height: 1.35;
  text-shadow: 0 1px 4px rgba(0, 0, 0, 0.9);
}

.compact .feed-text {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* Portrait fullscreen: older row on one line, newest may take two. */
.compact .feed-item:not(:last-child) .feed-text {
  -webkit-line-clamp: 1;
}

/* Landscape: one line per row; only a long newest line may wrap under the name. */
:global(.player-screen.fs-overlay .compact .feed-row) {
  display: block;
  max-height: 35px;
  overflow: hidden;
  font-size: 11px;
}

:global(.player-screen.fs-overlay .compact .feed-item:not(:last-child) .feed-row) {
  white-space: nowrap;
  text-overflow: ellipsis;
}

:global(.player-screen.fs-overlay .compact .feed-row .creator-badge) {
  margin-right: 5px;
  vertical-align: top;
  font-size: 10px;
}

:global(.player-screen.fs-overlay .compact .feed-row .feed-text) {
  display: inline;
}

/* Messages are view only: no tap, selection or highlight. Tabs stay tappable. */
.feed-pinned,
.feed {
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
}

@media (prefers-reduced-motion: reduce) {
  .feed-row,
  .stack-move,
  .stack-enter-active,
  .stack-leave-active {
    transition: none;
  }

  .ic-globe,
  .ic-eye,
  .live-dot,
  .tab.active .ic-lock {
    animation: none;
  }
}
</style>
