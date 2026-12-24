/** Soft sine notes as [frequency, onset, duration], times in seconds. */
function playNotes(ctx: AudioContext, notes: readonly (readonly [number, number, number])[]): void {
  const now = ctx.currentTime;
  for (const [freq, onset, dur] of notes) {
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.value = freq;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now + onset);
    g.gain.exponentialRampToValueAtTime(0.18, now + onset + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, now + onset + dur);
    osc.connect(g).connect(ctx.destination);
    osc.start(now + onset);
    osc.stop(now + onset + dur);
  }
}

/** A short fanfare for finishing a review, in the same voice as the chime.
 * Starts late enough not to land on top of the last card's own sound. */
export function playYaySound(ctx: AudioContext): void {
  try {
    playNotes(ctx, [[523.25, 0.25, 0.14], [659.25, 0.35, 0.14], [783.99, 0.45, 0.14], [1046.5, 0.55, 0.5]]);
  } catch { /* no audio, no matter */ }
}

/**
 * The review feedback sounds, shared by the review view and audio review so
 * both sound identical. Oscillator-based, no assets.
 * Correct: two-note rising chime. Incorrect: low square-wave buzz.
 * Returns how long the sound lasts, in ms, for callers that sequence audio.
 */
export function playFeedbackSound(ctx: AudioContext, correct: boolean): number {
  try {
    const now = ctx.currentTime;
    if (correct) {
      playNotes(ctx, [[523.25, 0, 0.12], [783.99, 0.06, 0.18]]);
      return 240;
    }
    const dur = 0.12;
    const osc = ctx.createOscillator();
    osc.type = "square";
    osc.frequency.value = 220;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.25, now + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + dur);
    return 120;
  } catch {
    return 0;
  }
}
