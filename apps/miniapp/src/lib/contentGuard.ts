/**
 * Content guard (D50): block text selection, copy, long-press menus and
 * media drag/download popups inside the mini app WebView.
 *
 * This is a UX deterrent, not security. The real paywall is the Worker
 * (CLAUDE.md rules 1-2). Inputs stay fully usable (amount, txn id).
 */

/** Admins turn the guard off (owner decision): they may select, copy and long-press media. */
let guardEnabled = true;

export function setContentGuardEnabled(enabled: boolean): void {
  guardEnabled = enabled;
  document.documentElement.classList.toggle("guard-off", !enabled);
}

const EDITABLE = "input, textarea, select, [contenteditable=''], [contenteditable='true']";

function isEditable(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(EDITABLE) !== null;
}

export function installContentGuard(): void {
  const block = (e: Event): void => {
    if (guardEnabled && !isEditable(e.target)) e.preventDefault();
  };

  // capture: true so a component handler can never swallow the event first.
  for (const type of ["contextmenu", "selectstart", "dragstart", "copy", "cut"]) {
    document.addEventListener(type, block, { capture: true });
  }

  // Safety net: if a selection still gets created (some WebViews ignore
  // selectstart), collapse it right away unless the user is typing in an input.
  document.addEventListener("selectionchange", () => {
    if (!guardEnabled) return;
    if (isEditable(document.activeElement)) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) sel.removeAllRanges();
  });
}
