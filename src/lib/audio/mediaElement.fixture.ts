import { createFakeTimers, type FakeTimers } from "./fakeTimers.fixture";
import type { MediaElementClock, MediaElementLike } from "./mediaElementLoop";

/**
 * A stand-in for `HTMLAudioElement` that records what the transport did to it.
 *
 * `lockedVolume` models iPhone Safari, which ignores writes to `volume`;
 * `refusePlay` models a `play()` the platform rejects. Playback position does
 * not advance by itself: a test sets `currentTime` to say how far the track got.
 */
export interface FakeMediaElement extends MediaElementLike {
  attributes: Record<string, string>;
  plays: number;
  pauses: number;
  /** Every `src` assignment, in order. */
  sources: string[];
  /** Every `currentTime` assignment, in order. */
  seeks: number[];
  /** Every volume the element actually took, with the clock it took it at. */
  volumes: { at: number; value: number }[];
  refusePlay: boolean;
  /** `play()` is accepted and then cut short, as a pause right after it does: a rejection named AbortError. */
  abortPlay: boolean;
  /** The platform paused playback (an interruption), as no caller asked. */
  interrupt(): void;
}

export function createFakeMediaElement(
  clock: { now(): number },
  options: { lockedVolume?: boolean; refusePlay?: boolean; abortPlay?: boolean; duration?: number } = {},
): FakeMediaElement {
  let volume = 1;
  let position = 0;
  let src = "";
  let paused = true;
  const element: FakeMediaElement = {
    attributes: {},
    plays: 0,
    pauses: 0,
    sources: [],
    seeks: [],
    volumes: [],
    refusePlay: options.refusePlay === true,
    abortPlay: options.abortPlay === true,
    loop: false,
    muted: false,
    preload: "",
    duration: options.duration ?? 30,
    get src() {
      return src;
    },
    set src(value: string) {
      src = value;
      element.sources.push(value);
    },
    get volume() {
      return volume;
    },
    set volume(value: number) {
      if (options.lockedVolume) return;
      volume = value;
      element.volumes.push({ at: clock.now(), value });
    },
    get currentTime() {
      return position;
    },
    set currentTime(value: number) {
      position = value;
      element.seeks.push(value);
    },
    get paused() {
      return paused;
    },
    setAttribute(name, value) {
      element.attributes[name] = value;
    },
    play() {
      element.plays += 1;
      if (element.refusePlay) return Promise.reject(Object.assign(new Error("play refused"), { name: "NotAllowedError" }));
      if (element.abortPlay) {
        paused = false;
        return Promise.reject(Object.assign(new Error("play interrupted"), { name: "AbortError" }));
      }
      paused = false;
      return Promise.resolve();
    },
    pause() {
      element.pauses += 1;
      paused = true;
    },
    interrupt() {
      paused = true;
    },
  };
  return element;
}

/** Say how far the track has played without recording it as a seek. */
export function playedTo(element: FakeMediaElement, seconds: number): void {
  element.currentTime = seconds;
  element.seeks.pop();
}

/** The audio rules' deterministic clock, typed as the element transport wants it. */
export interface FakeClock extends MediaElementClock {
  advance(ms: number): void;
  pending(): number;
}

export function fakeClock(start = 1_000_000): FakeClock {
  const timers: FakeTimers = createFakeTimers(start);
  return {
    now: () => timers.now(),
    schedule: (run: () => void, ms: number): number => timers.schedule(run, ms) as number,
    cancel: (handle: number) => timers.cancel(handle),
    advance: (ms: number) => timers.advance(ms),
    pending: () => timers.pending(),
  };
}
