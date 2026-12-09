/**
 * How long dictation keeps audio the provider has not confirmed yet, and the
 * buffer that follows from it. Pure, so the server's diagnostics schema and
 * the browser recorder size the same buffer from the same numbers.
 */

/** Total time a dropped or stalled connection is retried before dictation stops. */
export const DICTATION_RECONNECT_MS = 90_000;
/** Waits between reconnect attempts; the last value repeats until the budget is spent. */
export const DICTATION_RECONNECT_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000];
/** Audio held before the provider confirms it while the connection is healthy:
 * one live utterance still waiting for its endpoint, or one batch segment. */
export const DICTATION_UNCONFIRMED_SECONDS = 60;
/** The longest single attempt that can still be running when the budget runs
 * out: a batch segment upload. A live connect has a shorter deadline. */
export const DICTATION_ATTEMPT_MS = 30_000;
/** Seconds of audio the buffer holds: the unconfirmed audio at the moment of
 * the drop, the whole retry budget and the last attempt's deadline. */
export const DICTATION_BUFFER_SECONDS = DICTATION_UNCONFIRMED_SECONDS + (DICTATION_RECONNECT_MS + DICTATION_ATTEMPT_MS) / 1000;
/** The recorder keeps 16-bit mono PCM: two bytes per sample. */
export const DICTATION_BYTES_PER_SAMPLE = 2;
/** The highest sample rate the diagnostics accept from a browser. */
export const DICTATION_MAX_SAMPLE_RATE = 384_000;
/** The sample rate the batch route receives; higher capture rates are averaged down to it. */
export const DICTATION_UPLOAD_SAMPLE_RATE = 16_000;

/** Samples the buffer holds at this capture rate, for the whole retry span. */
export function dictationBufferSamples(sampleRate: number): number {
  return Math.ceil(Math.max(1, sampleRate) * DICTATION_BUFFER_SECONDS);
}

/** Wait before reconnect attempt `attempt` (0-based), clipped to the budget left. */
export function reconnectDelay(attempt: number, remainingMs: number): number {
  const delays = DICTATION_RECONNECT_DELAYS_MS;
  return Math.max(0, Math.min(delays[Math.min(attempt, delays.length - 1)], remainingMs));
}

/**
 * The sample offset, inside [from, to), of the middle of the quietest window
 * (the least summed amplitude), so a batch segment ends in a pause when the
 * speaker left one. Offsets count from the first sample of `chunks`.
 */
export function quietestCut(chunks: readonly Int16Array[], from: number, to: number, window: number): number {
  const size = Math.max(1, Math.floor(window));
  let best = to;
  let bestEnergy = Number.POSITIVE_INFINITY;
  let offset = 0;
  let windowStart = from;
  let energy = 0;
  for (const chunk of chunks) {
    const end = offset + chunk.length;
    if (end <= windowStart) { offset = end; continue; }
    for (let index = Math.max(0, windowStart - offset); index < chunk.length; index++) {
      const at = offset + index;
      if (at >= to) return best;
      energy += Math.abs(chunk[index]);
      if (at - windowStart + 1 === size) {
        if (energy < bestEnergy) { bestEnergy = energy; best = windowStart + Math.floor(size / 2); }
        windowStart += size;
        energy = 0;
      }
    }
    offset = end;
  }
  return best;
}
