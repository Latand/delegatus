/*
 * The short sounds that mark a voice session connecting and disconnecting (item 5 of
 * docs/design/voice-delegatus-live-feedback.md), and a timer coming up (docs/design/voice-timers.md). Sine tones through
 * one gain, made by the page itself: no file, no fetch, no decoding. They play on the tab's one shared audio
 * graph (docs/design/voice-hands-free-mode.md §3.2) as one-shot call sounds: at once, with the frequencies and
 * gain below. A cue is best effort and never fails a session, and the header's sound switch governs it.
 */

import { playCallTones, prepareCallAudio } from "@/lib/audio/app";
import type { CallTonesRequest } from "@/lib/audio/cuePlayer";

export const CUE_TONES = { low: 660, high: 990 } as const;
/** Three steps up, so a timer never sounds like a call connecting or dropping. */
export const TIMER_CUE_TONES = [880, 1108, 1319] as const;
/** The reconnect tick: one low, almost inaudible note. */
export const TICK_CUE_TONES = [660] as const;
/** The give-up fall. */
export const GIVE_UP_CUE_TONES = [990, 825, 660] as const;
/** Quiet: well under the voice. */
export const CUE_PEAK_GAIN = 0.05;
export const TICK_PEAK_GAIN = 0.012;
export const CUE_TONE_SECONDS = 0.07;
export const CUE_GAP_SECONDS = 0.02;
export const CUE_ATTACK_SECONDS = 0.008;

export interface CompanionCues {
  /** On the Talk tap, the user activation the browser needs: wakes the shared audio graph. */
  prepare(): void;
  connect(): void;
  disconnect(): void;
  /** A voice timer came up during the call. */
  timer(): void;
  tick?(): void;
  giveUp?(): void;
  /** The call's page is going away. The graph is shared and stays. */
  dispose(): void;
}

/** One call sound: these frequencies at this peak, with the envelope every cue shares. */
export function callTones(frequencies: readonly number[], peak: number = CUE_PEAK_GAIN): CallTonesRequest {
  return { frequencies, peak, toneSeconds: CUE_TONE_SECONDS, gapSeconds: CUE_GAP_SECONDS, attackSeconds: CUE_ATTACK_SECONDS };
}

export function createBrowserCues(
  play: (request: CallTonesRequest) => unknown = playCallTones,
  prepare: () => void = prepareCallAudio,
): CompanionCues {
  const sound = (frequencies: readonly number[], peak?: number) => {
    try { play(callTones(frequencies, peak)); } catch { /* silence is the fallback */ }
  };
  return {
    prepare() { try { prepare(); } catch { /* the first cue retries */ } },
    connect() { sound([CUE_TONES.low, CUE_TONES.high]); },
    disconnect() { sound([CUE_TONES.high, CUE_TONES.low]); },
    timer() { sound(TIMER_CUE_TONES); },
    tick() { sound(TICK_CUE_TONES, TICK_PEAK_GAIN); },
    giveUp() { sound(GIVE_UP_CUE_TONES); },
    dispose() { /* nothing is owned: the tones play on the tab's shared graph */ },
  };
}
