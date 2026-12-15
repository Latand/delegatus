import { describe, expect, test } from "bun:test";

import {
  createAmbientLoop,
  CUE_DUCK,
  CUE_DUCK_HOLD_MS,
  DUCK_ATTACK_SECONDS,
  FADE_IN_SECONDS,
  FADE_OUT_SECONDS,
  loopGain,
  SPEECH_DUCK,
  type LoopTransport,
  type LoopVoiceHandle,
} from "./ambientLoop";
import {
  createLockScreenBed,
  HANDBACK_RETRY_LIMIT,
  HANDBACK_RETRY_MS,
  LOCK_HANDOVER_SECONDS,
  UNLOCK_HANDBACK_SECONDS,
  watchLockScreenBed,
} from "./lockScreenBed";
import { AMBIENT_LOOP_ASSET } from "./loopAsset";
import { createFakeMediaElement, fakeClock, playedTo, type FakeMediaElement } from "./mediaElement.fixture";
import { createMediaElementLoopTransport } from "./mediaElementLoop";
import { DEFAULT_AUDIO_PREFS, type AudioPrefs } from "./prefs";

const ASSET = AMBIENT_LOOP_ASSET as string;
const LADDER = [1, CUE_DUCK, SPEECH_DUCK, 0.1];

/** The Web Audio side, as the loop controller sees it: voices that report a
    position and record every ramp and stop. */
function frontTransport() {
  const voices: { offset: number; ramps: { gain: number; seconds: number }[]; stops: number[]; position: number }[] = [];
  let refuse = false;
  const transport: LoopTransport = {
    start(request) {
      if (refuse) return null;
      const record = { offset: request.offsetSeconds ?? 0, ramps: [] as { gain: number; seconds: number }[], stops: [] as number[], position: request.offsetSeconds ?? 0 };
      voices.push(record);
      const handle: LoopVoiceHandle = {
        rampTo: (gain, seconds) => void record.ramps.push({ gain, seconds }),
        pause: () => record.position,
        resume: () => false,
        stop: (seconds) => void record.stops.push(seconds),
        position: () => record.position,
      };
      return handle;
    },
  };
  return {
    transport,
    voices,
    refuse(value: boolean) {
      refuse = value;
    },
  };
}

function setup(options: { lockedVolume?: boolean; refusePlay?: boolean; prefs?: Partial<AudioPrefs> } = {}) {
  const clock = fakeClock();
  let prefs: AudioPrefs = { ...DEFAULT_AUDIO_PREFS, loopEnabled: true, loopVolume: 0.5, ...options.prefs };
  const elements: FakeMediaElement[] = [];
  const front = frontTransport();
  const bed = createAmbientLoop({
    asset: ASSET,
    transport: front.transport,
    prefs: () => prefs,
    schedule: (run, ms) => clock.schedule(run, ms),
    cancel: (handle) => clock.cancel(handle),
  });
  const media = createMediaElementLoopTransport({
    createElement: () => {
      const created = createFakeMediaElement(clock, { lockedVolume: options.lockedVolume, refusePlay: options.refusePlay });
      elements.push(created);
      return created;
    },
    clock,
    restingGain: () => loopGain(prefs.loopVolume),
    levelRungs: LADDER,
    restingSources: (_src, gains) => gains.map((gain) => `blob:resting-${gain}`),
  });
  let hidden = false;
  let inCall = false;
  const lockScreen = createLockScreenBed({
    bed,
    front: front.transport,
    element: media,
    asset: ASSET,
    hidden: () => hidden,
    inCall: () => inCall,
    schedule: (run, ms) => clock.schedule(run, ms),
    cancel: (handle) => clock.cancel(handle),
  });
  const audio = () => {
    if (!elements[0]) throw new Error("the element was never created");
    return elements[0];
  };
  return {
    clock,
    bed,
    media,
    front,
    lockScreen,
    audio,
    elements,
    /** The Talk tap: prime, connect, and let the bed fade in. */
    /** The call goes live without a gesture of its own. */
    join() {
      inCall = true;
      bed.setVoiceConnected(true);
      lockScreen.sync();
      clock.advance(FADE_IN_SECONDS * 1000);
    },
    async connect() {
      await lockScreen.prime();
      inCall = true;
      bed.setVoiceConnected(true);
      lockScreen.sync();
      clock.advance(FADE_IN_SECONDS * 1000);
    },
    hangUp() {
      inCall = false;
      bed.setVoiceConnected(false);
      lockScreen.sync();
    },
    lock() {
      hidden = true;
      lockScreen.lifecycle();
    },
    unlock() {
      hidden = false;
      lockScreen.lifecycle();
    },
    setPrefs(patch: Partial<AudioPrefs>) {
      prefs = { ...prefs, ...patch };
      bed.refresh();
      lockScreen.sync();
    },
  };
}

const level = (volume = 0.5) => loopGain(volume);

describe("in the foreground", () => {
  test("the bed plays on Web Audio while the primed element stands by, muted", async () => {
    const call = setup();
    await call.connect();
    expect(call.bed.transport()).toBe(call.front.transport);
    expect(call.front.voices).toHaveLength(1);
    expect(call.front.voices[0].ramps.at(-1)).toEqual({ gain: level(), seconds: FADE_IN_SECONDS });
    expect(call.audio().paused).toBe(false);
    expect(call.audio().muted).toBe(true);
  });

  test("outside a call nothing stands by", async () => {
    const call = setup({ prefs: { viewerLoopEnabled: true } });
    await call.lockScreen.prime();
    call.bed.refresh();
    call.lockScreen.sync();
    expect(call.bed.state().playing).toBe(true);
    expect(call.audio().paused).toBe(true);
  });

  test("before any gesture there is no element to stand by", async () => {
    const call = setup();
    call.bed.setVoiceConnected(true);
    call.lockScreen.sync();
    expect(call.bed.transport()).toBe(call.front.transport);
    expect(() => call.lockScreen.lifecycle()).not.toThrow();
  });
});

describe("locking the phone during a call", () => {
  test("the element takes the bed at the position Web Audio reached, at the configured level", async () => {
    const call = setup();
    await call.connect();
    call.front.voices[0].position = 12.25;
    call.lock();
    expect(call.bed.transport()).toBe(call.media);
    expect(call.audio().seeks.at(-1)).toBe(12.25);
    expect(call.front.voices[0].stops).toEqual([LOCK_HANDOVER_SECONDS]);
    call.clock.advance(LOCK_HANDOVER_SECONDS * 1000);
    expect(call.audio().muted).toBe(false);
    expect(call.audio().volume).toBeCloseTo(level(), 6);
    expect(call.audio().paused).toBe(false);
    /* One track, never restarted: no second Web Audio voice opened. */
    expect(call.front.voices).toHaveLength(1);
  });

  test("still sounding two minutes later", async () => {
    const call = setup();
    await call.connect();
    call.lock();
    call.clock.advance(120_000);
    expect(call.audio().paused).toBe(false);
    expect(call.audio().volume).toBeCloseTo(level(), 6);
    expect(call.bed.state().playing).toBe(true);
  });

  test("speech ducks the element smoothly and it recovers smoothly", async () => {
    const call = setup();
    await call.connect();
    call.lock();
    call.clock.advance(1_000);
    const duckedAt = call.clock.now();
    call.bed.setSpeaking("operator");
    call.clock.advance((DUCK_ATTACK_SECONDS * 1000) / 2);
    expect(call.audio().volume).toBeCloseTo(level() * (1 + SPEECH_DUCK) / 2, 6);
    call.clock.advance((DUCK_ATTACK_SECONDS * 1000) / 2);
    expect(call.audio().volume).toBeCloseTo(level() * SPEECH_DUCK, 6);
    call.bed.setSpeaking(null);
    call.clock.advance(5_000);
    expect(call.audio().volume).toBeCloseTo(level(), 6);
    /* No write ever jumped: consecutive samples stay within one tick of a ramp. */
    const values = call.audio().volumes.filter((sample) => sample.at >= duckedAt).map((sample) => sample.value);
    expect(values.length).toBeGreaterThan(10);
    for (let index = 1; index < values.length; index += 1) {
      expect(Math.abs(values[index] - values[index - 1])).toBeLessThanOrEqual(level() * 0.2 + 1e-9);
    }
  });

  test("a priority cue ducks the element and lets go after its hold", async () => {
    const call = setup();
    await call.connect();
    call.lock();
    call.clock.advance(1_000);
    call.bed.duckForCue("fault");
    call.clock.advance(DUCK_ATTACK_SECONDS * 1000);
    expect(call.audio().volume).toBeCloseTo(level() * CUE_DUCK, 6);
    call.clock.advance(CUE_DUCK_HOLD_MS + 5_000);
    expect(call.audio().volume).toBeCloseTo(level(), 6);
  });

  test("the device volume moves the element's level", async () => {
    const call = setup();
    await call.connect();
    call.lock();
    call.setPrefs({ loopVolume: 0.2 });
    call.clock.advance(5_000);
    expect(call.audio().volume).toBeCloseTo(level(0.2), 6);
  });

  test("muting fades the element out and stops it", async () => {
    const call = setup();
    await call.connect();
    call.lock();
    call.clock.advance(1_000);
    call.setPrefs({ cuesEnabled: false });
    call.clock.advance(FADE_OUT_SECONDS * 1000 + 100);
    expect(call.audio().volume).toBe(0);
    expect(call.audio().paused).toBe(true);
    expect(call.bed.state().playing).toBe(false);
  });

  test("ending the call under the lock stops the music", async () => {
    const call = setup();
    await call.connect();
    call.lock();
    call.clock.advance(1_000);
    call.hangUp();
    call.clock.advance(FADE_OUT_SECONDS * 1000 + 100);
    expect(call.audio().paused).toBe(true);
    expect(call.bed.state().playing).toBe(false);
  });

  test("an interruption under the lock is played through again at the same place", async () => {
    const call = setup();
    await call.connect();
    call.lock();
    playedTo(call.audio(), 20);
    call.audio().interrupt();
    const seeks = call.audio().seeks.length;
    call.lockScreen.lifecycle();
    expect(call.audio().paused).toBe(false);
    expect(call.audio().currentTime).toBe(20);
    expect(call.audio().seeks.length).toBe(seeks);
  });

  test("a hidden page outside a call keeps its old behaviour", async () => {
    const call = setup({ prefs: { viewerLoopEnabled: true } });
    await call.lockScreen.prime();
    call.bed.refresh();
    call.lock();
    expect(call.bed.transport()).toBe(call.front.transport);
    expect(call.audio().paused).toBe(true);
  });
});

describe("unlocking", () => {
  test("Web Audio takes the bed back at the element's position with a crossfade, once", async () => {
    const call = setup();
    await call.connect();
    call.lock();
    call.clock.advance(60_000);
    playedTo(call.audio(), 17.5);
    call.unlock();
    expect(call.bed.transport()).toBe(call.front.transport);
    expect(call.front.voices).toHaveLength(2);
    expect(call.front.voices[1].offset).toBe(17.5);
    expect(call.front.voices[1].ramps).toEqual([{ gain: level(), seconds: UNLOCK_HANDBACK_SECONDS }]);
    /* The element falls over the same window from the level it was at. */
    call.clock.advance((UNLOCK_HANDBACK_SECONDS * 1000) / 2);
    expect(call.audio().volume).toBeCloseTo(level() / 2, 6);
    call.clock.advance(UNLOCK_HANDBACK_SECONDS * 1000);
    expect(call.audio().volume).toBe(0);
    /* And then stands by again, muted, for the next lock. */
    call.clock.advance(200);
    expect(call.audio().paused).toBe(false);
    expect(call.audio().muted).toBe(true);
    expect(call.media.busy()).toBe(false);
    /* A second pageshow changes nothing. */
    call.lockScreen.lifecycle();
    expect(call.front.voices).toHaveLength(2);
  });

  test("a context still waking keeps the element playing and is retried", async () => {
    const call = setup();
    await call.connect();
    call.lock();
    call.front.refuse(true);
    call.unlock();
    expect(call.bed.transport()).toBe(call.media);
    expect(call.audio().paused).toBe(false);
    call.clock.advance(HANDBACK_RETRY_MS * 3);
    expect(call.bed.transport()).toBe(call.media);
    call.front.refuse(false);
    call.clock.advance(HANDBACK_RETRY_MS);
    expect(call.bed.transport()).toBe(call.front.transport);
    expect(call.front.voices).toHaveLength(2);
  });

  test("the retries are bounded", async () => {
    const call = setup();
    await call.connect();
    call.lock();
    call.front.refuse(true);
    call.unlock();
    call.clock.advance(HANDBACK_RETRY_MS * (HANDBACK_RETRY_LIMIT + 5));
    expect(call.clock.pending()).toBe(0);
    expect(call.bed.transport()).toBe(call.media);
  });
});

describe("a phone whose element volume is locked", () => {
  /** Which rungs of the ladder are audible: the indices of the unmuted elements. */
  const audible = (call: ReturnType<typeof setup>) => call.elements.map((audio, index) => (audio.muted ? -1 : index)).filter((index) => index >= 0);

  test("the ladder plays the resting-level copies under the lock and hands back on unlock", async () => {
    const call = setup({ lockedVolume: true });
    await call.connect();
    expect(call.elements).toHaveLength(LADDER.length);
    expect(call.elements.map((audio) => audio.src)).toEqual(LADDER.map((fraction) => `blob:resting-${level() * fraction}`));
    expect(audible(call)).toEqual([]);
    call.lock();
    expect(call.bed.transport()).toBe(call.media);
    call.clock.advance(LOCK_HANDOVER_SECONDS * 1000 + 100);
    expect(audible(call)).toEqual([0]);
    call.unlock();
    expect(call.bed.transport()).toBe(call.front.transport);
  });

  test("speech ducks to the speech rung under the lock and recovers to the resting rung", async () => {
    const call = setup({ lockedVolume: true });
    await call.connect();
    call.lock();
    call.clock.advance(1_000);
    call.bed.setSpeaking("agent");
    call.clock.advance(DUCK_ATTACK_SECONDS * 1000 + 50);
    expect(audible(call)).toEqual([LADDER.indexOf(SPEECH_DUCK)]);
    call.bed.setSpeaking(null);
    call.clock.advance(5_000);
    expect(audible(call)).toEqual([0]);
  });

  test("a priority cue ducks to the cue rung under the lock and lets go after its hold", async () => {
    const call = setup({ lockedVolume: true });
    await call.connect();
    call.lock();
    call.clock.advance(1_000);
    call.bed.duckForCue("fault");
    call.clock.advance(DUCK_ATTACK_SECONDS * 1000 + 50);
    expect(audible(call)).toEqual([LADDER.indexOf(CUE_DUCK)]);
    call.clock.advance(CUE_DUCK_HOLD_MS + 5_000);
    expect(audible(call)).toEqual([0]);
  });

  test("muting under the lock fades down the ladder to silence and then stops", async () => {
    const call = setup({ lockedVolume: true });
    await call.connect();
    call.lock();
    call.clock.advance(1_000);
    call.setPrefs({ cuesEnabled: false });
    const walked: number[] = [];
    for (let ms = 0; ms < FADE_OUT_SECONDS * 1000; ms += 50) {
      call.clock.advance(50);
      const now = audible(call);
      if (now.length === 1 && walked.at(-1) !== now[0]) walked.push(now[0]);
    }
    expect(walked.length).toBeGreaterThanOrEqual(3);
    expect(walked).toEqual([...walked].sort((a, b) => a - b));
    expect(audible(call)).toEqual([]);
    call.clock.advance(200);
    expect(call.elements.every((audio) => audio.paused)).toBe(true);
    expect(call.bed.state().playing).toBe(false);
  });

  test("ending the call under the lock fades the ladder out", async () => {
    const call = setup({ lockedVolume: true });
    await call.connect();
    call.lock();
    call.clock.advance(1_000);
    call.hangUp();
    call.clock.advance((FADE_OUT_SECONDS * 1000) / 2);
    expect(audible(call).length).toBeLessThanOrEqual(1);
    call.clock.advance(FADE_OUT_SECONDS * 1000);
    expect(audible(call)).toEqual([]);
    expect(call.elements.every((audio) => audio.paused)).toBe(true);
  });

  test("the unlock crossfade keeps one element's position and stands the ladder by again", async () => {
    const call = setup({ lockedVolume: true });
    await call.connect();
    call.lock();
    call.clock.advance(60_000);
    playedTo(call.audio(), 17.5);
    call.unlock();
    expect(call.front.voices.at(-1)?.offset).toBe(17.5);
    call.clock.advance(UNLOCK_HANDBACK_SECONDS * 1000 + 300);
    expect(audible(call)).toEqual([]);
    expect(call.elements.every((audio) => !audio.paused)).toBe(true);
  });
});

describe("priming that the platform refuses", () => {
  test("the first gesture is refused, a later one is accepted, and the element then stands by", async () => {
    const call = setup({ refusePlay: true });
    await call.lockScreen.prime();
    call.join();
    expect(call.media.primed()).toBe(false);
    expect(call.audio().paused).toBe(true);

    call.audio().refusePlay = false;
    await call.lockScreen.prime();
    expect(call.media.primed()).toBe(true);
    expect(call.audio().paused).toBe(false);
    expect(call.audio().muted).toBe(true);
    call.lock();
    expect(call.bed.transport()).toBe(call.media);
  });
});

describe("standing by after the unlock", () => {
  test("an element still releasing its voice is looked at again until it can stand by, and no longer than the limit", () => {
    const clock = fakeClock();
    const front = frontTransport();
    const bed = createAmbientLoop({
      asset: ASSET,
      transport: front.transport,
      prefs: () => ({ ...DEFAULT_AUDIO_PREFS, loopEnabled: true }),
      schedule: (run, ms) => clock.schedule(run, ms),
      cancel: (handle) => clock.cancel(handle),
    });
    bed.setVoiceConnected(true);
    let busy = true;
    let standbys = 0;
    const stub = {
      start: () => null,
      prime: () => Promise.resolve(true),
      primed: () => true,
      volumeAdjustable: () => true,
      standby: () => {
        standbys += 1;
        if (busy) return false;
        return true;
      },
      rest: () => undefined,
      recover: () => undefined,
      busy: () => busy,
    };
    const lockScreen = createLockScreenBed({
      bed,
      front: front.transport,
      element: stub as never,
      asset: ASSET,
      hidden: () => false,
      inCall: () => true,
      schedule: (run, ms) => clock.schedule(run, ms),
      cancel: (handle) => clock.cancel(handle),
    });
    lockScreen.sync();
    expect(standbys).toBe(1);
    clock.advance(HANDBACK_RETRY_MS * 2);
    expect(standbys).toBe(3);
    busy = false;
    clock.advance(HANDBACK_RETRY_MS);
    expect(standbys).toBe(4);
    /* Standing by: nothing is left scheduled. */
    expect(clock.pending()).toBe(0);

    /* An element that never lets go is not asked forever. */
    busy = true;
    lockScreen.sync();
    clock.advance(HANDBACK_RETRY_MS * (HANDBACK_RETRY_LIMIT + 10));
    expect(clock.pending()).toBe(0);
    expect(standbys).toBeLessThanOrEqual(4 + 1 + HANDBACK_RETRY_LIMIT);
  });
});

describe("lifecycle wiring", () => {
  test("visibility, page restore and audio-session changes each reach the bed, until disposed", async () => {
    const listeners = new Map<string, () => void>();
    const target = {
      addEventListener: (type: string, run: () => void) => void listeners.set(`window:${type}`, run),
      removeEventListener: (type: string) => void listeners.delete(`window:${type}`),
    };
    const page = {
      addEventListener: (type: string, run: () => void) => void listeners.set(`document:${type}`, run),
      removeEventListener: (type: string) => void listeners.delete(`document:${type}`),
    };
    const session = {
      addEventListener: (type: string, run: () => void) => void listeners.set(`session:${type}`, run),
      removeEventListener: (type: string) => void listeners.delete(`session:${type}`),
      dispatchEvent: () => true,
    };
    let calls = 0;
    const stop = watchLockScreenBed(() => (calls += 1), target as never, page as never, session as never);
    expect([...listeners.keys()].sort()).toEqual(["document:visibilitychange", "session:statechange", "window:pageshow"]);
    for (const run of listeners.values()) run();
    expect(calls).toBe(3);
    stop();
    expect(listeners.size).toBe(0);
  });
});
