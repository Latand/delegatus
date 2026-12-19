"use client";

import type { LoopTransport, LoopVoiceHandle } from "./ambientLoop";
import type { CallTonesRequest, CueTransport, CueVoiceHandle, EventVoiceHandle } from "./cuePlayer";
import { playSlice, playSound, soundGraphFor, type PlaySliceOptions, type SoundId } from "./synth";

/**
 * The one real audio backend: decoded buffers on the Web Audio clock.
 *
 * Why buffers and not `<audio>` elements:
 *
 * - the ambient bed must loop with NO seam. An `AudioBufferSourceNode` with
 *   `loop` + `loopStart`/`loopEnd` wraps inside the audio thread on the sample
 *   clock. Re-triggering on `ended`, or scheduling the next pass from a timer,
 *   both put a main-thread hop between the last sample and the first — that hop
 *   is the click. Neither appears here, and `onended` is deliberately left unset
 *   on the loop voice. `pause` does release its node, and the resume builds a
 *   new one — but only across a stretch that has already faded to silence, and
 *   it opens at the position the parked voice reported, so the operator hears a
 *   continuation rather than the same opening again;
 * - fades and ducks have to be ramps on the same clock. `AudioParam`
 *   `linearRampToValueAtTime` is sample-accurate; stepping `.volume` from a
 *   `setInterval` is not, and the steps are audible;
 * - cues need stereo placement, which the pane geometry already computes;
 * - the sound map's event sounds are synthesized on the same context, through
 *   one graph with a typing bus, an event bus and a limiter (`./synth`), so a
 *   typing slice and an event sound share the duck and the limiter.
 *
 * The one exception is an iPhone under the lock screen, where iOS interrupts
 * this context: there the call's bed is carried by a media element for as long
 * as the page is hidden (`./lockScreenBed`, `./mediaElementLoop`).
 *
 * Everything degrades to `null` — never an exception, never a log line. A locked
 * context (autoplay policy) and an undecoded buffer are the same answer to the
 * caller: not now.
 */

/** Minimal structural view of the Web Audio surface actually used here. */
export interface AudioBufferLike {
  duration: number;
}

export interface AudioParamLike {
  value: number;
  cancelScheduledValues(when: number): void;
  setValueAtTime(value: number, when: number): void;
  linearRampToValueAtTime(value: number, when: number): void;
}

export interface AudioNodeLike {
  connect(destination: never): unknown;
}

export interface GainNodeLike {
  gain: AudioParamLike;
  connect(destination: never): unknown;
}

export interface BufferSourceLike {
  buffer: AudioBufferLike | null;
  loop: boolean;
  loopStart: number;
  loopEnd: number;
  connect(destination: never): unknown;
  /** `offset` is where in the buffer playback begins — how a parked loop
      resumes at the position it was paused at. */
  start(when?: number, offset?: number): void;
  stop(when?: number): void;
}

export interface AudioContextLike {
  state: string;
  currentTime: number;
  destination: unknown;
  resume(): Promise<void>;
  createBufferSource(): BufferSourceLike;
  createGain(): GainNodeLike;
  decodeAudioData(data: ArrayBuffer): Promise<AudioBufferLike>;
}

/**
 * The one thing here that has to happen LATER: releasing a parked node.
 *
 * A park stays audible for its whole fade, so the node may only be stopped once
 * the fade has run — and a call that ends inside that window has to be able to
 * call the release off and return to the very same voice. An audio-clock
 * `stop(when)` cannot be taken back, so the release rides an ordinary timer,
 * which can. Precision does not matter: by the time it fires, the node is
 * silent.
 */
export interface TransportTimers {
  schedule(run: () => void, ms: number): number;
  cancel(handle: number): void;
}

const REAL_TIMERS: TransportTimers = {
  schedule: (run, ms) => setTimeout(run, ms) as unknown as number,
  cancel: (handle) => clearTimeout(handle),
};

/**
 * The synthesis side of the cue transport: the graph of one context, a typing
 * slice on its typing bus, an event sound on its event bus. Injectable so the
 * transport's own tests run on a fake context.
 */
export interface CueEngine {
  /** Context time before which nothing should be scheduled (the limiter settles). */
  settledAt(context: AudioContextLike): number;
  slice(context: AudioContextLike, buffer: AudioBufferLike, options: PlaySliceOptions): { stop(): void; onEnded(run: () => void): void };
  sound(context: AudioContextLike, id: SoundId, options: { at: number; volume: number; pan: number; batch: number }): { cut(at: number): void };
  /** One run of call tones, scheduled from the context's current time. */
  tones(context: AudioContextLike, request: CallTonesRequest): void;
}

/** The floor of a tone's envelope: an exponential ramp cannot reach zero. */
const TONE_FLOOR = 0.0001;

/** The real engine: the context's one {@link soundGraphFor} graph. */
export function synthCueEngine(): CueEngine {
  const graphOf = (context: AudioContextLike) => soundGraphFor(context as unknown as BaseAudioContext);
  return {
    settledAt: (context) => graphOf(context).settledAt,
    slice(context, buffer, options) {
      const node = playSlice(graphOf(context), buffer as AudioBuffer, options);
      return {
        stop: () => node.stop(),
        onEnded: (run) => { node.onended = () => run(); },
      };
    },
    sound(context, id, options) {
      const playing = playSound(graphOf(context), id, options);
      return { cut: (at) => playing.cut(at) };
    },
    tones(context, request) {
      const audio = context as unknown as BaseAudioContext;
      const gain = audio.createGain();
      gain.connect(audio.destination);
      const begin = audio.currentTime;
      request.frequencies.forEach((frequency, index) => {
        const at = begin + index * (request.toneSeconds + request.gapSeconds);
        const oscillator = audio.createOscillator();
        oscillator.type = "sine";
        oscillator.frequency.value = frequency;
        oscillator.connect(gain);
        gain.gain.setValueAtTime(TONE_FLOOR, at);
        gain.gain.linearRampToValueAtTime(request.peak, at + request.attackSeconds);
        gain.gain.exponentialRampToValueAtTime(TONE_FLOOR, at + request.toneSeconds);
        oscillator.start(at);
        oscillator.stop(at + request.toneSeconds + 0.01);
      });
    },
  };
}

export interface WebAudioTransports {
  cues: CueTransport;
  loop: LoopTransport;
  /** Decode assets ahead of the first event, so the first cue is not the one
      that pays for the fetch. Safe to call repeatedly. */
  warm(sources: readonly string[]): void;
  /** The decoded buffer for `src`, once it has decoded. */
  decoded(src: string): AudioBufferLike | null;
  /** Test/teardown seam: forget every decoded buffer. */
  reset(): void;
}

/** The shortest ramp worth scheduling; below this the ear hears a step. */
const MIN_RAMP_SECONDS = 0.01;

/**
 * One gain node's level, as THIS module commanded it.
 *
 * A ramp has to start from the level that is currently sounding, and the graph
 * is the wrong place to ask for it. Every ramp begins by cancelling what was
 * scheduled, and `cancelScheduledValues(t)` drops the events at `t` as well —
 * including the one that established the starting level a moment earlier, in the
 * same tick. Reading `AudioParam.value` back after that answers from a timeline
 * with nothing left on it: the param's own 1.0 default. That is how a bed asked
 * to open in silence opened at full volume and slid down to its level (#728).
 *
 * So the level is kept here instead, on the audio clock. A start value, a target
 * and the window between them are all it takes to know what is sounding at any
 * instant, and none of it can be erased by a cancel.
 */
interface Level {
  /** Ramp to `target` over `seconds`, from whatever is sounding now. */
  rampTo(target: number, seconds: number): void;
}

function createLevel(context: AudioContextLike, param: AudioParamLike, initial: number): Level {
  let from = initial;
  let to = initial;
  let startedAt = context.currentTime;
  let endsAt = context.currentTime;

  /** The level right now, interpolated across a ramp in flight. */
  const current = (): number => {
    const now = context.currentTime;
    if (now >= endsAt) return to;
    if (now <= startedAt) return from;
    return from + (to - from) * ((now - startedAt) / (endsAt - startedAt));
  };

  return {
    rampTo(target, seconds): void {
      const now = context.currentTime;
      const value = current();
      const ends = now + Math.max(MIN_RAMP_SECONDS, seconds);
      param.cancelScheduledValues(now);
      /* Re-anchored at the known level, which is also what puts the opening
         silence back on the timeline after the cancel above took it off. */
      param.setValueAtTime(value, now);
      param.linearRampToValueAtTime(target, ends);
      from = value;
      to = target;
      startedAt = now;
      endsAt = ends;
    },
  };
}

export function createWebAudioTransports(
  getContext: () => AudioContextLike | null,
  fetchFn: typeof fetch | null = typeof fetch === "function" ? fetch : null,
  timers: TransportTimers = REAL_TIMERS,
  engine: CueEngine = synthCueEngine(),
): WebAudioTransports {
  const buffers = new Map<string, AudioBufferLike>();
  /** A source that failed to fetch or decode is never retried: a 404 asset
      would otherwise re-request on every single event. */
  const failed = new Set<string>();
  const loading = new Set<string>();

  const ensureBuffer = (context: AudioContextLike, src: string): AudioBufferLike | null => {
    const ready = buffers.get(src);
    if (ready) return ready;
    if (failed.has(src) || loading.has(src) || !fetchFn) return null;
    loading.add(src);
    void (async () => {
      try {
        const response = await fetchFn(src);
        if (!response.ok) throw new Error(`asset ${response.status}`);
        buffers.set(src, await context.decodeAudioData(await response.arrayBuffer()));
      } catch {
        failed.add(src);
      } finally {
        loading.delete(src);
      }
    })();
    return null;
  };

  /** The context, if it will play right now. Kicks a resume and a decode
      otherwise, so the NEXT event lands. */
  const playable = (src: string): { context: AudioContextLike; buffer: AudioBufferLike } | null => {
    const context = getContext();
    if (!context) return null;
    if (context.state !== "running") {
      void context.resume().catch(() => undefined);
      ensureBuffer(context, src);
      return null;
    }
    const buffer = ensureBuffer(context, src);
    return buffer ? { context, buffer } : null;
  };

  /** The context, if it will play right now. Kicks a resume otherwise. */
  const running = (): AudioContextLike | null => {
    const context = getContext();
    if (!context) return null;
    if (context.state !== "running") {
      void context.resume().catch(() => undefined);
      return null;
    }
    return context;
  };

  return {
    cues: {
      startTyping(request): CueVoiceHandle | null {
        const ready = playable(request.src);
        if (!ready) return null;
        try {
          const { context, buffer } = ready;
          const at = Math.max(context.currentTime, engine.settledAt(context)) + Math.max(0, request.delaySeconds);
          const voice = engine.slice(context, buffer, { at, gain: request.gain, pan: request.pan, distant: request.distant });
          /* A slice is one-shot: its end is how the player learns a voice
             freed up. (The LOOP voice never sets this — see the file header.) */
          voice.onEnded(request.onEnded);
          return {
            stop() {
              try {
                voice.stop();
              } catch {
                /* already finished */
              }
            },
          };
        } catch {
          return null;
        }
      },

      startEvent(request): EventVoiceHandle | null {
        const context = running();
        if (!context) return null;
        try {
          const at = Math.max(context.currentTime, engine.settledAt(context));
          const playing = engine.sound(context, request.sound, { at, volume: request.volume, pan: request.pan, batch: request.batch });
          return {
            cut() {
              try {
                playing.cut(Math.max(at, context.currentTime));
              } catch {
                /* the graph is gone */
              }
            },
          };
        } catch {
          return null;
        }
      },

      startTones(request): boolean {
        const context = getContext();
        if (!context) return false;
        /* A call sound scheduled on a context still waking up sounds as soon as it
           runs, which is how the companion's own context behaved. */
        if (context.state !== "running") void context.resume().catch(() => undefined);
        try {
          engine.tones(context, request);
          return true;
        } catch {
          return false;
        }
      },
    },

    loop: {
      start(request): LoopVoiceHandle | null {
        const ready = playable(request.src);
        if (!ready) return null;
        try {
          const { context, buffer } = ready;
          const source = context.createBufferSource();
          source.buffer = buffer;
          /* Gapless by construction: the wrap happens on the audio thread at
             `loopEnd`, with no main-thread hop between passes. */
          source.loop = true;
          source.loopStart = 0;
          source.loopEnd = buffer.duration;
          const gain = context.createGain();
          /* The level is settled BEFORE the node is started below, and it is
             settled in both places that can answer for it: on the param, and in
             the level that every later ramp anchors from. Neither the graph nor
             this module can report the bed as louder than it was asked to open. */
          gain.gain.value = request.gain;
          const level = createLevel(context, gain.gain, request.gain);
          source.connect(gain as never);
          gain.connect(context.destination as never);
          /* Where this pass opens. A resumed bed carries the position its
             predecessor was parked at, so the operator hears a continuation and
             not the same eight bars again. */
          const duration = buffer.duration > 0 ? buffer.duration : 0;
          const offset = duration > 0 ? Math.max(0, request.offsetSeconds ?? 0) % duration : 0;
          const openedAt = context.currentTime;
          source.start(openedAt, offset);
          /** The node is gone: nothing can be ramped, resumed or heard again. */
          let released = false;
          /** A park in flight — the node is fading but still audible. */
          let park: number | null = null;
          /**
           * When that fade ends, ON THE AUDIO CLOCK.
           *
           * The timer below only carries out the release; this is what DECIDES
           * whether the park is over. The two clocks disagree whenever the page
           * is throttled — a hidden tab's timers are held back while the audio
           * thread keeps running — and only one of them can be right about
           * whether the bed is still sounding. It is this one: the fade, the
           * position and the silence are all on it.
           */
          let parkEndsAt = 0;
          /** Where the parked track will be picked up from. */
          let retained = 0;
          /** How far into the track playback has got, wrapped at the loop. */
          const at = (seconds: number): number => (duration > 0 ? seconds % duration : 0);
          const position = (): number => at(offset + Math.max(0, context.currentTime - openedAt));
          const cancelPark = (): void => {
            if (park === null) return;
            timers.cancel(park);
            park = null;
          };
          const release = (): void => {
            cancelPark();
            released = true;
            try {
              source.stop();
            } catch {
              /* already stopped */
            }
          };
          /** A park is still takeable only while its fade has not run out. */
          const parking = (): boolean => park !== null && context.currentTime < parkEndsAt;
          return {
            rampTo(target, seconds) {
              if (released) return;
              level.rampTo(Math.max(0, target), seconds);
            },
            pause(seconds) {
              if (released || park !== null) return retained;
              const fade = Math.max(MIN_RAMP_SECONDS, seconds);
              /* The bed plays through its whole fade, so the position to come
                 back to is where the fade ENDS. Retaining where it began would
                 replay the fade — the same seconds twice, every call. */
              retained = at(position() + fade);
              level.rampTo(0, fade);
              /* And the node lives until then, so a call that ends inside the
                 fade can take the park back instead of stacking a second voice
                 on top of one that is still sounding. */
              parkEndsAt = context.currentTime + fade;
              park = timers.schedule(release, fade * 1000);
              return retained;
            },
            resume() {
              if (released) return false;
              if (park === null) return true;
              /* The fade has run out: this voice is silent and has played on
                 past the position anybody retained, so it is NOT the voice to
                 come back to however late its release timer is. Finish the park
                 here and make the caller open a fresh one at that position. */
              if (!parking()) {
                release();
                return false;
              }
              cancelPark();
              return true;
            },
            position() {
              return position();
            },
            stop(seconds) {
              if (released) return;
              cancelPark();
              released = true;
              const fade = Math.max(MIN_RAMP_SECONDS, seconds);
              level.rampTo(0, fade);
              try {
                /* Stop only AFTER the fade has run to zero. */
                source.stop(context.currentTime + fade + 0.05);
              } catch {
                /* already stopped */
              }
            },
          };
        } catch {
          return null;
        }
      },
    },

    warm(sources): void {
      const context = getContext();
      if (!context) return;
      for (const src of sources) ensureBuffer(context, src);
    },

    decoded: (src) => buffers.get(src) ?? null,

    reset(): void {
      buffers.clear();
      failed.clear();
      loading.clear();
    },
  };
}
