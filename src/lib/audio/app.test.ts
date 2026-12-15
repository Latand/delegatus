import { afterEach, describe, expect, test } from "bun:test";

import type { LoopTransport, LoopVoiceHandle } from "./ambientLoop";

/**
 * The app-facing façade, on a device with no audio graph at all.
 *
 * This is the server render, a locked-down browser, and every moment before the
 * first user gesture. Product code calls `playCue` from poll handlers and effects
 * where an exception would take a pane down with it, so "never throws, never
 * wedges" is the property under test — not the sound.
 */

const {
  ambientLifecycle,
  ambientLoop,
  ambientLoopAvailable,
  configureLockScreenForTests,
  lockScreenAudioDevice,
  prepareCallAudio,
  configureAmbientTransportForTests,
  configureCueTransportForTests,
  playCallTones,
  setVoiceSpeaking,
  ensureAmbientLoop,
  playCue,
  resetAppAudioForTests,
  setVoiceConnected,
} = await import("./app");
const { configureAudioPrefsStorage, setAudioPrefs } = await import("./prefs");
const { FADE_OUT_SECONDS } = await import("./ambientLoop");
const { createFakeTimers } = await import("./fakeTimers.fixture");
const { pushSoundCaption, resetSoundCaptionsForTests, soundCaptionsSnapshot } = await import("./captions");
const { createFakeMediaElement, fakeClock } = await import("./mediaElement.fixture");
const { createMediaElementLoopTransport } = await import("./mediaElementLoop");

afterEach(() => {
  resetSoundCaptionsForTests();
  resetAppAudioForTests();
  configureAudioPrefsStorage(undefined);
});

describe("no audio graph", () => {
  test("every cue is refused quietly, and the identity is still spent", () => {
    /* An event sound enters the lane and finds no graph when its window
       closes; typing finds none at once. */
    expect(playCue({ cue: "your-move", eventId: "a1" })).toBe("scheduled");
    expect(playCue({ cue: "your-move", eventId: "a1" })).toBe("deduped");
    expect(playCue({ cue: "typing", eventId: "t1" })).toBe("blocked");
    expect(playCue({ cue: "step", eventId: "preview", preview: true })).toBe("blocked");
  });

  test("a lane with no graph to play on stays free, and throws nothing", async () => {
    expect(playCue({ cue: "released", eventId: "r1" })).toBe("scheduled");
    expect(playCue({ cue: "released", eventId: "r2" })).toBe("scheduled");
    await Bun.sleep(5);
  });

  test("a mute is honoured before anything else is attempted", () => {
    configureAudioPrefsStorage({ getItem: () => "off", setItem: () => undefined });
    resetAppAudioForTests();
    expect(playCue({ cue: "fault", eventId: "f1" })).toBe("disabled");
    expect(playCue({ cue: "typing", eventId: "t1" })).toBe("disabled");
  });

  test("turning sound off takes the captions off the screen with it", () => {
    const store = new Map<string, string>();
    configureAudioPrefsStorage({ getItem: (key) => store.get(key) ?? null, setItem: (key, value) => void store.set(key, value) });
    resetAppAudioForTests();
    /* The first cue creates the player, which is what watches the switches. */
    playCue({ cue: "step", eventId: "watch" });
    pushSoundCaption({ sound: "reply", batch: 1, captions: [] });
    expect(soundCaptionsSnapshot()).toHaveLength(1);
    setAudioPrefs({ cuesEnabled: false });
    expect(soundCaptionsSnapshot()).toEqual([]);
  });

  test("connecting and disconnecting a call is safe and leaves nothing playing", () => {
    expect(() => setVoiceConnected("call", true)).not.toThrow();
    expect(ambientLoop().state().playing).toBe(false);
    expect(() => setVoiceConnected("call", false)).not.toThrow();
    expect(ambientLoop().state().playing).toBe(false);
  });

  test("the bed is not even wanted while this device has not opted in", () => {
    configureAudioPrefsStorage({ getItem: () => null, setItem: () => undefined });
    resetAppAudioForTests();
    setVoiceConnected("call", true);
    /* Conservative first run: a connected call alone is not consent. */
    expect(ambientLoop().wanted()).toBe(false);
  });

  test("a wanted bed retries a bounded number of times and gives up", () => {
    const store = new Map<string, string>();
    configureAudioPrefsStorage({
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => void store.set(key, value),
    });
    resetAppAudioForTests();
    setAudioPrefs({ loopEnabled: true });
    setVoiceConnected("call", true);

    expect(ambientLoop().wanted()).toBe(true);
    /* Wanted, unplayable, and still not throwing or looping forever — the retry
       is what resumes it the moment the autoplay policy lifts. */
    expect(ambientLoop().state().playing).toBe(false);
    expect(() => ensureAmbientLoop()).not.toThrow();
  });

  test("one card cannot disconnect the ambient bed owned by another live call", async () => {
    const store = new Map<string, string>();
    configureAudioPrefsStorage({
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => void store.set(key, value),
    });
    resetAppAudioForTests();
    setAudioPrefs({ loopEnabled: true });

    setVoiceConnected("live-call", true);
    setVoiceConnected("unrelated-card", false);

    expect(ambientLoop().wanted()).toBe(true);

    /* The last lease going away settles at the end of the tick, so a keyed card
       swap — cleanup then mount, one commit — is never mistaken for a hangup. */
    setVoiceConnected("live-call", false);
    expect(ambientLoop().wanted()).toBe(true);
    await Promise.resolve();
    expect(ambientLoop().wanted()).toBe(false);
  });
});

/**
 * Ambient ownership, on a device that CAN play audio.
 *
 * Several conversation cards mount composers in the same tab, and the operator
 * moves between them constantly. The lease model above is what keeps that from
 * being audible, and it is only observable through a transport.
 */
describe("ownership across conversation cards", () => {
  function fakeTransport() {
    const starts: { gain: number; offsetSeconds?: number }[] = [];
    const pauses: number[] = [];
    const stops: number[] = [];
    const transport: LoopTransport = {
      start(request) {
        starts.push({ gain: request.gain, offsetSeconds: request.offsetSeconds });
        const handle: LoopVoiceHandle = {
          rampTo: () => undefined,
          pause: (seconds) => {
            pauses.push(seconds);
            return 12;
          },
          /* The fade has long finished by the time anything asks. */
          resume: () => false,
          stop: (seconds) => void stops.push(seconds),
        };
        return handle;
      },
    };
    return { transport, starts, pauses, stops };
  }

  function device(seed: Record<string, string> = {}) {
    const values = new Map(Object.entries(seed));
    configureAudioPrefsStorage({
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => void values.set(key, value),
    });
    resetAppAudioForTests();
  }

  test("switching the selected card hands the lease over without touching the track", async () => {
    device();
    const sink = fakeTransport();
    configureAmbientTransportForTests(sink.transport);
    setAudioPrefs({ loopEnabled: true });

    setVoiceConnected("card-a", true);
    expect(sink.starts).toHaveLength(1);

    /* A keyed card replacement, in the order React actually runs it: the old
       card's cleanup FIRST, the new card's mount second. */
    setVoiceConnected("card-a", false);
    setVoiceConnected("card-b", true);
    await Promise.resolve();

    /* One track throughout — no restart, no duplicate, nothing dropped. */
    expect(sink.starts).toHaveLength(1);
    expect(sink.pauses).toEqual([]);
    expect(sink.stops).toEqual([]);
    expect(ambientLoop().state().playing).toBe(true);

    /* And the last card leaving is still what ends the call side of it. */
    setVoiceConnected("card-b", false);
    await Promise.resolve();
    expect(sink.pauses).toEqual([FADE_OUT_SECONDS]);
  });

  test("with music in the Viewer on, a card switch is not even a boundary", async () => {
    device();
    const sink = fakeTransport();
    configureAmbientTransportForTests(sink.transport);
    setAudioPrefs({ loopEnabled: true, viewerLoopEnabled: true });
    ensureAmbientLoop();

    expect(sink.starts).toHaveLength(1);
    setVoiceConnected("card-a", true);
    setVoiceConnected("card-a", false);
    setVoiceConnected("card-b", true);
    setVoiceConnected("card-b", false);
    await Promise.resolve();

    /* The music started before the first call and is still the same track after
       the last one ended. */
    expect(sink.starts).toHaveLength(1);
    expect(sink.pauses).toEqual([]);
    expect(sink.stops).toEqual([]);
    expect(ambientLoop().state().playing).toBe(true);
    expect(ambientLoop().state().resumeAt).toBe(0);
  });
});

describe("the lock screen", () => {
  test("a desktop is not a lock-screen device, so its bed never leaves Web Audio", () => {
    expect(lockScreenAudioDevice()).toBe(false);
  });

  test("a connected call's bed rides the element while hidden and comes back when shown", async () => {
    const values = new Map<string, string>();
    configureAudioPrefsStorage({ getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value) });
    resetAppAudioForTests();
    const starts: (number | undefined)[] = [];
    const front: LoopTransport = {
      start(request) {
        starts.push(request.offsetSeconds);
        return { rampTo: () => undefined, pause: () => 0, resume: () => false, stop: () => undefined, position: () => 8 };
      },
    };
    configureAmbientTransportForTests(front);
    const clock = fakeClock();
    const elements: ReturnType<typeof createFakeMediaElement>[] = [];
    const media = createMediaElementLoopTransport({
      createElement: () => {
        const created = createFakeMediaElement(clock);
        elements.push(created);
        return created;
      },
      clock,
      restingGain: () => 0.1,
    });
    let hidden = false;
    configureLockScreenForTests({ element: media, hidden: () => hidden });
    setAudioPrefs({ loopEnabled: true });

    /* The Talk tap primes the element; the connection stands it by. */
    prepareCallAudio();
    setVoiceConnected("card", true);
    expect(elements).toHaveLength(1);
    const element = elements[0];
    expect(element.paused).toBe(false);
    expect(element.muted).toBe(true);

    hidden = true;
    ambientLifecycle();
    expect(ambientLoop().transport()).toBe(media);
    expect(element.seeks.at(-1)).toBe(8);

    hidden = false;
    ambientLifecycle();
    expect(ambientLoop().transport()).toBe(front);
    expect(starts).toEqual([0, 8]);

    setVoiceConnected("card", false);
    await Promise.resolve();
    clock.advance(10_000);
    expect(element.paused).toBe(true);
  });
});

describe("asset availability", () => {
  test("this release ships a loop asset, so the controls are available", () => {
    expect(ambientLoopAvailable()).toBe(true);
  });
});

describe("a connected call shares the audio channel with the event sounds", () => {
  /** A cue transport that records every event sound and call sound it was asked to play. */
  function recordingTransport() {
    const timers = createFakeTimers();
    const stored = new Map<string, string>();
    configureAudioPrefsStorage({ getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => void stored.set(key, value) });
    setAudioPrefs({ cueVolume: 1 });
    const events: Array<{ sound: string; volume: number }> = [];
    const tones: Array<readonly number[]> = [];
    configureCueTransportForTests({
      startTyping: () => null,
      startEvent: (request) => (events.push({ sound: request.sound, volume: request.volume }), { cut: () => undefined }),
      startTones: (request) => (tones.push(request.frequencies), true),
    }, timers);
    return { events, tones, timers };
  }

  test("an event sound requested while the voice is audible waits, and plays 300 ms after the voice falls silent", () => {
    const { events, timers } = recordingTransport();
    const call = {};
    setVoiceConnected(call, true);
    setVoiceSpeaking(call, "agent");
    playCue({ cue: "released", eventId: "deploy-1" });
    timers.advance(100);
    expect(events).toEqual([]);
    setVoiceSpeaking(call, null);
    timers.advance(299);
    expect(events).toEqual([]);
    timers.advance(1);
    /* Held, then played 6 dB down because the call holds the lease. */
    expect(events).toEqual([{ sound: "released", volume: 0.5 }]);
    setVoiceConnected(call, false);
  });

  test("hanging up while the voice is audible releases the hold", () => {
    const { events, timers } = recordingTransport();
    const call = {};
    setVoiceConnected(call, true);
    setVoiceSpeaking(call, "operator");
    setVoiceConnected(call, false);
    playCue({ cue: "released", eventId: "deploy-2" });
    timers.advance(400);
    expect(events).toEqual([{ sound: "released", volume: 1 }]);
  });

  test("during the call the desk's step and launched requests are silent", () => {
    const { events, timers } = recordingTransport();
    const call = {};
    setVoiceConnected(call, true);
    expect(playCue({ cue: "step", eventId: "desk-step" })).toBe("disabled");
    expect(playCue({ cue: "launched", eventId: "desk-launch" })).toBe("disabled");
    timers.advance(1_000);
    expect(events).toEqual([]);
    setVoiceConnected(call, false);
  });

  test("the call's own tones play at once over a speaking voice, and the master switch mutes them", () => {
    const { tones } = recordingTransport();
    const call = {};
    setVoiceConnected(call, true);
    setVoiceSpeaking(call, "agent");
    expect(playCallTones({ frequencies: [660, 990], peak: 0.05, toneSeconds: 0.07, gapSeconds: 0.02, attackSeconds: 0.008 })).toBe("played");
    expect(tones).toEqual([[660, 990]]);
    setAudioPrefs({ cuesEnabled: false });
    expect(playCallTones({ frequencies: [660], peak: 0.05, toneSeconds: 0.07, gapSeconds: 0.02, attackSeconds: 0.008 })).toBe("disabled");
    setVoiceConnected(call, false);
  });
});
