/**
 * D51 client tracking. The beacon itself is the inline script in index.html (it must run even if
 * this bundle never loads); this is only the typed door the app uses. Never throws, never awaits.
 *
 * ready      the app authenticated and is usable (boot -> ready ms is recorded)
 * boot_error boot gave up after its retries (detail: what failed)
 * api_fail   a request never got an answer (network / domain down); detail is the path only
 */
declare global {
  interface Window {
    __psTrack?: (ev: string, detail?: string) => void;
  }
}

export type TrackEvent =
  | "ready"
  | "boot_error"
  | "api_fail"
  // D158 conversion instrumentation.
  | "watch_for_click"
  | "topup_view"
  | "pack_select";

export function track(ev: TrackEvent, detail?: string): void {
  try {
    window.__psTrack?.(ev, detail);
  } catch {
    // tracking must never break the app
  }
}
