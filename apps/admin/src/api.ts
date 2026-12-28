/** Content labels (worker 0009). */
export type ContentLabel = "ai-generation" | "classic" | "honors";

export interface AdminJob {
  id: string;
  videoId: string;
  rawKey: string;
  status: "queued" | "processing" | "ready" | "failed";
  errorText: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export type FsOrientation = "auto" | "landscape";

export interface AdminVideo {
  id: string;
  title: string;
  price: number;
  currency: string;
  previewSec: number;
  /** Thumbnail clip pick (0018): null = no clip asked for. */
  clipStartSec: number | null;
  clipLenSec: number | null;
  /** True once the processor produced the clip. */
  hasClip: boolean;
  durationSec: number;
  previewBytes: number;
  fullKey: string;
  blurKey: string;
  posterKey: string | null;
  profileId: string | null;
  label: ContentLabel | null;
  isPublished: boolean;
  /** Fullscreen orientation (0020): 'landscape' = the mini app locks the screen to landscape in fullscreen. */
  fsOrientation: FsOrientation;
  /** D72: 'free' = no price, locks per viewer after a full watch. */
  access: "paid" | "free";
  ticketTokens: number | null;
  /** D105: 'extra' = Off Show extra video (ticketTokens is its token price); absent on older workers. */
  kind?: "room" | "extra";
  /** Per-video AV-LIVE glass logo size (% of player stage, worker 0010/0011). */
  logoWidthPct: number;
  logoHeightPct: number;
  logoOpacity: number;
  logoBottomPct: number;
  logoRightPct: number;
  /** Side-alternating brand watermark (worker 0016): effective values (video override ?? saved default). */
  watermark: AdminWatermark;
  createdAt: number;
  displayStatus: string;
  job: AdminJob | null;
}

/** Watermark knobs; sizes are % of the video frame width. `custom` = this video has its own override. */
export interface AdminWatermark {
  opacity: number;
  logoPct: number;
  urlPct: number;
  custom: boolean;
  /** URL printed under the logo ("" = logo only). */
  url: string;
}

export interface AdminProfile {
  id: string;
  name: string;
  picKey: string | null;
  /** Relative path served by the worker (`/profile-pic/:id`), or null. */
  picUrl: string | null;
  /** D79: changes whenever the private mark image is replaced; null = no mark. */
  markKey: string | null;
  /** D80: created on the Pre Profile tab. */
  isPre: boolean;
  /** D82: relative URL of the Last Show background, or null. */
  bgUrl: string | null;
  label: ContentLabel | null;
  /** D119 daily showtime (minutes after midnight Asia/Yangon); null = no schedule. */
  showtimeMin: number | null;
  bio: string | null;
  lastSeenAt: number | null;
  /** D129: present on list endpoint only. */
  roomVideos?: number;
  extraVideos?: number;
  extraPhotos?: number;
  sortOrder: number;
  createdAt: number;
}

export interface AdminMe {
  admin: boolean;
  dev: boolean;
  devMode: boolean;
}

export interface LoginResult {
  token: string | null;
  expiresAt: number | null;
  dev?: boolean;
}

/** Worker API origin. Empty = same origin (local dev proxy). Production
 *  static build sets VITE_API_BASE to the API's workers.dev URL. */
const API_BASE = (((import.meta.env.VITE_API_BASE as string | undefined) ?? "") as string).replace(
  /\/+$/,
  "",
);

const TOKEN_KEY = "ps_admin_token";

export function getToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string): void {
  try {
    sessionStorage.setItem(TOKEN_KEY, token);
  } catch {
    // storage unavailable (private mode) — session simply will not persist
  }
}

/** Logout: drop the dashboard session token. */
export function logout(): void {
  try {
    sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

export class ApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function toApiError(res: Response): Promise<ApiError> {
  let code = "unknown_error";
  let message = `HTTP ${res.status}`;
  try {
    const data = (await res.json()) as { error?: string; message?: string };
    if (typeof data?.error === "string") code = data.error;
    if (typeof data?.message === "string" && data.message) message = data.message;
  } catch {
    // non-JSON error body — keep the HTTP status message
  }
  return new ApiError(res.status, code, message);
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(init?.body ? { "Content-Type": "application/json" } : {}),
  };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API_BASE}${path}`, { headers, ...init });
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as T;
}

/** Password-only login. Stores the issued session token (when non-null). */
export async function login(password: string): Promise<LoginResult> {
  const result = await apiJson<LoginResult>("/admin/login", {
    method: "POST",
    body: JSON.stringify({ password }),
  });
  if (result.token) setToken(result.token);
  return result;
}

export function getMe(): Promise<AdminMe> {
  return apiJson<AdminMe>("/admin/me");
}

export function listVideos(): Promise<{ videos: AdminVideo[] }> {
  return apiJson<{ videos: AdminVideo[] }>("/admin/videos");
}

export function createVideo(input: {
  title: string;
  price: number;
  currency?: string;
  previewSec: number;
  /** Owning profile id; omitted/null = unassigned (All Videos). */
  profileId?: string | null;
  /** Content label (0009); omitted/null = unlabeled. */
  label?: ContentLabel | null;
  access?: "paid" | "free";
  ticketTokens?: number;
  consentDeclared?: boolean;
  /** Required by the server for AI-Generation uploads. */
  aiDeclared?: boolean;
  /** Thumbnail clip (0018): start second + 3-6 s length; omitted/null = no clip. */
  clipStartSec?: number | null;
  clipLenSec?: number;
}): Promise<{ video: AdminVideo }> {
  return apiJson<{ video: AdminVideo }>("/admin/videos", {
    method: "POST",
    body: JSON.stringify({
      title: input.title,
      price: input.price,
      currency: input.currency ?? "MMK",
      preview_sec: input.previewSec,
      ...(input.profileId ? { profile_id: input.profileId } : {}),
      ...(input.label ? { label: input.label } : {}),
      access: input.access ?? "paid",
      ...(input.ticketTokens ? { ticketTokens: input.ticketTokens, consentDeclared: input.consentDeclared === true } : {}),
      ...(input.aiDeclared ? { aiDeclared: true } : {}),
      ...(input.clipStartSec !== null && input.clipStartSec !== undefined
        ? { clipStartSec: input.clipStartSec, clipLenSec: input.clipLenSec ?? 4 }
        : {}),
    }),
  });
}

export function setAccess(
  videoId: string,
  input: { access: "free"; aiDeclared: true } | { access: "paid"; price: number },
): Promise<{ video: AdminVideo }> {
  return apiJson<{ video: AdminVideo }>(`/admin/videos/${encodeURIComponent(videoId)}/access`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

/** Absolute URL for a profile pic (worker serves it publicly), or null. */
export function profilePicAbsUrl(profile: AdminProfile): string | null {
  return profile.picUrl ? `${API_BASE}${profile.picUrl}` : null;
}

export function listProfiles(): Promise<{ profiles: AdminProfile[] }> {
  return apiJson<{ profiles: AdminProfile[] }>("/admin/profiles");
}

export function createProfile(
  name: string,
  label?: ContentLabel | null,
  preProfile = false,
): Promise<{ profile: AdminProfile }> {
  return apiJson<{ profile: AdminProfile }>("/admin/profiles", {
    method: "POST",
    body: JSON.stringify({ name, ...(label ? { label } : {}), ...(preProfile ? { preProfile: true } : {}) }),
  });
}

/** D119: set/clear a profile's daily showtime (minutes after midnight Asia/Yangon). */
/** D126 daily lineup admin. */
export interface LineupStat { taps: number; views: number; pays: number; score: number }
export interface LineupRoom {
  profileId: string;
  name: string;
  picUrl: string | null;
  isNew: boolean;
  today: LineupStat;
  yesterday: LineupStat;
}
export interface LineupState {
  day: string;
  enabled: boolean;
  count: number;
  lineup: LineupRoom[];
  pool: LineupRoom[];
  broadcast: {
    day: string; sent_count: number; failed_count: number;
    created_at: number; finished_at: number | null;
  } | null;
}
export function getLineup(): Promise<LineupState> {
  return apiJson("/admin/lineup");
}
export function swapLineup(outId: string, inId: string): Promise<LineupState> {
  return apiJson("/admin/lineup/swap", {
    method: "POST",
    body: JSON.stringify({ outId, inId }),
  });
}
export function broadcastLineup(force: boolean): Promise<{ broadcast: {
  status: string; day: string; claimed: number; sent: number; failed: number; remaining: number;
} }> {
  return apiJson("/admin/lineup/broadcast", {
    method: "POST",
    body: JSON.stringify({ force }),
  });
}

export function testBroadcastLineup(): Promise<{ sent: number; failed: number }> {
  return apiJson("/admin/lineup/broadcast/test", { method: "POST", body: "{}" });
}

export function setProfileShowtime(
  profileId: string,
  showtimeMin: number | null,
): Promise<{ profile: AdminProfile }> {
  return apiJson(`/admin/profiles/${encodeURIComponent(profileId)}/showtime`, {
    method: "PATCH",
    body: JSON.stringify({ showtimeMin }),
  });
}

/** Admin-only mark image (D79) as a blob URL; the caller revokes it. */
export async function fetchProfileMarkObjectUrl(profileId: string): Promise<string | null> {
  const token = getToken();
  const res = await fetch(`${API_BASE}/admin/profiles/${encodeURIComponent(profileId)}/mark`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await toApiError(res);
  return URL.createObjectURL(await res.blob());
}

/** Multipart pic upload through the worker (small files only, ~5 MB cap).
 *  No explicit Content-Type: the browser sets the multipart boundary. */
export async function uploadProfilePic(
  profileId: string,
  file: File,
  kind: "pic" | "mark" | "bg" = "pic",
): Promise<{ profile: AdminProfile }> {
  const form = new FormData();
  form.append("file", file);
  const headers: Record<string, string> = { Accept: "application/json" };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API_BASE}/admin/profiles/${encodeURIComponent(profileId)}/${kind}`, {
    method: "PUT",
    headers,
    body: form,
  });
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as { profile: AdminProfile };
}

export interface InitUploadResult {
  uploadId: string;
  key: string;
  partSize: number;
  parts: { partNumber: number; url: string }[];
}

interface StoredUpload {
  fileName: string;
  fileSize: number;
  uploadId: string;
  partSize: number;
  etags: Record<number, string>;
}

const PART_CONCURRENCY = 3;
const MAX_PART_ATTEMPTS = 3;

function storedUploadKey(videoId: string): string {
  return `ps_upload_${videoId}`;
}

function loadStoredUpload(videoId: string): StoredUpload | null {
  try {
    const raw = sessionStorage.getItem(storedUploadKey(videoId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredUpload;
    return parsed && typeof parsed.uploadId === "string" && parsed.etags ? parsed : null;
  } catch {
    return null;
  }
}

function saveStoredUpload(videoId: string, stored: StoredUpload): void {
  try {
    sessionStorage.setItem(storedUploadKey(videoId), JSON.stringify(stored));
  } catch {
    // storage unavailable — resume simply will not work, upload still can
  }
}

function clearStoredUpload(videoId: string): void {
  try {
    sessionStorage.removeItem(storedUploadKey(videoId));
  } catch {
    // ignore
  }
}

class PartUploadError extends Error {
  constructor(
    readonly partNumber: number,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** PUTs one part to its presigned R2 URL; resolves with the ETag header. */
function putPart(
  partNumber: number,
  url: string,
  blob: Blob,
  onLoaded: (loaded: number) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onLoaded(event.loaded);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = xhr.getResponseHeader("ETag");
        if (etag) resolve(etag);
        else reject(new PartUploadError(partNumber, xhr.status, "missing ETag response header"));
      } else {
        reject(new PartUploadError(partNumber, xhr.status, `HTTP ${xhr.status}`));
      }
    };
    xhr.onerror = () => reject(new PartUploadError(partNumber, 0, "network error"));
    xhr.onabort = () => reject(new PartUploadError(partNumber, 0, "aborted"));
    xhr.send(blob);
  });
}

/**
 * Multipart upload straight to R2: init (presigned per-part URLs) -> PUT each
 * slice with limited concurrency and per-part retries -> complete (queues the
 * job). Completed part ETags persist in sessionStorage keyed by draft video
 * id, so a refresh mid-upload resumes the same R2 multipart upload instead of
 * restarting. Bytes never pass through the Worker (100 MB body cap there).
 */
export async function uploadFileMultipart(
  videoId: string,
  file: File,
  onProgress: (pct: number) => void,
): Promise<{ job: AdminJob; videoId: string; rawKey: string }> {
  if (file.size <= 0) throw new ApiError(400, "empty_upload", "ဖိုင်ဗလာဖြစ်နေတယ်");

  const stored = loadStoredUpload(videoId);
  const resumable =
    stored !== null && stored.fileName === file.name && stored.fileSize === file.size;

  const init = await apiJson<InitUploadResult>(
    `/admin/videos/${encodeURIComponent(videoId)}/uploads/init`,
    {
      method: "POST",
      body: JSON.stringify({
        size: file.size,
        contentType: file.type || "video/mp4",
        ...(resumable ? { uploadId: stored.uploadId } : {}),
      }),
    },
  );

  const partSize = init.partSize > 0 ? init.partSize : 10485760;
  const totalParts = Math.max(1, Math.ceil(file.size / partSize));
  const etags: Record<number, string> = resumable ? { ...stored.etags } : {};
  for (const key of Object.keys(etags)) {
    const n = Number(key);
    if (!Number.isSafeInteger(n) || n < 1 || n > totalParts) delete etags[n];
  }

  const urlByPart = new Map(init.parts.map((p) => [p.partNumber, p.url]));
  const partLength = (partNumber: number) =>
    Math.min(partSize, file.size - (partNumber - 1) * partSize);
  let completedBytes = 0;
  for (const key of Object.keys(etags)) completedBytes += partLength(Number(key));
  const inFlight = new Map<number, number>();
  const report = () => {
    let loaded = completedBytes;
    for (const value of inFlight.values()) loaded += value;
    onProgress(Math.min(100, Math.round((loaded / file.size) * 100)));
  };
  const persist = () =>
    saveStoredUpload(videoId, {
      fileName: file.name,
      fileSize: file.size,
      uploadId: init.uploadId,
      partSize,
      etags,
    });
  persist();
  report();

  const queue: number[] = [];
  for (let n = 1; n <= totalParts; n++) if (!etags[n]) queue.push(n);

  let cursor = 0;
  let failure: PartUploadError | null = null;
  const worker = async (): Promise<void> => {
    while (!failure) {
      const partNumber = queue[cursor];
      cursor += 1;
      if (partNumber === undefined) return;
      const start = (partNumber - 1) * partSize;
      const blob = file.slice(start, start + partLength(partNumber));
      const url = urlByPart.get(partNumber);
      let lastError: PartUploadError | null = null;
      for (let attempt = 1; attempt <= MAX_PART_ATTEMPTS && !failure; attempt++) {
        try {
          if (!url) throw new PartUploadError(partNumber, 0, "missing presigned URL");
          inFlight.set(partNumber, 0);
          const etag = await putPart(partNumber, url, blob, (loaded) => {
            inFlight.set(partNumber, loaded);
            report();
          });
          etags[partNumber] = etag;
          inFlight.delete(partNumber);
          completedBytes += partLength(partNumber);
          persist();
          report();
          lastError = null;
          break;
        } catch (err) {
          inFlight.delete(partNumber);
          lastError =
            err instanceof PartUploadError
              ? err
              : new PartUploadError(partNumber, 0, "network error");
          if (attempt < MAX_PART_ATTEMPTS) await sleep(300 * attempt);
        }
      }
      if (lastError && !failure) failure = lastError;
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PART_CONCURRENCY, queue.length) }, () => worker()),
  );

  const uploadFailure = failure as PartUploadError | null;
  if (uploadFailure) {
    clearStoredUpload(videoId);
    try {
      await apiJson(`/admin/videos/${encodeURIComponent(videoId)}/uploads/abort`, {
        method: "POST",
        body: JSON.stringify({ uploadId: init.uploadId }),
      });
    } catch {
      // best effort: the parted upload also expires unused in R2
    }
    throw new ApiError(
      uploadFailure.status || 0,
      "part_upload_failed",
      uploadFailure.status
        ? `Part ${uploadFailure.partNumber} upload မအောင်မြင်ဘူး (HTTP ${uploadFailure.status})`
        : `Part ${uploadFailure.partNumber} upload မအောင်မြင်ဘူး (network error)`,
    );
  }

  const parts: { partNumber: number; etag: string }[] = [];
  for (let n = 1; n <= totalParts; n++) {
    const etag = etags[n];
    if (etag) parts.push({ partNumber: n, etag });
  }
  if (parts.length !== totalParts) {
    throw new ApiError(0, "part_upload_failed", "Upload မပြီးသေးဘူး — ပြန် restart လုပ်ပါ");
  }

  const result = await apiJson<{ job: AdminJob; videoId: string; rawKey: string }>(
    `/admin/videos/${encodeURIComponent(videoId)}/uploads/complete`,
    {
      method: "POST",
      body: JSON.stringify({ uploadId: init.uploadId, parts, size: file.size }),
    },
  );
  clearStoredUpload(videoId);
  return result;
}

export function retryJob(jobId: string): Promise<{ job: AdminJob }> {
  return apiJson<{ job: AdminJob }>(`/admin/jobs/${encodeURIComponent(jobId)}/retry`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function setPublished(videoId: string, isPublished: boolean): Promise<{ video: AdminVideo }> {
  return apiJson<{ video: AdminVideo }>(`/admin/videos/${encodeURIComponent(videoId)}/publish`, {
    method: "PATCH",
    body: JSON.stringify({ is_published: isPublished }),
  });
}

/** Renames a video (any status). Worker rule: trimmed 1–200 characters; the id never changes. */
export function renameVideo(videoId: string, title: string): Promise<{ video: AdminVideo }> {
  return apiJson<{ video: AdminVideo }>(`/admin/videos/${encodeURIComponent(videoId)}/title`, {
    method: "PATCH",
    body: JSON.stringify({ title }),
  });
}

/**
 * Sets how the mini app player behaves on fullscreen for one video (0020). Sends the wanted VALUE
 * ("auto" | "landscape"), not "flip it", so a double tap or a retry is harmless. Any status.
 */
export function setFsOrientation(
  videoId: string,
  fsOrientation: FsOrientation,
): Promise<{ video: AdminVideo }> {
  return apiJson<{ video: AdminVideo }>(`/admin/videos/${encodeURIComponent(videoId)}/fs-orientation`, {
    method: "PATCH",
    body: JSON.stringify({ fsOrientation }),
  });
}

/** Saves the per-video glass logo overlay (worker bounds: width 10–50, height 5–25, opacity 0.4–1, bottom 0–45, right 0–45). */
export function patchLogoOverlay(
  videoId: string,
  input: { widthPct: number; heightPct: number; opacity: number; bottomPct: number; rightPct: number },
): Promise<{ video: AdminVideo }> {
  return apiJson<{ video: AdminVideo }>(`/admin/videos/${encodeURIComponent(videoId)}/logo-overlay`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

/**
 * Fetches the admin-only poster preview (works for unpublished drafts) as a
 * blob URL for an <img src> — the bearer token cannot ride on an <img> tag.
 * Returns null when the video has no poster yet (processing unfinished).
 * Callers own the object URL and must revoke it when done.
 */
export async function fetchVideoPosterObjectUrl(videoId: string): Promise<string | null> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API_BASE}/admin/videos/${encodeURIComponent(videoId)}/poster`, { headers });
  if (res.status === 404) return null;
  if (!res.ok) throw await toApiError(res);
  return URL.createObjectURL(await res.blob());
}

export interface PaymentInfo {
  btcAddress: string;
  usdtAddress: string;
  usdtRateMmk: number;
  waveLabel: string;
  waveNumber: string;
  instructions: string;
}

export function getPaymentSettings(): Promise<{ paymentInfo: PaymentInfo }> {
  return apiJson<{ paymentInfo: PaymentInfo }>("/admin/settings/payment");
}

export function updatePaymentSettings(info: PaymentInfo): Promise<{ paymentInfo: PaymentInfo }> {
  return apiJson<{ paymentInfo: PaymentInfo }>("/admin/settings/payment", {
    method: "PUT",
    body: JSON.stringify(info),
  });
}

/** D62 On Show: master switch, how many rooms each user sees On Show at once, and how many rooms exist. */
export interface OnShowSettings {
  enabled: boolean;
  count: number;
  rooms: number;
}

export function getOnShowSettings(): Promise<{ onShow: OnShowSettings }> {
  return apiJson<{ onShow: OnShowSettings }>("/admin/settings/on-show");
}

export function updateOnShowSettings(input: {
  enabled: boolean;
  count: number;
}): Promise<{ onShow: OnShowSettings }> {
  return apiJson<{ onShow: OnShowSettings }>("/admin/settings/on-show", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

/** D120 All-Access Pass price in tokens (default 99). */
export function getPassSettings(): Promise<{ pass: { priceTokens: number } }> {
  return apiJson<{ pass: { priceTokens: number } }>("/admin/settings/all-access");
}

export function updatePassSettings(priceTokens: number): Promise<{ pass: { priceTokens: number } }> {
  return apiJson<{ pass: { priceTokens: number } }>("/admin/settings/all-access", {
    method: "PUT",
    body: JSON.stringify({ priceTokens }),
  });
}

/** More Boost price, tokens (D142: fullscreen + sound free). */
export interface MorePrices {
  boost: number;
}

export function getMoreSettings(): Promise<{ more: MorePrices }> {
  return apiJson<{ more: MorePrices }>("/admin/settings/more");
}

export function updateMoreSettings(prices: MorePrices): Promise<{ more: MorePrices }> {
  return apiJson<{ more: MorePrices }>("/admin/settings/more", {
    method: "PUT",
    body: JSON.stringify(prices),
  });
}

/** D121 Daily Check-in streak rewards, Day 1..7 tokens. */
export function getFirstBonusSettings(): Promise<{ firstBonus: { percent: number } }> {
  return apiJson<{ firstBonus: { percent: number } }>("/admin/settings/first-bonus");
}

export function updateFirstBonusSettings(
  percent: number,
): Promise<{ firstBonus: { percent: number } }> {
  return apiJson<{ firstBonus: { percent: number } }>("/admin/settings/first-bonus", {
    method: "PUT",
    body: JSON.stringify({ percent }),
  });
}

export function getCheckinSettings(): Promise<{ checkin: { rewards: number[] } }> {
  return apiJson<{ checkin: { rewards: number[] } }>("/admin/settings/checkin");
}

export function updateCheckinSettings(
  rewards: number[],
): Promise<{ checkin: { rewards: number[] } }> {
  return apiJson<{ checkin: { rewards: number[] } }>("/admin/settings/checkin", {
    method: "PUT",
    body: JSON.stringify({ rewards }),
  });
}

/** D33 admin payment queue: one pending wallet top-up or direct video payment. */
export interface PendingPayment {
  id: number;
  kind: "video" | "wallet";
  amountMmk: number;
  provider: "kbz" | "wave" | "usdt" | "btc" | null;
  cryptoAmount: string | null;
  cryptoRate: string | null;
  explorerUrl: string | null;
  txnRef: string;
  account: { tgId: number; username: string | null; firstName: string | null };
  video: {
    id: string;
    title: string | null;
    label: ContentLabel | null;
    profileName: string | null;
    profilePicUrl: string | null;
  } | null;
  createdAt: number;
  expiresAt: number;
  secondsLeft: number;
}

export function listPendingPayments(): Promise<{ payments: PendingPayment[]; serverNow: number }> {
  return apiJson("/admin/topups");
}

export function decidePayment(
  id: number,
  decision: "confirmed" | "rejected",
): Promise<{ id: number; status: string; videoUnlocked: boolean; balanceMmk: number | null }> {
  return apiJson(`/admin/topups/${id}/decision`, {
    method: "POST",
    body: JSON.stringify({ decision }),
  });
}

// ---- Tracking + Users views (D58, read-only) ----

export type TrackingEvent =
  | "boot"
  | "ready"
  | "slow_boot"
  | "res_fail"
  | "js_error"
  | "boot_error"
  | "api_fail";

export interface TrackingResponse {
  windowHours: number;
  serverNow: number;
  totals: {
    visits: number;
    ready: number;
    successPct: number | null;
    users: number;
    problems: number;
    late: number;
    p50Ms: number | null;
    p90Ms: number | null;
  };
  days: Array<{ day: string; visits: number; ready: number }>;
  domains: Array<{ host: string | null; visits: number; ready: number }>;
  failures: Array<{
    ev: TrackingEvent;
    host: string | null;
    net: string | null;
    online: boolean | null;
    detail: string | null;
    n: number;
    lastAt: number;
  }>;
  recent: Array<{
    id: number;
    at: number;
    ev: TrackingEvent;
    sid: string;
    host: string | null;
    tgId: number | null;
    ms: number | null;
    net: string | null;
    online: boolean | null;
    late: boolean;
    colo: string | null;
    country: string | null;
    detail: string | null;
  }>;
}

/** ev: "" = all, "problems" = every failure event, or one event name. tzMin = browser UTC offset in minutes. */
export function getTracking(hours: number, tzMin: number, ev: string): Promise<TrackingResponse> {
  const qs = new URLSearchParams({ hours: String(hours), tz: String(tzMin) });
  if (ev) qs.set("ev", ev);
  return apiJson(`/admin/tracking?${qs.toString()}`);
}

export type UserFilter = "all" | "buyers" | "banned";

export interface UsersResponse {
  serverNow: number;
  summary: {
    total: number;
    new24h: number;
    new7d: number;
    banned: number;
    ageConfirmed: number;
    withActive: number;
    balanceTotalMmk: number;
    pendingTopups: number;
  };
  matching: number;
  limit: number;
  offset: number;
  users: Array<{
    tgId: number;
    username: string | null;
    firstName: string | null;
    firstSeenAt: number;
    ageConfirmed: boolean;
    banned: boolean;
    balanceMmk: number;
    botId: number | null;
    activeVideos: number;
    pendingVideos: number;
    toppedUpMmk: number;
    lastWatchAt: number | null;
  }>;
}

export function getUsers(q: string, filter: UserFilter, limit: number, offset: number): Promise<UsersResponse> {
  const qs = new URLSearchParams({ filter, limit: String(limit), offset: String(offset) });
  if (q.trim()) qs.set("q", q.trim());
  return apiJson(`/admin/users?${qs.toString()}`);
}

/** D145 Support tab: conversation list + thread (admin review of support chat history). */
export interface SupportConversation {
  tgId: number;
  username: string | null;
  displayName: string | null;
  messageCount: number;
  escalationCount: number;
  lastAt: number;
  lastRole: string;
  lastKind: string;
  lastContent: string;
}

export interface SupportConversationsResponse {
  serverNow: number;
  conversations: SupportConversation[];
}

export interface SupportThreadResponse {
  serverNow: number;
  user: { tgId: number; username: string | null; displayName: string | null };
  messages: Array<{
    id: number;
    role: string;
    kind: string;
    content: string;
    createdAt: number;
  }>;
}

export function getSupportConversations(q: string): Promise<SupportConversationsResponse> {
  const qs = new URLSearchParams();
  if (q.trim()) qs.set("q", q.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return apiJson(`/admin/support/conversations${suffix}`);
}

/** D156 Bot Stats tab: counts + latest joined users with join times. */
export interface BotStatsUser {
  tgId: number;
  username: string | null;
  firstName: string | null;
  firstSeenAt: number;
  balanceTokens: number;
  ageConfirmed: boolean;
  payer: boolean;
  viaBot: { id: number; username: string; isMain: boolean } | null;
}

/** D157 per-bot attribution (first_bot_id): main + registered + unknown(0). */
export interface BotStatsBot {
  botId: number;
  username: string;
  status: string;
  isMain: boolean;
  totalUsers: number;
  joinedToday: number;
  payers: number;
  lastJoinAt: number | null;
}

export interface BotStatsResponse {
  serverNow: number;
  summary: {
    total: number;
    joinedToday: number;
    joined7d: number;
    joined30d: number;
    payers: number;
    ageConfirmed: number;
  };
  users: BotStatsUser[];
  bots: BotStatsBot[];
}

export function getBotStats(q: string, bot: number | null = null): Promise<BotStatsResponse> {
  const qs = new URLSearchParams();
  if (q.trim()) qs.set("q", q.trim());
  if (bot !== null) qs.set("bot", String(bot));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return apiJson(`/admin/bot-stats${suffix}`);
}

export function getSupportThread(tgId: number): Promise<SupportThreadResponse> {
  return apiJson(`/admin/support/conversations/${tgId}`);
}

export function absUrl(path: string | null): string | null {
  return path ? `${API_BASE}${path}` : null;
}

/**
 * Saves the side-alternating watermark (worker bounds: opacity 0.06–0.4, logoPct 12–36, urlPct 2–6).
 * saveAsDefault=false stores this video's own override; true saves the values as the default for every
 * video that follows it (all future uploads included) and clears this video's override.
 */
export function patchWatermark(
  videoId: string,
  input: { opacity: number; logoPct: number; urlPct: number; saveAsDefault: boolean },
): Promise<{ video: AdminVideo }> {
  return apiJson<{ video: AdminVideo }>(`/admin/videos/${encodeURIComponent(videoId)}/watermark`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}


/** D105 extra photo as the dashboard list needs it. Thumb is admin-fetched (drafts included). */
export interface AdminExtraPhoto {
  id: string;
  profileId: string;
  caption: string;
  tokens: number;
  thumbUrl: string;
  width: number | null;
  height: number | null;
  isPublished: boolean;
  createdAt: number;
}

/** Creates an extra-video draft for a profile; upload then reuses uploadFileMultipart. */
export function createExtraVideo(
  profileId: string,
  input: { caption: string; tokenPrice: number; clipStartSec?: number; aiDeclared?: boolean },
): Promise<{ video: AdminVideo }> {
  return apiJson<{ video: AdminVideo }>(
    `/admin/profiles/${encodeURIComponent(profileId)}/extra-videos`,
    {
      method: "POST",
      body: JSON.stringify({
        caption: input.caption,
        tokenPrice: input.tokenPrice,
        consentDeclared: true,
        ...(input.clipStartSec !== undefined ? { clipStartSec: input.clipStartSec } : {}),
        ...(input.aiDeclared ? { aiDeclared: true } : {}),
      }),
    },
  );
}

/** Reprices an extra video for future buyers (existing unlocks are permanent). */
export function patchTokenPrice(videoId: string, tokenPrice: number): Promise<{ video: AdminVideo }> {
  return apiJson<{ video: AdminVideo }>(`/admin/videos/${encodeURIComponent(videoId)}/token-price`, {
    method: "PATCH",
    body: JSON.stringify({ tokenPrice }),
  });
}

/** D130: moves a room video to Extra (shows under the profile only while Offline). */
export function moveVideoToExtra(
  videoId: string,
  tokenPrice?: number,
): Promise<{ video: AdminVideo }> {
  return apiJson<{ video: AdminVideo }>(`/admin/videos/${encodeURIComponent(videoId)}/kind`, {
    method: "PATCH",
    body: JSON.stringify({
      kind: "extra",
      ...(tokenPrice !== undefined ? { tokenPrice } : {}),
    }),
  });
}

export function listExtraPhotos(profileId: string): Promise<{ photos: AdminExtraPhoto[] }> {
  return apiJson<{ photos: AdminExtraPhoto[] }>(
    `/admin/profiles/${encodeURIComponent(profileId)}/extra-photos`,
  );
}

/** Uploads one extra photo: full JPEG (paid bytes) + blurred thumb JPEG (teaser). */
export async function createExtraPhoto(
  profileId: string,
  input: { caption: string; tokenPrice: number; width: number; height: number; file: File; thumb: File },
): Promise<{ photo: AdminExtraPhoto }> {
  const form = new FormData();
  form.append("caption", input.caption);
  form.append("tokenPrice", String(input.tokenPrice));
  form.append("width", String(input.width));
  form.append("height", String(input.height));
  form.append("file", input.file);
  form.append("thumb", input.thumb);
  const headers: Record<string, string> = { Accept: "application/json" };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API_BASE}/admin/profiles/${encodeURIComponent(profileId)}/extra-photos`, {
    method: "POST",
    headers,
    body: form,
  });
  if (!res.ok) throw await toApiError(res);
  return (await res.json()) as { photo: AdminExtraPhoto };
}

export function patchExtraPhoto(
  photoId: string,
  input: { caption?: string; tokenPrice?: number; isPublished?: boolean },
): Promise<{ photo: AdminExtraPhoto }> {
  return apiJson<{ photo: AdminExtraPhoto }>(`/admin/extra-photos/${encodeURIComponent(photoId)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
}

/** Admin-only blurred thumb as a blob URL; the caller revokes it. */
export async function fetchExtraPhotoThumbObjectUrl(photoId: string): Promise<string | null> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API_BASE}/admin/extra-photos/${encodeURIComponent(photoId)}/thumb`, { headers });
  if (res.status === 404) return null;
  if (!res.ok) throw await toApiError(res);
  return URL.createObjectURL(await res.blob());
}
