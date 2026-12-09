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

export interface AdminVideo {
  id: string;
  title: string;
  price: number;
  currency: string;
  previewSec: number;
  durationSec: number;
  previewBytes: number;
  fullKey: string;
  blurKey: string;
  posterKey: string | null;
  isPublished: boolean;
  createdAt: number;
  displayStatus: string;
  job: AdminJob | null;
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
}): Promise<{ video: AdminVideo }> {
  return apiJson<{ video: AdminVideo }>("/admin/videos", {
    method: "POST",
    body: JSON.stringify({
      title: input.title,
      price: input.price,
      currency: input.currency ?? "MMK",
      preview_sec: input.previewSec,
    }),
  });
}

/**
 * Raw upload via XHR so progress is real. `onProgress` receives 0..100
 * (or -1 while the browser cannot estimate).
 */
export function uploadRaw(
  videoId: string,
  file: File,
  onProgress: (pct: number) => void,
): Promise<{ job: AdminJob; videoId: string; rawKey: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `${API_BASE}/admin/videos/${encodeURIComponent(videoId)}/raw`);
    xhr.setRequestHeader("Accept", "application/json");
    const token = getToken();
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.upload.onprogress = (event) => {
      onProgress(event.lengthComputable ? Math.round((event.loaded / event.total) * 100) : -1);
    };
    xhr.onload = () => {
      let data: { job?: AdminJob; videoId?: string; rawKey?: string; error?: string; message?: string } = {};
      try {
        data = JSON.parse(xhr.responseText || "{}");
      } catch {
        // handled below via status
      }
      if (xhr.status >= 200 && xhr.status < 300 && data.job) {
        resolve({ job: data.job, videoId: data.videoId ?? videoId, rawKey: data.rawKey ?? "" });
      } else {
        reject(
          new ApiError(
            xhr.status || 0,
            data.error ?? "upload_failed",
            data.message || `Upload failed (HTTP ${xhr.status})`,
          ),
        );
      }
    };
    xhr.onerror = () => reject(new ApiError(0, "network_error", "Network error — upload မပြီးဘူး"));
    xhr.onabort = () => reject(new ApiError(0, "upload_aborted", "Upload cancelled"));
    xhr.send(file);
  });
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
