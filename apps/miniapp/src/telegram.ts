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
