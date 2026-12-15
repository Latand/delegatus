"use client";

import type { LoopStartRequest, LoopTransport, LoopVoiceHandle } from "./ambientLoop";

/**
 * The ambient bed on a media element: the one transport iOS keeps sounding
 * while the phone is locked (#717).
 *
 * iOS interrupts a Web Audio context when Safari leaves the foreground, and a
 * looping `AudioBufferSourceNode` goes silent with it, while an `<audio>`
 * element that is already playing carries on through the lock screen exactly as
 * the call's own audio does. So during a call this element stands by, primed on
 * the gesture that started it and playing muted, and takes the bed over when the
 * page is hidden (`./lockScreenBed`). In the foreground the Web Audio bed stays
 * the one that sounds, on every device.
 *
 * Level. Where the element honours `volume`, every level change is a linear ramp
 * on the wall clock with the durations the loop controller asked for — the same
 * curve `linearRampToValueAtTime` draws, sampled every {@link RAMP_TICK_MS}. A
 * hidden page's timers may be held back; the level is computed from the clock,
 * so a late tick lands on the right value instead of drifting. Where `volume` is
 * locked (iPhone Safari ignores writes to it), the element plays a copy of the
 * track with the resting level baked into its samples, supplied by
 * {@link MediaElementLoopOptions.restingSource}; it is then either sounding at
 * that level or muted, and cannot duck.
 *
 * Everything degrades to `null` or a no-op, never an exception: a refused
 * `play()` leaves the voice wanting to play, and {@link recover} retries it on
 * the next lifecycle event.
 */

/** Minimal structural view of `HTMLAudioElement` actually used here. */
export interface MediaElementLike {
  src: string;
  loop: boolean;
  muted: boolean;
  volume: number;
  currentTime: number;
  readonly duration: number;
  readonly paused: boolean;
  preload: string;
  setAttribute(name: string, value: string): void;
  play(): Promise<void> | void;
  pause(): void;
}

export interface MediaElementClock {
  /** Milliseconds, monotonic enough for ramps. */
  now(): number;
  schedule(run: () => void, ms: number): number;
  cancel(handle: number): void;
}

export interface MediaElementLoopOptions {
  /** Creates the one element. `null` when there is no document. */
  createElement(): MediaElementLike | null;
  clock: MediaElementClock;
  /** The level the bed rests at with nobody speaking, for a locked-volume element. */
  restingGain(): number;
  /**
   * A source for `src` whose samples already carry `gain`, for an element whose
   * `volume` cannot be set. `null` when it cannot be made yet (the track has not
   * decoded); the element then refuses to take the bed.
   */
  restingSource?(src: string, gain: number): string | null;
}

export interface MediaElementLoopTransport extends LoopTransport {
  /**
   * Unlock the element inside a user gesture: start and stop it, muted, on
   * `primer` — a clip short enough that a tap never fetches the whole track.
   * iOS lets an element that a gesture has played be played again later
   * without one, whatever it is later pointed at, and including from a hidden
   * page. Safe to call on every gesture.
   */
  prime(primer: string): void;
  primed(): boolean;
  /** Whether this element honours `volume`; known once primed. */
  volumeAdjustable(): boolean;
  /**
   * Play muted, ready to take the bed, so the hand-over never has to start
   * playback from a hidden page. Answers whether the element is standing by.
   * A no-op while a voice owns the element.
   */
  standby(src: string): boolean;
  /** Stop standing by. Never touches a voice that owns the element. */
  rest(): void;
  /** Play again what the system paused (an interruption, a page restore). */
  recover(): void;
  /** Whether a voice currently owns the element (sounding, fading or parked). */
  busy(): boolean;
}

/** A 50 ms silent 8 kHz mono WAV: what a gesture plays to unlock the element. */
export const SILENT_PRIMER =
  "data:audio/wav;base64,UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YSAD" + "A".repeat(1070) + "==";

/** How often a volume ramp is sampled. */
export const RAMP_TICK_MS = 50;
/** The shortest ramp worth scheduling, as on the Web Audio side. */
const MIN_RAMP_SECONDS = 0.01;
/** A stop releases the element this long after its fade has reached zero. */
const STOP_TAIL_SECONDS = 0.05;

const clamp01 = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0);

export function createMediaElementLoopTransport(options: MediaElementLoopOptions): MediaElementLoopTransport {
  const { clock } = options;
  let element: MediaElementLike | null = null;
  let isPrimed = false;
  let adjustable = false;
  /** What the element should be doing; what it IS doing is `element.paused`. */
  let intent: "idle" | "standby" | "voice" = "idle";
  /** The source the element was last pointed at, as this module set it. */
  let loadedSrc = "";
  /** The voice that owns the element, if any; a newer start supersedes it. */
  let owner: { release(): void } | null = null;

  /* ---- the level, on the wall clock ---- */
  let from = 0;
  let to = 0;
  let rampStart = 0;
  let rampEnd = 0;
  let tick: number | null = null;

  const level = (): number => {
    const now = clock.now();
    if (now >= rampEnd) return to;
    if (now <= rampStart) return from;
    return from + (to - from) * ((now - rampStart) / (rampEnd - rampStart));
  };

  const applyLevel = (): void => {
    if (!element) return;
    const value = level();
    /* Standing by is silent whatever the level says. */
    if (intent === "standby") {
      element.muted = true;
      return;
    }
    if (adjustable) {
      try {
        element.volume = clamp01(value);
      } catch {
        /* a detached element */
      }
      element.muted = false;
    } else {
      /* Baked level: sounding or not, nothing between. Silent only once the
         fade that asked for silence has run. */
      element.muted = value <= 0;
    }
  };

  const stopTicking = (): void => {
    if (tick === null) return;
    clock.cancel(tick);
    tick = null;
  };

  const step = (): void => {
    tick = null;
    applyLevel();
    if (clock.now() < rampEnd) tick = clock.schedule(step, RAMP_TICK_MS);
  };

  const rampTo = (target: number, seconds: number): void => {
    const now = clock.now();
    from = level();
    to = Math.max(0, target);
    rampStart = now;
    rampEnd = now + Math.max(MIN_RAMP_SECONDS, seconds) * 1000;
    stopTicking();
    /* A rise on a baked element sounds at once; only silence waits for its fade. */
    if (!adjustable && to > 0) {
      from = to;
      rampEnd = now;
    }
    step();
  };

  const setLevelNow = (value: number): void => {
    stopTicking();
    from = to = Math.max(0, value);
    rampStart = rampEnd = clock.now();
  };

  const play = (): void => {
    if (!element) return;
    try {
      const result = element.play();
      /* A refusal leaves the intent standing; `recover` tries again. */
      if (result && typeof (result as Promise<void>).catch === "function") (result as Promise<void>).catch(() => undefined);
    } catch {
      /* the same */
    }
  };

  const pauseElement = (): void => {
    try {
      element?.pause();
    } catch {
      /* already paused */
    }
  };

  const duration = (): number => {
    const value = element?.duration ?? 0;
    return Number.isFinite(value) && value > 0 ? value : 0;
  };

  const wrap = (seconds: number): number => {
    const length = duration();
    return length > 0 ? ((seconds % length) + length) % length : Math.max(0, seconds);
  };

  /** The source this element plays `src` from: the track itself, or its baked copy. */
  const sourceFor = (src: string): string | null => {
    if (adjustable) return src;
    return options.restingSource?.(src, options.restingGain()) ?? null;
  };

  const point = (source: string): void => {
    if (!element || loadedSrc === source) return;
    element.src = source;
    loadedSrc = source;
  };

  const seek = (seconds: number): void => {
    if (!element) return;
    try {
      element.currentTime = wrap(seconds);
    } catch {
      /* before metadata some engines refuse; the track opens from the top */
    }
  };

  const transport: MediaElementLoopTransport = {
    prime(primer): void {
      if (isPrimed) return;
      element ??= options.createElement();
      if (!element) return;
      element.loop = true;
      element.preload = "auto";
      /* Inline, never the fullscreen player; both spellings for older WebKit. */
      element.setAttribute("playsinline", "");
      element.setAttribute("webkit-playsinline", "");
      try {
        element.volume = 0.5;
        adjustable = Math.abs(element.volume - 0.5) < 0.01;
        element.volume = 1;
      } catch {
        adjustable = false;
      }
      element.muted = true;
      if (!loadedSrc) {
        element.src = primer;
        loadedSrc = primer;
      }
      /* The start and stop are what a gesture unlocks; they make no sound. */
      play();
      if (intent === "idle") pauseElement();
      isPrimed = true;
    },

    primed: () => isPrimed,
    volumeAdjustable: () => adjustable,

    standby(src): boolean {
      if (!element || !isPrimed) return false;
      if (intent === "voice") return false;
      const source = sourceFor(src);
      if (!source) return false;
      point(source);
      setLevelNow(0);
      element.muted = true;
      intent = "standby";
      if (element.paused) play();
      return true;
    },

    rest(): void {
      if (intent !== "standby") return;
      intent = "idle";
      pauseElement();
    },

    recover(): void {
      if (!element || intent === "idle") return;
      applyLevel();
      if (element.paused) play();
    },

    busy: () => intent === "voice",

    start(request: LoopStartRequest): LoopVoiceHandle | null {
      if (!element || !isPrimed) return null;
      const source = sourceFor(request.src);
      if (!source) return null;
      owner?.release();
      point(source);
      seek(request.offsetSeconds ?? 0);
      intent = "voice";
      setLevelNow(request.gain);
      applyLevel();
      if (element.paused) play();

      let released = false;
      let stopping = false;
      let park: number | null = null;
      let parkEndsAt = 0;
      let retained = 0;
      const self = {
        release(): void {
          if (released) return;
          released = true;
          if (park !== null) clock.cancel(park);
          park = null;
          if (owner === self) owner = null;
        },
      };
      owner = self;
      const finish = (): void => {
        const mine = owner === self;
        self.release();
        if (!mine) return;
        intent = "idle";
        stopTicking();
        pauseElement();
      };
      const parking = (): boolean => park !== null && clock.now() < parkEndsAt;

      return {
        rampTo(target, seconds): void {
          if (released || park !== null) return;
          rampTo(target, seconds);
        },
        pause(seconds): number {
          if (released || park !== null) return retained;
          const fade = Math.max(MIN_RAMP_SECONDS, seconds);
          /* Where the fade ENDS is where the track resumes, as on Web Audio. */
          retained = wrap((element?.currentTime ?? 0) + fade);
          rampTo(0, fade);
          parkEndsAt = clock.now() + fade * 1000;
          park = clock.schedule(finish, fade * 1000);
          return retained;
        },
        resume(): boolean {
          if (released) return false;
          if (park === null) return true;
          if (!parking()) {
            finish();
            return false;
          }
          clock.cancel(park);
          park = null;
          return true;
        },
        stop(seconds): void {
          if (released || stopping) return;
          stopping = true;
          if (park !== null) clock.cancel(park);
          const fade = Math.max(MIN_RAMP_SECONDS, seconds);
          rampTo(0, fade);
          park = clock.schedule(finish, (fade + STOP_TAIL_SECONDS) * 1000);
          parkEndsAt = 0;
        },
        position(): number {
          return wrap(element?.currentTime ?? 0);
        },
      };
    },
  };
  return transport;
}
