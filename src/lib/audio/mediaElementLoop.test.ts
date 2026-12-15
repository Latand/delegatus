import { describe, expect, test } from "bun:test";

import { createFakeMediaElement, fakeClock, playedTo, type FakeMediaElement } from "./mediaElement.fixture";
import { createMediaElementLoopTransport, RAMP_TICK_MS, SILENT_PRIMER } from "./mediaElementLoop";

const SRC = "/audio/ambient/voice-call-loop.wav";

function setup(options: { lockedVolume?: boolean; refusePlay?: boolean; baked?: boolean; resting?: number } = {}) {
  const clock = fakeClock();
  let element: FakeMediaElement | null = null;
  const bakes: { src: string; gain: number }[] = [];
  const transport = createMediaElementLoopTransport({
    createElement: () => (element = createFakeMediaElement(clock, options)),
    clock,
    restingGain: () => options.resting ?? 0.1,
    restingSource:
      options.baked === false
        ? () => null
        : (src, gain) => {
            bakes.push({ src, gain });
            return `blob:baked-${gain}`;
          },
  });
  return {
    clock,
    transport,
    bakes,
    element: () => {
      if (!element) throw new Error("no element was created");
      return element;
    },
  };
}

describe("priming", () => {
  test("nothing plays on an element no gesture has unlocked", () => {
    const { transport } = setup();
    expect(transport.start({ src: SRC, gain: 0.1 })).toBeNull();
    expect(transport.standby(SRC)).toBe(false);
  });

  test("the gesture plays and stops the element muted, inline, looping", () => {
    const { transport, element } = setup();
    transport.prime(SRC);
    const audio = element();
    expect(audio.loop).toBe(true);
    expect(audio.attributes.playsinline).toBe("");
    expect(audio.attributes["webkit-playsinline"]).toBe("");
    expect(audio.muted).toBe(true);
    expect(audio.src).toBe(SRC);
    expect(audio.plays).toBe(1);
    expect(audio.paused).toBe(true);
    expect(transport.primed()).toBe(true);
    expect(transport.volumeAdjustable()).toBe(true);
  });

  test("the primer is a short, valid, silent WAV", () => {
    const bytes = Buffer.from(SILENT_PRIMER.slice(SILENT_PRIMER.indexOf(",") + 1), "base64");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(bytes.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(view.getUint32(40, true)).toBe(bytes.byteLength - 44);
    expect(bytes.byteLength).toBeLessThan(1_000);
    expect(bytes.subarray(44).every((byte) => byte === 0)).toBe(true);
  });

  test("a second gesture does not prime again", () => {
    const { transport, element } = setup();
    transport.prime(SRC);
    transport.prime(SRC);
    expect(element().plays).toBe(1);
  });

  test("an element that ignores volume is detected as such", () => {
    const { transport } = setup({ lockedVolume: true });
    transport.prime(SRC);
    expect(transport.volumeAdjustable()).toBe(false);
  });

  test("a refused play during priming throws nothing", () => {
    const { transport } = setup({ refusePlay: true });
    expect(() => transport.prime(SRC)).not.toThrow();
  });
});

describe("standby", () => {
  test("stands by playing and muted, and rests on request", () => {
    const { transport, element } = setup();
    transport.prime(SRC);
    expect(transport.standby(SRC)).toBe(true);
    expect(element().paused).toBe(false);
    expect(element().muted).toBe(true);
    transport.rest();
    expect(element().paused).toBe(true);
  });

  test("recover keeps a standby muted", () => {
    const { transport, element } = setup();
    transport.prime(SRC);
    transport.standby(SRC);
    element().interrupt();
    transport.recover();
    expect(element().paused).toBe(false);
    expect(element().muted).toBe(true);
  });
});

describe("a voice on the element", () => {
  test("start takes the playing standby at the requested position without a second play", () => {
    const { transport, element } = setup();
    transport.prime(SRC);
    transport.standby(SRC);
    const plays = element().plays;
    const voice = transport.start({ src: SRC, gain: 0, offsetSeconds: 37 });
    expect(voice).not.toBeNull();
    /* 37 s into a 30 s loop is 7 s into its second pass. */
    expect(element().seeks).toEqual([7]);
    expect(element().plays).toBe(plays);
    expect(element().muted).toBe(false);
    expect(element().volume).toBe(0);
    expect(transport.busy()).toBe(true);
  });

  test("a level change is a linear ramp on the clock, sampled as it goes, ending exactly on target", () => {
    const { transport, element, clock } = setup();
    transport.prime(SRC);
    clock.advance(1_000);
    const voice = transport.start({ src: SRC, gain: 0 })!;
    const startedAt = clock.now();
    voice.rampTo(0.2, 1);
    clock.advance(500);
    expect(element().volume).toBeCloseTo(0.1, 5);
    clock.advance(600);
    expect(element().volume).toBe(0.2);
    /* Sampled, never stepped: every write lies on the line from 0 to 0.2. */
    const ramp = element().volumes.filter((sample) => sample.at >= startedAt && sample.at <= startedAt + 1000);
    expect(ramp.length).toBeGreaterThanOrEqual(1000 / RAMP_TICK_MS);
    for (const sample of ramp) expect(sample.value).toBeCloseTo((0.2 * (sample.at - startedAt)) / 1000, 5);
  });

  test("a duck starts from the level sounding now, not from the old target", () => {
    const { transport, element, clock } = setup();
    transport.prime(SRC);
    const voice = transport.start({ src: SRC, gain: 0 })!;
    voice.rampTo(0.2, 1);
    clock.advance(500);
    voice.rampTo(0.05, 0.3);
    /* The first write of the duck is where the rise had got to. */
    expect(element().volumes.at(-1)?.value).toBeCloseTo(0.1, 5);
    clock.advance(150);
    expect(element().volume).toBeCloseTo(0.075, 5);
    clock.advance(200);
    expect(element().volume).toBe(0.05);
  });

  test("pause fades out, answers the position the fade ends on, and pauses once it has", () => {
    const { transport, element, clock } = setup();
    transport.prime(SRC);
    const voice = transport.start({ src: SRC, gain: 0.2 })!;
    playedTo(element(), 29);
    expect(voice.pause(1.5)).toBeCloseTo(0.5, 5);
    expect(element().paused).toBe(false);
    clock.advance(750);
    expect(element().volume).toBeCloseTo(0.1, 5);
    clock.advance(800);
    expect(element().paused).toBe(true);
    expect(transport.busy()).toBe(false);
    expect(voice.resume()).toBe(false);
  });

  test("a park taken back inside its fade keeps the same playback", () => {
    const { transport, element, clock } = setup();
    transport.prime(SRC);
    const voice = transport.start({ src: SRC, gain: 0.2 })!;
    voice.pause(1.5);
    clock.advance(500);
    expect(voice.resume()).toBe(true);
    voice.rampTo(0.2, 0.5);
    clock.advance(5_000);
    expect(element().paused).toBe(false);
    expect(element().volume).toBe(0.2);
    expect(transport.busy()).toBe(true);
  });

  test("stop fades to silence and only then pauses; everything after it is a no-op", () => {
    const { transport, element, clock } = setup();
    transport.prime(SRC);
    const voice = transport.start({ src: SRC, gain: 0.2 })!;
    voice.stop(1.5);
    clock.advance(1500);
    expect(element().volume).toBe(0);
    expect(element().paused).toBe(false);
    clock.advance(100);
    expect(element().paused).toBe(true);
    voice.rampTo(0.3, 0.1);
    voice.stop(1);
    expect(voice.resume()).toBe(false);
    clock.advance(5_000);
    expect(element().volume).toBe(0);
  });

  test("a newer voice supersedes an older one's pending release", () => {
    const { transport, element, clock } = setup();
    transport.prime(SRC);
    const first = transport.start({ src: SRC, gain: 0.2 })!;
    first.stop(1);
    const second = transport.start({ src: SRC, gain: 0, offsetSeconds: 3 })!;
    second.rampTo(0.2, 0.5);
    clock.advance(5_000);
    expect(element().paused).toBe(false);
    expect(element().volume).toBe(0.2);
    first.rampTo(0, 0.1);
    clock.advance(1_000);
    expect(element().volume).toBe(0.2);
  });

  test("position reports where the looping track is", () => {
    const { transport, element } = setup();
    transport.prime(SRC);
    const voice = transport.start({ src: SRC, gain: 0.2 })!;
    playedTo(element(), 12.5);
    expect(voice.position?.()).toBe(12.5);
  });
});

describe("recovery", () => {
  test("an interrupted voice plays again from where it stopped, at the level it was at", () => {
    const { transport, element } = setup();
    transport.prime(SRC);
    transport.start({ src: SRC, gain: 0.2 });
    playedTo(element(), 14);
    element().interrupt();
    const seeks = element().seeks.length;
    transport.recover();
    expect(element().paused).toBe(false);
    expect(element().currentTime).toBe(14);
    expect(element().seeks.length).toBe(seeks);
    expect(element().volume).toBe(0.2);
  });

  test("a refused play is retried by the next recovery", () => {
    const { transport, element } = setup();
    transport.prime(SRC);
    element().refusePlay = true;
    expect(transport.start({ src: SRC, gain: 0.2 })).not.toBeNull();
    expect(element().paused).toBe(true);
    element().refusePlay = false;
    transport.recover();
    expect(element().paused).toBe(false);
  });

  test("an idle element is never started by recovery", () => {
    const { transport, element } = setup();
    transport.prime(SRC);
    const plays = element().plays;
    transport.recover();
    expect(element().plays).toBe(plays);
  });
});

describe("an element whose volume is locked", () => {
  test("plays the copy with the resting level in its samples", () => {
    const { transport, element, bakes } = setup({ lockedVolume: true, resting: 0.0175 });
    transport.prime(SRC);
    transport.start({ src: SRC, gain: 0 });
    expect(bakes.at(-1)).toEqual({ src: SRC, gain: 0.0175 });
    expect(element().src).toBe("blob:baked-0.0175");
  });

  test("refuses the bed while no baked copy exists, rather than play the master at full level", () => {
    const { transport } = setup({ lockedVolume: true, baked: false });
    transport.prime(SRC);
    expect(transport.start({ src: SRC, gain: 0 })).toBeNull();
    expect(transport.standby(SRC)).toBe(false);
  });

  test("sounds as soon as it is asked to rise, and falls silent only when its fade has run", () => {
    const { transport, element, clock } = setup({ lockedVolume: true });
    transport.prime(SRC);
    const voice = transport.start({ src: SRC, gain: 0 })!;
    expect(element().muted).toBe(true);
    voice.rampTo(0.1, 2.5);
    expect(element().muted).toBe(false);
    voice.stop(1.5);
    clock.advance(1000);
    expect(element().muted).toBe(false);
    clock.advance(600);
    expect(element().muted).toBe(true);
    expect(element().paused).toBe(true);
  });
});
