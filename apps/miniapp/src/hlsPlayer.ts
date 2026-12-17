// Adaptive HLS for the full layer (roadmap D38). The progressive MP4 stays the
// fallback: every failure here resolves to "use the MP4", never to a dead player.
//
// Android WebView (no native HLS) uses hls.js over MSE; Apple WebViews use their
// native HLS, which is lighter and better tuned for the battery. hls.js is loaded
// on demand, so viewers who never get HLS never download it.

import type Hls from "hls.js";

export interface HlsStartOptions {
  /** Where playback should begin (resume position), seconds. */
  startAt: number;
  /** A failure the player cannot recover from: the caller falls back to the MP4. */
  onFatal: (reason: string) => void;
  /** Rung changes, for the perf log. */
  onLevel?: (info: { height: number; kbps: number }) => void;
}

export interface HlsHandle {
  /**
   * mse: hls.js feeds MediaSource, tokens can be re-keyed without touching the buffer.
   * native: the browser owns playback, a new token means a new src.
   */
  kind: "mse" | "native";
  /** Use this token for every request from now on (mse only; native ignores it). */
  setToken: (token: string) => void;
  /** Load another master url (e.g. the unlimited one after a purchase) from startAt. */
  reload: (url: string, startAt: number) => void;
  destroy: () => void;
}

/** Swap the `t` query parameter of a playlist/segment url for the current token. */
export function withToken(url: string, token: string): string {
  try {
    const u = new URL(url, window.location.href);
    u.searchParams.set("t", token);
    return u.toString();
  } catch {
    return url;
  }
}

export function tokenOf(url: string): string {
  try {
    return new URL(url, window.location.href).searchParams.get("t") ?? "";
  } catch {
    return "";
  }
}

function isAppleWebView(): boolean {
  const ua = navigator.userAgent;
  return /iP(hone|ad|od)/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function attachNative(video: HTMLVideoElement, url: string): HlsHandle {
  video.src = url;
  return {
    kind: "native",
    setToken: () => undefined,
    reload: (next) => {
      video.src = next;
    },
    destroy: () => undefined,
  };
}

function attachMse(HlsCtor: typeof Hls, video: HTMLVideoElement, url: string, opts: HlsStartOptions): HlsHandle {
  let token = tokenOf(url);
  const hls = new HlsCtor({
    startPosition: opts.startAt > 0 ? opts.startAt : -1,
    // Weak 4G first: assume ~1 Mbps until a segment has been measured (starts on 360p),
    // climb carefully, never keep more than ~20s buffered on a metered link.
    abrEwmaDefaultEstimate: 1_000_000,
    abrBandWidthFactor: 0.8,
    abrBandWidthUpFactor: 0.6,
    capLevelToPlayerSize: false,
    maxBufferLength: 20,
    maxMaxBufferLength: 30,
    backBufferLength: 10,
    manifestLoadingMaxRetry: 3,
    levelLoadingMaxRetry: 3,
    fragLoadingMaxRetry: 4,
    fragLoadingRetryDelay: 1000,
    lowLatencyMode: false,
    // Re-key every request with the newest token: a long session never dies on an old one.
    xhrSetup: (xhr, requestUrl) => {
      xhr.open("GET", withToken(requestUrl, token), true);
    },
  });

  let netRetries = 0;
  let mediaRetries = 0;
  hls.on(HlsCtor.Events.ERROR, (_event, data) => {
    if (!data.fatal) return;
    const code = data.response?.code;
    // 401/403 will not fix themselves (expired window, wrong token): hand over at once.
    if (code === 401 || code === 403) {
      opts.onFatal(`http-${code}`);
      return;
    }
    if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR && netRetries++ < 2) {
      hls.startLoad();
      return;
    }
    if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR && mediaRetries++ < 1) {
      hls.recoverMediaError();
      return;
    }
    opts.onFatal(`${data.type}:${data.details}`);
  });
  hls.on(HlsCtor.Events.LEVEL_SWITCHED, (_event, data) => {
    const level = hls.levels[data.level];
    if (level) opts.onLevel?.({ height: level.height, kbps: Math.round(level.bitrate / 1000) });
  });

  hls.attachMedia(video);
  hls.loadSource(url);
  return {
    kind: "mse",
    setToken: (t) => {
      token = t;
    },
    reload: (next, startAt) => {
      token = tokenOf(next);
      netRetries = 0;
      mediaRetries = 0;
      hls.stopLoad();
      hls.detachMedia();
      hls.config.startPosition = startAt > 0 ? startAt : -1;
      hls.loadSource(next);
      hls.attachMedia(video);
    },
    destroy: () => {
      hls.destroy();
    },
  };
}

/**
 * Start HLS on the video element, or return null when this device cannot
 * (library failed to load, no MSE and no native HLS). The caller then plays the MP4.
 */
export async function attachHls(
  video: HTMLVideoElement,
  url: string,
  opts: HlsStartOptions,
): Promise<HlsHandle | null> {
  const nativeOk = video.canPlayType("application/vnd.apple.mpegurl") !== "";
  if (isAppleWebView() && nativeOk) return attachNative(video, url);
  try {
    // The light build: no alternate audio, subtitles or DRM (the ladder has none of those).
    const mod = await import("hls.js/light");
    if (mod.default.isSupported()) return attachMse(mod.default, video, url, opts);
  } catch {
    // chunk failed to load (offline, blocked): fall through
  }
  return nativeOk ? attachNative(video, url) : null;
}
