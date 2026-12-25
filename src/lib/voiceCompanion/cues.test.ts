import { expect, test } from "bun:test";
import type { CallTonesRequest } from "@/lib/audio/cuePlayer";
import { createWebAudioTransports, synthCueEngine, type AudioContextLike } from "@/lib/audio/webAudioTransport";
import { callTones, createBrowserCues, CUE_ATTACK_SECONDS, CUE_GAP_SECONDS, CUE_PEAK_GAIN, CUE_TONE_SECONDS, CUE_TONES, GIVE_UP_CUE_TONES, TICK_CUE_TONES, TICK_PEAK_GAIN, TIMER_CUE_TONES } from "./cues";

/** What the cues asked the shared transport to play, in order. */
function recorded() {
  const played: CallTonesRequest[] = [];
  let prepared = 0;
  const cues = createBrowserCues((request) => { played.push(request); }, () => { prepared += 1; });
  return { cues, played, prepared: () => prepared };
}

test("the connect, disconnect, timer, tick and give-up tones keep the frequencies, peak gain and envelope they have always had", () => {
  const { cues, played } = recorded();
  cues.connect();
  cues.disconnect();
  cues.timer();
  cues.tick?.();
  cues.giveUp?.();
  /* Literal values: moving the cues onto the shared transport changes none of them. */
  const envelope = { toneSeconds: 0.07, gapSeconds: 0.02, attackSeconds: 0.008 };
  expect(played).toEqual([
    { frequencies: [660, 990], peak: 0.05, ...envelope },
    { frequencies: [990, 660], peak: 0.05, ...envelope },
    { frequencies: [880, 1108, 1319], peak: 0.05, ...envelope },
    { frequencies: [660], peak: 0.012, ...envelope },
    { frequencies: [990, 825, 660], peak: 0.05, ...envelope },
  ]);
  expect([CUE_TONES.low, CUE_TONES.high, ...TIMER_CUE_TONES, ...TICK_CUE_TONES, ...GIVE_UP_CUE_TONES]).toEqual([660, 990, 880, 1108, 1319, 660, 990, 825, 660]);
  expect([CUE_PEAK_GAIN, TICK_PEAK_GAIN, CUE_TONE_SECONDS, CUE_GAP_SECONDS, CUE_ATTACK_SECONDS]).toEqual([0.05, 0.012, 0.07, 0.02, 0.008]);
});

test("the connect and disconnect tones are two quiet notes under 250 ms, the timer three rising under 300 ms, the tick softer than every other cue", () => {
  const span = (request: CallTonesRequest) => request.frequencies.length * (request.toneSeconds + request.gapSeconds) - request.gapSeconds;
  expect(span(callTones([CUE_TONES.low, CUE_TONES.high]))).toBeLessThan(0.25);
  expect(span(callTones(TIMER_CUE_TONES))).toBeLessThan(0.3);
  expect(span(callTones(GIVE_UP_CUE_TONES))).toBeLessThan(0.3);
  expect([...TIMER_CUE_TONES].sort((a, b) => a - b)).toEqual([...TIMER_CUE_TONES]);
  expect(TICK_PEAK_GAIN).toBeLessThan(CUE_PEAK_GAIN);
  expect(CUE_PEAK_GAIN).toBeLessThanOrEqual(0.05);
});

test("preparing on the Talk tap wakes the shared graph, and disposing owns and closes nothing", () => {
  const { cues, prepared } = recorded();
  cues.prepare();
  expect(prepared()).toBe(1);
  expect(() => { cues.dispose(); cues.connect(); }).not.toThrow();
});

test("a cue is best effort: a transport that refuses or throws is silence, never an error", () => {
  const refusing = createBrowserCues(() => { throw new Error("NotAllowedError"); }, () => { throw new Error("locked"); });
  expect(() => { refusing.prepare(); refusing.connect(); refusing.disconnect(); refusing.timer(); refusing.tick?.(); refusing.giveUp?.(); refusing.dispose(); }).not.toThrow();
});

/** A recording AudioContext: every oscillator, its frequency and schedule, and every gain value ever set. */
function fakeGraph() {
  const log = { oscillators: [] as Array<{ type: string; hz: number; start: number | null; stop: number | null }>, gains: [] as number[], destinationConnections: 0 };
  const context = {
    state: "running", currentTime: 10, destination: { id: "out" },
    resume: async () => undefined,
    createGain() {
      const param = {
        setValueAtTime(value: number) { log.gains.push(value); },
        linearRampToValueAtTime(value: number) { log.gains.push(value); },
        exponentialRampToValueAtTime(value: number) { log.gains.push(value); },
      };
      return { gain: param, connect(target: unknown) { if (target === context.destination) log.destinationConnections += 1; } };
    },
    createOscillator() {
      const row = { type: "", hz: 0, start: null as number | null, stop: null as number | null };
      log.oscillators.push(row);
      return {
        set type(value: string) { row.type = value; },
        frequency: { set value(hz: number) { row.hz = hz; } },
        connect() { /* into the tone gain */ }, start(at: number) { row.start = at; }, stop(at: number) { row.stop = at; },
      };
    },
  };
  return { log, context: context as unknown as AudioContextLike };
}

test("on the shared transport a cue is sine oscillators through one gain to the destination, scheduled from now, with no fetch", () => {
  const fetches: unknown[] = [];
  const graph = fakeGraph();
  const transports = createWebAudioTransports(() => graph.context, (async (input: unknown) => { fetches.push(input); return new Response(""); }) as typeof fetch, undefined, synthCueEngine());
  const cues = createBrowserCues((request) => transports.cues.startTones(request));
  cues.connect();
  expect(graph.log.oscillators.map((row) => [row.type, row.hz])).toEqual([["sine", 660], ["sine", 990]]);
  expect(graph.log.destinationConnections).toBe(1);
  expect(graph.log.oscillators.map((row) => row.start)).toEqual([10, 10.09]);
  expect(Math.max(...graph.log.gains)).toBe(CUE_PEAK_GAIN);
  graph.log.oscillators.length = 0;
  graph.log.gains.length = 0;
  cues.tick?.();
  expect(Math.max(...graph.log.gains)).toBe(TICK_PEAK_GAIN);
  expect(fetches).toEqual([]);
});
