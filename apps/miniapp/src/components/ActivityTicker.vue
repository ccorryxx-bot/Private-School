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
  <div class="livebox" :class="compact ? 'compact' : 'public-card'" role="region" aria-label="Public feed">
    <div v-if="!compact" class="tabs" role="tablist" aria-label="Feed tabs">
      <button
        type="button"
        class="tab"
        :class="{ active: tab === 'public' }"
        role="tab"
        :aria-selected="tab === 'public'"
        @click="tab = 'public'"
      >
        ◉ Public
      </button>
      <button
        type="button"
        class="tab"
        :class="{ active: tab === 'private' }"
        role="tab"
        :aria-selected="tab === 'private'"
        @click="tab = 'private'"
      >
        ◌ Private
      </button>
      <button
        type="button"
        class="tab"
        :class="{ active: tab === 'watching' }"
        role="tab"
        :aria-selected="tab === 'watching'"
        @click="tab = 'watching'"
      >
        👤 <span class="num">{{ formatK(watching) }}</span>
      </button>
    </div>

    <template v-if="compact || tab === 'public'">
      <div v-if="pinnedText && !compact" class="feed-pinned">
        <span class="creator-badge rounded">
          <span class="cam" aria-hidden="true">▶</span>{{ creatorName }}
        </span>
        <span class="feed-text">{{ pinnedText }}</span>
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
          <template v-if="row.kind === 'creator'">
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
    <p v-else-if="tab === 'private'" class="tab-note">Private room opens after unlock.</p>
    <p v-else class="tab-note">{{ formatK(watching) }} watching now.</p>
  </div>
</template>

<style scoped>
.public-card {
  background: var(--surface-deep);
  border: 2px solid rgba(255, 255, 255, 0.12);
  border-radius: 18px;
  padding: 10px 11px;
}

.tabs {
  display: flex;
  gap: 4px;
  border-bottom: 2px solid rgba(255, 255, 255, 0.1);
  margin: -2px -2px 8px;
  padding: 0 2px;
}

.tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 7px 10px 9px;
  font-size: 12px;
  font-weight: 800;
  color: var(--muted);
  background: none;
  border: none;
  font-family: inherit;
  cursor: pointer;
}

.tab.active {
  color: var(--text);
}

.tab.active::after {
  content: "";
  position: absolute;
  left: 8px;
  right: 8px;
  bottom: -2px;
  height: 2.5px;
  border-radius: 3px;
  background: var(--pink);
}

.tab .num {
  font-weight: 700;
  color: var(--muted);
}

.feed-pinned {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin-bottom: 8px;
  padding: 7px 8px;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.05);
  font-size: 12.5px;
  line-height: 1.45;
  font-weight: 600;
}

.feed {
  display: flex;
  flex-direction: column;
  position: relative;
  gap: 10px;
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
.feed-item:nth-last-child(2) .feed-row {
  opacity: 0.75;
  transform: scale(0.95);
}

.feed-item:nth-last-child(3) .feed-row {
  opacity: 0.5;
  transform: scale(0.9);
}

.feed-item:nth-last-child(4) .feed-row {
  opacity: 0.25;
  transform: scale(0.85);
}

.feed-item:nth-last-child(n + 5) .feed-row {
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
  margin: 2px 2px 4px;
  font-size: 12.5px;
  line-height: 1.5;
  font-weight: 600;
  color: var(--muted);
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
}
</style>
