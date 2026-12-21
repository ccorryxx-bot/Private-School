/** Two soft synthesized notes (no audio file). Sound is a bonus: it must never throw. */
let ctx: AudioContext | null = null;

/** Call from a touch handler: iOS WebViews only start audio inside a user gesture. */
export function primeChime(): void {
  try {
    ctx ??= new AudioContext();
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
  } catch {
    // no WebAudio: stay silent
  }
}

export function playChime(): void {
  primeChime();
  if (!ctx || ctx.state !== "running") return;
  for (const [freq, at] of [[660, 0], [990, 0.18]] as const) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const start = ctx.currentTime + at;
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.15, start + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.45);
    osc.connect(gain).connect(ctx.destination);
    osc.start(start);
    osc.stop(start + 0.5);
  }
}
