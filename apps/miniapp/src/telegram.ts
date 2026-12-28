/**
 * Telegram WebApp glue. Everything here is defensive: the same build must
 * degrade gracefully outside Telegram (desktop browser preview) — calls
 * become no-ops and initData reads as empty.
 */

interface TelegramWebAppLike {
  initData: string;
  ready?: () => void;
  expand?: () => void;
  setHeaderColor?: (color: string) => void;
  setBackgroundColor?: (color: string) => void;
  close?: () => void;
  /** Bot API 8.0+ (full-screen mode). Older clients lack these or throw. */
  isFullscreen?: boolean;
  requestFullscreen?: () => void;
  exitFullscreen?: () => void;
  /** Bot API 8.0+: freezes rotation in the current orientation. */
  lockOrientation?: () => void;
  unlockOrientation?: () => void;
  /** Bot API 7.7+: stops the swipe-down-to-close gesture. */
  enableVerticalSwipes?: () => void;
  disableVerticalSwipes?: () => void;
  openInvoice?: (url: string, callback: (status: string) => void) => void;
  openLink?: (url: string) => void;
  showAlert?: (message: string, callback?: () => void) => void;
  HapticFeedback?: {
    impactOccurred?: (style: string) => void;
    notificationOccurred?: (type: string) => void;
    selectionChanged?: () => void;
  };
}

function webApp(): TelegramWebAppLike | null {
  const wa = (window as unknown as { Telegram?: { WebApp?: TelegramWebAppLike } }).Telegram
    ?.WebApp;
  return wa ?? null;
}

/**
 * Extra bots open the mini app at <origin>/?b=<bot_id> (see bot/multi.ts
 * miniAppUrl). Returns the bot id only when it is a positive safe integer;
 * anything else falls back to the main bot on the server.
 */
export function botIdFromUrl(): number | undefined {
  try {
    const raw = new URL(window.location.href).searchParams.get("b");
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

export function initDataString(): string {
  return webApp()?.initData ?? "";
}

/** ready/expand + black header/background. Older clients may lack the color
 *  setters — guarded, verify on device. */
export function setupTelegram(): void {
  const wa = webApp();
  if (!wa) return;
  try {
    wa.ready?.();
  } catch {
    // ignore
  }
  try {
    wa.expand?.();
  } catch {
    // ignore
  }
  try {
    wa.setHeaderColor?.("#000000");
  } catch {
    // older client without header color — page itself is black anyway
  }
  try {
    wa.setBackgroundColor?.("#000000");
  } catch {
    // ignore
  }
}

/** Closes the mini app (the 'under 18' exit). No-op outside Telegram. */
export function closeApp(): void {
  try {
    webApp()?.close?.();
  } catch {
    // ignore
  }
}

export function hapticImpact(): void {
  try {
    webApp()?.HapticFeedback?.impactOccurred?.("medium");
  } catch {
    // haptics unavailable — cosmetic only
  }
}

export function hapticSuccess(): void {
  try {
    webApp()?.HapticFeedback?.notificationOccurred?.("success");
  } catch {
    // ignore
  }
}

export function hapticError(): void {
  try {
    webApp()?.HapticFeedback?.notificationOccurred?.("error");
  } catch {
    // ignore
  }
}

export function hapticSelection(): void {
  try {
    webApp()?.HapticFeedback?.selectionChanged?.();
  } catch {
    // ignore
  }
}

/**
 * Native Telegram alert popup (WebApp 6.2+). Older clients throw
 * WebAppMethodUnsupported, and a plain browser has no WebApp at all, so both
 * fall back to window.alert. Verify the native popup on device.
 */
export function showAlert(message: string): void {
  try {
    const wa = webApp();
    if (wa?.showAlert) {
      wa.showAlert(message);
      return;
    }
  } catch {
    // unsupported on this client — fall through to the browser alert
  }
  window.alert(message);
}

/**
 * Copy text to the clipboard. The async Clipboard API can be blocked inside
 * some Telegram WebViews, so fall back to a hidden textarea + execCommand.
 * Returns false when both paths fail. Verify on device (Android + iOS).
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // blocked — try the legacy path
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Open an external page (D136 More room fallback). Telegram's openLink leaves
 * the mini app for the system browser / in-app browser; outside Telegram
 * (or on a client without it) fall back to window.open. Verify on device.
 */
export function openExternal(url: string): void {
  try {
    const wa = webApp();
    if (wa?.openLink) {
      wa.openLink(url);
      return;
    }
  } catch {
    // unsupported on this client — fall through to window.open
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/** Resolves with Telegram's invoice status. It is a UI hint only: the Worker is the authority. */
export function openInvoice(url: string): Promise<string> {
  return new Promise((resolve) => {
    const wa = webApp();
    if (!wa?.openInvoice) return resolve("unsupported");
    wa.openInvoice(url, resolve);
  });
}

/**
 * Ask Telegram to hide its header and use the whole screen (Bot API 8.0+).
 * Returns true only when WE switched it on, so the caller knows to switch it off
 * again. No-op on older clients, outside Telegram, or when already fullscreen.
 * Verify on device (Android + iOS).
 */
export function enterTelegramFullscreen(): boolean {
  try {
    const wa = webApp();
    if (!wa?.requestFullscreen || wa.isFullscreen) return false;
    wa.requestFullscreen();
    return true;
  } catch {
    return false;
  }
}

export function exitTelegramFullscreen(): void {
  try {
    webApp()?.exitFullscreen?.();
  } catch {
    // ignore
  }
}

/** True while Telegram full-screen mode is on (Bot API 8.0+). */
export function isTelegramFullscreen(): boolean {
  try {
    return !!webApp()?.isFullscreen;
  } catch {
    return false;
  }
}

/**
 * Freeze rotation in the CURRENT orientation (Bot API 8.0+). Telegram has
 * no API to rotate the phone for us; this only stops auto-rotate flipping
 * back mid-show. No-op on older clients. Verify on device.
 */
export function lockTelegramOrientation(): void {
  try {
    webApp()?.lockOrientation?.();
  } catch {
    // ignore
  }
}

export function unlockTelegramOrientation(): void {
  try {
    webApp()?.unlockOrientation?.();
  } catch {
    // ignore
  }
}

/** Turn the swipe-down-to-close gesture off/on (Bot API 7.7+); a no-op elsewhere. */
export function setVerticalSwipes(enabled: boolean): void {
  try {
    const wa = webApp();
    if (enabled) wa?.enableVerticalSwipes?.();
    else wa?.disableVerticalSwipes?.();
  } catch {
    // ignore
  }
}
