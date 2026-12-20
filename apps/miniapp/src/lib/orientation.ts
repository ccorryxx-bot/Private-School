/**
 * Screen orientation glue (D64 part 2). View-only: it never touches the video.
 *
 * Deliberately NOT Telegram's WebApp.lockOrientation(): that freezes the CURRENT
 * orientation (portrait when the phone is held upright), so it cannot force
 * landscape. The Screen Orientation API is used instead, after fullscreen starts.
 * Android Chromium WebViews allow it only while fullscreen; iOS WebViews have no
 * lock at all, so there the viewer rotates the phone and the player switches to
 * the overlay layout by itself (it follows the real viewport, not the lock).
 * Every call is defensive and a no-op when unsupported. Verify on device
 * (Telegram Android + iOS).
 */

interface OrientationLike {
  lock?: (orientation: string) => Promise<void>;
  unlock?: () => void;
}

function orientationApi(): OrientationLike | null {
  try {
    const so = (screen as unknown as { orientation?: OrientationLike }).orientation;
    return so ?? null;
  } catch {
    return null;
  }
}

/** Ask the OS to lock landscape. Resolves true only when the lock was granted. */
export async function lockLandscape(): Promise<boolean> {
  const so = orientationApi();
  if (!so || typeof so.lock !== "function") return false;
  try {
    await so.lock("landscape");
    return true;
  } catch {
    // Not fullscreen, not allowed by this WebView, or unsupported: keep today's behaviour.
    return false;
  }
}

/** Release a lock taken by lockLandscape(). Safe to call when nothing is locked. */
export function unlockOrientation(): void {
  try {
    orientationApi()?.unlock?.();
  } catch {
    // ignore
  }
}
