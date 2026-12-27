<script setup lang="ts">
import { endAt, shownLength, startAt, trimFor } from "../lib/trim";
import { useWatchingCount } from "../lib/watching";
import LastShowCard from "./LastShowCard.vue";
import { balanceTokens, priceTokens } from "../lib/tokens";
import {
  computed,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import Icon from "./Icon.vue";
import AppButton from "./AppButton.vue";
import GlassLogo from "./GlassLogo.vue";
import WatermarkOverlay from "./WatermarkOverlay.vue";
import ShowTicket from "./ShowTicket.vue";
import TokenCoin from "./TokenCoin.vue";
import ActivityTicker from "./ActivityTicker.vue";
import TopFansPanel from "./TopFansPanel.vue";
import ThumbClip from "./ThumbClip.vue";
import MoreLikeThis from "./MoreLikeThis.vue";
import { hapticImpact } from "../telegram";
import { playChime, primeChime } from "../lib/chime";
import {
  COMMENT_MAX_LEN,
  ENTRY_STAGE_SEC,
  SOCIAL_PROOF_CONFIG,
  goalPct,
  maskName,
  selectBroadcastStage,
} from "../socialSeed";
import {
  ApiError,
  absUrl,
  fetchComments,
  fetchPlay,
  postComment,
  saveProgress,
  type CatalogVideo,
  type CommentItem,
  type LeaderboardEntry,
  type PlayInfo,
} from "../api";
import {
  enterTelegramFullscreen,
  exitTelegramFullscreen,
  hapticSelection,
  hapticSuccess,
  setVerticalSwipes,
} from "../telegram";
import { attachHls, tokenOf, type HlsHandle } from "../hlsPlayer";
import { computeContainRect, computeLogoBoxPx, type Rect } from "../logoGeometry";

/**
 * Roadmap 5.4 player: blurred proxy underneath, full video on top.
 * Locked viewers get clear playback until previewSec, then the full layer
 * pauses/hides and the (silent) blurred layer continues under the gold
 * ticket wall (paywall state itself lives in App.vue; this component only
 * renders it and emits buy/dismiss intents). On confirm the full layer
 * seeks to the blurred position and the
 * blur-to-clear unlock transition plays. The paywall itself is server-side
 * (byte-limited tokens) — this layering is presentation only.
 */
const props = defineProps<{
  video: CatalogVideo;
  /** Profile display name for the gold ticket wall (App resolves the
   * synthetic "__all__" group name for unassigned videos). */
  profileName: string;
  /** Profile pic path (relative worker URL) or null -> letter avatar. */
  profilePicUrl: string | null;
  profileBgUrl?: string | null;
  balanceMmk: number;
  canAfford: boolean;
  payLoading: boolean;
  payError: string | null;
  /** Selected entitlement is pending admin review -> wall shows the
   * waiting branch instead of the buy ticket. */
  isPending: boolean;
  /** App-owned paywall visibility (sheetOpen in App.vue). */
  showWall: boolean;
  /** Tester-only seek (D19): server-verified via /api/me. False/absent means
   * the seek bar does not render at all (D15/D18 behaviour unchanged). */
  canSeek?: boolean;
  /** Verified Telegram username for the comment input ("Comment as <masked>…"). */
  userName?: string | null;
  /** D87: other videos of this room, shown under the promo card. */
  moreVideos?: CatalogVideo[];
  /** D120 pass upsell price; null/absent = pass active or not offered. */
  passPriceTokens?: number | null;
}>();
const emit = defineEmits<{
  back: [];
  "need-payment": [];
  expired: [];
  unlocked: [];
  /** D86: Watch For {x}/tk — App buys from token balance, else opens token packs. */
  buy: [];
  /** D120: All-Access Pass upsell on the paid wall. */
  "buy-pass": [];
  /** Pink price chip under the player (D67). */
  "price-chip": [];
  "check-status": [];
  /** Wall `later` button: leave the video. The wall is never merely hidden. */
  later: [];
  /** Tester seek back inside the preview: the wall steps aside. */
  dismiss: [];
  /** D72: a free video was watched to the end (90%) / reached its last frame. */
  "free-done": [videoId: string];
  "free-ended": [];
  /** D87: promo Wallet slide -> token packs. */
  topup: [];
  tip: [];
  /** D87: MoreLikeThis pick -> switch the room video. */
  "open-video": [video: CatalogVideo];
}>();

const fullEl = ref<HTMLVideoElement | null>(null);
const blurEl = ref<HTMLVideoElement | null>(null);
const mode = ref<"loading" | "full" | "blur" | "error">("loading");
const unlocking = ref(false);
const entitled = ref(props.video.state === "active" || props.video.access === "free");
/** D72: reported once per mount when a free video passes 90% (the server applies the lock). */
let freeDoneSent = false;
const previewSec = ref(props.video.previewSec);
const durationSec = ref(props.video.durationSec);
const currentTime = ref(0);
const trim = trimFor(props.video.id);
/** A locked video whose preview ends inside the intro keeps its opening: the gate wins. */
function headSec(): number {
  return !entitled.value && previewSec.value > 0 && previewSec.value <= trim.head ? 0 : trim.head;
}
const shownTime = computed(() => Math.max(0, currentTime.value - headSec()));

/** Skips the intro and ends playback where the outro begins. True = the video just ended. */
function applyTrim(el: HTMLVideoElement): boolean {
  if (!trim.head || el.seeking) return false;
  if (el.currentTime < headSec() - 0.5) {
    el.currentTime = headSec();
    return false;
  }
  const total = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationSec.value;
  if (el.paused || el.currentTime < endAt(trim, total)) return false;
  userPaused.value = true; // otherwise onPauseEvent auto-resumes into the outro
  el.pause();
  return true;
}
const playing = ref(false);
const needsTap = ref(false);
/** D87: the room opens on thumbnail + hover clip; click opens the video. */
const started = ref(false);
/** D88 rail heart: local only, no server count. */
const liked = ref(false);
/** D107: watching count random-walks around an anchor (real-room feel). */
const watchingNow = useWatchingCount();
function startVideo(): void {
  if (started.value) return;
  started.value = true;
  void loadInitial();
  // D90: play opens fullscreen in the same tap. The room page (thumbnail +
  // hover, caption, Watch For) and the playing page (fullscreen, caption
  // hidden) never share a layout, so the wall can't overlap the caption.
  if (fsMode.value === "none" && !immersive.value) void toggleFullscreen();
}
/** Preview-gate hold (D28): from the gate (previewSec) until the blur layer can
 * present a frame, the full layer stays frozen AND blurred, so a clear frame is
 * never shown past the gate. Usually zero frames long (blur is warmed on the gate). */
const holding = ref(false);
/** Buffering is separate from mode (D20): the video keeps its last frame
 * under a spinner instead of presenting as playing or going black. */
const buffering = ref(false);
const stallSlow = ref(false);
const stallLong = ref(false);
/** A stalled player must not show the pause icon as if it were playing. */
/** The user's own play/pause intent. Only a tap pauses the UI: a buffering
 * stall or a system pause never flips the toggle to "paused" (owner report
 * 2026-12-15: the toggle paused by itself). */
const userPaused = ref(false);
const showPauseIcon = computed(() => !userPaused.value && (playing.value || buffering.value));
const posterSrc = props.video.posterUrl ? absUrl(props.video.posterUrl) : null;
/** Per-video glass logo size (0010): catalog values clamped to the server
 * bounds, mockup defaults when an older worker omits them. */
function clampLogo(value: number | undefined, fallback: number, min: number, max: number): number {
  const n = value !== undefined && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, n));
}
const logoWidthPct = computed(() => clampLogo(props.video.logoWidthPct, 28, 10, 50));
const logoHeightPct = computed(() => clampLogo(props.video.logoHeightPct, 13, 5, 25));
const logoOpacity = computed(() => clampLogo(props.video.logoOpacity, 1, 0.4, 1));
/** Vertical offset (0011): % of FRAME height above its bottom edge;
 *  0 = flush with the frame bottom. Fallback 4 = pre-0011 position. */
const logoBottomPct = computed(() => clampLogo(props.video.logoBottomPct, 4, 0, 45));
/** Horizontal offset (0012): % of FRAME width from its right edge;
 *  0 = flush with the frame right edge. Fallback 3.5 = pre-0012 position. */
const logoRightPct = computed(() => clampLogo(props.video.logoRightPct, 3.5, 0, 100));
const rootEl = ref<HTMLDivElement | null>(null);
/**
 * Frame-relative logo placement: the stage is a fixed 16/9 box inline
 * (flex-sized in theatre/fullscreen) and both videos render
 * `object-fit: contain`, so the saved percentages must anchor to the
 * RENDERED VIDEO FRAME rect inside the stage — stage-relative anchoring
 * put the logo in the letterbox bars for non-16/9 sources. Stage size
 * comes from a ResizeObserver; intrinsic size from loadedmetadata/canplay
 * on either layer (both share dims). Unknown intrinsic size -> no logo.
 */
const stageEl = ref<HTMLDivElement | null>(null);
const stageSize = ref<{ w: number; h: number } | null>(null);
const videoSize = ref<{ w: number; h: number } | null>(null);
function refreshStageSize(): void {
  const el = stageEl.value;
  if (!el) return;
  // Rotated player: getBoundingClientRect() returns the turned (swapped) box, the layout size stays right.
  const r = pseudoActive.value
    ? { width: el.clientWidth, height: el.clientHeight }
    : el.getBoundingClientRect();
  if (r.width > 0 && r.height > 0) stageSize.value = { w: r.width, h: r.height };
}
function refreshVideoSize(): void {
  const ordered =
    mode.value === "blur" ? [blurEl.value, fullEl.value] : [fullEl.value, blurEl.value];
  for (const el of ordered) {
    if (el && el.videoWidth > 0 && el.videoHeight > 0) {
      videoSize.value = { w: el.videoWidth, h: el.videoHeight };
      return;
    }
  }
}
/** Fill the stage with the video when that crops at most this share of it (the
 * black letterbox bars are dead space); a very different aspect stays `contain`. */
const COVER_MAX_CROP = 0.25;
const fitCover = computed(() => {
  const st = stageSize.value;
  const v = videoSize.value;
  if (!st || !v || st.w <= 0 || st.h <= 0 || v.w <= 0 || v.h <= 0) return false;
  const ratio = st.w / st.h / (v.w / v.h);
  const kept = ratio >= 1 ? 1 / ratio : ratio;
  return 1 - kept <= COVER_MAX_CROP;
});

/** Extra client-side blur on top of the proxy (owner: "blur too weak", target
 * ~160p-quality softness). Scales with the stage so every phone looks the same. */
const WALL_BLUR_RATIO = 0.035;
const blurExtraPx = computed(() => {
  const st = stageSize.value;
  if (!st) return 0;
  return Math.round(Math.min(24, Math.max(8, Math.sqrt(st.w * st.h) * WALL_BLUR_RATIO)));
});

/** A short stage (inline 16:9) gets the tight wall: fewer rows, smaller avatar. */
const wallTight = computed(() => (stageSize.value?.h ?? 999) < 300);

/**
 * D118 Golden Premiere sparkle field: deterministic pseudo-random layout
 * (same every entrance, no Math.random re-render churn). Positions and
 * timings ride CSS vars into the sparkle-rise keyframes.
 */
const wallSparkles = Array.from({ length: 20 }, (_, i) => ({
  left: `${6 + ((i * 47) % 88)}%`,
  size: `${11 + ((i * 13) % 15)}px`,
  delay: `${200 + ((i * 97) % 700)}ms`,
  duration: `${1500 + ((i * 173) % 900)}ms`,
  drift: `${((i * 61) % 90) - 45}px`,
  rise: `${190 + ((i * 89) % 170)}px`,
  gold: i % 3 !== 2,
}));

/** The rendered video frame inside the stage (stage px); null until both sizes are known.
 *  Shared by the glass logo and the side-alternating watermark. */
const videoFrame = computed<Rect | null>(() => {
  const s = stageSize.value;
  const v = videoSize.value;
  if (!s || !v) return null;
  return fitCover.value
    ? { x: 0, y: 0, width: s.w, height: s.h }
    : computeContainRect(s.w, s.h, v.w, v.h);
});

/** Side-alternating brand watermark (D39): admin-tuned values resolved by the worker
 *  (video override ?? saved default), clamped to the server bounds. An older worker
 *  that omits them gets the approved built-in look instead of no watermark. */
const wmSettings = computed(() => {
  const w = props.video.watermark;
  return {
    opacity: clampLogo(w?.opacity, 0.18, 0.06, 0.4),
    logoPct: clampLogo(w?.logoPct, 22, 12, 36),
    urlPct: clampLogo(w?.urlPct, 3, 2, 6),
    url: typeof w?.url === "string" ? w.url : "",
  };
});

const logoBoxStyle = computed(() => {
  const s = stageSize.value;
  const frame = videoFrame.value;
  if (!s || !frame) return null;
  const box = computeLogoBoxPx(frame, s.w, s.h, {
    widthPct: logoWidthPct.value,
    heightPct: logoHeightPct.value,
    bottomPct: logoBottomPct.value,
    rightPct: logoRightPct.value,
  });
  return {
    left: `${box.x}px`,
    top: `${box.y}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
  };
});
const fsMode = ref<"none" | "full" | "theatre">("none");

/**
 * D64 part 2: per-video landscape mode (flag from the admin dashboard, 0020).
 * Telegram gives a mini app NO way to rotate the phone (lockOrientation only freezes
 * the current mode; the WebView screen-orientation lock is unreliable and absent on
 * iOS), so a flagged video rotates the PICTURE instead: with the phone upright the
 * whole player turns 90 degrees by CSS and fills the screen, the viewer tilts the
 * phone to match. When the phone really is landscape (auto-rotate on, or the viewer
 * tilted it) the rotation switches itself off and the player simply fills the screen.
 * View-only: the video, blur proxy, HLS, watermark and processor are never touched.
 * D91: flagged videos land on the room page first; immersive starts on play.
 */
const fsOrientation = ref<"auto" | "landscape">(
  props.video.fsOrientation === "landscape" ? "landscape" : "auto",
);
const viewportSize = ref({ w: window.innerWidth, h: window.innerHeight });
const viewportLandscape = computed(() => viewportSize.value.w > viewportSize.value.h);
// D91: landscape-on videos still land on the room page first (thumbnail +
// hover, caption, Watch For, Public messages); immersive starts on play.
/** D112: a Ticket Show before its ticket is bought gets no fullscreen, no
 *  tip button and no landscape rotation — all three unlock with the ticket. */
const ticketLocked = computed(() => !!props.video.ticketTokens && !entitled.value);
const immersive = computed(
  () => started.value && fsOrientation.value === "landscape" && !ticketLocked.value,
);
const pseudoActive = computed(() => immersive.value && !viewportLandscape.value);
/** Controls float over the picture in immersive mode (no bar under it). */
const overlayMode = computed(() => immersive.value);
/** Any fullscreen: the goal HUD gives way to the two-row message feed. */
const anyFullscreen = computed(() => fsMode.value !== "none" || immersive.value);
/** Where the last control chip ends, so the landscape feed can start right after it.
    offset* values are layout pixels, so the rotated (pseudo) player does not skew them. */

/** Which way the viewer tilts the phone: 90 = picture top on the right edge. Remembered. */
const ROT_KEY = "ps_rot_dir";
function loadRotDir(): 90 | -90 {
  try {
    return window.localStorage.getItem(ROT_KEY) === "-90" ? -90 : 90;
  } catch {
    return 90;
  }
}
const rotDir = ref<90 | -90>(loadRotDir());
function flipRotation(): void {
  rotDir.value = rotDir.value === 90 ? -90 : 90;
  try {
    window.localStorage.setItem(ROT_KEY, String(rotDir.value));
  } catch {
    // private mode / blocked: the choice just is not remembered
  }
  hapticSelection();
  showControls();
}

/** The rotated box: long side = screen height, short side = screen width. */
const pseudoStyle = computed(() => {
  if (!pseudoActive.value) return undefined;
  const { w, h } = viewportSize.value;
  return {
    width: `${h}px`,
    height: `${w}px`,
    transform:
      rotDir.value === 90 ? `translateX(${w}px) rotate(90deg)` : `translateY(${h}px) rotate(-90deg)`,
  };
});

function refreshViewport(): void {
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (w !== viewportSize.value.w || h !== viewportSize.value.h) viewportSize.value = { w, h };
}

const controlsVisible = ref(true);
const CONTROLS_HIDE_MS = 4000;
let controlsTimer: number | null = null;

function clearControlsTimer(): void {
  if (controlsTimer !== null) {
    window.clearTimeout(controlsTimer);
    controlsTimer = null;
  }
}

/** Auto-hide after 4 s of quiet. Never while paused; a seek-bar drag pushes it back. */
function scheduleControlsHide(): void {
  clearControlsTimer();
  if (!overlayMode.value) return;
  controlsTimer = window.setTimeout(() => {
    controlsTimer = null;
    if (!overlayMode.value) return;
    if (seekDragging) {
      scheduleControlsHide();
      return;
    }
    if (!showPauseIcon.value) return; // paused: stay visible, the play watcher re-arms
    controlsVisible.value = false;
  }, CONTROLS_HIDE_MS);
}

function showControls(): void {
  controlsVisible.value = true;
  scheduleControlsHide();
}

/** Tap on the picture toggles the controls (never playback, see D28). Buttons and the pay wall keep their own taps. */
function onStageTap(event: MouseEvent): void {
  if (!overlayMode.value) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest("button, a, input, .wall-col")) return;
  if (controlsVisible.value) {
    controlsVisible.value = false;
    clearControlsTimer();
  } else {
    showControls();
  }
}

/** Any touch or drag on the bar restarts the 4 s timer. */
function onBarActivity(): void {
  if (overlayMode.value && controlsVisible.value) scheduleControlsHide();
}

/** "Tilt your phone" hint: upright portrait, so it is drawn unrotated (Teleported out of the rotated player). */
const hintVisible = ref(false);
let hintTimer: number | null = null;
function clearHintTimer(): void {
  if (hintTimer !== null) {
    window.clearTimeout(hintTimer);
    hintTimer = null;
  }
}
function showRotateHint(): void {
  clearHintTimer();
  hintVisible.value = true;
  hintTimer = window.setTimeout(() => {
    hintTimer = null;
    hintVisible.value = false;
  }, 3500);
}

/** Telegram header off + swipe-down-to-close off while a flagged video is up. Always undone on leave. */
let tgFullscreenEntered = false;
let immersiveStarted = false;
function startImmersive(): void {
  if (immersiveStarted) return;
  immersiveStarted = true;
  setVerticalSwipes(false);
  if (pseudoActive.value) {
    tgFullscreenEntered = enterTelegramFullscreen();
    showRotateHint();
  }
  scheduleControlsHide();
}
function stopImmersive(): void {
  if (!immersiveStarted) return;
  immersiveStarted = false;
  setVerticalSwipes(true);
  if (tgFullscreenEntered) {
    tgFullscreenEntered = false;
    exitTelegramFullscreen();
  }
}

watch(immersive, (on) => {
  if (on) startImmersive();
  else stopImmersive();
});

watch(pseudoActive, (on) => {
  if (on) showRotateHint();
  else {
    clearHintTimer();
    hintVisible.value = false;
  }
  // The stage changes size when the rotation switches on/off.
  window.requestAnimationFrame(refreshStageSize);
});

watch(overlayMode, (on) => {
  if (on) {
    showControls();
  } else {
    clearControlsTimer();
    controlsVisible.value = true;
  }
});

watch(showPauseIcon, (isPlaying) => {
  if (!overlayMode.value) return;
  if (isPlaying) {
    scheduleControlsHide();
  } else {
    clearControlsTimer();
    controlsVisible.value = true;
  }
});

let stageObserver: ResizeObserver | null = null;
let tokenTimer: number | null = null;
let progressTimer: number | null = null;
let resumeTimer: number | null = null;
const autoResumeAt: number[] = [];
let blurErrorRecoveryUsed = false;
let lastSaved = -1;
let disposed = false;
/** A full-layer error recovery is in flight. */
let recoveringFull = false;
/** When the recent error reloads happened: a hard cap, so it can never loop (D47). */
const recoveredTimes: number[] = [];
/** Gate watch: last position seen near the gate, and since when it has not moved. */
let gatePos = -1;
let gatePosSince = 0;
let gateZoneTimer: number | null = null;
let lastPlayInfo: PlayInfo | null = null;
/** The blur layer downloads only when needed (D20 lazy hidden layer). */
let blurLoaded = false;
/** URL currently assigned to the blur element. Re-assigning the SAME url reloads the
 * element (wipes the buffer, shows the poster again), so it is never repeated (D28). */
let blurAssignedUrl = "";
/** The blur layer is parked on the gate (previewSec), buffered for an instant swap. */
let blurParked = false;
let gateRaf = 0;
let holdStartedAt = 0;
/** Adaptive HLS on the full layer (D38). null = the progressive MP4 is playing. */
let hlsHandle: HlsHandle | null = null;
/** A failed HLS start/stream is not retried in this session: the MP4 carries it. */
let hlsFailed = false;
let loadStartedAt = 0;
let stallStartedAtMs: number | null = null;
let stallStartPos = 0;
let stallSlowTimer: number | null = null;
let stallLongTimer: number | null = null;

const TOKEN_REFRESH_MARGIN_SEC = 30;
const FIRST_FRAME_TIMEOUT_MS = 8000;
const HLS_FIRST_FRAME_TIMEOUT_MS = 15000;
const STALL_SLOW_MS = 5000;
const STALL_RETRY_MS = 10000;
/** Park the hidden blur layer on the gate this long before the preview ends. */
const BLUR_WARM_AHEAD_SEC = 10;
/** Cut the full layer this close to previewSec. A byte-capped stream ends ~0.05s
 * short of the gate (measured), so waiting for currentTime >= previewSec never fires. */
const GATE_EDGE_SEC = 0.08;
/** A stall / ended / error this close to the gate IS the gate: never a spinner,
 * a retry or a src swap (those cost a network round trip right at the paywall). */
const GATE_NEAR_SEC = 1;
/** The last seconds of the free preview: a locked stream that stays stuck or keeps
 * failing here is the byte cap, so it goes to the paywall instead of reloading (D43). */
const GATE_ZONE_SEC = 5;
const GATE_ZONE_STALL_MS = 4000;
/** Playback not moving this long within GATE_NEAR_SEC of the gate IS the gate. */
const GATE_FREEZE_MS = 700;
/** A cold blur layer gets this long to present the gate frame before we swap anyway. */
const BLUR_READY_TIMEOUT_MS = 4000;
/** Paid-show wall (owner decision 2026-12-15, mockup A). */
const PAID_SHOW_HOST = "AV-LIVE";
const WALL_TEASERS: readonly string[] = [
  "Private room is open. Full access inside.",
  "Exclusive scene. Only for paid viewers.",
  "Members only. Don't miss the best part.",
  "The full show is waiting. Unlock it now.",
];

/** Lightweight perf events (D20): console only, never tokens/URLs/user ids. */
type ConnectionLike = { effectiveType?: string; saveData?: boolean };

function perfLog(event: string, extra: Record<string, unknown> = {}): void {
  try {
    const conn = (navigator as Navigator & { connection?: ConnectionLike }).connection;
    console.info("[player-perf]", event, {
      ...extra,
      conn: conn?.effectiveType ?? null,
      saveData: conn?.saveData ?? null,
    });
  } catch {
    // perf logging must never break playback
  }
}

/** The free preview plays ONCE (owner decision, 2026-12-15). The server progress
 * row is the source of truth; this device flag is the backup for a gate-time save
 * that never reached the server (slow or dropped network). */
const previewUsedKey = (videoId: string): string => `ps:previewUsed:${videoId}`;
function markPreviewUsed(videoId: string): void {
  try {
    localStorage.setItem(previewUsedKey(videoId), "1");
  } catch {
    // storage unavailable: the server progress save still records it
  }
}
function wasPreviewUsed(videoId: string): boolean {
  try {
    return localStorage.getItem(previewUsedKey(videoId)) === "1";
  } catch {
    return false;
  }
}

function bufferedAheadSec(el: HTMLVideoElement | null): number | null {
  if (!el) return null;
  try {
    const t = el.currentTime;
    for (let i = 0; i < el.buffered.length; i++) {
      const start = el.buffered.start(i);
      const end = el.buffered.end(i);
      if (t >= start && t <= end) return Math.round((end - t) * 10) / 10;
    }
    return 0;
  } catch {
    return null;
  }
}

const progressPct = computed(() => {
  const d = shownLength({ head: headSec(), tail: trim.tail }, durationSec.value);
  if (!d) return 0;
  return Math.min(100, Math.max(0, (shownTime.value / d) * 100));
});

const remainingPreview = computed(() =>
  Math.max(0, Math.ceil(previewSec.value - currentTime.value)),
);

/** D68: remind a locked viewer during the last 40s of the free preview. The clock
 * follows the video position, so a pause or a stall also stops the countdown. */
const TICKET_LEAD_SEC = 40;
const showTicket = computed(
  () =>
    !entitled.value && !props.isPending && !props.showWall &&
    mode.value === "full" && !holding.value &&
    remainingPreview.value > 0 && remainingPreview.value <= TICKET_LEAD_SEC,
);
const ticketPct = computed(
  () => (remainingPreview.value / Math.min(TICKET_LEAD_SEC, previewSec.value)) * 100,
);
const compactTicket = computed(() => fsMode.value !== "none" || immersive.value);

/* ---------- Broadcast HUD (Option B) ---------- */
const goalPctValue = computed(() => goalPct(remainingPreview.value, previewSec.value));
/* The bar follows the real preview progress, but moves in steps at random delays. */
const goalShown = ref(Math.min(100, Math.max(0, goalPctValue.value)));
const goalHit = ref(false);
const goalFill = computed(() => goalShown.value / 100);
let goalTimer: number | undefined;
let goalHitTimer: number | undefined;
function stepGoal(): void {
  const next = Math.min(100, Math.max(0, goalPctValue.value));
  if (next === goalShown.value) return;
  goalShown.value = next;
  goalHit.value = true;
  window.clearTimeout(goalHitTimer);
  goalHitTimer = window.setTimeout(() => (goalHit.value = false), 320);
}
function scheduleGoal(): void {
  goalTimer = window.setTimeout(() => {
    stepGoal();
    scheduleGoal();
  }, 800 + Math.random() * 2000);
}
/* A full bar must land together with the paywall, so it never waits for the next step. */
watch(goalPctValue, (v) => {
  if (v >= 100) stepGoal();
});
onMounted(scheduleGoal);
onBeforeUnmount(() => {
  window.clearTimeout(goalTimer);
  window.clearTimeout(goalHitTimer);
});
const showGoalHud = computed(() => !entitled.value && previewSec.value > 0);

const enterSeconds = ref(0);
let enterTimer: number | null = null;
const broadcastStage = computed(() =>
  selectBroadcastStage({
    remainingPreview: remainingPreview.value,
    previewSec: previewSec.value,
    entitled: entitled.value,
    previewStarted: currentTime.value > 0,
    enterSeconds: enterSeconds.value,
    locked: props.showWall || props.isPending || mode.value === "blur",
  }),
);

/* ---------- Public feed comments (Worker-enforced identity + validation) ---------- */
const comments = ref<CommentItem[]>([]);
/** D122 Top Fans for this profile (rides the comments payload). */
const topFans = ref<LeaderboardEntry[]>([]);
const draft = ref("");
const posting = ref(false);
const commentError = ref("");
let nextTempCommentId = 0;

const ownName = computed(() => props.userName?.trim() || "Guest");
const ownInitial = computed(() => ([...ownName.value][0] ?? "G").toUpperCase());
/* D98 Live Lounge composer: invite by name; identity stays on the avatar +
   aria-label (Worker still enforces who the comment posts as). */
const commentPlaceholder = computed(
  () => `Say something nice to ${props.profileName}…`,
);
const commentIdentityLabel = computed(
  () => `Comment as ${maskName(ownName.value)}`,
);
const quickChips = computed(() => [
  `Hi ${props.profileName}`,
  "Can't wait for the show",
  "You look amazing tonight",
]);
const commentInput = ref<HTMLInputElement | null>(null);

function pickChip(text: string): void {
  draft.value = text;
  commentInput.value?.focus();
}

const canSendComment = computed(() => draft.value.trim().length > 0 && !posting.value);

async function loadComments(): Promise<void> {
  try {
    const res = await fetchComments(props.video.id);
    comments.value = res.comments;
    topFans.value = res.topFans ?? [];
  } catch {
    // Older worker without the comments route: creator broadcasts still fill the feed.
  }
}

async function submitComment(): Promise<void> {
  const text = draft.value.trim().slice(0, COMMENT_MAX_LEN);
  if (!text || posting.value) return;
  posting.value = true;
  commentError.value = "";
  const tempId = --nextTempCommentId;
  comments.value = [
    ...comments.value,
    {
      id: tempId,
      username: ownName.value,
      text,
      createdAt: Math.floor(Date.now() / 1000),
      mine: true,
    },
  ];
  draft.value = "";
  try {
    const res = await postComment(props.video.id, text);
    // Keep the temp id so the feed row updates in place instead of duplicating.
    comments.value = comments.value.map((c) =>
      c.id === tempId
        ? { ...res.comment, id: tempId, username: res.comment.username || ownName.value, mine: true }
        : c,
    );
  } catch (err) {
    comments.value = comments.value.filter((c) => c.id !== tempId);
    if (!draft.value) draft.value = text;
    commentError.value =
      err instanceof ApiError && err.status === 429
        ? "Slow down a second."
        : err instanceof ApiError && err.status === 400
          ? "Check that comment."
          : "Couldn't post. Try again.";
  } finally {
    posting.value = false;
  }
}
let chimed = false;
watch(showTicket, (on) => {
  if (!on || chimed) return;
  chimed = true;
  playChime();
  hapticImpact();
});

const profileInitial = computed(() => [...props.profileName][0] ?? "?");

function pickTeaser(prev?: string): string {
  const pool = prev ? WALL_TEASERS.filter((t) => t !== prev) : WALL_TEASERS;
  return pool[Math.floor(Math.random() * pool.length)] ?? WALL_TEASERS[0] ?? "";
}
const teaser = ref(pickTeaser());
watch(
  () => props.showWall,
  (open) => {
    if (open) teaser.value = pickTeaser(teaser.value);
  },
);
/** "The show is on" = the real play position of the video behind the blur. */
const showClock = computed(() => {
  const s = Math.max(0, Math.floor(shownTime.value));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
});

function activeEl(): HTMLVideoElement | null {
  return mode.value === "blur" ? blurEl.value : fullEl.value;
}

function visibleTime(): number {
  if (holding.value) return previewSec.value;
  const el = activeEl();
  return el && Number.isFinite(el.currentTime) ? el.currentTime : currentTime.value;
}

function isPlayingNow(): boolean {
  const el = activeEl();
  return !!el && !el.paused && !el.ended;
}

function seekWhenReady(el: HTMLVideoElement, t: number): Promise<void> {
  return new Promise((resolve) => {
    const apply = (): void => {
      try {
        el.currentTime = t;
      } catch {
        // not seekable yet — loadedmetadata path below still tries
      }
      resolve();
    };
    if (el.readyState >= 1) {
      apply();
      return;
    }
    const done = (): void => {
      el.removeEventListener("loadedmetadata", done);
      apply();
    };
    el.addEventListener("loadedmetadata", done);
    window.setTimeout(() => {
      el.removeEventListener("loadedmetadata", done);
      resolve();
    }, 3000);
  });
}

/**
 * Resolves true once the element can actually present a frame
 * (canplay/playing, or readyState >= HAVE_CURRENT_DATA), false on error or
 * timeout. The initial loading -> full/blur flip gates on this (D20) so the
 * stage never goes black at 0:00 before the first frame paints; the timeout
 * guarantees the skeleton cannot hang forever — the caller falls back to the
 * existing error/retry screen.
 */
function waitForFirstFrame(el: HTMLVideoElement, timeoutMs: number): Promise<boolean> {
  if (el.readyState >= 2) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    let timer = 0;
    const cleanup = (): void => {
      el.removeEventListener("canplay", onFrame);
      el.removeEventListener("playing", onFrame);
      el.removeEventListener("error", onFrameError);
      window.clearTimeout(timer);
    };
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ok);
    };
    const onFrame = (): void => done(true);
    const onFrameError = (): void => done(false);
    timer = window.setTimeout(() => done(el.readyState >= 2), timeoutMs);
    el.addEventListener("canplay", onFrame);
    el.addEventListener("playing", onFrame);
    el.addEventListener("error", onFrameError);
  });
}

function resetStall(): void {
  buffering.value = false;
  stallSlow.value = false;
  stallLong.value = false;
  stallStartedAtMs = null;
  if (gateZoneTimer !== null) {
    window.clearTimeout(gateZoneTimer);
    gateZoneTimer = null;
  }
  if (stallSlowTimer !== null) {
    window.clearTimeout(stallSlowTimer);
    stallSlowTimer = null;
  }
  if (stallLongTimer !== null) {
    window.clearTimeout(stallLongTimer);
    stallLongTimer = null;
  }
}

function beginStall(el: HTMLVideoElement | null, kind: "full" | "blur"): void {
  if (disposed || !el || mode.value !== kind || buffering.value) return;
  buffering.value = true;
  stallSlow.value = false;
  stallLong.value = false;
  stallStartedAtMs = performance.now();
  stallStartPos = Number.isFinite(el.currentTime) ? el.currentTime : 0;
  perfLog("stall-start", {
    kind,
    atSec: Math.round(el.currentTime),
    ahead: bufferedAheadSec(el),
  });
  stallSlowTimer = window.setTimeout(() => {
    stallSlow.value = true;
  }, STALL_SLOW_MS);
  stallLongTimer = window.setTimeout(() => {
    stallLong.value = true;
  }, STALL_RETRY_MS);
  if (kind === "full" && lockedWithin(stallStartPos, GATE_ZONE_SEC)) {
    gateZoneTimer = window.setTimeout(endPreview, GATE_ZONE_STALL_MS);
  }
}

/** Unpaid viewer at most `zone` seconds before the preview gate (or past it). */
function lockedWithin(t: number, zone: number): boolean {
  return !entitled.value && previewSec.value > 0 && t >= previewSec.value - zone;
}

function endStall(kind: "full" | "blur"): void {
  if (!buffering.value) return;
  const ms =
    stallStartedAtMs !== null ? Math.round(performance.now() - stallStartedAtMs) : 0;
  const el = kind === "full" ? fullEl.value : blurEl.value;
  resetStall();
  perfLog("stall-end", { kind, ms, ahead: bufferedAheadSec(el) });
}

/** Long-stall recovery: the existing token-refresh route, position preserved. */
function onStallRetry(): void {
  if (disposed) return;
  resetStall();
  // Reloading a byte-capped stream just before the gate replays the same dead end (D43).
  if (mode.value === "full" && lockedWithin(visibleTime(), GATE_ZONE_SEC)) {
    endPreview();
    return;
  }
  void refreshTokens();
}

function clearTokenTimer(): void {
  if (tokenTimer !== null) {
    window.clearTimeout(tokenTimer);
    tokenTimer = null;
  }
}

/**
 * Refresh only near the ACTIVE layer's real token expiry (D20 per-kind
 * TTLs: entitled full and blur 900s, preview-limited full 180s), with a 30s
 * safety margin. Swapping src wipes the buffer, so the old fixed 150s
 * cadence forced a rebuffer every ~2.5 minutes. /play returns both expiries;
 * the blur expiry falls back to the full expiry on older workers. Mode
 * transitions re-call this so the timer always targets the layer on screen.
 */
function scheduleTokenRefresh(): void {
  clearTokenTimer();
  const info = lastPlayInfo;
  if (!info) return;
  const target =
    mode.value === "blur"
      ? (info.blurTokenExpiresAt ?? info.tokenExpiresAt)
      : info.tokenExpiresAt;
  // Server clock, not the phone's: a wrong phone clock used to make this fire
  // every 5s and swap the src (stutter / auto-pause).
  const skewSec = info.now !== undefined ? info.now - Date.now() / 1000 : 0;
  let delaySec = target - TOKEN_REFRESH_MARGIN_SEC - (Date.now() / 1000 + skewSec);
  if (!Number.isFinite(delaySec) || delaySec < 5) delaySec = 5;
  tokenTimer = window.setTimeout(() => {
    void refreshTokens();
  }, delaySec * 1000);
}

/** Fetch fresh play tokens and apply server truth about entitlement. */
async function loadPlay(): Promise<PlayInfo> {
  const info = await fetchPlay(props.video.id);
  // window is non-null exactly when the server considers us entitled.
  entitled.value = info.window.expiresAt !== null;
  previewSec.value = effectivePreviewSec(info);
  durationSec.value = info.durationSec;
  if (info.fsOrientation === "landscape" || info.fsOrientation === "auto") {
    fsOrientation.value = info.fsOrientation;
  }
  lastPlayInfo = info;
  scheduleTokenRefresh();
  return info;
}

/** The free preview the player should honour: the segment-grid value while HLS is in play. */
function effectivePreviewSec(info: PlayInfo): number {
  return info.hls && !hlsFailed ? info.hls.previewSec : info.previewSec;
}

function teardownHls(): void {
  hlsHandle?.destroy();
  hlsHandle = null;
}

/**
 * Point the full layer at this play info: HLS when the server offers a ladder and
 * this device can use it, the progressive MP4 otherwise. `startAt` is where playback
 * should be. Returns true when the caller must still seek the element itself (MP4,
 * native HLS); false when hls.js already owns the position (D38).
 * how = "refresh": only the tokens changed, so hls.js just takes the new token and the
 * buffer is untouched; "load": the source itself changes (first load, purchase).
 */
async function applyFullSource(
  info: PlayInfo,
  startAt: number,
  how: "load" | "refresh" = "load",
  mp4Only = false,
): Promise<boolean> {
  const f = fullEl.value;
  if (!f) return false;
  if (!mp4Only && info.hls && !hlsFailed) {
    const url = absUrl(info.hls.url);
    if (hlsHandle) {
      if (how === "refresh" && hlsHandle.kind === "mse") {
        hlsHandle.setToken(tokenOf(info.hls.url));
        return false;
      }
      hlsHandle.reload(url, startAt);
      return hlsHandle.kind === "native";
    }
    const handle = await attachHls(f, url, {
      startAt,
      onFatal: (reason) => {
        void fallbackToMp4(reason);
      },
      onLevel: (level) => perfLog("hls-level", level),
    });
    if (handle) {
      hlsHandle = handle;
      perfLog("hls-start", { kind: handle.kind, startAt: Math.round(startAt) });
      return handle.kind === "native";
    }
    hlsFailed = true;
    previewSec.value = info.previewSec;
  }
  teardownHls();
  f.src = absUrl(info.fullUrl);
  return true;
}

/** HLS broke (or never started): carry on from the same spot on the progressive MP4. */
async function fallbackToMp4(reason: string): Promise<void> {
  const info = lastPlayInfo;
  const f = fullEl.value;
  if (disposed || !info || !f || hlsFailed) return;
  hlsFailed = true;
  perfLog("hls-fallback", { reason });
  const loading = mode.value === "loading";
  const t = loading ? currentTime.value : visibleTime();
  const wasPlaying = loading || (!userPaused.value && (isPlayingNow() || playing.value));
  teardownHls();
  previewSec.value = info.previewSec;
  f.src = absUrl(info.fullUrl);
  await seekWhenReady(f, t);
  if (wasPlaying && !holding.value && mode.value !== "blur") {
    try {
      await f.play();
    } catch {
      needsTap.value = true;
    }
  }
}

/**
 * Assign the blur src (and let it actually download). Called lazily: near
 * the preview end, on switch to blur, or for a locked resume onto blur.
 * Re-calling with fresh info after a token refresh swaps in the new token.
 */
function ensureBlurLoaded(info: PlayInfo | null = lastPlayInfo, warm = false): void {
  const b = blurEl.value;
  if (!b || !info) return;
  const url = absUrl(info.blurUrl);
  if (blurAssignedUrl !== url) {
    // warm = hidden standby: metadata only; a seek to the gate then fetches just the
    // bytes around it instead of buffering the unused opening of the file.
    b.preload = warm ? "metadata" : "auto";
    b.src = url;
    blurAssignedUrl = url;
    blurParked = false;
  } else if (!warm) {
    b.preload = "auto";
  }
  blurLoaded = true;
}

/** Park the hidden blur layer ON the gate so the free -> paid swap is instant. */
function warmBlur(): void {
  const b = blurEl.value;
  const gate = previewSec.value;
  if (disposed || !b || !lastPlayInfo || entitled.value || gate <= 0) return;
  ensureBlurLoaded(lastPlayInfo, true);
  blurParked = true;
  void seekWhenReady(b, gate);
}

async function refreshTokens(): Promise<void> {
  if (disposed) return;
  const t = visibleTime();
  const wasPlaying = !userPaused.value && (isPlayingNow() || playing.value);
  const wasMode = mode.value;
  try {
    const info = await loadPlay();
    const f = fullEl.value;
    const b = blurEl.value;
    if (!f || !b) return;
    // hls.js takes the new token without touching its buffer; only the MP4 and native
    // HLS swap src and need the seek / play below (D38).
    const needsSeek = await applyFullSource(info, t, "refresh");
    // Only swap the blur src if it is already in play; a hidden, never-loaded
    // blur layer must not start downloading just because tokens refreshed.
    if (blurLoaded || wasMode === "blur") {
      ensureBlurLoaded(info, wasMode === "full" && !entitled.value);
    }
    currentTime.value = t;
    if (wasMode === "blur") {
      await seekWhenReady(b, t);
      if (needsSeek) void seekWhenReady(f, t);
      if (wasPlaying) void b.play().catch(() => undefined);
    } else {
      if (needsSeek) await seekWhenReady(f, t);
      if (blurLoaded) {
        // Locked viewer: keep the warm blur parked ON the gate, not at the full layer's time.
        const park = !entitled.value && previewSec.value > 0;
        void seekWhenReady(b, park ? previewSec.value : t);
        blurParked = park;
      }
      if (wasPlaying && needsSeek) {
        try {
          await f.play();
        } catch {
          needsTap.value = true;
        }
      }
    }
  } catch {
    // transient failure — retry shortly instead of stranding playback
    clearTokenTimer();
    tokenTimer = window.setTimeout(() => {
      void refreshTokens();
    }, 10000);
  }
}

function switchToBlur(emitPayment: boolean): void {
  if (mode.value === "blur") return;
  const f = fullEl.value;
  const b = blurEl.value;
  const t = f ? f.currentTime : currentTime.value;
  f?.pause();
  mode.value = "blur";
  scheduleTokenRefresh();
  currentTime.value = t;
  if (b) {
    ensureBlurLoaded();
    b.muted = true;
    void seekWhenReady(b, t).then(() => {
      void b.play().catch(() => undefined);
    });
  }
  if (emitPayment) emit("need-payment");
}

/** The blur layer is parked on the gate and can present a frame right now. */
function blurIsReady(b: HTMLVideoElement, gate: number): boolean {
  return b.readyState >= 3 && !b.seeking && Math.abs(b.currentTime - gate) < 0.75;
}

/** Hand the stage to the blur layer: an instant swap, no clear frame in between. */
function commitBlur(): void {
  const b = blurEl.value;
  if (holding.value) {
    perfLog("gate-hold-end", { heldMs: Math.round(performance.now() - holdStartedAt) });
  }
  holding.value = false;
  mode.value = "blur";
  scheduleTokenRefresh();
  if (b) {
    b.muted = true;
    b.preload = "auto";
    void b.play().catch(() => {
      needsTap.value = true;
    });
  }
}

/** Cold blur layer: keep the frozen+blurred hold until it can present the gate frame. */
function commitWhenBlurReady(b: HTMLVideoElement, gate: number): void {
  let timer = 0;
  const finish = (): void => {
    b.removeEventListener("canplay", check);
    b.removeEventListener("seeked", check);
    window.clearTimeout(timer);
    if (!disposed && holding.value) commitBlur();
  };
  const check = (): void => {
    if (blurIsReady(b, gate)) finish();
  };
  b.addEventListener("canplay", check);
  b.addEventListener("seeked", check);
  timer = window.setTimeout(finish, BLUR_READY_TIMEOUT_MS);
  check();
}

/**
 * The preview gate (D28): the ONE idempotent exit for every way the free preview
 * can end (frame edge, timeupdate, waiting / ended / error near the gate). It never
 * waits on the network and never shows a clear frame after the gate: the full layer
 * freezes at once, the wall opens at once, and the blur layer (warmed ON the gate)
 * takes the stage the moment it can present a frame.
 */
function endPreview(): void {
  if (disposed || holding.value || mode.value !== "full" || entitled.value || previewSec.value <= 0) {
    return;
  }
  const f = fullEl.value;
  const b = blurEl.value;
  const gate = previewSec.value;
  f?.pause();
  resetStall();
  currentTime.value = gate;
  // The free preview is spent: persist it now, not on the 10s tick, so leaving
  // right after the gate can never re-open the free seconds.
  lastSaved = gate;
  saveProgress(props.video.id, gate);
  markPreviewUsed(props.video.id);
  emit("need-payment");
  if (!b) {
    commitBlur();
    return;
  }
  ensureBlurLoaded(); // same url => no reload; cold => loads now
  b.muted = true;
  if (!blurParked || Math.abs(b.currentTime - gate) > 0.75) {
    blurParked = true;
    void seekWhenReady(b, gate);
  }
  const warm = blurIsReady(b, gate);
  perfLog("gate", { warm, blurReady: b.readyState, parked: blurParked });
  if (warm) {
    commitBlur();
    return;
  }
  holding.value = true;
  holdStartedAt = performance.now();
  commitWhenBlurReady(b, gate);
}

function maybeEndPreview(): boolean {
  const f = fullEl.value;
  if (!f || holding.value || mode.value !== "full" || entitled.value || previewSec.value <= 0) {
    return false;
  }
  // Never ask `buffered` whether data is left: for a progressive src Chromium
  // estimates it from bytes, so it reports seconds a capped stream cannot play (D43).
  if (f.currentTime < previewSec.value - GATE_NEAR_SEC) return false;
  endPreview();
  return true;
}

/** Per-frame gate watch: switches within one frame of the gate instead of waiting
 * for the 250ms timeupdate (or for the capped stream to starve). */
function gateTick(): void {
  gateRaf = 0;
  if (disposed || entitled.value || holding.value || previewSec.value <= 0) return;
  if (mode.value === "loading") {
    gateRaf = requestAnimationFrame(gateTick);
    return;
  }
  const f = fullEl.value;
  if (mode.value !== "full" || !f || f.paused) return; // re-armed by onFullPlaying
  if (f.currentTime >= previewSec.value - GATE_EDGE_SEC) {
    endPreview();
    return;
  }
  // Some WebViews freeze short of the gate without a usable event: watch the clock too.
  const now = performance.now();
  if (f.currentTime !== gatePos) {
    gatePos = f.currentTime;
    gatePosSince = now;
  } else if (now - gatePosSince >= GATE_FREEZE_MS && lockedWithin(gatePos, GATE_NEAR_SEC)) {
    endPreview();
    return;
  }
  gateRaf = requestAnimationFrame(gateTick);
}

function armGateWatch(): void {
  if (gateRaf !== 0 || disposed || entitled.value || previewSec.value <= 0) return;
  gateRaf = requestAnimationFrame(gateTick);
}

function stopGateWatch(): void {
  if (gateRaf !== 0) {
    cancelAnimationFrame(gateRaf);
    gateRaf = 0;
  }
}

async function loadInitial(): Promise<void> {
  mode.value = "loading";
  holding.value = false;
  needsTap.value = false;
  resetStall();
  loadStartedAt = performance.now();
  recoveringFull = false;
  recoveredTimes.length = 0;
  try {
    const info = await loadPlay();
    const f = fullEl.value;
    const b = blurEl.value;
    if (!f || !b) throw new Error("player elements missing");
    // previewSec is the effective gate (segment grid while HLS is offered, D38).
    const gate = previewSec.value;
    const previewUsed =
      !entitled.value &&
      gate > 0 &&
      (info.resumePositionSec >= gate - GATE_NEAR_SEC || wasPreviewUsed(props.video.id));
    // A used preview never replays: re-entry lands on the blur at or after the gate.
    let resume = previewUsed ? Math.max(info.resumePositionSec, gate) : info.resumePositionSec;
    // Preview-used viewers stay at the gate or later; everyone else starts past the intro.
    if (!previewUsed && headSec() > 0) resume = startAt(trim, resume, durationSec.value);
    currentTime.value = resume;
    lastSaved = resume;
    // A locked viewer past the preview never needs the paid layer's stream, so it stays on the MP4.
    const needsSeek = await applyFullSource(info, resume, "load", previewUsed);
    if (previewUsed) {
      // Locked viewer with a used preview: start on the blurred layer.
      ensureBlurLoaded(info);
      await seekWhenReady(b, resume);
      void seekWhenReady(f, resume);
      b.muted = true;
      const frameP = waitForFirstFrame(b, FIRST_FRAME_TIMEOUT_MS);
      // Autoplay after a catalog tap — verify on device. Not awaited: the
      // play() promise can stay pending through a slow first frame, and the
      // first-frame gate below is what bounds the wait.
      void b.play().catch(() => {
        needsTap.value = true;
      });
      if (!(await frameP)) {
        mode.value = "error";
        return;
      }
      perfLog("first-frame", {
        kind: "blur",
        ms: Math.round(performance.now() - loadStartedAt),
      });
      mode.value = "blur";
      scheduleTokenRefresh();
      emit("need-payment");
      return;
    }
    if (needsSeek) await seekWhenReady(f, resume);
    // HLS needs the manifest, a level playlist, the init and a segment before a frame:
    // give it longer, then fall back to the MP4 instead of failing the load.
    const frameP = waitForFirstFrame(f, hlsHandle ? HLS_FIRST_FRAME_TIMEOUT_MS : FIRST_FRAME_TIMEOUT_MS);
    void f.play().catch(() => {
      needsTap.value = true;
    });
    let gotFrame = await frameP;
    if (!gotFrame && hlsHandle) {
      await fallbackToMp4("first-frame-timeout");
      gotFrame = await waitForFirstFrame(f, FIRST_FRAME_TIMEOUT_MS);
    }
    if (!gotFrame) {
      mode.value = "error";
      return;
    }
    perfLog("first-frame", {
      kind: "full",
      ms: Math.round(performance.now() - loadStartedAt),
    });
    mode.value = "full";
    scheduleTokenRefresh();
    armGateWatch();
  } catch (err) {
    if (err instanceof ApiError && err.code === "free_locked") {
      emit("back");
      return;
    }
    mode.value = "error";
  }
}

/** Parent calls this when /state polling confirms the payment (unlock moment). */
async function unlock(): Promise<void> {
  started.value = true;
  const t = visibleTime();
  let info: PlayInfo;
  try {
    info = await loadPlay();
  } catch {
    return;
  }
  const f = fullEl.value;
  const b = blurEl.value;
  if (!f || !b) return;
  entitled.value = true; // parent verified via /state; play may race the window row
  const needsSeek = await applyFullSource(info, t, "load");
  if (needsSeek) await seekWhenReady(f, t);
  if (blurLoaded) void seekWhenReady(b, t);
  b.pause();
  holding.value = false;
  mode.value = "full";
  scheduleTokenRefresh();
  unlocking.value = true;
  currentTime.value = t;
  try {
    await f.play();
    needsTap.value = false;
  } catch {
    needsTap.value = true;
  }
  hapticSuccess();
  window.setTimeout(() => {
    unlocking.value = false;
  }, 450);
  emit("unlocked");
}

/** App calls refreshTopFans after a successful tip in this room. */
defineExpose({ unlock, refreshTopFans: loadComments });

function saveNow(force = false): void {
  let t = visibleTime();
  // At the end of a capped stream the element jumps to the full duration (D47):
  // a locked viewer's saved position never passes the gate.
  if (!entitled.value && previewSec.value > 0 && mode.value === "full") {
    t = Math.min(t, previewSec.value);
  }
  if (!Number.isFinite(t)) return;
  if (!force && Math.abs(t - lastSaved) < 1) return;
  lastSaved = t;
  saveProgress(props.video.id, t);
  if (!freeDoneSent && props.video.access === "free" && durationSec.value > 0 && t >= durationSec.value * 0.9) {
    freeDoneSent = true;
    emit("free-done", props.video.id);
  }
}

async function togglePlay(): Promise<void> {
  if (holding.value) return; // the gate froze the full layer on purpose
  const el = activeEl();
  if (!el) return;
  if (!el.paused && !el.ended) {
    userPaused.value = true;
    el.pause();
    saveNow(true);
    return;
  }
  userPaused.value = false;
  const total = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationSec.value;
  if (el.ended || el.currentTime >= endAt(trim, total)) {
    showEnded.value = false;
    try {
      el.currentTime = headSec();
    } catch {
      // ignore
    }
  }
  try {
    await el.play();
    needsTap.value = false;
  } catch {
    needsTap.value = true;
  }
}

/**
 * Tester-only seek (D19). Within the free preview it seeks the full layer;
 * past the preview while unentitled it lands on the blurred layer under the
 * gold wall (never seeks the byte-limited full stream into a 416 — the
 * server clamps lim to the preview bytes). Seeking back inside the preview
 * restores full-layer playback. Entitled testers seek anywhere on full.
 * Grants nothing: server byte limits are unchanged for every user.
 */
function seekTo(target: number): void {
  if (!props.canSeek) return;
  const last = Math.min(durationSec.value, endAt(trim, durationSec.value) - 1);
  const t = Math.min(
    Math.max(headSec(), target),
    durationSec.value > 0 ? last : Math.max(0, target),
  );
  const wasPlaying = isPlayingNow();
  holding.value = false;
  currentTime.value = t;
  if (!entitled.value && previewSec.value > 0 && t >= previewSec.value) {
    const b = blurEl.value;
    fullEl.value?.pause();
    if (mode.value !== "blur") {
      mode.value = "blur";
      scheduleTokenRefresh();
      emit("need-payment");
    }
    if (b) {
      ensureBlurLoaded();
      b.muted = true;
      void seekWhenReady(b, t).then(() => {
        if (wasPlaying) void b.play().catch(() => undefined);
      });
    }
    return;
  }
  if (mode.value === "blur") {
    const f = fullEl.value;
    blurEl.value?.pause();
    blurParked = false;
    mode.value = "full";
    scheduleTokenRefresh();
    if (props.showWall) emit("dismiss");
    if (f) {
      void seekWhenReady(f, t).then(() => {
        if (wasPlaying) {
          void f.play().catch(() => {
            needsTap.value = true;
          });
        }
      });
    }
    return;
  }
  const el = activeEl();
  if (el) void seekWhenReady(el, t);
  // Keep the hidden blurred layer roughly in sync for a seamless switch —
  // only once it is actually loaded; never start its download for a sync.
  if (blurLoaded && blurEl.value) void seekWhenReady(blurEl.value, t);
}

let seekDragging = false;

/** Seek-bar fraction -> file position, over the trimmed length only. */
function barTarget(ratio: number): number {
  return headSec() + ratio * shownLength({ head: headSec(), tail: trim.tail }, durationSec.value);
}

function seekRatio(event: PointerEvent): number | null {
  const target = event.currentTarget as HTMLElement | null;
  if (!target) return null;
  const rect = target.getBoundingClientRect();
  if (!durationSec.value) return null;
  if (pseudoActive.value) {
    // The bar runs top-to-bottom on screen: 90 = left end at the top, -90 = left end at the bottom.
    if (rect.height <= 0) return null;
    const along = rotDir.value === 90 ? event.clientY - rect.top : rect.bottom - event.clientY;
    return Math.min(1, Math.max(0, along / rect.height));
  }
  if (rect.width <= 0) return null;
  return Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
}

function onSeekPointerDown(event: PointerEvent): void {
  if (!props.canSeek) return;
  seekDragging = true;
  try {
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  } catch {
    // Capture is best-effort; a plain tap still seeks on pointerdown.
  }
  const ratio = seekRatio(event);
  if (ratio !== null) seekTo(barTarget(ratio));
}

function onSeekPointerMove(event: PointerEvent): void {
  if (!seekDragging || !props.canSeek) return;
  const ratio = seekRatio(event);
  if (ratio !== null) seekTo(barTarget(ratio));
}

function onSeekPointerUp(): void {
  seekDragging = false;
}

type FsDocument = Document & {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => void;
};

function syncFs(): void {
  const d = document as FsDocument;
  const active = d.fullscreenElement ?? d.webkitFullscreenElement ?? null;
  if (active) {
    fsMode.value = "full";
  } else if (fsMode.value === "full") {
    fsMode.value = "none";
  }
  // Stage geometry changes with fullscreen; the ResizeObserver refreshes
  // again once layout settles, this primes the common case.
  refreshViewport();
  refreshStageSize();
}

/**
 * Fullscreen: player root requestFullscreen first (the root contains the
 * below-video bar, so the bar and this toggle stay visible in fullscreen);
 * where the API is missing or rejects (iOS Safari, some Telegram WebViews)
 * fall back to an in-page theatre fill. Deliberately no
 * webkitEnterFullscreen on the video: the native player brings back
 * scrubbing and bypasses the two-layer setup.
 */
async function toggleFullscreen(): Promise<void> {
  if (ticketLocked.value && fsMode.value === "none") return; // D112
  if (fsMode.value === "theatre") {
    fsMode.value = "none";
    return;
  }
  if (fsMode.value === "full") {
    try {
      const d = document as FsDocument;
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (d.webkitExitFullscreen) {
        d.webkitExitFullscreen();
      } else {
        fsMode.value = "none";
      }
    } catch {
      fsMode.value = "none";
    }
    return;
  }
  const root = rootEl.value;
  if (root && typeof root.requestFullscreen === "function") {
    try {
      await root.requestFullscreen();
      return; // fullscreenchange sets fsMode
    } catch {
      // fall through to theatre fill
    }
  }
  fsMode.value = "theatre";
}

function onFullTimeUpdate(): void {
  const f = fullEl.value;
  if (!f) return;
  if (mode.value === "full" && !holding.value) currentTime.value = f.currentTime;
  if (Number.isFinite(f.duration) && f.duration > 0) durationSec.value = f.duration;
  if (mode.value === "full" && !holding.value && applyTrim(f)) {
    onFullEnded();
    return;
  }
  if (
    buffering.value &&
    mode.value === "full" &&
    Math.abs(f.currentTime - stallStartPos) > 0.25
  ) {
    endStall("full");
  }
  // Warm blur layer (D28): ~10s before the gate, park the hidden, paused blur layer
  // ON the gate so the free -> paid swap is instant. Entitled viewers never load it.
  if (
    !entitled.value &&
    previewSec.value > 0 &&
    !holding.value &&
    mode.value === "full" &&
    !blurParked &&
    previewSec.value - f.currentTime <= BLUR_WARM_AHEAD_SEC
  ) {
    warmBlur();
  }
  if (
    !entitled.value &&
    previewSec.value > 0 &&
    f.currentTime >= previewSec.value - GATE_EDGE_SEC
  ) {
    endPreview();
  }
}

function onBlurTimeUpdate(): void {
  const b = blurEl.value;
  if (!b || mode.value !== "blur") return;
  currentTime.value = b.currentTime;
  if (Number.isFinite(b.duration) && b.duration > 0) durationSec.value = b.duration;
  applyTrim(b);
  if (buffering.value && Math.abs(b.currentTime - stallStartPos) > 0.25) {
    endStall("blur");
  }
}

function onPlayEvent(): void {
  playing.value = true;
  userPaused.value = false;
  needsTap.value = false;
}

/** Resume after an unexpected pause (system, audio focus, WebView). At most 3
 * tries per 10s so we never fight the OS; after that, offer the big Play tap. */
function scheduleAutoResume(): void {
  if (resumeTimer !== null || disposed || holding.value) return;
  const now = performance.now();
  while (autoResumeAt.length > 0 && now - (autoResumeAt[0] ?? 0) > 10_000) autoResumeAt.shift();
  if (autoResumeAt.length >= 3) {
    needsTap.value = true;
    return;
  }
  autoResumeAt.push(now);
  resumeTimer = window.setTimeout(() => {
    resumeTimer = null;
    tryResume();
  }, 200);
}

function tryResume(): void {
  const el = activeEl();
  if (!el || disposed || holding.value || userPaused.value || el.ended || !el.paused) return;
  if (mode.value !== "full" && mode.value !== "blur") return;
  void el
    .play()
    .then(() => {
      needsTap.value = false;
    })
    .catch(() => {
      needsTap.value = true;
    });
}

/** Telegram minimising / app switching pauses media: come back playing unless the user paused. */
function onVisibility(): void {
  if (document.visibilityState === "visible") tryResume();
}

function onPauseEvent(event: Event): void {
  // Only the active layer's pause clears its stall / drops the icon state;
  // the hidden layer pauses on every mode switch and must not interfere.
  if (event.currentTarget !== activeEl()) return;
  if (holding.value) return; // the gate froze the full layer on purpose
  playing.value = false;
  resetStall();
  saveNow(true);
  const el = event.currentTarget as HTMLVideoElement;
  if (!userPaused.value && !el.ended) scheduleAutoResume();
}

/** A paid viewer reached the real end of the video (never set for the preview byte cap). */
const showEnded = ref(false);

function watchAgain(): void {
  const el = fullEl.value;
  showEnded.value = false;
  if (!el) return;
  el.currentTime = headSec();
  void el.play().catch(() => (needsTap.value = true));
}

function onFullEnded(): void {
  playing.value = false;
  if (entitled.value && props.video.access !== "free") showEnded.value = true;
  resetStall();
  saveNow(true);
  if (props.video.access === "free") emit("free-ended");
  // For a locked viewer the stream only ever ends at the byte cap: that is the gate.
  endPreview();
}

/** Stall-edge handlers (D20): waiting/stalled/seeking begin, playing/canplay end. */
function onFullWaiting(): void {
  if (holding.value) return;
  // Starving this close to the gate IS the gate: no spinner, no retry, no network.
  if (maybeEndPreview()) return;
  beginStall(fullEl.value, "full");
}
function onBlurWaiting(): void {
  beginStall(blurEl.value, "blur");
}
function onFullPlaying(): void {
  showEnded.value = false;
  endStall("full");
  playing.value = true;
  needsTap.value = false;
  armGateWatch();
  perfLog("play", { kind: "full", ahead: bufferedAheadSec(fullEl.value) });
}
function onBlurPlaying(): void {
  blurErrorRecoveryUsed = false;
  endStall("blur");
  playing.value = true;
  needsTap.value = false;
  perfLog("play", { kind: "blur", ahead: bufferedAheadSec(blurEl.value) });
}
function onFullCanPlay(): void {
  refreshVideoSize();
  if (buffering.value && mode.value === "full") endStall("full");
}
function onBlurError(): void {
  if (mode.value !== "blur" || blurErrorRecoveryUsed || disposed) return;
  blurErrorRecoveryUsed = true;
  void refreshTokens();
}
function onBlurCanPlay(): void {
  refreshVideoSize();
  if (buffering.value && mode.value === "blur") endStall("blur");
}

/**
 * Full-layer error while entitled usually means the token died at window
 * expiry. One recovery: refetch play; still entitled -> swap tokens and
 * continue; no longer entitled -> drop to blur and tell the app (expired).
 */
function onFullError(): void {
  if (hlsHandle && !holding.value) {
    // An element error under HLS is not the byte cap: switch to the MP4 and carry on.
    void fallbackToMp4("element-error");
    return;
  }
  if (mode.value !== "full" || holding.value || recoveringFull) return;
  // An error this close to the gate is the byte cap ending (416): that IS the gate.
  // Decide synchronously; the recovery below costs a /play round trip.
  const ef = fullEl.value;
  if (ef && !entitled.value && previewSec.value > 0 && ef.currentTime >= previewSec.value - GATE_NEAR_SEC) {
    endPreview();
    return;
  }
  const at = ef ? ef.currentTime : currentTime.value;
  const now = performance.now();
  while (recoveredTimes.length > 0 && now - (recoveredTimes[0] ?? 0) > 60_000) recoveredTimes.shift();
  if (recoveredTimes.length >= 2) {
    // The position creeps forward between reloads, so count reloads, not spots (D47).
    if (lockedWithin(at, GATE_ZONE_SEC)) endPreview();
    else {
      mode.value = "error";
      ef?.pause();
    }
    return;
  }
  recoveredTimes.push(now);
  recoveringFull = true;
  const wasEntitled = entitled.value;
  void (async () => {
    const t = visibleTime();
    const wasPlaying = !userPaused.value && (isPlayingNow() || playing.value);
    try {
      const info = await loadPlay();
      if (!entitled.value) {
        if (wasEntitled) {
          // The paid 24h window ran out mid-playback: the Expired screen.
          switchToBlur(false);
          emit("expired");
          return;
        }
        // Never entitled: the byte-capped preview stream ended. That is the
        // paywall, not an expiry. Early errors fall through to the recovery.
        if (previewSec.value > 0 && t >= previewSec.value - GATE_NEAR_SEC) {
          endPreview();
          return;
        }
      }
      const needsSeek = await applyFullSource(info, t, "load");
      const f = fullEl.value;
      if (f) {
        if (needsSeek) await seekWhenReady(f, t);
        mode.value = "full";
        if (wasPlaying) {
          void f.play().catch(() => {
            needsTap.value = true;
          });
        }
      }
    } catch {
      mode.value = "error";
    } finally {
      recoveringFull = false;
    }
  })();
}

onMounted(() => {
  // D87: no autoplay on room entry; thumbnail + hover until the click.
  void loadComments();
  const enteredAt = Date.now();
  enterTimer = window.setInterval(() => {
    enterSeconds.value = Math.floor((Date.now() - enteredAt) / 1000);
    if (enterSeconds.value >= ENTRY_STAGE_SEC && enterTimer !== null) {
      window.clearInterval(enterTimer);
      enterTimer = null;
    }
  }, 1000);
  if (immersive.value) startImmersive();
  document.addEventListener("fullscreenchange", syncFs);
  document.addEventListener("webkitfullscreenchange", syncFs);
  if (stageEl.value && typeof ResizeObserver !== "undefined") {
    stageObserver = new ResizeObserver(() => refreshStageSize());
    stageObserver.observe(stageEl.value);
  }
  refreshStageSize();
  refreshVideoSize();
  window.addEventListener("resize", refreshStageSize);
  window.addEventListener("orientationchange", refreshStageSize);
  window.addEventListener("resize", refreshViewport);
  window.addEventListener("orientationchange", refreshViewport);
  progressTimer = window.setInterval(() => saveNow(), 10_000);
  document.addEventListener("visibilitychange", onVisibility);
});

onBeforeUnmount(() => {
  disposed = true;
  teardownHls();
  stopGateWatch();
  resetStall();
  clearTokenTimer();
  if (progressTimer !== null) {
    window.clearInterval(progressTimer);
    progressTimer = null;
  }
  if (enterTimer !== null) {
    window.clearInterval(enterTimer);
    enterTimer = null;
  }
  if (resumeTimer !== null) {
    window.clearTimeout(resumeTimer);
    resumeTimer = null;
  }
  document.removeEventListener("visibilitychange", onVisibility);
  document.removeEventListener("fullscreenchange", syncFs);
  document.removeEventListener("webkitfullscreenchange", syncFs);
  stageObserver?.disconnect();
  stageObserver = null;
  window.removeEventListener("resize", refreshStageSize);
  window.removeEventListener("orientationchange", refreshStageSize);
  window.removeEventListener("resize", refreshViewport);
  window.removeEventListener("orientationchange", refreshViewport);
  clearControlsTimer();
  clearHintTimer();
  stopImmersive();
  saveNow(true);
  fullEl.value?.pause();
  blurEl.value?.pause();
});
</script>

<template>
  <div
    ref="rootEl"
    class="screen player-screen"
    :class="{
      theatre: fsMode === 'theatre' || (immersive && viewportLandscape),
      pseudo: pseudoActive,
      'rot-cw': pseudoActive && rotDir === 90,
      'rot-ccw': pseudoActive && rotDir === -90,
      'fs-overlay': overlayMode,
    }"
    :style="pseudoStyle"
    @pointerdown.capture="primeChime"
  >
    <div
      ref="stageEl"
      class="player-stage"
      @contextmenu.prevent
      @click="onStageTap"
      :class="{ unlocking, 'fit-cover': fitCover, 'wall-tight': wallTight, 'room-entry': !started }"
      :style="{ '--blur-extra': `${blurExtraPx}px` }"
    >
      <!-- D87: thumbnail + hover clip live in the room stage now (was the
           catalog card). Click opens the video; nothing plays before that. -->
      <button
        v-if="!started"
        type="button"
        class="room-thumb"
        data-clip-host
        aria-label="Play"
        @click.stop="startVideo"
      >
        <img v-if="posterSrc" class="room-thumb-img" :src="posterSrc" alt="" />
        <ThumbClip v-if="video.clipUrl && posterSrc" :src="absUrl(video.clipUrl)" />
        <span class="surface room-thumb-toggle" aria-hidden="true"><Icon name="play" :size="24" /></span>
      </button>
      <!-- Poster skeleton (D20): catalog poster, blurred with a shimmer
           sweep, sits behind the videos until the first frame presents —
           the stage is never a black void at 0:00. -->
      <div v-if="mode === 'loading'" class="player-poster" aria-hidden="true">
        <img v-if="posterSrc" class="player-poster-img" :src="posterSrc" alt="" />
        <div class="player-poster-shimmer" />
      </div>
      <video
        ref="blurEl"
        controlslist="nodownload noremoteplayback"
        disablePictureInPicture
        disableRemotePlayback
        x-webkit-airplay="deny"
        @contextmenu.prevent
        class="player-video"
        :class="{ 'is-hidden': mode === 'full' || mode === 'loading' }"
        muted
        playsinline
        preload="metadata"
        @timeupdate="onBlurTimeUpdate"
        @play="onPlayEvent"
        @pause="onPauseEvent"
        @waiting="onBlurWaiting"
        @stalled="onBlurWaiting"
        @seeking="onBlurWaiting"
        @canplay="onBlurCanPlay"
        @loadedmetadata="refreshVideoSize"
        @playing="onBlurPlaying"
        @error="onBlurError"
      />
      <video
        ref="fullEl"
        controlslist="nodownload noremoteplayback"
        disablePictureInPicture
        disableRemotePlayback
        x-webkit-airplay="deny"
        @contextmenu.prevent
        class="player-video player-full"
        :class="{ 'is-hidden': mode === 'blur' || mode === 'loading', 'is-holding': holding }"
        :poster="posterSrc ?? undefined"
        playsinline
        preload="auto"
        @timeupdate="onFullTimeUpdate"
        @play="onPlayEvent"
        @pause="onPauseEvent"
        @waiting="onFullWaiting"
        @stalled="onFullWaiting"
        @seeking="onFullWaiting"
        @canplay="onFullCanPlay"
        @loadedmetadata="refreshVideoSize"
        @playing="onFullPlaying"
        @ended="onFullEnded"
        @error="onFullError"
      />

      <div v-if="mode === 'loading'" class="player-overlay">
        <div class="progress-pill player-loading-pill">
          <div class="progress-pill-fill" />
          <div class="progress-pill-label">ဖွင့်နေသည်</div>
        </div>
      </div>

      <div v-else-if="mode === 'error'" class="player-overlay">
        <p class="state-text">ဖွင့်လို့မရဘူး</p>
        <AppButton variant="secondary" @click="loadInitial">
          <Icon name="refresh" :size="18" /> ပြန်ကြိုးစားပါ
        </AppButton>
      </div>

      <button
        v-else-if="needsTap"
        type="button"
        class="player-bigplay"
        aria-label="Play"
        @click="togglePlay"
      >
        <span class="surface player-bigplay-circle">
          <Icon name="play" :size="34" />
        </span>
      </button>

      <!-- Buffering (D20): spinner over the last frame — the video stays
           visible. Slow copy after ~5s; the existing refresh recovery
           after ~10s. pointer-events off except the retry button. -->
      <div
        v-if="buffering && (mode === 'full' || mode === 'blur')"
        class="player-buffering"
        aria-live="polite"
      >
        <span class="surface player-buffer-chip">
          <span class="player-buffer-spinner" aria-hidden="true" />
          <span v-if="stallSlow" class="player-buffer-label">လိုင်းနှေးနေသည်</span>
        </span>
        <button
          v-if="stallLong"
          type="button"
          class="surface player-buffer-retry"
          @click="onStallRetry"
        >
          <Icon name="refresh" :size="16" /> ပြန်ကြိုးစားပါ
        </button>
      </div>

      <!-- AV-LIVE glass logo: UI overlay anchored to the VIDEO FRAME's
           bottom-right corner (never burned into the video), ABOVE the
           below-stage seek bar and controls. Percentages are
           frame-relative (logoGeometry), matching the admin preview.
           Shown in full/blur/theatre modes once the frame geometry is
           known; hidden while loading/error or before metadata. -->
      <GlassLogo
        v-if="(mode === 'full' || mode === 'blur') && logoBoxStyle !== null"
        :box-style="logoBoxStyle"
        :opacity="logoOpacity"
      />
      <!-- Side-alternating brand watermark (D39): AV-LIVE logo + URL, left side then right
           side, random height in the middle band, faded in/out. Pure UI overlay on the
           video FRAME (never burned into the file); values come from the admin dashboard.
           Shown while the CLEAR video plays: the free preview seconds and the full video
           after payment. Hidden on the blur teaser with its paywall (D42) and during the
           preview-gate hold (the full layer is frozen and blurred then), so the mark never
           sits on a blurred frame and cannot give away that it is a UI layer. -->
      <WatermarkOverlay
        v-if="mode === 'full' && !holding && videoFrame !== null"
        :frame="videoFrame"
        :opacity="wmSettings.opacity"
        :logo-pct="wmSettings.logoPct"
        :url-pct="wmSettings.urlPct"
        :url-text="wmSettings.url"
      />
      <!-- D88 Live Stage overlay: back + balance on top, right rail,
           name/title/Watch For at the bottom. No control rows under the stage. -->
      <div class="stage-ui" :class="{ 'ui-hidden': overlayMode && !controlsVisible, started, fs: anyFullscreen }">
        <div class="stage-ui-top">
          <button type="button" class="surface stage-circle" aria-label="Back" @click.stop="emit('back')">
            <Icon name="back" :size="22" />
          </button>
          <button v-if="!ticketLocked" type="button" class="surface stage-balance" @click.stop="emit('tip')">
            <TokenCoin :size="20" /> {{ balanceTokens(balanceMmk) }}
          </button>
        </div>
        <div class="stage-rail">
          <button
            type="button"
            class="surface stage-circle rail-heart"
            :class="{ liked }"
            aria-label="Like"
            @click.stop="liked = !liked; hapticSelection()"
          >♥</button>
          <button
            v-if="pseudoActive"
            type="button"
            class="surface stage-circle"
            aria-label="Flip rotation"
            @click.stop="flipRotation"
          ><Icon name="refresh" :size="18" /></button>
          <button
            v-if="!immersive && !ticketLocked"
            type="button"
            class="surface stage-circle"
            :aria-label="fsMode === 'none' ? 'Fullscreen' : 'Exit fullscreen'"
            @click.stop="toggleFullscreen"
          ><Icon :name="fsMode === 'none' ? 'expand' : 'compress'" :size="18" /></button>
          <span v-if="!ticketLocked" class="rail-tip">
            <button type="button" class="surface stage-circle" aria-label="Tip" @click.stop="emit('tip')">
              <TokenCoin :size="20" />
            </button>
            <span class="rail-tip-label">tip</span>
          </span>
        </div>
        <div v-if="!started && !showWall" class="stage-ui-bottom">
          <p class="stage-name">{{ profileName }} <span class="stage-onshow">● On Show</span></p>
          <p class="stage-title">{{ video.title }}</p>
          <button
            v-if="!entitled && video.access !== 'free' && !video.ticketTokens"
            type="button"
            class="stage-watch"
            :disabled="payLoading"
            @click.stop="emit('price-chip')"
          >
            <TokenCoin :size="22" /> Watch For {{ priceTokens(video.price) }}/tk
          </button>
          <p v-else-if="mode === 'blur'" class="stage-audio">🔇 Audio in Private Room</p>
        </div>
      </div>
      <!-- Paid-show wall: compact, centred on the video stage (inside it), over the blurred layer;
           buy state and handlers stay in App.vue (props/emits only here). -->
      <Transition name="wall">
      <div v-if="showWall" class="wall-backdrop">
        <!-- D118 Golden Premiere fx: gold rings + sparkle rain behind the wall.
             Decorative only; clicks pass through and the wall stays tappable
             for the whole entrance. -->
        <div v-if="!isPending" class="wall-fx" aria-hidden="true">
          <span class="wall-ring" />
          <span class="wall-ring ring-2" />
          <span class="wall-ring ring-3" />
          <span
            v-for="(sp, i) in wallSparkles"
            :key="i"
            class="wall-sparkle"
            :class="{ pink: !sp.gold }"
            :style="{
              left: sp.left,
              fontSize: sp.size,
              animationDelay: sp.delay,
              animationDuration: sp.duration,
              '--drift': sp.drift,
              '--rise': sp.rise,
            }"
          >✦</span>
        </div>
        <div class="wall-col">
          <template v-if="isPending">
            <div class="state-icon-pill wall-icon"><Icon name="lock" :size="36" /></div>
            <h2 class="state-title">ငွေပေးချေမှု စစ်ဆေးနေသည်</h2>
            <p class="state-text">admin အတည်ပြုပြီးရင် အလိုအလျောက် ဆက်ကြည့်နိုင်မည်</p>
            <div class="stack">
              <AppButton variant="primary" block @click="emit('check-status')">အခြေအနေ ကြည့်ရန်</AppButton>
              <button type="button" class="wall-dismiss" @click="emit('later')">နောက်မှ ကြည့်မည်</button>
            </div>
          </template>
          <template v-else>
            <p class="wall-invite">
              <span class="wall-host">{{ PAID_SHOW_HOST }}</span>
              invites you to a paid show
            </p>
            <div class="wall-card-wrap">
              <span class="wall-halo" aria-hidden="true" />
              <div class="wall-avatar">
                <img
                  v-if="profilePicUrl"
                  :src="absUrl(profilePicUrl)"
                  :alt="profileName"
                  class="wall-avatar-img"
                />
                <span v-else class="wall-avatar-letter" aria-hidden="true">{{ profileInitial }}</span>
              </div>
              <span class="wall-paid-badge">PAID</span>
              <div class="wall-card">
                <p class="wall-teaser">{{ teaser }}</p>
              </div>
            </div>
            <p class="wall-showon">
              The show is on: <b class="wall-clock">{{ showClock }}</b>
            </p>
            <!-- D86: tokens only. MMK buys tokens; tokens buy the video. -->
            <button
              type="button"
              class="wall-get-btn"
              :disabled="payLoading"
              @click="emit('buy')"
            >
              <span v-if="payLoading" class="wall-spinner" aria-hidden="true" />
              <TokenCoin v-else :size="22" />
              <span>Watch For {{ priceTokens(video.price) }}/tk</span>
            </button>
            <!-- D120 upsell: paid wall only, hidden while a pass is active -->
            <button
              v-if="props.passPriceTokens"
              type="button"
              class="wall-pass-btn"
              :disabled="payLoading"
              @click="emit('buy-pass')"
            >
              👑 All Paid Shows 24h · {{ props.passPriceTokens }} tk
            </button>
            <p class="wall-balance">👁 {{ watchingNow }} people already watching</p>
            <p v-if="payError" class="wall-error">{{ payError }}</p>
            <button type="button" class="wall-dismiss" @click="emit('later')">နောက်မှ ကြည့်မည်</button>
          </template>
        </div>
      </div>
      </Transition>
    </div>

    <div
      v-if="canSeek || showTicket"
      class="player-bar"
      :class="{ 'bar-hidden': overlayMode && !controlsVisible, 'has-ticket': showTicket }"
      :aria-hidden="overlayMode && !controlsVisible && !showTicket ? 'true' : undefined"
      @pointerdown="onBarActivity"
      @pointermove="onBarActivity"
    >
      <div
        v-if="canSeek"
        class="player-progress"
        role="slider"
        aria-label="Seek"
        :aria-valuenow="Math.round(progressPct)"
        aria-valuemin="0"
        aria-valuemax="100"
        @pointerdown="onSeekPointerDown"
        @pointermove="onSeekPointerMove"
        @pointerup="onSeekPointerUp"
        @pointercancel="onSeekPointerUp"
      >
        <div class="player-progress-track">
          <div
            class="player-progress-fill"
            :style="{ transform: `scaleX(${progressPct / 100})` }"
          />
        </div>
      </div>
      <!-- D88: controls live on the stage; this bar is tester seek + ticket only. -->
      <ShowTicket
        v-if="showTicket"
        class="ticket"
        :class="{ 'ticket-float': compactTicket }"
        :name="profileName"
        :pct="ticketPct"
        :price="`${priceTokens(video.price)}/tk`"
        :compact="compactTicket"
        :disabled="payLoading"
        @buy="emit('price-chip')"
      />
    </div>

    <!-- Broadcast HUD (Option B): pink goal bar + caption under the video.
         Fill reaches 100% exactly when the preview ends and the paid show starts. -->
    <div v-if="showGoalHud && !anyFullscreen" class="stage-hud">
      <div
        class="goal-bar"
        role="progressbar"
        aria-label="Show start goal"
        :aria-valuenow="Math.round(goalShown)"
        aria-valuemin="0"
        aria-valuemax="100"
      >
        <div class="goal-fill" :style="{ transform: `scaleX(${goalFill.toFixed(4)})` }" />
        <div class="goal-content">
          <svg class="goal-icon" :class="{ hit: goalHit }" viewBox="0 0 32 32" aria-hidden="true">
            <circle cx="15" cy="17" r="14" fill="#ff3d86" stroke="#fff" />
            <circle cx="15" cy="17" r="10" fill="#fff" />
            <circle cx="15" cy="17" r="6.5" fill="#ff3d86" />
            <circle cx="15" cy="17" r="3" fill="#fff" />
            <path d="M15 17L26 6" stroke="#2a0c18" stroke-width="2" stroke-linecap="round" />
            <path d="M24 4l1 5 5 1 2-3-4-1-1-4z" fill="#ffc1da" stroke="#2a0c18" stroke-linejoin="round" />
          </svg>
          <span class="goal-label">Goal: Show starts soon</span>
        </div>
      </div>
    </div>

    <!-- D122 Top Fans above the public comments; hidden when nobody tipped
         this week or in fullscreen (stage owns the screen there). -->
    <TopFansPanel v-if="topFans.length > 0 && !anyFullscreen" :entries="topFans" />

    <ActivityTicker
      v-if="SOCIAL_PROOF_CONFIG.enabled && SOCIAL_PROOF_CONFIG.showTicker"
      :class="anyFullscreen ? ['fs-feed', { 'fs-feed-hidden': overlayMode && !controlsVisible }] : 'player-public'"
      :compact="anyFullscreen"
      :creator-name="profileName"
      :stage="broadcastStage"
      :comments="comments"
      :video-id="video.id"
    />

    <!-- D88: no promo card in Live Stage; balance pill + Watch For carry top-up. -->
    <MoreLikeThis
      v-if="SOCIAL_PROOF_CONFIG.enabled && SOCIAL_PROOF_CONFIG.showMoreLikeThis && (moreVideos?.length ?? 0) >= 2 && !anyFullscreen"
      :videos="moreVideos ?? []"
      @open="emit('open-video', $event)"
    />

    <div v-if="showEnded" class="show-ended" role="dialog" aria-label="Show ended">
      <LastShowCard :name="profileName" :pic-url="profilePicUrl" :bg-url="profileBgUrl">
        <AppButton variant="primary" block @click="watchAgain">Watch again</AppButton>
        <AppButton variant="secondary" block @click="emit('later')">Back</AppButton>
      </LastShowCard>
    </div>

    <div class="player-dock">
      <!-- D98: quick chips lower the cost of the first comment to one tap;
           they step aside once typing starts so the dock stays slim. -->
      <div v-if="!draft" class="quick-chips">
        <button
          v-for="chip in quickChips"
          :key="chip"
          type="button"
          class="quick-chip"
          @click="pickChip(chip)"
        >
          {{ chip }}
        </button>
      </div>
      <form class="comment-bar" @submit.prevent="submitComment">
        <span class="own-avatar" aria-hidden="true">{{ ownInitial }}</span>
        <span class="comment-field">
          <svg class="field-heart" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" />
          </svg>
          <input
            ref="commentInput"
            v-model="draft"
            class="comment-input"
            type="text"
            :placeholder="commentPlaceholder"
            :maxlength="COMMENT_MAX_LEN"
            autocomplete="off"
            enterkeyhint="send"
            :aria-label="commentIdentityLabel"
          />
        </span>
        <button
          type="submit"
          class="send-btn"
          :disabled="!canSendComment"
          aria-label="Send comment"
        >
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M3.4 20.4l17.8-7.5c.8-.35.8-1.45 0-1.8L3.4 3.6c-.66-.29-1.39.2-1.39.91L2 9.12c0 .5.37.93.87.99L17 12 2.87 13.88c-.5.07-.87.5-.87 1l.01 4.61c0 .72.73 1.2 1.39.91z" />
          </svg>
        </button>
      </form>
      <p v-if="commentError" class="comment-error" role="status">{{ commentError }}</p>
    </div>

    <Teleport to="body">
      <Transition name="rot-hint">
        <div v-if="hintVisible && pseudoActive" class="surface rot-hint" role="status">
          <Icon name="refresh" :size="18" />
          <span>ဖုန်းကို ဘေးစောင်းပြီး ကြည့်ပါ</span>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
.player-screen {
  padding: 0 0 calc(16px + env(safe-area-inset-bottom, 0px));
}

.player-back {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 48px;
  padding: 0 16px 0 10px;
  border: none;
  color: var(--text);
  font-family: inherit;
  font-size: 15px;
  font-weight: 700;
  cursor: pointer;
  transition: transform 150ms var(--ease-out);
}

.player-back:active {
  transform: scale(0.94);
}

.room-thumb {
  position: absolute;
  inset: 0;
  z-index: 4;
  padding: 0;
  border: none;
  background: #0a0b0e;
  cursor: pointer;
}
.room-thumb-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.room-thumb-toggle {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 52px;
  height: 52px;
  margin: -26px 0 0 -26px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text);
  pointer-events: none;
  animation: room-thumb-warm 2.6s ease-in-out infinite;
}
@keyframes room-thumb-warm {
  0%, 100% { background: var(--surface); }
  50% { background: rgba(225, 29, 72, 0.88); }
}
@media (prefers-reduced-motion: reduce) {
  .room-thumb-toggle { animation: none; background: rgba(225, 29, 72, 0.7); }
}

/** D88 Live Stage overlay UI. */
.stage-ui { position: absolute; inset: 0; z-index: 35; pointer-events: none; transition: opacity 200ms ease; }
.stage-ui.ui-hidden { opacity: 0; }
.stage-ui.ui-hidden button { pointer-events: none; }
.stage-ui button { pointer-events: auto; }
.stage-ui-top {
  position: absolute; top: 12px; left: 12px; right: 12px;
  display: flex; justify-content: space-between; align-items: center;
}
.stage-circle {
  width: 46px; height: 46px; border-radius: 50%; border: none;
  display: flex; align-items: center; justify-content: center;
  color: var(--text); font-size: 20px; cursor: pointer; font-family: inherit;
}
.stage-circle:active { transform: scale(0.94); }
.stage-rail .stage-circle { width: 40px; height: 40px; font-size: 17px; }
.rail-tip { display: flex; flex-direction: column; align-items: center; gap: 2px; pointer-events: none; }
.rail-tip button { pointer-events: auto; }
.rail-tip-label { font-size: 11px; font-weight: 900; color: #ff2d78; text-shadow: 0 1px 6px rgba(0,0,0,0.9); }
.rail-heart { color: #ff2d78; animation: heart-pulse 1.8s ease-in-out infinite; }
.rail-heart.liked { color: #ff5c99; animation: heart-pop 450ms ease; }
@keyframes heart-pulse {
  0%, 100% { transform: scale(1); }
  50% { transform: scale(1.12); }
}
@keyframes heart-pop {
  0% { transform: scale(1); }
  40% { transform: scale(1.35); }
  100% { transform: scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .rail-heart { animation: none; }
}
.stage-balance {
  display: inline-flex; align-items: center; gap: 7px;
  min-height: 42px; padding: 0 15px; border: none; border-radius: var(--radius-pill);
  color: var(--text); font-family: inherit; font-size: 15px; font-weight: 800; cursor: pointer;
}
.stage-rail {
  position: absolute; right: 12px; bottom: 128px;
  display: flex; flex-direction: column; gap: 14px; align-items: center;
}
/** D97: the started stage is 16/9 — the rail must fit under the top bar
    instead of floating up over the balance pill when fullscreen exits. */
.stage-ui.started .stage-rail { bottom: 10px; gap: 8px; }
.stage-ui.started .stage-rail .stage-circle { width: 36px; height: 36px; }
.stage-ui.fs .stage-rail { bottom: 128px; gap: 14px; }
.stage-ui.fs .stage-rail .stage-circle { width: 40px; height: 40px; }
.stage-ui-bottom {
  position: absolute; left: 14px; right: 76px; bottom: 14px;
  text-shadow: 0 2px 14px rgba(0,0,0,0.9);
}
.stage-name { margin: 0; font-size: 16px; font-weight: 900; color: #fff; }
.stage-onshow { color: var(--lime); font-size: 13px; }
.stage-title { margin: 4px 0 0; font-size: 15px; font-weight: 700; line-height: 1.4; color: #fff; }
.stage-watch {
  margin-top: 12px; width: 100%; min-height: 52px;
  display: flex; align-items: center; justify-content: center; gap: 8px;
  border-radius: var(--radius-pill); border: 2px solid var(--amber);
  background: rgba(10,10,12,0.72); backdrop-filter: blur(10px);
  color: #fff; font-family: inherit; font-size: 16px; font-weight: 900; cursor: pointer;
}
.stage-watch:active:not(:disabled) { transform: scale(0.98); }
.stage-audio { margin: 10px 0 0; font-size: 14px; font-weight: 700; color: #fff; }
/** D88: portrait Live Stage on entry; the real video opens at 16/9. */
.player-stage.room-entry { aspect-ratio: 4 / 4.6; }
.player-stage { transition: aspect-ratio 350ms ease; }

.player-stage {
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 9;
  overflow: hidden;
  background: #050506;
}

/* Fullscreen target is the player root, so the below-video bar (with the
   fullscreen toggle) stays visible in desktop/Android fullscreen. */
.player-screen:fullscreen,
.player-screen:-webkit-full-screen {
  width: 100%;
  height: 100%;
  padding: 0;
  background: #000;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.player-screen:fullscreen .player-stage,
.player-screen:-webkit-full-screen .player-stage {
  flex: 1;
  min-height: 0;
  aspect-ratio: auto;
}

.player-screen.theatre {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: #000;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.player-screen.theatre .player-stage {
  flex: 1;
  min-height: 0;
  aspect-ratio: auto;
  border-radius: 0;
}

.player-video {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
  transition: opacity 200ms var(--ease-out);
  /* D28: tapping the picture never toggles playback; only the pause toggle does. */
  pointer-events: none;
  -webkit-touch-callout: none;
  user-select: none;
}

.player-video.is-hidden {
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
}

.player-stage.fit-cover .player-video {
  object-fit: cover;
}

/* Extra softening of the blur proxy; the scale hides the blurred edge halo. */
.player-video:not(.player-full) {
  filter: blur(var(--blur-extra, 0px));
  transform: scale(1.1);
}

.player-full {
  z-index: 2;
}

/* D28 gate hold: the frozen last free frame, blurred and dimmed like the proxy,
   until the blur layer takes over. A clear frame is never shown past the gate. */
.player-full.is-holding {
  filter: blur(var(--blur-extra, 12px)) brightness(0.55) saturate(0.6);
  transform: scale(1.1);
}

/* The unlock moment: full layer blurs in, then clears (<=400ms). */
.player-stage.unlocking .player-full {
  animation: unlock-clear 400ms var(--ease-out) both;
}

@keyframes unlock-clear {
  from {
    opacity: 0;
    filter: blur(18px);
  }
  to {
    opacity: 1;
    filter: blur(0);
  }
}

.player-overlay {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  padding: 16px;
}

.player-loading-pill {
  width: 220px;
}

/* Poster skeleton behind the videos until the first frame (D20). */
.player-poster {
  position: absolute;
  inset: 0;
  overflow: hidden;
  background: #0a0a0c;
}

.player-poster-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  filter: blur(6px) brightness(0.75);
  transform: scale(1.06);
}

.player-poster-shimmer {
  position: absolute;
  inset: 0;
  background: linear-gradient(
    100deg,
    transparent 20%,
    rgba(255, 255, 255, 0.1) 50%,
    transparent 80%
  );
  transform: translateX(-100%);
  animation: poster-shimmer 1.6s ease-in-out infinite;
}

@keyframes poster-shimmer {
  to {
    transform: translateX(100%);
  }
}

/* Buffering spinner over the last frame (D20); clicks pass through
   except the long-stall retry button. */
.player-buffering {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  pointer-events: none;
}

.player-buffer-chip {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  min-height: 48px;
  padding: 0 20px;
  color: var(--text);
  font-size: 15px;
  font-weight: 700;
}

.player-buffer-spinner {
  flex: none;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.25);
  border-top-color: var(--text);
  animation: btn-spin 0.7s linear infinite;
}

.player-buffer-retry {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 48px;
  padding: 10px 22px;
  border: 2px solid var(--amber);
  color: var(--text);
  font-family: inherit;
  font-size: 16px;
  font-weight: 700;
  cursor: pointer;
  pointer-events: auto;
  transition: transform 150ms var(--ease-out);
}

.player-buffer-retry:active {
  transform: scale(0.97);
}

.player-bigplay {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
  background: transparent;
  border: none;
  cursor: pointer;
}

.player-bigplay-circle {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 84px;
  height: 84px;
  color: var(--text);
}

.player-bar {
  position: relative;
  padding: 12px 16px 0;
}

/* D68: in full screen the reminder floats just above the Back button. */
.ticket {
  position: relative;
  z-index: 45;
}
.ticket.ticket-float {
  position: absolute;
  left: 8px;
  bottom: calc(100% + 10px);
}
.player-screen.fs-overlay .ticket.ticket-float {
  left: calc(8px + var(--pad-l));
  bottom: calc(100% - 12px);
}

/* D64 part 2: landscape fullscreen. The bar floats over the picture (no strip
   under the video). The bar itself ignores touches so taps on the gradient reach
   the stage (tap = show/hide); only the real controls take touches. */
.player-screen.fs-overlay {
  --pad-t: 0px;
  --pad-r: env(safe-area-inset-right, 0px);
  --pad-b: env(safe-area-inset-bottom, 0px);
  --pad-l: env(safe-area-inset-left, 0px);
}
.player-screen.fs-overlay .player-bar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 40; /* above the pay wall (30): the exit control is always reachable */
  padding: 32px calc(16px + var(--pad-r)) calc(10px + var(--pad-b)) calc(16px + var(--pad-l));
  background: linear-gradient(to top, rgba(0, 0, 0, 0.7), rgba(0, 0, 0, 0));
  pointer-events: none;
  transition:
    opacity 200ms var(--ease-out),
    transform 200ms var(--ease-out),
    visibility 0s linear 0s;
}
.player-screen.fs-overlay .player-bar button,
.player-screen.fs-overlay .player-bar .player-progress {
  pointer-events: auto;
}
.player-screen.fs-overlay .player-bar.bar-hidden {
  opacity: 0;
  transform: translateY(10px);
  visibility: hidden;
  transition:
    opacity 200ms var(--ease-out),
    transform 200ms var(--ease-out),
    visibility 0s linear 200ms;
}
@media (prefers-reduced-motion: reduce) {
  .player-screen.fs-overlay .player-bar,
  .player-screen.fs-overlay .player-bar.bar-hidden {
    transition: none;
  }
}
/* Controls auto-hide in landscape; the reminder stays. */
.player-screen.fs-overlay .player-bar.bar-hidden.has-ticket {
  opacity: 1;
  transform: none;
  visibility: visible;
  background: none;
  transition: none;
}
.player-screen.fs-overlay .player-bar.bar-hidden.has-ticket > :not(.ticket) {
  visibility: hidden;
}
.player-progress {
  padding: 10px 0;
  cursor: pointer;
  touch-action: none; /* scrub does not scroll the page on touch */
}
.player-progress-track {
  height: 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.22);
  overflow: hidden;
}
.player-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--lime);
  transform-origin: left center;
}


/* ---------- paid-show wall: compact, centred on the video stage ---------- */
.wall-backdrop {
  position: absolute;
  inset: 0;
  z-index: 30;
  background: rgba(0, 0, 0, 0.3);
  display: flex;
  padding: 8px 14px;
  overflow-y: auto;
}

.wall-col {
  width: 100%;
  max-width: 300px;
  margin: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  text-align: center;
}

.wall-icon {
  margin: -10px 0;
  transform: scale(0.7);
}

.wall-col .state-title {
  margin: 0;
  font-size: 16px;
}

.wall-col .state-text {
  margin: 0;
  font-size: 13px;
}

.wall-invite {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  line-height: 1.35;
  color: var(--text);
  text-shadow: 0 1px 8px rgba(0, 0, 0, 0.6);
}

.wall-host {
  color: var(--amber);
}

.wall-card-wrap {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
}

.wall-avatar {
  position: relative;
  z-index: 2;
  flex: none;
  width: 56px;
  height: 56px;
  border-radius: 50%;
  border: 2px solid var(--amber);
  background: linear-gradient(135deg, var(--amber), #ff8a00);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}

.wall-avatar-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.wall-avatar-letter {
  font-size: 24px;
  font-weight: 700;
  line-height: 1;
  color: #201400;
}

.wall-paid-badge {
  position: relative;
  z-index: 3;
  margin-top: -10px;
  padding: 2px 10px;
  border-radius: 6px;
  background: var(--amber);
  color: #201400;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.1em;
}

.wall-card {
  position: relative;
  overflow: hidden;
  width: 100%;
  margin-top: -12px;
  padding: 18px 14px 10px;
  border: 2px solid var(--amber);
  border-radius: 16px;
  background: rgba(13, 14, 17, 0.85);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
}

.wall-teaser {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--text);
  overflow-wrap: break-word;
}

.wall-showon {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.85);
  text-shadow: 0 1px 8px rgba(0, 0, 0, 0.6);
}

.wall-clock {
  color: var(--text);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.wall-get-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-width: 200px;
  max-width: 100%;
  min-height: 44px;
  padding: 8px 22px;
  border-radius: var(--radius-pill);
  border: 2px solid var(--amber);
  background: var(--amber);
  color: #201400;
  font-family: inherit;
  font-size: 14px;
  font-weight: 700;
  cursor: pointer;
  transition:
    transform 150ms var(--ease-out),
    opacity 150ms var(--ease-out);
}

.wall-get-btn:active:not(:disabled) {
  transform: scale(0.97);
}

.wall-get-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.wall-spinner {
  flex: none;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  border: 2px solid rgba(32, 20, 0, 0.3);
  border-top-color: #201400;
  animation: btn-spin 0.7s linear infinite;
}

.wall-error {
  margin: 0;
  color: var(--danger);
  font-weight: 600;
  font-size: 12px;
}

.wall-pass-btn {
  min-width: 200px;
  max-width: 100%;
  min-height: 44px;
  padding: 8px 22px;
  border-radius: var(--radius-pill);
  border: 2px solid #fbbf24;
  background: linear-gradient(135deg, rgba(251, 191, 36, 0.22), rgba(217, 119, 6, 0.22));
  color: #fde68a;
  font-family: inherit;
  font-size: 14px;
  font-weight: 800;
  cursor: pointer;
  transition: transform 150ms var(--ease-out), opacity 150ms var(--ease-out);
}
.wall-pass-btn:active:not(:disabled) { transform: scale(0.97); }
.wall-pass-btn:disabled { opacity: 0.6; cursor: default; }

.wall-balance {
  margin: 0;
  font-size: 12px;
  font-weight: 600;
  color: rgba(255, 255, 255, 0.8);
  text-shadow: 0 1px 8px rgba(0, 0, 0, 0.6);
}

.wall-dismiss {
  min-height: 36px;
  padding: 0 12px;
  border: none;
  background: none;
  color: rgba(255, 255, 255, 0.85);
  font-family: inherit;
  font-size: 12px;
  font-weight: 600;
  text-decoration: underline;
  text-underline-offset: 3px;
  cursor: pointer;
}

/* Short (inline 16:9) stage: keep only the essentials. */
.wall-tight .wall-col {
  gap: 5px;
}
.wall-tight .wall-avatar {
  width: 44px;
  height: 44px;
}
.wall-tight .wall-halo {
  width: 56px;
  height: 56px;
  margin-bottom: -50px;
}
.wall-tight .wall-avatar-letter {
  font-size: 20px;
}
.wall-tight .wall-card {
  padding: 14px 12px 8px;
}
.wall-tight .wall-get-btn {
  min-height: 38px;
}
.wall-tight .wall-pass-btn {
  min-height: 38px;
}
.wall-tight .wall-balance,
.wall-tight .wall-dismiss,
.wall-tight .wall-icon {
  display: none;
}

/* D118 Golden Premiere entrance (owner pick I over Curtain/Slide/Spotlight
   and the calm set): gold rings expand, sparkles rain up, the wall rises
   with a 3D tilt and overshoot, the avatar halo spins in, a light sweep
   crosses the card, and the Watch For button lands with a gold glow.
   Transform/opacity only; the wall is tappable throughout. */
.wall-fx {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
}

.wall-ring {
  position: absolute;
  left: 50%;
  top: 46%;
  width: 130px;
  height: 130px;
  margin: -65px 0 0 -65px;
  border-radius: 50%;
  border: 3px solid #fbbf24;
  box-shadow: 0 0 28px rgba(251, 191, 36, 0.65);
  opacity: 0;
  animation: wall-ring-expand 1250ms cubic-bezier(0.15, 0.7, 0.3, 1) both;
}

.wall-ring.ring-2 {
  animation-delay: 260ms;
}

.wall-ring.ring-3 {
  animation-delay: 520ms;
}

@keyframes wall-ring-expand {
  0% {
    opacity: 0.95;
    transform: scale(0.35);
  }
  100% {
    opacity: 0;
    transform: scale(3.1);
  }
}

.wall-sparkle {
  position: absolute;
  bottom: 16%;
  color: #fbbf24;
  text-shadow: 0 0 12px currentColor;
  opacity: 0;
  animation-name: wall-sparkle-rise;
  animation-timing-function: cubic-bezier(0.2, 0.7, 0.3, 1);
  animation-fill-mode: both;
}

.wall-sparkle.pink {
  color: #f472b6;
}

@keyframes wall-sparkle-rise {
  0% {
    opacity: 0;
    transform: translate(0, 0) scale(0.5) rotate(0deg);
  }
  18% {
    opacity: 1;
  }
  100% {
    opacity: 0;
    transform: translate(var(--drift), calc(-1 * var(--rise))) scale(1.15) rotate(40deg);
  }
}

.wall-halo {
  position: relative;
  z-index: 1;
  width: 72px;
  height: 72px;
  margin-bottom: -64px;
  border-radius: 50%;
  background: conic-gradient(from 0deg, #ec4899, #fbbf24, #a855f7, #ec4899);
  animation: wall-halo-spin 1250ms cubic-bezier(0.2, 0.8, 0.3, 1) 450ms both;
}

@keyframes wall-halo-spin {
  0% {
    transform: rotate(0deg) scale(0.5);
    opacity: 0;
  }
  30% {
    opacity: 1;
  }
  75% {
    transform: rotate(540deg) scale(1.08);
  }
  100% {
    transform: rotate(720deg) scale(1);
    opacity: 1;
  }
}

.wall-card::after {
  content: "";
  position: absolute;
  top: -40%;
  bottom: -40%;
  left: -90px;
  width: 64px;
  background: linear-gradient(100deg, transparent, rgba(255, 255, 255, 0.5), transparent);
  transform: rotate(18deg);
  pointer-events: none;
  animation: wall-shine-sweep 850ms ease-in-out 900ms both;
}

@keyframes wall-shine-sweep {
  from {
    left: -90px;
  }
  to {
    left: 115%;
  }
}

.wall-enter-active {
  transition: opacity 650ms var(--ease-out);
}

.wall-leave-active {
  transition: opacity 250ms var(--ease-out);
}

.wall-enter-active .wall-col {
  animation: wall-premiere-rise 980ms cubic-bezier(0.2, 1.15, 0.3, 1) 280ms both;
  transform-origin: 50% 80%;
}

@keyframes wall-premiere-rise {
  0% {
    opacity: 0;
    transform: translateY(90px) rotateX(24deg) scale(0.94);
  }
  66% {
    opacity: 1;
    transform: translateY(-10px) rotateX(-4deg) scale(1.02);
  }
  100% {
    opacity: 1;
    transform: translateY(0) rotateX(0deg) scale(1);
  }
}

.wall-enter-active .wall-get-btn {
  animation: wall-btn-glow 900ms ease-out 1150ms both;
}

@keyframes wall-btn-glow {
  0% {
    box-shadow: 0 0 0 0 rgba(251, 191, 36, 0);
  }
  45% {
    box-shadow:
      0 0 0 6px rgba(251, 191, 36, 0.5),
      0 0 42px rgba(251, 191, 36, 0.85);
  }
  100% {
    box-shadow: 0 0 20px rgba(236, 72, 153, 0.55);
  }
}

.wall-enter-from,
.wall-leave-to {
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .wall-enter-active,
  .wall-leave-active {
    transition: none;
  }
  .wall-enter-active .wall-col,
  .wall-enter-active .wall-get-btn,
  .wall-ring,
  .wall-sparkle,
  .wall-halo,
  .wall-card::after {
    animation: none;
  }
  .wall-fx {
    display: none;
  }
}

/* ---------- D64: rotated (pseudo-landscape) player ---------- */
/* Upright phone + flagged video: the whole player is laid out as a landscape box
   (width = screen height, height = screen width, set inline) and turned 90 degrees.
   Safe-area insets are in SCREEN terms, so they are re-mapped to the turned sides. */
.player-screen.pseudo {
  --sa-t: calc(env(safe-area-inset-top, 0px) + var(--tg-safe-area-inset-top, 0px) + var(--tg-content-safe-area-inset-top, 0px));
  --sa-b: calc(env(safe-area-inset-bottom, 0px) + var(--tg-safe-area-inset-bottom, 0px) + var(--tg-content-safe-area-inset-bottom, 0px));
  --sa-l: calc(env(safe-area-inset-left, 0px) + var(--tg-safe-area-inset-left, 0px) + var(--tg-content-safe-area-inset-left, 0px));
  --sa-r: calc(env(safe-area-inset-right, 0px) + var(--tg-safe-area-inset-right, 0px) + var(--tg-content-safe-area-inset-right, 0px));
  position: fixed;
  top: 0;
  left: 0;
  z-index: 60;
  min-height: 0;
  box-sizing: border-box;
  transform-origin: 0 0;
  background: #000;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: var(--pad-t) var(--pad-r) var(--pad-b) var(--pad-l);
}
/* 90: picture top at the screen's right edge, left end at the screen top. */
.player-screen.pseudo.rot-cw {
  --pad-t: var(--sa-r);
  --pad-r: var(--sa-b);
  --pad-b: var(--sa-l);
  --pad-l: var(--sa-t);
}
/* -90: the mirror image. */
.player-screen.pseudo.rot-ccw {
  --pad-t: var(--sa-l);
  --pad-r: var(--sa-t);
  --pad-b: var(--sa-r);
  --pad-l: var(--sa-b);
}
.player-screen.pseudo .player-stage {
  flex: 1;
  min-height: 0;
  aspect-ratio: auto;
  border-radius: 0;
}

.rot-hint {
  position: fixed;
  top: calc(16px + env(safe-area-inset-top, 0px) + var(--tg-safe-area-inset-top, 0px) + var(--tg-content-safe-area-inset-top, 0px));
  left: 50%;
  transform: translateX(-50%);
  z-index: 80;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  max-width: calc(100vw - 32px);
  padding: 12px 18px;
  color: var(--text);
  font-size: 15px;
  font-weight: 700;
  pointer-events: none;
}
.rot-hint-enter-active,
.rot-hint-leave-active {
  transition: opacity 250ms var(--ease-out);
}
.rot-hint-enter-from,
.rot-hint-leave-to {
  opacity: 0;
}
@media (prefers-reduced-motion: reduce) {
  .rot-hint-enter-active,
  .rot-hint-leave-active {
    transition: none;
  }
}

/* ---------- Broadcast HUD (Option B) ---------- */
.stage-hud {
  padding: 10px 16px 0;
  pointer-events: none;
}

.goal-bar {
  position: relative;
  height: 32px;
  border-radius: var(--radius-pill);
  overflow: hidden;
  background: rgba(0, 0, 0, 0.5);
  border: 2px solid rgba(255, 46, 126, 0.55);
}

.goal-fill {
  position: absolute;
  inset: 0;
  border-radius: var(--radius-pill);
  background: linear-gradient(90deg, #ff2e7e, #ff6aa0);
  transform-origin: left center;
  transition: transform 900ms cubic-bezier(0.3, 1.4, 0.5, 1);
}

.goal-content {
  position: relative;
  z-index: 1;
  height: 100%;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 0 10px;
  font-size: 12px;
  font-weight: 800;
  color: var(--text);
  text-shadow: 0 1px 4px rgba(0, 0, 0, 0.5);
  font-variant-numeric: tabular-nums;
}

.goal-icon {
  flex: none;
  width: 28px;
  height: 28px;
  transition: transform 300ms cubic-bezier(0.3, 2, 0.5, 1);
}

.goal-icon.hit {
  transform: scale(1.22) rotate(-10deg);
}

.goal-label {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.player-public {
  margin: 12px 16px 0;
}

.player-dock {
  position: sticky;
  bottom: 0;
  z-index: 10;
  margin: 0 0 calc(-16px - env(safe-area-inset-bottom, 0px));
  padding: 10px 16px calc(12px + env(safe-area-inset-bottom, 0px));
  background: linear-gradient(180deg, rgba(0, 0, 0, 0), #000 22%);
}

.quick-chips {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 8px;
  animation: chips-in 300ms var(--ease-out);
}

@keyframes chips-in {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
}

.quick-chip {
  font: inherit;
  font-size: 12px;
  font-weight: 700;
  color: #ffb3cb;
  background: rgba(255, 46, 126, 0.12);
  border: 1px solid rgba(255, 92, 147, 0.4);
  border-radius: var(--radius-pill);
  padding: 6px 12px;
  cursor: pointer;
  transition:
    background 150ms var(--ease-out),
    transform 150ms var(--ease-out);
}

.quick-chip:active {
  background: rgba(255, 46, 126, 0.32);
  transform: scale(0.96);
}

.comment-bar {
  display: flex;
  align-items: center;
  gap: 9px;
}

.own-avatar {
  flex: none;
  width: 38px;
  height: 38px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  font-size: 14px;
  font-weight: 900;
  color: #ff8fb4;
  background: rgba(255, 255, 255, 0.07);
  border: 1.5px solid rgba(255, 92, 147, 0.55);
}

.comment-field {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 46px;
  border-radius: var(--radius-pill);
  border: 1.5px solid rgba(255, 92, 147, 0.38);
  background: rgba(255, 255, 255, 0.06);
  padding: 0 16px;
  transition:
    border-color 200ms var(--ease-out),
    box-shadow 200ms var(--ease-out);
}

.comment-field:focus-within {
  border-color: var(--pink);
  box-shadow: 0 0 0 4px rgba(255, 46, 126, 0.18);
}

.field-heart {
  flex: none;
  width: 16px;
  height: 16px;
  color: #ff5c93;
}

.comment-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: none;
  color: var(--text);
  font: inherit;
  font-size: 13.5px;
  font-weight: 600;
  outline: none;
  padding: 0;
}

.comment-input::placeholder {
  color: rgba(255, 255, 255, 0.55);
  font-weight: 500;
}

.send-btn {
  flex: none;
  width: 46px;
  height: 46px;
  border-radius: 50%;
  border: none;
  background: linear-gradient(135deg, var(--pink), #c2183a);
  color: #fff;
  cursor: pointer;
  display: grid;
  place-items: center;
  box-shadow: 0 6px 18px rgba(255, 46, 126, 0.38);
  transition:
    transform 150ms var(--ease-out),
    opacity 150ms var(--ease-out);
}

.send-btn svg {
  width: 19px;
  height: 19px;
}

.send-btn:active {
  transform: scale(0.92);
}

.send-btn:disabled {
  opacity: 0.45;
  box-shadow: none;
}

@media (prefers-reduced-motion: reduce) {
  .quick-chips {
    animation: none;
  }
}

.comment-error {
  margin: 6px 2px 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--danger);
}

/* Fullscreen modes show the stage + controls only; feed and dock stay in-page. */
.player-screen.theatre .player-public,
.player-screen.theatre .player-dock,
.player-screen:fullscreen .player-public,
.player-screen:fullscreen .player-dock,
.player-screen:-webkit-full-screen .player-public,
.player-screen:-webkit-full-screen .player-dock,
.player-screen.pseudo .player-public,
.player-screen.pseudo .player-dock,
.player-screen.fs-overlay .player-public,
.player-screen.fs-overlay .player-dock {
  display: none;
}

/* Fullscreen feed: under the controls in portrait, a fixed height so the video never jumps. */
.fs-feed {
  flex: none;
  height: 52px;
  margin: -4px 16px calc(8px + env(safe-area-inset-bottom, 0px));
  pointer-events: none;
}

/* Landscape: the free space right of the control chips, clear of the watermark. */
.player-screen.fs-overlay .fs-feed {
  position: absolute;
  z-index: 41;
  /* Start right after the last chip; end just before the watermark. */
  left: calc(var(--chips-end, 56%) + 8px);
  right: calc(118px + var(--pad-r));
  height: 80px;
  bottom: calc(8px + var(--pad-b));
  margin: 0;
  transition: opacity 200ms var(--ease-out);
}

.player-screen.fs-overlay .fs-feed.fs-feed-hidden {
  opacity: 0;
}

@media (prefers-reduced-motion: reduce) {
  .goal-fill,
  .goal-icon,
  .send-btn {
    transition: none;
  }
}
</style>

<style scoped>
.show-ended { position: fixed; inset: 0; z-index: 60; display: flex; flex-direction: column; justify-content: center; padding: calc(16px + env(safe-area-inset-top, 0px)) 16px calc(16px + env(safe-area-inset-bottom, 0px)); overflow-y: auto; background: #000; }
</style>
