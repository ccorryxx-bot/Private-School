/**
 * D141 More Boost purchase helper. D142: fullscreen and sound are free
 * for everyone in More rooms — no token gates.
 */

/** Client request id for claim-first purchases (server replays duplicates). */
export function moreRequestId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `more-${Date.now().toString(36)}-${rand}`;
}
