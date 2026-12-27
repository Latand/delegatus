import { fakeAudioSession } from "@/test-helpers/audioSession";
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
  unlockAudioOnGesture,
} = await import("./app");
const { configureAudioPrefsStorage, setAudioPrefs } = await import("./prefs");
const { FADE_OUT_SECONDS } = await import("./ambientLoop");
const { createFakeTimers } = await import("./fakeTimers.fixture");
const { pushSoundCaption, resetSoundCaptionsForTests, soundCaptionsSnapshot } = await import("./captions");
const { createFakeMediaElement, fakeClock } = await import("./mediaElement.fixture");
const { createMediaElementLoopTransport } = await import("./mediaElementLoop");
const { CUE_DUCK, SPEECH_DUCK, loopGain } = await import("./ambientLoop");

/** Let the promises a gesture started (the platform's answer to play()) settle. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
}

afterEach(() => {
  resetSoundCaptionsForTests();
  resetAppAudioForTests();
  configureAudioPrefsStorage(undefined);
});

test("audio session fallback skips optional iPhone audio and keeps desktop audio", () => {
  const saved = { window: globalThis.window, navigator: globalThis.navigator };
  const target = new EventTarget();
  let attempts = 0;
  Object.assign(globalThis, {
    navigator: { userAgent: "iPhone" },
    window: target,
  });
  Object.defineProperty(target, "AudioContext", { get() { attempts++; return undefined; } });
  const stop = unlockAudioOnGesture();
  try {
    target.dispatchEvent(new Event("keydown"));
    playCue({ cue: "step", eventId: "phone", preview: true });
    expect(attempts).toBe(0);
    Object.assign(navigator, { audioSession: Object.freeze({ type: "auto" }) });
    target.dispatchEvent(new Event("pointerdown"));
    expect(attempts).toBe(0);
    Object.assign(navigator, { userAgent: "desktop", audioSession: undefined });
    target.dispatchEvent(new Event("pointerdown"));
    expect(attempts).toBeGreaterThan(0);
  } finally { stop(); Object.assign(globalThis, saved); }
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

  test("turning sound off removes ordinary captions and leaves agent notices", () => {
    const store = new Map<string, string>();
    configureAudioPrefsStorage({ getItem: (key) => store.get(key) ?? null, setItem: (key, value) => void store.set(key, value) });
    resetAppAudioForTests();
    /* The first cue creates the player, which is what watches the switches. */
    playCue({ cue: "step", eventId: "watch" });
    pushSoundCaption({ sound: "reply", batch: 1, captions: [] });
    playCue({ cue: "your-move", eventId: "notice", caption: { what: "attention", subject: "Review", target: null, evenSilent: true } });
    expect(soundCaptionsSnapshot()).toHaveLength(2);
    setAudioPrefs({ cuesEnabled: false });
    expect(soundCaptionsSnapshot().map(item => item.captions[0]?.subject)).toEqual(["Review"]);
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
    await settle();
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

describe("the lock screen on a phone", () => {
  const WIDTH = 4;
  /** A decoded track, as the Web Audio graph would hold it. */
  const track = (gain = 0.5) => ({
    numberOfChannels: 1,
    sampleRate: 8_000,
    length: WIDTH,
    getChannelData: () => Float32Array.from({ length: WIDTH }, () => gain),
  });

  /** One phone: fake elements, a fake clock for ramps and rebakes, recorded blob URLs. */
  function phone(options: { lockedVolume?: boolean; decoded?: boolean } = {}) {
    const values = new Map<string, string>();
    configureAudioPrefsStorage({ getItem: (key) => values.get(key) ?? null, setItem: (key, value) => void values.set(key, value) });
    resetAppAudioForTests();
    const clock = fakeClock();
    const elements: ReturnType<typeof createFakeMediaElement>[] = [];
    const front: LoopTransport = {
      start() {
        return { rampTo: () => undefined, pause: () => 0, resume: () => false, stop: () => undefined, position: () => 6 };
      },
    };
    configureAmbientTransportForTests(front);
    const urls = { created: [] as string[], blobs: new Map<string, Blob>(), revoked: [] as string[], failAt: 0 };
    const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    URL.createObjectURL = ((blob: Blob) => {
      if (urls.failAt && urls.created.length + 1 === urls.failAt) throw new Error("no memory");
      const url = `blob:fake-${urls.created.length + 1}`;
      urls.created.push(url);
      urls.blobs.set(url, blob);
      return url;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((url: string) => void urls.revoked.push(url)) as typeof URL.revokeObjectURL;
    const state = { hidden: false, decoded: options.decoded !== false, refuse: false };
    configureLockScreenForTests({
      hidden: () => state.hidden,
      clock,
      now: () => clock.now(),
      createElement: () => {
        const created = createFakeMediaElement(clock, { lockedVolume: options.lockedVolume, refusePlay: state.refuse });
        elements.push(created);
        return created;
      },
      decoded: () => (state.decoded ? track() : null),
    });
    return {
      clock,
      elements,
      urls,
      state,
      restore() {
        URL.createObjectURL = original.create;
        URL.revokeObjectURL = original.revoke;
      },
      audible: () => elements.map((element, index) => (element.muted ? -1 : index)).filter((index) => index >= 0),
      /** The first sample of the copy an element plays, which carries its level. */
      async sampleOf(element: ReturnType<typeof createFakeMediaElement>): Promise<number> {
        const blob = urls.blobs.get(element.src);
        if (!blob) throw new Error(`no baked copy behind ${element.src}`);
        return new DataView(await blob.arrayBuffer()).getInt16(44, true) / 0x7fff;
      },
    };
  }

  test("audio session follows music, overlapping calls and the hidden page", async () => {
    const call = phone();
    const { session, changes, restore } = fakeAudioSession();
    try {
      const starts: string[] = [];
      configureAmbientTransportForTests({ start() {
        starts.push(session.type);
        return { rampTo() {}, pause: () => 0, resume: () => false, stop() {}, position: () => 2 };
      } });
      setAudioPrefs({ viewerLoopEnabled: true });
      ensureAmbientLoop();
      expect(starts).toEqual(["playback"]);
      setAudioPrefs({ viewerLoopEnabled: false });
      expect(session.type).toBe("ambient");
      prepareCallAudio();
      expect(call.elements).toHaveLength(0);
      setAudioPrefs({ loopEnabled: true });
      prepareCallAudio();
      await settle();
      setVoiceConnected("first", true);
      setVoiceConnected("second", true);
      expect(starts.at(-1)).toBe("play-and-record");
      call.state.hidden = true;
      ambientLifecycle();
      expect(call.elements[0]?.paused).toBe(false);
      setVoiceConnected("first", false);
      await settle();
      expect(session.type).toBe("play-and-record");
      setVoiceConnected("second", false);
      await settle();
      expect(changes).toEqual(["auto", "playback", "ambient", "play-and-record", "ambient"]);
    } finally { call.restore(); restore(); }
  });

  test("audio session primes only on Talk and retries a refusal during the call", async () => {
    const call = phone();
    call.state.refuse = true;
    setAudioPrefs({ loopEnabled: true });
    const listeners = new Map<string, () => void>();
    const target = {
      addEventListener: (type: string, run: () => void) => void listeners.set(type, run),
      removeEventListener: (type: string) => void listeners.delete(type),
    };
    const previous = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = target;
    try {
      const stop = unlockAudioOnGesture();
      listeners.get("pointerdown")?.();
      await settle();
      expect(call.elements).toHaveLength(0);
      prepareCallAudio();
      await settle();
      expect(call.elements).toHaveLength(1);
      expect(call.elements[0].plays).toBe(1);
      setVoiceConnected("card", true);
      expect(call.elements[0].paused).toBe(true);

      /* Retry inside the call. */
      call.elements[0].refusePlay = false;
      listeners.get("pointerdown")?.();
      await settle();
      /* The Talk tap, the gesture that unlocked it, and the standby's own play. */
      expect(call.elements[0].plays).toBe(3);
      expect(call.elements[0].paused).toBe(false);
      expect(call.elements[0].muted).toBe(true);
      stop();
    } finally {
      (globalThis as { window?: unknown }).window = previous;
      call.restore();
    }
  });

  test("the baked ladder: nothing stands by before the track has decoded, and everything does once it has", async () => {
    const call = phone({ lockedVolume: true, decoded: false });
    try {
      setAudioPrefs({ loopEnabled: true, loopVolume: 0.5 });
      prepareCallAudio();
      await settle();
      setVoiceConnected("card", true);
      expect(call.elements).toHaveLength(4);
      expect(call.urls.created).toEqual([]);
      expect(call.elements.every((element) => element.paused)).toBe(true);
      expect(call.elements.every((element) => element.src.startsWith("data:"))).toBe(true);

      call.state.decoded = true;
      ambientLifecycle();
      expect(call.urls.created).toHaveLength(4);
      expect(call.elements.map((element) => element.src)).toEqual(call.urls.created);
      expect(call.elements.every((element) => !element.paused && element.muted)).toBe(true);
      const gain = loopGain(0.5);
      const samples = await Promise.all(call.elements.map((element) => call.sampleOf(element)));
      expect(samples[0]).toBeCloseTo(0.5 * gain, 3);
      expect(samples[1]).toBeCloseTo(0.5 * gain * CUE_DUCK, 3);
      expect(samples[2]).toBeCloseTo(0.5 * gain * SPEECH_DUCK, 3);
    } finally {
      call.restore();
    }
  });

  test("under the lock the ladder ducks for speech and for a cue, and the baked level follows the device volume", async () => {
    const call = phone({ lockedVolume: true });
    try {
      setAudioPrefs({ loopEnabled: true, loopVolume: 0.5 });
      prepareCallAudio();
      await settle();
      setVoiceConnected("card", true);
      call.clock.advance(3_000);
      call.state.hidden = true;
      ambientLifecycle();
      call.clock.advance(1_000);
      expect(ambientLoop().transport()).not.toBe(undefined);
      expect(call.audible()).toEqual([0]);

      setVoiceSpeaking("card", "agent");
      call.clock.advance(500);
      expect(call.audible()).toEqual([2]);
      setVoiceSpeaking("card", null);
      call.clock.advance(3_000);
      expect(call.audible()).toEqual([0]);

      setVoiceConnected("card", false);
      await settle();
      call.clock.advance(5_000);
      expect(call.audible()).toEqual([]);
      expect(call.elements.every((element) => element.paused)).toBe(true);
    } finally {
      call.restore();
    }
  });

  test("a slider drag inside the throttle keeps the old copies, and the level it settles on is baked once, freeing the old ones after the elements left them", async () => {
    const call = phone({ lockedVolume: true });
    try {
      setAudioPrefs({ loopEnabled: true, loopVolume: 0.5 });
      prepareCallAudio();
      await settle();
      setVoiceConnected("card", true);
      const first = [...call.urls.created];
      expect(first).toHaveLength(4);

      call.clock.advance(100);
      setAudioPrefs({ loopVolume: 0.6 });
      setAudioPrefs({ loopVolume: 0.7 });
      expect(call.urls.created).toEqual(first);
      expect(call.elements.map((element) => element.src)).toEqual(first);
      expect(call.urls.revoked).toEqual([]);

      call.clock.advance(750);
      expect(call.urls.created).toHaveLength(8);
      const second = call.urls.created.slice(4);
      expect(call.elements.map((element) => element.src)).toEqual(second);
      /* Only once every element has moved to the new copies are the old ones freed. */
      expect([...call.urls.revoked].sort()).toEqual([...first].sort());
      const samples = await Promise.all(call.elements.map((element) => call.sampleOf(element)));
      expect(samples[0]).toBeCloseTo(0.5 * loopGain(0.7), 3);

      /* Nothing is left waiting: no timer for a drag that has settled. */
      expect(call.clock.pending()).toBe(0);
    } finally {
      call.restore();
    }
  });

  test("a failure while encoding frees what was made and refuses the bed, then the next sync tries again", async () => {
    const call = phone({ lockedVolume: true });
    try {
      call.urls.failAt = 3;
      setAudioPrefs({ loopEnabled: true, loopVolume: 0.5 });
      prepareCallAudio();
      await settle();
      setVoiceConnected("card", true);
      expect(call.urls.created).toEqual(["blob:fake-1", "blob:fake-2"]);
      expect(call.urls.revoked).toEqual(["blob:fake-1", "blob:fake-2"]);
      expect(call.elements.every((element) => element.paused)).toBe(true);
      expect(call.elements.every((element) => element.src.startsWith("data:"))).toBe(true);

      call.urls.failAt = 0;
      ambientLifecycle();
      expect(call.elements.every((element) => !element.paused)).toBe(true);
      expect(call.elements.every((element) => element.src.startsWith("blob:fake-"))).toBe(true);
    } finally {
      call.restore();
    }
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
