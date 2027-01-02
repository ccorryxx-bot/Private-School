/**
 * Worker API client for the mini app.
 *
 * Session token lives in memory only (never storage): a reload re-auths
 * from Telegram initData. The session is proactively refreshed before its
 * 1h token expires, and the server allows refresh indefinitely (no 12h
 * ceiling); on a 401 we retry refresh once, then one full re-auth from
 * initData, then surface `auth_expired` so the app can show the reopen
 * screen. initData has no age limit server-side (the signature is the
 * gate), so re-auth succeeds however long the page has been open —
 * `auth_expired` now only surfaces on genuine failures (bad signature,
 * network), which keeps the reopen screen as a real fallback.
 */

import { track } from "./lib/track";

export const API_BASE = (
  (import.meta.env.VITE_API_BASE as string | undefined) ?? ""
).replace(/\/+$/, "");

/** Relative worker paths (stream/poster URLs from /play and catalog) made absolute. */
export function absUrl(path: string): string {
  return path.startsWith("http://") || path.startsWith("https://") ? path : `${API_BASE}${path}`;
}

export type UserVideoState = "locked" | "pending" | "active" | "expired" | "rejected";

export interface PublicUser {
  id: number;
  username: string | null;
  ageConfirmed: boolean;
  balanceMmk: number;
}

/** Payment method info from DB settings (owner edits via admin dashboard). */
export interface PaymentInfo {
  btcAddress: string;
  usdtAddress: string;
  usdtRateMmk: number;
  waveLabel: string;
  waveNumber: string;
  instructions: string;
}

export interface VideoReactions {
  heart: number;
  fire: number;
  wow: number;
}

/** Content labels (worker 0009): one optional label per profile/video, null = unlabeled. */
export type ContentLabel = "ai-generation" | "classic" | "honors";

/** Watermark knobs from the admin dashboard (worker 0016); sizes are % of the video frame width. */
export interface WatermarkSettings {
  opacity: number;
  logoPct: number;
  urlPct: number;
  /** URL printed under the logo; "" = logo only. */
  url: string;
}

export interface CatalogVideo {
  id: string;
  title: string;
  price: number;
  currency: string;
  durationSec: number;
  previewSec: number;
  posterUrl: string | null;
  /** Silent 3-6 s loop for On Show rooms (0018); null = none (older videos). */
  clipUrl: string | null;
  state: UserVideoState;
  startedAt: number | null;
  expiresAt: number | null;
  /** D124 My Shows: individually bought (own entitlement), vs pass/membership
   * coverage folded into state/expiresAt. Absent on older workers. */
  owned?: boolean;
  ownedExpiresAt?: number | null;
  positionSec: number;
  /** Per-video AV-LIVE glass logo size (% of player stage, 0010); absent on older workers. */
  logoWidthPct?: number;
  logoHeightPct?: number;
  logoOpacity?: number;
  /** Vertical offset from the stage bottom, % of stage height (0011); absent on older workers. */
  logoBottomPct?: number;
  /** Horizontal offset from the frame right edge, % of frame width (0012); absent on older workers. */
  logoRightPct?: number;
  /** D39 side-alternating brand watermark, resolved server-side (override ?? default); absent on older workers. */
  watermark?: WatermarkSettings;
  /** Owning profile id, or null for unassigned videos (server-side grouping, D15). */
  profileId: string | null;
  /** Content label (0009); absent on older workers. Effective = label ?? profile label. */
  label?: ContentLabel | null;
  /** Epoch seconds when the video row was created; absent on older workers. */
  createdAt?: number;
  /** Social-proof stats (optional; older workers omit them and the client seeds baselines). */
  views?: number;
  boughtCount?: number;
  rating?: number;
  reactions?: VideoReactions;
  commentsCount?: number;
  /** D64 (0020): 'landscape' = fullscreen locks landscape and the controls overlay the video; absent on older workers = 'auto'. */
  fsOrientation?: "auto" | "landscape";
  /** D72: free videos have no price; freeLockSec > 0 means this viewer already watched it. */
  access?: "paid" | "free";
  /** Ticket Show price in tokens; null/absent for every other video. */
  ticketTokens?: number | null;
  freeLockSec?: number;
  /** Device-clock epoch sec derived from freeLockSec, so a wrong phone clock does not matter. */
  freeLockedUntil?: number;
}

/** A profile with its published videos. The "__all__" group is the synthetic
 * fallback for unassigned videos; it only appears when such videos exist. */
export interface ProfileGroup {
  id: string;
  name: string;
  picUrl: string | null;
  /** D82: Last Show background; absent on older workers. */
  bgUrl?: string | null;
  /** Content label (0009); absent on older workers. Effective label falls back to videos. */
  label?: ContentLabel | null;
  /** Optional real social fields; when absent, socialSeed.ts supplies UI-only baselines. */
  rating?: number;
  ratingCount?: number;
  onShow?: boolean;
  /** D126: entrant in today's lineup, not in yesterday's. */
  isNew?: boolean;
  /** D100 Off Show profile: admin bio override, real last-seen, First Access owned. */
  bio?: string | null;
  lastSeenAt?: number | null;
  firstAccess?: boolean;
  videoCount: number;
  videos: CatalogVideo[];
}

/** D120 All-Access Pass: price + active expiry (null = no active pass). */
export interface PassInfo {
  priceTokens: number;
  activeUntil: number | null;
}

/** D158 1-user-1-room assignment; null/absent = rooms-list fallback. */
export interface AssignedRoom {
  profileId: string;
  skipsLeft: number;
  lineupIds: string[];
}

export interface CatalogResult {
  videos: CatalogVideo[];
  assignedRoom?: AssignedRoom | null;
  /** D120; absent on older workers. */
  pass?: PassInfo;
  /** D124 membership expiry for the My Shows banner; null/absent = none. */
  memberUntil?: number | null;
  profiles: ProfileGroup[];
  /** D62: the server decides On Show. false = feature off (all rooms open, no On Show UI); absent = older server. */
  onShowEnabled?: boolean;
  paymentInfo: PaymentInfo;
  balanceMmk: number;
}

export interface VideoStateInfo {
  videoId: string;
  state: UserVideoState;
  entitlementId: number | null;
  startedAt: number | null;
  expiresAt: number | null;
  confirmedAt: number | null;
}

export interface PlayInfo {
  fullUrl: string;
  blurUrl: string;
  tokenExpiresAt: number;
  /** Blur token expiry (D20 per-kind TTLs); absent on older workers. */
  blurTokenExpiresAt?: number;
  /** Server clock (epoch sec) at issue time; lets the player schedule refreshes without trusting the phone clock. Absent on older workers. */
  now?: number;
  resumePositionSec: number;
  previewSec: number;
  durationSec: number;
  /** Per-video glass logo size (0010); mirrors the catalog payload. */
  logoWidthPct?: number;
  logoHeightPct?: number;
  logoOpacity?: number;
  logoBottomPct?: number;
  logoRightPct?: number;
  /** D64 (0020): mirrors the catalog flag; absent on older workers. */
  fsOrientation?: "auto" | "landscape";
  window: { startedAt: number | null; expiresAt: number | null };
  /**
   * Adaptive HLS ladder (D38). Present only when a ladder exists AND the server's
   * rollout reaches this viewer; `previewSec` here is the effective free preview on
   * the 2s segment grid (up to one segment shorter than the top-level previewSec).
   */
  hls?: {
    url: string;
    tokenExpiresAt: number;
    segSec: number;
    previewSec: number;
    rungs: string[];
  } | null;
}

export class ApiError extends Error {
  status: number;
  code: string;
  /** Server state echoed on 409 already_open (plan: surface to UI copy). */
  state?: string;
  /** Balance snapshot echoed on 402 insufficient_balance. */
  balanceMmk?: number;
  priceMmk?: number;

  constructor(
    status: number,
    code: string,
    message: string,
    state?: string,
    balanceMmk?: number,
    priceMmk?: number,
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.state = state;
    this.balanceMmk = balanceMmk;
    this.priceMmk = priceMmk;
  }
}

let token: string | null = null;
let credentials: { initData: string; botId?: number } | null = null;
let refreshTimer: number | null = null;

export function setCredentials(initData: string, botId?: number): void {
  credentials = { initData, ...(botId ? { botId } : {}) };
}

function clearRefreshTimer(): void {
  if (refreshTimer !== null) {
    window.clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

/**
 * The server session lives 1h. Refresh on a RELATIVE timer (45 min after the
 * last token) instead of comparing the token expiry with the phone clock: a
 * wrong phone clock must never break or storm the session.
 */
const SESSION_REFRESH_AFTER_MS = 45 * 60_000;
let lastTokenAtMs = 0;

function scheduleRefresh(): void {
  clearRefreshTimer();
  refreshTimer = window.setTimeout(() => {
    void recoverSession().catch(() => {
      // A failed proactive refresh is recovered by the 401 path on next call.
    });
  }, SESSION_REFRESH_AFTER_MS);
}

function storeToken(nextToken: string): void {
  token = nextToken;
  lastTokenAtMs = Date.now();
  scheduleRefresh();
}

/** Timers do not run while Telegram suspends the page: on return, renew a stale session at once. */
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !token || !credentials) return;
    if (Date.now() - lastTokenAtMs < SESSION_REFRESH_AFTER_MS) return;
    void recoverSession().catch(() => {
      // the next API call retries through the 401 path
    });
  });
}

async function toApiError(res: Response): Promise<ApiError> {
  let code = "unknown_error";
  let message = `HTTP ${res.status}`;
  let state: string | undefined;
  let balanceMmk: number | undefined;
  let priceMmk: number | undefined;
  try {
    const data = (await res.json()) as {
      error?: string;
      message?: string;
      state?: string;
      balanceMmk?: number;
      priceMmk?: number;
    };
    if (typeof data?.error === "string") code = data.error;
    if (typeof data?.message === "string" && data.message) message = data.message;
    if (typeof data?.state === "string") state = data.state;
    if (typeof data?.balanceMmk === "number") balanceMmk = data.balanceMmk;
    if (typeof data?.priceMmk === "number") priceMmk = data.priceMmk;
  } catch {
    // non-JSON error body — keep the HTTP status message
  }
  return new ApiError(res.status, code, message, state, balanceMmk, priceMmk);
}

/** Single raw request: attaches the in-memory token, never retries. */
async function rawJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(init?.body ? { "Content-Type": "application/json" } : {}),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { headers, ...init });
  } catch (err) {
    // No answer at all (network down, domain unreachable). Path only: no query, no token.
    track("api_fail", path.split("?")[0]);
    throw err;
  }
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as T;
}

interface AuthResult {
  token: string;
  expiresAt: number;
  user: PublicUser;
  /** Tester-only seek flag from the server (D19); absent on older workers. */
  canSeek?: boolean;
  /** Server-verified admin: may open closed rooms and skips the content guard; absent on older workers. */
  isAdmin?: boolean;
}

/** GET /api/me response. `canSeek` is server-verified tester seek (D19). */
export interface Me {
  user: PublicUser;
  canSeek?: boolean;
  isAdmin?: boolean;
}

const AUTH_RETRY_DELAYS_MS = [400, 1200, 2500];

/** Network failure (fetch throws), 5xx, 429 and 408 are hiccups, not a dead session. */
function isTransientFailure(err: unknown): boolean {
  if (err instanceof ApiError) return err.status >= 500 || err.status === 429 || err.status === 408;
  return true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/**
 * POST /api/auth with the stored initData (+ botId for extra bots). Transient
 * failures retry with backoff and surface as the ORIGINAL error (the app shows
 * the plain retry screen). Only a definitive rejection (bad signature) becomes
 * `auth_expired`, so a server or network hiccup never shows "session expired".
 */
export async function authenticate(): Promise<AuthResult> {
  if (!credentials) throw new ApiError(401, "auth_expired", "No Telegram session");
  const body = JSON.stringify({
    initData: credentials.initData,
    ...(credentials.botId ? { botId: credentials.botId } : {}),
  });
  let lastErr: unknown;
  for (let attempt = 0; attempt <= AUTH_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const result = await rawJson<AuthResult>("/api/auth", { method: "POST", body });
      storeToken(result.token);
      return result;
    } catch (err) {
      if (err instanceof ApiError && err.code === "banned") throw err;
      if (!isTransientFailure(err)) throw new ApiError(401, "auth_expired", "Session expired");
      lastErr = err;
      const delay = AUTH_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) break;
      await sleep(delay);
    }
  }
  throw lastErr;
}

/** POST /api/session/refresh — extends the session (same original login time). */
async function refreshSession(): Promise<void> {
  const result = await rawJson<{ token: string; expiresAt: number }>(
    "/api/session/refresh",
    { method: "POST" },
  );
  storeToken(result.token);
}

let recovering: Promise<void> | null = null;

/**
 * One shared recovery for every request that hits a 401 at the same time:
 * refresh the session, and when that fails (an expired token cannot refresh)
 * re-authenticate from initData. Throws only `auth_expired` / `banned` /
 * the original transient error from authenticate().
 */
function recoverSession(): Promise<void> {
  if (!recovering) {
    recovering = (async () => {
      try {
        await refreshSession();
      } catch {
        await authenticate();
      }
    })().finally(() => {
      recovering = null;
    });
  }
  return recovering;
}

/** Authenticated request with one recovery attempt on 401, then one retry of the request. */
async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  try {
    return await rawJson<T>(path, init);
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 401) throw err;
  }
  await recoverSession();
  return rawJson<T>(path, init);
}

/** GET /api/me — server-verified profile + tester seek flag (D19). */
export function fetchMe(): Promise<Me> {
  return apiJson("/api/me");
}

export function confirmAge(): Promise<{ ageConfirmed: boolean }> {
  return apiJson("/api/age-confirm", {
    method: "POST",
    body: JSON.stringify({ confirmed: true }),
  });
}

export async function fetchCatalog(): Promise<CatalogResult> {
  const res = await apiJson<CatalogResult>("/api/videos");
  // D72: turn "seconds left" into a device-clock deadline, in the flat list and every group.
  const nowSec = Math.floor(Date.now() / 1000);
  for (const v of [...res.videos, ...(res.profiles ?? []).flatMap((p) => p.videos)]) {
    v.freeLockedUntil = v.freeLockSec ? nowSec + v.freeLockSec : 0;
  }
  // Defensive: an older worker without the profiles grouping still renders.
  // Server is authoritative now; this only covers a deploy-window mismatch.
  if (!Array.isArray(res.profiles)) {
    const byId = new Map<string, CatalogVideo[]>();
    for (const v of res.videos) {
      const key = v.profileId ?? "__all__";
      const list = byId.get(key) ?? [];
      list.push(v);
      byId.set(key, list);
    }
    res.profiles = [...byId.entries()].map(([id, groupVideos]) => ({
      id,
      name: id === "__all__" ? "ဗီဒီယိုအားလုံး" : id,
      picUrl: null,
      videoCount: groupVideos.length,
      videos: groupVideos,
    }));
  }
  return res;
}

export function fetchState(videoId: string): Promise<VideoStateInfo> {
  return apiJson(`/api/videos/${encodeURIComponent(videoId)}/state`);
}

/** Buy with account balance: deducts price server-side, activates instantly. */
export function submitBuy(
  videoId: string,
): Promise<{ entitlementId: number; videoId: string; state: string; balanceMmk: number }> {
  return apiJson("/api/pay", {
    method: "POST",
    body: JSON.stringify({ videoId }),
  });
}

export type TopupProvider = "wave" | "usdt" | "btc";

/** D123 First Top-Up Bonus eligibility (server-decided). */
export interface FirstBonusInfo {
  eligible: boolean;
  percent: number;
}

export interface TopupStateInfo {
  /** D123 bonus credited by this top-up's confirmation (0 = none). */
  firstBonusMmk?: number;
  topupId: number;
  /** "cancelled" = the server auto-cancelled it after 10 minutes without an admin decision. */
  status: "pending" | "confirmed" | "rejected" | "cancelled";
  amountMmk: number;
  balanceMmk: number;
  /** Set for a direct video payment; videoState is the video's state once confirmed. */
  videoId: string | null;
  videoState: string | null;
  expiresAt: number;
}

export const createStarOrder = (input: { stars: number }) =>
  apiJson<{ orderId: number; stars: number; invoiceUrl: string }>("/api/stars/orders", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  });
export const fetchStarOrder = (id: number) => apiJson<PaidState & { status: string }>(`/api/stars/orders/${id}`);
export interface PaidState {
  balanceMmk: number;
  videoId: string | null;
  videoState: string | null;
  /** D123 bonus credited by this purchase (0/absent = none). */
  firstBonusMmk?: number;
}

export interface WalletInfo {
  manualPay?: boolean;
  /** D123; absent on older workers. */
  firstBonus?: FirstBonusInfo;
  balanceMmk: number;
  paymentInfo: PaymentInfo;
  latestTopup: { id: number; status: string; amountMmk: number; createdAt: number } | null;
}

/**
 * D86: wallet top-up only. MMK buys tokens; a video is bought with tokens
 * (submitBuy), never with a direct MMK payment.
 */
export function createTopup(input: {
  provider: TopupProvider;
  txnId: string;
  amountMmk?: number;
  /** D149 crypto: token package; Worker derives amounts. BTC needs quoteId. */
  tokens?: number;
  quoteId?: string;
}): Promise<{ topupId: number; status: string; amountMmk: number; balanceMmk: number; expiresAt: number }> {
  return apiJson("/api/topups", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export interface BtcQuote {
  quoteId: string;
  tokens: number;
  amountBtc: string;
  rateUsd: number;
  address: string;
  expiresAt: number;
}

/** D149: 15-minute locked BTC quote for a token package. */
export function fetchBtcQuote(tokens: number): Promise<BtcQuote> {
  return apiJson("/api/topups/btc-quote", { method: "POST", body: JSON.stringify({ tokens }) });
}

export function fetchTopupState(topupId: number): Promise<TopupStateInfo> {
  return apiJson(`/api/topups/${topupId}/state`);
}

/** D93: in-room tip; debits tokens server-side through the wallet ledger. */
export function submitTip(
  tokens: number,
  profileId?: string | null,
): Promise<{ tokens: number; balanceMmk: number }> {
  return apiJson("/api/tip", {
    method: "POST",
    body: JSON.stringify({ tokens, ...(profileId ? { profileId } : {}) }),
  });
}

/** D100: 10 tk once per profile; already:true means no charge happened. */
export function submitFirstAccess(
  profileId: string,
): Promise<{ profileId: string; already: boolean; balanceMmk: number }> {
  return apiJson("/api/first-access", {
    method: "POST",
    body: JSON.stringify({ profileId }),
  });
}

/** D105 extra video (Off Show only): fully paid, 3s hover teaser, permanent unlock. */
export interface ExtraVideo {
  id: string;
  caption: string;
  tokens: number;
  durationSec: number;
  posterUrl: string | null;
  clipUrl: string | null;
  owned: boolean;
  /** Owned, or opened by Unlimited Membership. */
  unlocked: boolean;
}

/** D105 extra photo: blurred thumb teaser; fullUrl only when unlocked (signed, 2h). */
export interface ExtraPhoto {
  id: string;
  caption: string;
  tokens: number;
  thumbUrl: string;
  fullUrl: string | null;
  width: number | null;
  height: number | null;
  owned: boolean;
  unlocked: boolean;
}

export interface ProfileExtras {
  profileId: string;
  member: boolean;
  balanceMmk: number;
  videos: ExtraVideo[];
  photos: ExtraPhoto[];
}

/**
 * D105: extras for one profile. The server answers 403 extra_offline_only
 * while the room is On Show for this viewer — the tabs simply stay hidden.
 */
export function fetchProfileExtras(profileId: string): Promise<ProfileExtras> {
  return apiJson(`/api/profiles/${encodeURIComponent(profileId)}/extra`);
}

/** D105: permanent per-photo unlock. 402 carries balance + price for the Top Up route. */
export function unlockExtraPhoto(
  photoId: string,
): Promise<{ photoId: string; unlocked: boolean; already: boolean; balanceMmk: number; fullUrl: string }> {
  return apiJson(`/api/extra-photos/${encodeURIComponent(photoId)}/unlock`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** D100: 5 tk per note to an Off Show profile. */
export function submitLoveNote(
  profileId: string,
  text: string,
): Promise<{ profileId: string; balanceMmk: number }> {
  return apiJson("/api/love-note", {
    method: "POST",
    body: JSON.stringify({ profileId, text }),
  });
}

export function fetchWallet(): Promise<WalletInfo> {
  return apiJson("/api/wallet");
}

export function fetchPlay(videoId: string): Promise<PlayInfo> {
  return apiJson(`/api/videos/${encodeURIComponent(videoId)}/play`, { method: "POST" });
}

/** D122 leaderboard row; name is masked server-side, own row is "You". */
export interface LeaderboardEntry {
  rank: number;
  name: string;
  tokens: number;
  isMe: boolean;
}

/** D122 global Top Tippers this Yangon week + the viewer's rank. */
export interface LoungeLeaderboard {
  top: LeaderboardEntry[];
  me: { rank: number; tokens: number; toNext: number | null } | null;
}

export interface CommentItem {
  id: number;
  username: string;
  text: string;
  createdAt: number;
  mine: boolean;
}

/** GET /api/videos/:id/comments — latest 50 real comments, oldest first, + D122 Top Fans. */
export function fetchComments(
  videoId: string,
): Promise<{ comments: CommentItem[]; topFans: LeaderboardEntry[] }> {
  return apiJson(`/api/videos/${encodeURIComponent(videoId)}/comments`);
}

/** POST /api/videos/:id/comments — Worker validates author, 120-char limit and rate limit. */
export function postComment(videoId: string, text: string): Promise<{ comment: CommentItem }> {
  return apiJson(`/api/videos/${encodeURIComponent(videoId)}/comments`, {
    method: "POST",
    body: JSON.stringify({ text }),
  });
}

/** D115 Lounge: Tonight board, anonymized activity, Daily Poll. */
export interface LoungeTonight {
  profileId: string;
  name: string;
  picUrl: string | null;
  kind: "on-show" | "ticket" | "pick";
  /** D126 entrant badge. */
  isNew?: boolean;
  ticketTokens: number | null;
  /** D119 daily showtime (minutes after midnight Asia/Yangon); null = no schedule. */
  showtimeMin: number | null;
  /** Next occurrence epoch second; null when unscheduled. */
  startsAt: number | null;
  remindSet: boolean;
}

/** D119 Countdown Hero: soonest upcoming scheduled show. */
export interface LoungeNextShow {
  profileId: string;
  name: string;
  picUrl: string | null;
  kind: "on-show" | "ticket";
  ticketTokens: number | null;
  showtimeMin: number;
  startsAt: number;
  remindSet: boolean;
}

export interface LoungeActivity {
  kind: "unlock" | "ticket" | "tip" | "extra-unlock" | "new-extra" | "boost" | "pass";
  profileId: string;
  profileName: string;
  createdAt: number;
}

export interface LoungePollOption {
  profileId: string;
  name: string;
  picUrl: string | null;
  votes: number;
  percent: number;
}

export interface LoungePoll {
  day: string;
  question: string;
  options: LoungePollOption[];
  myVote: string | null;
  totalVotes: number;
  goal: number;
  /** D116 Super Vote terms + how many boosts the viewer used today. */
  superVote: { tokens: number; votes: number; maxPerDay: number; myBoosts: number };
}

/** D121 Daily Check-in streak state. */
export interface LoungeCheckin {
  streakDay: number;
  claimedToday: boolean;
  gatedToday: boolean;
  canClaim: boolean;
  rewards: number[];
  todayReward: number;
  hasToppedUp: boolean;
}

export interface LoungeData {
  tonight: LoungeTonight[];
  nextShow: LoungeNextShow | null;
  /** D120 All-Access Pass card state. */
  pass: PassInfo;
  /** D121 Daily Check-in streak card state. */
  checkin: LoungeCheckin;
  /** D122 Top Tippers leaderboard card state (empty top = hide card). */
  leaderboard: LoungeLeaderboard;
  activity: LoungeActivity[];
  poll: LoungePoll;
}

export function fetchLounge(): Promise<LoungeData> {
  return apiJson("/api/lounge");
}

/** D135 More tab live room; D141 adds boost pin data. */
export interface MoreLiveModel {
  username: string;
  viewers: number;
  previewUrl: string | null;
  url: string;
  boosted: boolean;
  boostTokens: number;
  boostExpiresAt: number | null;
  topSupporter: string | null;
  topIsMe: boolean;
}

/** D142: only Boost costs tokens; fullscreen + sound are free. */
export interface MorePrices {
  boost: number;
}

export interface MoreLiveData {
  models: MoreLiveModel[];
  stale: boolean;
  fetchedAt: number;
  prices: MorePrices;
}

export function fetchMoreLive(): Promise<MoreLiveData> {
  return apiJson("/api/more/live");
}

/** D147 private/ticket handling: normalized room status lookup. */
export type MoreRoomStatus = "public" | "private" | "groupShow" | "ticketShow" | "offline" | "unknown";

export interface MoreStatusData {
  model: string;
  status: MoreRoomStatus;
  public: boolean;
  stale: boolean;
  next: MoreLiveModel | null;
}

export function fetchMoreStatus(model: string): Promise<MoreStatusData> {
  return apiJson(`/api/more/status?model=${encodeURIComponent(model)}`);
}

export interface MoreBuyResult {
  activeUntil: number;
  priceTokens: number;
  balanceMmk: number;
  replayed?: boolean;
  free?: boolean;
}

/** D141 Boost: pin a model to the grid top for 1h (stacks). */
export function buyMoreBoost(requestId: string, username: string): Promise<MoreBuyResult> {
  return apiJson("/api/more/boost", { method: "POST", body: JSON.stringify({ requestId, username }) });
}

/** D146 own-UI Live Chat: Private-School users comment per model username. */
export interface MoreComment {
  id: number;
  username: string;
  text: string;
  createdAt: number;
  mine: boolean;
}

export function fetchMoreComments(model: string): Promise<{ comments: MoreComment[]; total: number }> {
  return apiJson(`/api/more/comments?model=${encodeURIComponent(model)}`);
}

export function postMoreComment(model: string, text: string): Promise<{ comment: MoreComment }> {
  return apiJson("/api/more/comments", { method: "POST", body: JSON.stringify({ model, text }) });
}

/** D143 Support chat (Workers AI on the Worker; canned FAQ fallback server-side). */
export interface SupportReply {
  reply: string;
  escalate?: boolean;
  fallback?: boolean;
}

export function sendSupportChat(
  message: string,
  history: { role: "user" | "assistant"; content: string }[],
): Promise<SupportReply> {
  return apiJson("/api/support/chat", {
    method: "POST",
    body: JSON.stringify({ message, history }),
  });
}

/** D153: records a chip auto-reply exchange for admin review. No AI call. */
export function recordSupportChip(chip: string): Promise<{ ok: boolean }> {
  return apiJson("/api/support/chip", {
    method: "POST",
    body: JSON.stringify({ chip }),
  });
}

export function voteLoungePoll(profileId: string): Promise<{ poll: LoungePoll }> {
  return apiJson("/api/lounge/poll/vote", {
    method: "POST",
    body: JSON.stringify({ profileId }),
  });
}

/** D116: 5 tk for +5 votes on the viewer's pick. 409 insufficient_balance / boost_limit. */
export function superVoteLoungePoll(
  profileId: string,
): Promise<{ poll: LoungePoll; balanceMmk: number }> {
  return apiJson("/api/lounge/poll/super-vote", {
    method: "POST",
    body: JSON.stringify({ profileId }),
  });
}

/** D119: toggle the bot reminder for a profile's next showtime occurrence. */
export function remindLoungeShow(
  profileId: string,
): Promise<{ remindSet: boolean; startsAt: number }> {
  return apiJson("/api/lounge/remind", {
    method: "POST",
    body: JSON.stringify({ profileId }),
  });
}

/** D121: claim today's check-in reward. Idempotent per Yangon day. */
export function claimLoungeCheckin(): Promise<{
  checkin: LoungeCheckin;
  creditedTokens: number;
  balanceMmk: number;
}> {
  return apiJson("/api/lounge/checkin", { method: "POST", body: JSON.stringify({}) });
}

/** D120: buy/extend the All-Access Pass. Same requestId replays, never double-debits. */
export function buyPass(
  requestId: string,
): Promise<{ activeUntil: number; priceTokens: number; balanceMmk: number; replayed?: boolean }> {
  return apiJson("/api/pass/buy", {
    method: "POST",
    body: JSON.stringify({ requestId }),
  });
}

/** D126 room stat beacon (tap/view), deduped server-side. Fire-and-forget. */
/** D158: spend today's one skip; returns the new assignment (or same room). */
export async function skipAssignedRoom(): Promise<AssignedRoom | null> {
  const res = await apiJson<{ assignedRoom: AssignedRoom | null }>("/api/room/skip", {
    method: "POST",
    body: "{}",
  });
  return res.assignedRoom;
}

export function sendRoomStat(profileId: string, kind: "tap" | "view"): void {
  if (!profileId || profileId === "__all__") return;
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  void fetch(`${API_BASE}/api/rooms/stat`, {
    method: "POST",
    headers,
    body: JSON.stringify({ profileId, kind }),
    keepalive: true,
  }).catch(() => {});
}

/** Fire-and-forget resume-position save. keepalive lets it survive unmount. */
export function saveProgress(videoId: string, positionSec: number): void {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  void fetch(`${API_BASE}/api/progress`, {
    method: "POST",
    headers,
    body: JSON.stringify({ videoId, positionSec }),
    keepalive: true,
  }).catch(() => {
    // best effort — next save/pause event retries naturally
  });
}
