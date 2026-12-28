/**
 * D137 More room fullscreen: layered, guarded attempts because no single
 * API is reliable inside Telegram's WebView (owner asked to expand the
 * D136 in-app player; which layer wins on his Android is verify-on-device).
 *
 * Order: Telegram full-screen (hides the Telegram header) is combined with
 * element fullscreen on the player wrap (fills the screen with the widget);
 * if the element API is missing/rejects, the widget's own postMessage
 * 'fullscreen' action is asked instead. Orientation lock to landscape is
 * attempted after any layer succeeds. Pure orchestration with injected
 * deps so the layer order is unit-tested without a DOM.
 */

export type MoreFullscreenLayer = "element" | "widget" | "telegram" | "none";

export interface MoreFullscreenDeps {
  /** Telegram WebApp.requestFullscreen; true only when WE switched it on. */
  enterTelegram: () => boolean;
  /** Player wrap requestFullscreen (webkit fallback inside); resolves success. */
  enterElement: () => Promise<boolean>;
  /** Widget postMessage fullscreen action; true when the message was sent. */
  enterWidget: () => boolean;
  /** Best-effort landscape lock; never throws. */
  lockLandscape: () => void;
}

export interface MoreFullscreenResult {
  layer: MoreFullscreenLayer;
  /** We turned Telegram fullscreen on, so exit must turn it off again. */
  telegramEntered: boolean;
}

export async function attemptMoreFullscreen(
  deps: MoreFullscreenDeps,
): Promise<MoreFullscreenResult> {
  let telegramEntered = false;
  try {
    telegramEntered = deps.enterTelegram();
  } catch {
    telegramEntered = false;
  }

  let elementOk = false;
  try {
    elementOk = await deps.enterElement();
  } catch {
    elementOk = false;
  }
  if (elementOk) {
    safeLock(deps);
    return { layer: "element", telegramEntered };
  }

  let widgetOk = false;
  try {
    widgetOk = deps.enterWidget();
  } catch {
    widgetOk = false;
  }
  if (widgetOk) {
    safeLock(deps);
    return { layer: "widget", telegramEntered };
  }

  if (telegramEntered) {
    safeLock(deps);
    return { layer: "telegram", telegramEntered };
  }
  return { layer: "none", telegramEntered: false };
}

function safeLock(deps: MoreFullscreenDeps): void {
  try {
    deps.lockLandscape();
  } catch {
    // Orientation lock is best-effort; fullscreen already happened.
  }
}

/**
 * D138: should the player stage rotate 90 degrees? The widget iframe is
 * cross-origin, so its internal <video> letterboxes 16:9 inside whatever
 * box we give it — in a portrait fullscreen box the video stays screen-
 * width with black bars (owner on-device: "UI expanded, video normal").
 * Orientation lock does not reliably take in Telegram's Android WebView,
 * so when fullscreen is active and the viewport is still portrait we
 * rotate the stage ourselves: stage becomes viewport-height wide and
 * viewport-width tall, turned sideways, and the 16:9 video fills the
 * physical screen. Landscape viewport (lock worked / phone rotated)
 * needs no rotation; not fullscreen never rotates.
 */
/** D140: fullscreen stage size as a fraction of the viewport. The owner
 * screenshot showed the 100% stage cropping its edges off-screen; 94%
 * leaves a small black margin on every side (both rotated and landscape
 * states) while keeping the video as large as possible. */
export const MORE_FS_STAGE_SCALE = 0.94;

export function shouldRotateMoreStage(
  isFullscreen: boolean,
  viewportWidth: number,
  viewportHeight: number,
): boolean {
  return isFullscreen && viewportHeight > viewportWidth;
}
