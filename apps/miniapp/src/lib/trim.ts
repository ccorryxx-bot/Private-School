/**
 * Player-side trim of the baked-in brand intro / outro. Only the videos uploaded before
 * 2026-12-24 carry them, so the list is closed: never add new uploads to it.
 * Presentation only. The files still contain those seconds.
 */
const HEAD_SEC = 7;
const TAIL_SEC = 5;
/** timeupdate fires about every 250ms: stop a little early so no outro frame shows. */
const END_EDGE_SEC = 0.25;

const TRIMMED: ReadonlySet<string> = new Set([
  "by-paid-show-578a9328",
  "resting-before-our-next-meet-don-t-miss-4e4247a8",
  "let-s-dance-b1c80476",
  "i-m-away-see-you-soon-a30f31ed",
  "don-t-miss-me-3-comin-back-soon-565f4e5b",
  "the-week-is-going-so-far-whats-news-can-1019d7d2",
  "fav-vibro-161-222-333-444-555-1001-i-don-96c49c31",
  "check-my-porn-wheel-41583b84",
  "bunny-s-1b01335b",
  "i-m-gonna-poke-the-pussy-till-the-juices-3ad65e06",
  "multisquirt-girl-vibraciones-favoritas-1-3aff9a18",
  "riksy-outdoor-adventures-my-fav-111-222-edf8a6c7",
  "kitty-on-public-make-my-pussy-meow-lush-25ec7f47",
  "let-s-have-fun-vibes-my-favorite-vibrati-29fea2c6",
  "control-my-lush-domi-for-free-in-excluss-aa0b93a7",
  "weet-flirty-extra-naughty-4c474583",
  "kurwa-cherry-slut-in-here-200-is-favorit-d1a7db7e",
  "cock-tamer-riding-you-squirt-show-tease-c72c0383",
  "make-my-pussy-wet-for-u-feeling-horny-a0341c47",
  "hey-honey-i-am-currently-offline-you-can-12aa4307",
  "testing-2b201548",
  "drive-me-wet-11-22-77-111-222-777-1111-7-50db0131",
  "hi-everyone-welcome-to-my-room-my-fav-pa-acb344e8",
]);

export interface Trim {
  head: number;
  tail: number;
}

export function trimFor(videoId: string): Trim {
  return TRIMMED.has(videoId) ? { head: HEAD_SEC, tail: TAIL_SEC } : { head: 0, tail: 0 };
}

/** Length the viewer sees. */
export function shownLength(trim: Trim, durationSec: number): number {
  return Math.max(0, durationSec - trim.head - trim.tail);
}

/** File position where playback stops; Infinity for untrimmed videos. */
export function endAt(trim: Trim, durationSec: number): number {
  if (!trim.tail || !(durationSec > trim.head + trim.tail)) return Infinity;
  return durationSec - trim.tail - END_EDGE_SEC;
}

/** Saved position -> where to start. Before the intro or at the end means "from the start". */
export function startAt(trim: Trim, savedSec: number, durationSec: number): number {
  return savedSec < trim.head || savedSec >= endAt(trim, durationSec) - 1 ? trim.head : savedSec;
}
