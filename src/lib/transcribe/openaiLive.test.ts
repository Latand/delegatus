import { expect, test } from "bun:test";
import {
  openAiAppendFrame,
  openAiLiveProtocols,
  openAiSessionUpdate,
  openAiTranscriptText,
  OpenAiTurns,
  OPENAI_LIVE_SAMPLE_RATE,
  PcmResampler,
  reduceOpenAiTranscript,
  type OpenAiTranscript,
} from "./openaiLive";

const RATE = 16_000;
const ms = (value: number) => Math.round(RATE * value / 1000);
const filled = (samples: number, value: number) => new Int16Array(samples).fill(value);
const delta = (item: string, text: string) => ({ type: "conversation.item.input_audio_transcription.delta", item_id: item, delta: text });
const completed = (item: string, text: string) => ({ type: "conversation.item.input_audio_transcription.completed", item_id: item, transcript: text });

test("the session asks for 24 kHz PCM, the live model and no server VAD; the secret rides only in the subprotocol", () => {
  expect(openAiSessionUpdate()).toEqual({ type: "session.update", session: { type: "transcription", audio: { input: {
    format: { type: "audio/pcm", rate: OPENAI_LIVE_SAMPLE_RATE },
    transcription: { model: "gpt-live-transcribe", languages: ["uk", "ru", "en"], delay: "low" },
    turn_detection: null,
  } } } });
  // Built at run time: a literal secret-shaped value reads as a credential to the publication gate.
  const secret = ["client", "secret", "fixture"].join("-");
  expect(openAiLiveProtocols(secret)).toEqual(["realtime", `openai-insecure-api-key.${secret}`]);
});

test("an append frame carries the PCM16 bytes as base64, including a view into a larger buffer", () => {
  const whole = Int16Array.from([1, -2, 32767, -32768, 7]);
  const frame = JSON.parse(openAiAppendFrame(whole.subarray(1, 4)));
  expect(frame.type).toBe("input_audio_buffer.append");
  const bytes = Uint8Array.from(atob(frame.audio), c => c.charCodeAt(0));
  expect([...new Int16Array(bytes.buffer)]).toEqual([-2, 32767, -32768]);
  // A replay chunk larger than one argument list still encodes whole.
  const long = filled(100_000, 3);
  const decoded = Uint8Array.from(atob(JSON.parse(openAiAppendFrame(long)).audio), c => c.charCodeAt(0));
  expect(decoded.length).toBe(200_000); expect(new Int16Array(decoded.buffer).every(v => v === 3)).toBe(true);
});

test("the resampler interpolates 16 kHz to 24 kHz and a chunked stream equals the whole stream", () => {
  expect([...new PcmResampler(16_000, 24_000).push(Int16Array.from([0, 300, 600]))]).toEqual([0, 200, 400, 600]);
  const ramp = Int16Array.from({ length: 4801 }, (_, i) => i * 3);
  const whole = [...new PcmResampler(16_000, 24_000).push(ramp)];
  const pieces = new PcmResampler(16_000, 24_000);
  const chunked = [0, 1, 1600, 1601, 3333, 4801].slice(1).flatMap((end, index, ends) => [...pieces.push(ramp.subarray(index ? ends[index - 1] : 0, end))]);
  expect(chunked).toEqual(whole);
  expect(whole).toHaveLength(Math.floor(4800 * 1.5) + 1);
  expect(whole.every((value, index) => value === index * 2)).toBe(true);
});

test("the resampler passes 24 kHz through, keeps a constant level and downsamples 48 kHz", () => {
  const same = filled(480, 9);
  expect(new PcmResampler(24_000, 24_000).push(same)).toBe(same);
  expect([...new PcmResampler(16_000, 24_000).push(filled(1600, 8191))].every(v => v === 8191)).toBe(true);
  expect([...new PcmResampler(48_000, 24_000).push(Int16Array.from([0, 1, 2, 3, 4, 5]))]).toEqual([0, 2, 4]);
  expect(new PcmResampler(16_000, 24_000).push(new Int16Array(0))).toHaveLength(0);
});

test("a turn is committed at the first 700 ms pause after speech, never during speech", () => {
  const turns = new OpenAiTurns(RATE);
  for (let i = 0; i < 50; i++) expect(turns.push(filled(ms(100), 8000))).toBe(false);
  for (let i = 0; i < 6; i++) expect(turns.push(filled(ms(100), 0))).toBe(false);
  expect(turns.push(filled(ms(100), 0))).toBe(true);
  // Quiet relative to the turn's loudest speech counts as a pause even above the floor.
  turns.reset();
  for (let i = 0; i < 5; i++) turns.push(filled(ms(100), 12000));
  for (let i = 0; i < 6; i++) expect(turns.push(filled(ms(100), 1500))).toBe(false);
  expect(turns.push(filled(ms(100), 1500))).toBe(true);
});

test("a short breath inside a phrase does not end the turn", () => {
  const turns = new OpenAiTurns(RATE);
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 5; i++) expect(turns.push(filled(ms(100), 8000))).toBe(false);
    for (let i = 0; i < 6; i++) expect(turns.push(filled(ms(100), 0))).toBe(false);
  }
});

test("silence alone is committed every ten seconds and speech without a pause every thirty", () => {
  const silent = new OpenAiTurns(RATE);
  for (let i = 0; i < 99; i++) expect(silent.push(filled(ms(100), 0))).toBe(false);
  expect(silent.push(filled(ms(100), 0))).toBe(true);
  const speech = new OpenAiTurns(RATE);
  for (let i = 0; i < 299; i++) expect(speech.push(filled(ms(100), 8000))).toBe(false);
  expect(speech.push(filled(ms(100), 8000))).toBe(true);
  expect(speech.length).toBe(ms(30_000));
});

test("under 100 ms a turn is never committable; reset starts a new turn", () => {
  const turns = new OpenAiTurns(RATE);
  turns.push(filled(ms(99), 8000));
  expect(turns.committable).toBe(false);
  turns.push(filled(ms(1), 8000));
  expect(turns.committable).toBe(true);
  turns.reset();
  expect(turns.length).toBe(0); expect(turns.committable).toBe(false);
});

test("reducer: deltas append in arrival order per item, and items keep the order they were first heard", () => {
  let state: OpenAiTranscript = { items: [] };
  for (const event of [delta("a", "При"), delta("b", "Как "), delta("a", "віт"), delta("b", "дела")]) state = reduceOpenAiTranscript(state, event);
  expect(openAiTranscriptText(state)).toBe("Привіт Как дела");
  expect(state.items.map(item => item.id)).toEqual(["a", "b"]);
});

test("reducer: completed replaces the partial once; a repeated completion or a late delta changes nothing", () => {
  let state: OpenAiTranscript = { items: [] };
  state = reduceOpenAiTranscript(state, delta("a", "hello "));
  state = reduceOpenAiTranscript(state, delta("a", "the"));
  state = reduceOpenAiTranscript(state, completed("a", "Hello there."));
  expect(openAiTranscriptText(state)).toBe("Hello there.");
  for (const late of [completed("a", "Hello there."), delta("a", " again"), completed("a", "other")]) {
    expect(reduceOpenAiTranscript(state, late)).toBe(state);
  }
  // A completion with no earlier delta adds its item.
  state = reduceOpenAiTranscript(state, completed("b", "Next."));
  expect(openAiTranscriptText(state)).toBe("Hello there. Next.");
});

test("reducer: malformed and unrelated events leave the state untouched", () => {
  const state: OpenAiTranscript = { items: [{ id: "a", text: "kept", complete: false }] };
  for (const event of [null, "text", 7, { type: "session.created" }, { type: "conversation.item.input_audio_transcription.delta", delta: "x" },
    { type: "conversation.item.input_audio_transcription.completed", item_id: "a" }, { type: "conversation.item.input_audio_transcription.delta", item_id: 3, delta: "x" }]) {
    expect(reduceOpenAiTranscript(state, event)).toBe(state);
  }
});
