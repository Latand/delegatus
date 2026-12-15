import { describe, expect, test } from "bun:test";

import { createFakeMediaElement, fakeClock, playedTo, type FakeMediaElement } from "./mediaElement.fixture";
import { createMediaElementLoopTransport, RAMP_TICK_MS, SILENT_PRIMER } from "./mediaElementLoop";

const SRC = "/audio/ambient/voice-call-loop.wav";

function setup(options: { lockedVolume?: boolean; refusePlay?: boolean; abortPlay?: boolean; refuseRung?: number; baked?: boolean; resting?: number; rungs?: readonly number[] } = {}) {
  const clock = fakeClock();
  const elements: FakeMediaElement[] = [];
  const bakes: { src: string; gains: readonly number[] }[] = [];
  const released: string[] = [];
  const transport = createMediaElementLoopTransport({
    createElement: () => {
      const created = createFakeMediaElement(clock, { ...options, refusePlay: options.refusePlay || options.refuseRung === elements.length });
      elements.push(created);
      return created;
    },
    clock,
    restingGain: () => options.resting ?? 0.1,
    levelRungs: options.rungs,
    restingSources:
      options.baked === false
        ? () => null
        : (src, gains) => {
            bakes.push({ src, gains });
            return gains.map((gain) => `blob:baked-${gain}`);
          },
    released: (source) => void released.push(source),
  });
  return {
    clock,
    transport,
    bakes,
    released,
    elements,
    element: () => {
      if (!elements[0]) throw new Error("no element was created");
      return elements[0];
    },
  };
}

describe("priming", () => {
  test("nothing plays on an element no gesture has unlocked", async () => {
    const { transport } = setup();
    expect(transport.start({ src: SRC, gain: 0.1 })).toBeNull();
    expect(transport.standby(SRC)).toBe(false);
  });

  test("the gesture plays and stops the element muted, inline, looping", async () => {
    const { transport, element } = setup();
    await transport.prime(SRC);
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

  test("the primer is a short, valid, silent WAV", async () => {
    const bytes = Buffer.from(SILENT_PRIMER.slice(SILENT_PRIMER.indexOf(",") + 1), "base64");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(bytes.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(bytes.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(view.getUint32(40, true)).toBe(bytes.byteLength - 44);
    expect(bytes.byteLength).toBeLessThan(1_000);
    expect(bytes.subarray(44).every((byte) => byte === 0)).toBe(true);
  });

  test("a second gesture does not prime an element that is already unlocked", async () => {
    const { transport, element } = setup();
    await transport.prime(SRC);
    await transport.prime(SRC);
    expect(element().plays).toBe(1);
  });

  test("an element that ignores volume is detected as such", async () => {
    const { transport } = setup({ lockedVolume: true });
    await transport.prime(SRC);
    expect(transport.volumeAdjustable()).toBe(false);
  });

  test("a refused play throws nothing and leaves the element unprimed", async () => {
    const { transport } = setup({ refusePlay: true });
    expect(await transport.prime(SRC)).toBe(false);
    expect(transport.primed()).toBe(false);
  });

  test("a refused gesture is tried again on the next one, and primes only once one is accepted", async () => {
    const { transport, element } = setup({ refusePlay: true });
    await transport.prime(SRC);
    expect(element().plays).toBe(1);
    expect(transport.primed()).toBe(false);
    expect(transport.standby(SRC)).toBe(false);
    expect(transport.start({ src: SRC, gain: 0.1 })).toBeNull();

    element().refusePlay = false;
    expect(await transport.prime(SRC)).toBe(true);
    expect(element().plays).toBe(2);
    expect(transport.primed()).toBe(true);
    await transport.prime(SRC);
    expect(element().plays).toBe(2);
    expect(transport.standby(SRC)).toBe(true);
  });

  test("a play cut short after it was accepted counts as unlocked", async () => {
    const { transport } = setup({ abortPlay: true });
    expect(await transport.prime(SRC)).toBe(true);
    expect(transport.primed()).toBe(true);
  });

  test("two gestures in the same instant share one attempt", async () => {
    const { transport, element } = setup();
    const first = transport.prime(SRC);
    const second = transport.prime(SRC);
    await Promise.all([first, second]);
    expect(element().plays).toBe(1);
  });

  test("a standby asked for before the first gesture has answered is refused, and the element then rests", async () => {
    const { transport, element } = setup();
    const pending = transport.prime(SRC);
    expect(transport.standby(SRC)).toBe(false);
    await pending;
    expect(element().paused).toBe(true);
    expect(transport.standby(SRC)).toBe(true);
    expect(element().paused).toBe(false);
  });
});

describe("standby", () => {
  test("stands by playing and muted, and rests on request", async () => {
    const { transport, element } = setup();
    await transport.prime(SRC);
    expect(transport.standby(SRC)).toBe(true);
    expect(element().paused).toBe(false);
    expect(element().muted).toBe(true);
    transport.rest();
    expect(element().paused).toBe(true);
  });

  test("recover keeps a standby muted", async () => {
    const { transport, element } = setup();
    await transport.prime(SRC);
    transport.standby(SRC);
    element().interrupt();
    transport.recover();
    expect(element().paused).toBe(false);
    expect(element().muted).toBe(true);
  });
});

describe("a voice on the element", () => {
  test("start takes the playing standby at the requested position without a second play", async () => {
    const { transport, element } = setup();
    await transport.prime(SRC);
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

  test("a level change is a linear ramp on the clock, sampled as it goes, ending exactly on target", async () => {
    const { transport, element, clock } = setup();
    await transport.prime(SRC);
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

  test("a duck starts from the level sounding now, not from the old target", async () => {
    const { transport, element, clock } = setup();
    await transport.prime(SRC);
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

  test("pause fades out, answers the position the fade ends on, and pauses once it has", async () => {
    const { transport, element, clock } = setup();
    await transport.prime(SRC);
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

  test("a park taken back inside its fade keeps the same playback", async () => {
    const { transport, element, clock } = setup();
    await transport.prime(SRC);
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

  test("stop fades to silence and only then pauses; everything after it is a no-op", async () => {
    const { transport, element, clock } = setup();
    await transport.prime(SRC);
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

  test("a newer voice supersedes an older one's pending release", async () => {
    const { transport, element, clock } = setup();
    await transport.prime(SRC);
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

  test("position reports where the looping track is", async () => {
    const { transport, element } = setup();
    await transport.prime(SRC);
    const voice = transport.start({ src: SRC, gain: 0.2 })!;
    playedTo(element(), 12.5);
    expect(voice.position?.()).toBe(12.5);
  });
});

describe("recovery", () => {
  test("an interrupted voice plays again from where it stopped, at the level it was at", async () => {
    const { transport, element } = setup();
    await transport.prime(SRC);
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

  test("a refused play is retried by the next recovery", async () => {
    const { transport, element } = setup();
    await transport.prime(SRC);
    element().refusePlay = true;
    expect(transport.start({ src: SRC, gain: 0.2 })).not.toBeNull();
    expect(element().paused).toBe(true);
    element().refusePlay = false;
    transport.recover();
    expect(element().paused).toBe(false);
  });

  test("an idle element is never started by recovery", async () => {
    const { transport, element } = setup();
    await transport.prime(SRC);
    const plays = element().plays;
    transport.recover();
    expect(element().plays).toBe(plays);
  });
});

describe("an element whose volume is locked", () => {
  /** Resting level 0.1 on rungs [1, 0.4, 0.25, 0.1]: four elements, one audible at a time. */
  const ladder = { lockedVolume: true, resting: 0.1, rungs: [1, 0.4, 0.25, 0.1] } as const;
  const audible = (elements: FakeMediaElement[]) => elements.map((audio, index) => (audio.muted ? -1 : index)).filter((index) => index >= 0);

  test("keeps one element per rung, each playing the copy with that rung's level in its samples", async () => {
    const { transport, elements, bakes } = setup(ladder);
    await transport.prime(SRC);
    expect(elements).toHaveLength(4);
    expect(elements.every((audio) => audio.plays === 1 && audio.paused)).toBe(true);
    transport.start({ src: SRC, gain: 0 });
    expect(bakes.at(-1)?.src).toBe(SRC);
    expect(bakes.at(-1)?.gains.map((gain) => Math.round(gain * 1e6) / 1e6)).toEqual([0.1, 0.04, 0.025, 0.01]);
    expect(elements.map((audio) => audio.src)).toEqual(bakes.at(-1)!.gains.map((gain) => `blob:baked-${gain}`));
    expect(elements.every((audio) => !audio.paused)).toBe(true);
  });

  test("an adjustable element needs only the one", async () => {
    const { transport, elements } = setup({ resting: 0.1, rungs: [1, 0.4, 0.25] });
    await transport.prime(SRC);
    expect(elements).toHaveLength(1);
  });

  test("a refused rung keeps the whole ladder unprimed until every rung has been unlocked", async () => {
    const { transport, elements } = setup({ ...ladder, refuseRung: 3 });
    expect(await transport.prime(SRC)).toBe(false);
    expect(transport.primed()).toBe(false);
    expect(transport.start({ src: SRC, gain: 0.1 })).toBeNull();
    const plays = elements.map((audio) => audio.plays);
    elements[3].refusePlay = false;
    expect(await transport.prime(SRC)).toBe(true);
    expect(elements.map((audio) => audio.plays)).toEqual([plays[0], plays[1], plays[2], plays[3] + 1]);
    expect(transport.primed()).toBe(true);
  });

  test("refuses the bed while no baked copy exists, rather than play the master at full level", async () => {
    const { transport, elements } = setup({ ...ladder, baked: false });
    await transport.prime(SRC);
    expect(transport.start({ src: SRC, gain: 0 })).toBeNull();
    expect(transport.standby(SRC)).toBe(false);
    expect(elements.every((audio) => audio.paused)).toBe(true);
  });

  test("standing by plays every rung muted", async () => {
    const { transport, elements } = setup(ladder);
    await transport.prime(SRC);
    expect(transport.standby(SRC)).toBe(true);
    expect(elements.every((audio) => !audio.paused)).toBe(true);
    expect(audible(elements)).toEqual([]);
  });

  test("the resting level sounds the first rung only, and silence sounds none", async () => {
    const { transport, elements, clock } = setup(ladder);
    await transport.prime(SRC);
    const voice = transport.start({ src: SRC, gain: 0 })!;
    expect(audible(elements)).toEqual([]);
    voice.rampTo(0.1, 0.01);
    clock.advance(50);
    expect(audible(elements)).toEqual([0]);
  });

  test("a speech duck switches to the speech rung and the recovery switches back, one rung audible throughout", async () => {
    const { transport, elements, clock } = setup(ladder);
    await transport.prime(SRC);
    const voice = transport.start({ src: SRC, gain: 0.1 })!;
    expect(audible(elements)).toEqual([0]);

    voice.rampTo(0.1 * 0.25, 0.3);
    const seen = new Set<number>();
    for (let ms = 0; ms < 300; ms += 50) {
      clock.advance(50);
      expect(audible(elements)).toHaveLength(1);
      seen.add(audible(elements)[0]);
    }
    expect(audible(elements)).toEqual([2]);
    expect(seen.has(2)).toBe(true);

    voice.rampTo(0.1, 0.9);
    clock.advance(1_000);
    expect(audible(elements)).toEqual([0]);
  });

  test("a priority cue duck lands on the cue rung", async () => {
    const { transport, elements, clock } = setup(ladder);
    await transport.prime(SRC);
    const voice = transport.start({ src: SRC, gain: 0.1 })!;
    voice.rampTo(0.1 * 0.4, 0.3);
    clock.advance(400);
    expect(audible(elements)).toEqual([1]);
  });

  test("a fade-out walks down the rungs, ends silent, and only then pauses every element", async () => {
    const { transport, elements, clock } = setup(ladder);
    await transport.prime(SRC);
    const voice = transport.start({ src: SRC, gain: 0.1 })!;
    voice.stop(1.5);
    const walked: number[] = [];
    for (let ms = 0; ms < 1_500; ms += 50) {
      clock.advance(50);
      const now = audible(elements);
      if (now.length === 1 && walked.at(-1) !== now[0]) walked.push(now[0]);
    }
    /* Never louder as it goes, and through more than a single step. */
    expect(walked).toEqual([...walked].sort((a, b) => a - b));
    expect(walked.length).toBeGreaterThanOrEqual(3);
    expect(audible(elements)).toEqual([]);
    expect(elements.every((audio) => !audio.paused)).toBe(true);
    clock.advance(100);
    expect(elements.every((audio) => audio.paused)).toBe(true);
  });

  test("a fade-in walks up the rungs from silence", async () => {
    const { transport, elements, clock } = setup(ladder);
    await transport.prime(SRC);
    const voice = transport.start({ src: SRC, gain: 0 })!;
    voice.rampTo(0.1, 2.5);
    const walked: number[] = [];
    for (let ms = 0; ms < 2_500; ms += 50) {
      clock.advance(50);
      const now = audible(elements);
      if (now.length === 1 && walked.at(-1) !== now[0]) walked.push(now[0]);
    }
    expect(walked).toEqual([...walked].sort((a, b) => b - a));
    expect(walked.at(-1)).toBe(0);
    expect(walked.length).toBeGreaterThanOrEqual(3);
  });

  test("a rung that has drifted from the first is pulled back into step before it sounds", async () => {
    const { transport, elements, clock } = setup(ladder);
    await transport.prime(SRC);
    const voice = transport.start({ src: SRC, gain: 0.1 })!;
    playedTo(elements[0], 12);
    playedTo(elements[2], 12.6);
    voice.rampTo(0.1 * 0.25, 0.01);
    clock.advance(50);
    expect(audible(elements)).toEqual([2]);
    expect(elements[2].seeks.at(-1)).toBe(12);
    /* A rung within tolerance is left alone. */
    playedTo(elements[1], 12.05);
    const seeks = elements[1].seeks.length;
    voice.rampTo(0.1 * 0.4, 0.01);
    clock.advance(50);
    expect(elements[1].seeks.length).toBe(seeks);
  });

  test("position comes from the first rung", async () => {
    const { transport, elements } = setup(ladder);
    await transport.prime(SRC);
    const voice = transport.start({ src: SRC, gain: 0.1 })!;
    playedTo(elements[0], 9.5);
    expect(voice.position?.()).toBe(9.5);
  });

  test("an interruption is recovered on every rung, keeping the same one audible", async () => {
    const { transport, elements } = setup(ladder);
    await transport.prime(SRC);
    transport.start({ src: SRC, gain: 0.1 });
    for (const audio of elements) audio.interrupt();
    transport.recover();
    expect(elements.every((audio) => !audio.paused)).toBe(true);
    expect(audible(elements)).toEqual([0]);
  });

  test("moving to a new set of copies tells the maker which one each element left", async () => {
    let resting = 0.1;
    const clock = fakeClock();
    const elements: FakeMediaElement[] = [];
    const released: string[] = [];
    const transport = createMediaElementLoopTransport({
      createElement: () => {
        const created = createFakeMediaElement(clock, { lockedVolume: true });
        elements.push(created);
        return created;
      },
      clock,
      restingGain: () => resting,
      levelRungs: [1, 0.5],
      restingSources: (_src, gains) => gains.map((gain) => `blob:${gain}`),
      released: (source) => void released.push(source),
    });
    await transport.prime(SRC);
    expect(transport.standby(SRC)).toBe(true);
    /* The primer each element started on is let go as soon as the copies are loaded. */
    expect(released).toEqual([SRC, SRC]);
    released.length = 0;
    expect(transport.standby(SRC)).toBe(true);
    expect(released).toEqual([]);
    resting = 0.2;
    expect(transport.standby(SRC)).toBe(true);
    expect(released.sort()).toEqual(["blob:0.05", "blob:0.1"]);
    expect(elements.map((audio) => audio.src)).toEqual(["blob:0.2", "blob:0.1"]);
  });
});
