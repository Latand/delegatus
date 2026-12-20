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
 * so a late tick lands on the right value instead of drifting.
 *
 * Where `volume` is locked (iPhone Safari ignores writes to it) but `muted` is
 * honoured, the level is a LADDER: one element per rung, each playing its own
 * copy of the track with that rung's level baked into the samples
 * ({@link MediaElementLoopOptions.restingSources}), all looping in step. Only the
 * rung nearest the wanted level is unmuted, so a duck is a switch to a lower
 * rung and a fade walks down the rungs until it reaches silence. That is a
 * stepped fade, not a smooth one: the number of rungs is its resolution.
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
  /** Creates an element. `null` when there is no document. Called once per rung on a locked-volume device. */
  createElement(): MediaElementLike | null;
  clock: MediaElementClock;
  /** The level the bed rests at with nobody speaking, for a locked-volume element. */
  restingGain(): number;
  /**
   * The rungs of a locked-volume element's ladder, as fractions of
   * {@link restingGain}, loudest first. The first is the resting level itself.
   * Default `[1]`: one rung, no ducking.
   */
  levelRungs?: readonly number[];
  /**
   * One source per entry of `gains`, each the track with that gain already in
   * its samples, for elements whose `volume` cannot be set. `null` when they
   * cannot be made yet (the track has not decoded); the element then refuses to
   * take the bed.
   */
  restingSources?(src: string, gains: readonly number[]): readonly string[] | null;
  /** An element has moved off `source`: whoever made it may now let it go. */
  released?(source: string): void;
}

export interface MediaElementLoopTransport extends LoopTransport {
  /**
   * Unlock the element(s) inside a user gesture: start and stop each, muted, on
   * `primer` — a clip short enough that a tap never fetches the whole track.
   * iOS lets an element that a gesture has played be played again later
   * without one, whatever it is later pointed at, and including from a hidden
   * page. Safe to call on every gesture: an element the platform refused is
   * tried again, one that played is left alone. Resolves once every element has
   * answered, with whether all of them are unlocked.
   */
  prime(primer: string): Promise<boolean>;
  /** Whether a gesture has unlocked every element. */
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
/** Rungs that drift further than this from the first are pulled back into step. */
const MAX_RUNG_DRIFT_SECONDS = 0.12;

const clamp01 = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0);

/** One element of the ladder; a volume-adjustable device has exactly one. */
interface Rung {
  element: MediaElementLike;
  /** A gesture's `play()` was accepted on it. */
  primed: boolean;
  pending: Promise<boolean> | null;
  loadedSrc: string;
}

/** Whether a `play()` rejection means the platform took the play and then cut it short. */
const interrupted = (error: unknown): boolean => (error as { name?: string } | null)?.name === "AbortError";

export function createMediaElementLoopTransport(options: MediaElementLoopOptions): MediaElementLoopTransport {
  const { clock } = options;
  const fractions = (options.levelRungs?.length ? [...options.levelRungs] : [1]).sort((a, b) => b - a);
  const rungs: Rung[] = [];
  let adjustable = false;
  /** What the element should be doing; what it IS doing is `element.paused`. */
  let intent: "idle" | "standby" | "voice" = "idle";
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

  /** The rung's own gain, absolute. */
  const rungGains = (): number[] => {
    const resting = Math.max(0, options.restingGain());
    return fractions.slice(0, rungs.length).map((fraction) => resting * fraction);
  };

  /** The rung nearest `value`, or -1 when `value` is closer to silence than to the quietest rung. */
  const rungFor = (value: number): number => {
    const gains = rungGains();
    if (value <= 0 || gains.length === 0) return -1;
    const quietest = gains[gains.length - 1];
    if (value < quietest / 2) return -1;
    let best = 0;
    for (let index = 1; index < gains.length; index += 1) {
      if (Math.abs(gains[index] - value) < Math.abs(gains[best] - value)) best = index;
    }
    return best;
  };

  const duration = (): number => {
    const value = rungs[0]?.element.duration ?? 0;
    return Number.isFinite(value) && value > 0 ? value : 0;
  };

  const wrap = (seconds: number): number => {
    const length = duration();
    return length > 0 ? ((seconds % length) + length) % length : Math.max(0, seconds);
  };

  /** Pull the sounding rung back into step with the first when it has drifted. */
  const align = (rung: Rung): void => {
    const first = rungs[0];
    if (!first || rung === first || first.element.paused || rung.element.paused) return;
    const length = duration();
    if (length <= 0) return;
    const gap = Math.abs(wrap(rung.element.currentTime) - wrap(first.element.currentTime));
    if (Math.min(gap, length - gap) <= MAX_RUNG_DRIFT_SECONDS) return;
    try {
      rung.element.currentTime = wrap(first.element.currentTime);
    } catch {
      /* the next tick tries again */
    }
  };

  const applyLevel = (): void => {
    if (rungs.length === 0) return;
    /* Standing by is silent whatever the level says. */
    if (intent === "standby") {
      for (const rung of rungs) rung.element.muted = true;
      return;
    }
    const value = level();
    if (adjustable) {
      try {
        rungs[0].element.volume = clamp01(value);
      } catch {
        /* a detached element */
      }
      rungs[0].element.muted = false;
      return;
    }
    /* Locked volume: whichever rung is nearest sounds and the rest are muted.
       The one that is about to sound is unmuted first, so a switch has no gap. */
    const sounding = rungFor(value);
    if (sounding >= 0) {
      align(rungs[sounding]);
      rungs[sounding].element.muted = false;
    }
    rungs.forEach((rung, index) => {
      if (index !== sounding) rung.element.muted = true;
    });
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
    step();
  };

  const setLevelNow = (value: number): void => {
    stopTicking();
    from = to = Math.max(0, value);
    rampStart = rampEnd = clock.now();
  };

  /** Play one element; resolves whether the platform took the play. */
  const attempt = (element: MediaElementLike): Promise<boolean> => {
    try {
      const result = element.play();
      if (!result || typeof (result as Promise<void>).then !== "function") return Promise.resolve(true);
      /* A play cut short by a pause or a new source was accepted first. */
      return (result as Promise<void>).then(
        () => true,
        (error: unknown) => interrupted(error),
      );
    } catch {
      return Promise.resolve(false);
    }
  };

  /** A refusal leaves the intent standing; `recover` tries again. */
  const playAll = (): void => {
    for (const rung of rungs) {
      if (rung.element.paused) void attempt(rung.element);
    }
  };

  const pauseAll = (): void => {
    for (const rung of rungs) {
      try {
        rung.element.pause();
      } catch {
        /* already paused */
      }
    }
  };

  const point = (rung: Rung, source: string): void => {
    if (rung.loadedSrc === source) return;
    const previous = rung.loadedSrc;
    rung.element.src = source;
    rung.loadedSrc = source;
    if (previous) options.released?.(previous);
  };

  const seek = (seconds: number): void => {
    const target = wrap(seconds);
    for (const rung of rungs) {
      try {
        rung.element.currentTime = target;
      } catch {
        /* before metadata some engines refuse; the track opens from the top */
      }
    }
  };

  /** The sources the rungs play `src` from: the track itself, or its baked copies. */
  const sourcesFor = (src: string): readonly string[] | null => {
    if (adjustable) return [src];
    const sources = options.restingSources?.(src, rungGains());
    return sources && sources.length === rungs.length && sources.every((source) => Boolean(source)) ? sources : null;
  };

  const configure = (element: MediaElementLike): void => {
    element.loop = true;
    element.preload = "auto";
    /* Inline, never the fullscreen player; both spellings for older WebKit. */
    element.setAttribute("playsinline", "");
    element.setAttribute("webkit-playsinline", "");
    element.muted = true;
  };

  const build = (): void => {
    if (rungs.length > 0) return;
    const first = options.createElement();
    if (!first) return;
    configure(first);
    try {
      first.volume = 0.5;
      adjustable = Math.abs(first.volume - 0.5) < 0.01;
      first.volume = 1;
    } catch {
      adjustable = false;
    }
    rungs.push({ element: first, primed: false, pending: null, loadedSrc: "" });
    if (adjustable) return;
    for (let index = 1; index < fractions.length; index += 1) {
      const extra = options.createElement();
      if (!extra) break;
      configure(extra);
      rungs.push({ element: extra, primed: false, pending: null, loadedSrc: "" });
    }
  };

  const primeRung = (rung: Rung, primer: string): Promise<boolean> => {
    if (rung.primed) return Promise.resolve(true);
    if (rung.pending) return rung.pending;
    rung.element.muted = true;
    if (!rung.loadedSrc) point(rung, primer);
    /* The start and stop are what a gesture unlocks; they make no sound. The
       stop waits for the answer: a pause before it would cut the play short. */
    const pending = attempt(rung.element).then((accepted) => {
      rung.pending = null;
      rung.primed = accepted;
      if (intent === "idle") {
        try {
          rung.element.pause();
        } catch {
          /* already paused */
        }
      }
      return accepted;
    });
    rung.pending = pending;
    return pending;
  };

  const transport: MediaElementLoopTransport = {
    prime(primer): Promise<boolean> {
      build();
      if (rungs.length === 0) return Promise.resolve(false);
      return Promise.all(rungs.map((rung) => primeRung(rung, primer))).then((all) => all.every(Boolean));
    },

    primed: () => rungs.length > 0 && rungs.every((rung) => rung.primed),
    volumeAdjustable: () => adjustable,

    standby(src): boolean {
      if (!transport.primed()) return false;
      if (intent === "voice") return false;
      const sources = sourcesFor(src);
      if (!sources) return false;
      rungs.forEach((rung, index) => point(rung, sources[index]));
      setLevelNow(0);
      for (const rung of rungs) rung.element.muted = true;
      intent = "standby";
      playAll();
      return true;
    },

    rest(): void {
      if (intent !== "standby") return;
      intent = "idle";
      pauseAll();
    },

    recover(): void {
      if (rungs.length === 0 || intent === "idle") return;
      applyLevel();
      playAll();
    },

    busy: () => intent === "voice",

    start(request: LoopStartRequest): LoopVoiceHandle | null {
      if (!transport.primed()) return null;
      const sources = sourcesFor(request.src);
      if (!sources) return null;
      owner?.release();
      rungs.forEach((rung, index) => point(rung, sources[index]));
      seek(request.offsetSeconds ?? 0);
      intent = "voice";
      setLevelNow(request.gain);
      applyLevel();
      playAll();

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
        pauseAll();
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
          retained = wrap((rungs[0]?.element.currentTime ?? 0) + fade);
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
          return wrap(rungs[0]?.element.currentTime ?? 0);
        },
      };
    },
  };
  return transport;
}
