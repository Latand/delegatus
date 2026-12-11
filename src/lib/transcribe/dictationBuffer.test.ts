import { expect, test } from "bun:test";
import {
  DICTATION_ATTEMPT_MS,
  DICTATION_BUFFER_SECONDS,
  DICTATION_BYTES_PER_SAMPLE,
  DICTATION_CONNECT_MS,
  DICTATION_PROBE_MS,
  DICTATION_RECONNECT_MS,
  DICTATION_SEGMENT_MS,
  DICTATION_STALL_MS,
  DICTATION_TOKEN_MS,
  DICTATION_UNCONFIRMED_SECONDS,
  DICTATION_UPLOAD_SAMPLE_RATE,
  dictationBufferSamples,
  quietestCut,
  reconnectDelay,
} from "./dictationBuffer";

/* The batch route refuses larger files (src/app/api/transcribe/route.ts). */
const ROUTE_LIMIT_BYTES = 16 * 1024 * 1024;

test("the retry budget is at least 90 seconds", () => {
  expect(DICTATION_RECONNECT_MS).toBeGreaterThanOrEqual(90_000);
});

test.each([8_000, 16_000, 44_100, 48_000])("the buffer at %i Hz holds the unconfirmed audio, the whole retry span and the last attempt", rate => {
  const samples = dictationBufferSamples(rate);
  expect(samples).toBeGreaterThanOrEqual(rate * (DICTATION_UNCONFIRMED_SECONDS + (DICTATION_RECONNECT_MS + DICTATION_ATTEMPT_MS) / 1000));
  expect(samples / rate).toBeCloseTo(DICTATION_BUFFER_SECONDS, 3);
});

test("the last attempt's allowance covers a segment upload, and a reconnect through its token, connect, stall wait and probe", () => {
  expect(DICTATION_ATTEMPT_MS).toBeGreaterThanOrEqual(DICTATION_SEGMENT_MS);
  expect(DICTATION_ATTEMPT_MS).toBeGreaterThanOrEqual(DICTATION_TOKEN_MS + DICTATION_CONNECT_MS + DICTATION_STALL_MS + DICTATION_PROBE_MS);
  expect(DICTATION_BUFFER_SECONDS * 1000).toBeGreaterThanOrEqual(DICTATION_UNCONFIRMED_SECONDS * 1000 + DICTATION_RECONNECT_MS
    + DICTATION_TOKEN_MS + DICTATION_CONNECT_MS + DICTATION_STALL_MS + DICTATION_PROBE_MS);
});

test("at 16 kHz the buffer is 16-bit PCM of the whole span and its upload fits the batch route", () => {
  expect(dictationBufferSamples(16_000) * DICTATION_BYTES_PER_SAMPLE).toBe(16_000 * DICTATION_BUFFER_SECONDS * 2);
  expect(44 + DICTATION_BUFFER_SECONDS * DICTATION_UPLOAD_SAMPLE_RATE * DICTATION_BYTES_PER_SAMPLE).toBeLessThanOrEqual(ROUTE_LIMIT_BYTES);
});

test("backoff attempts fill the budget exactly and never wait past it", () => {
  let elapsed = 0;
  const delays: number[] = [];
  while (elapsed < DICTATION_RECONNECT_MS) {
    const delay = reconnectDelay(delays.length, DICTATION_RECONNECT_MS - elapsed);
    expect(delay).toBeGreaterThan(0);
    delays.push(delay); elapsed += delay;
  }
  expect(elapsed).toBe(DICTATION_RECONNECT_MS);
  expect(delays.slice(0, 5)).toEqual([1_000, 2_000, 4_000, 8_000, 8_000]);
});

test("a segment cut lands in the middle of the first quietest window, across chunk seams", () => {
  const loud = new Int16Array(10).fill(1000);
  const quiet = new Int16Array(10);
  // Windows of 4 from offset 8: [8,12) spans the loud/quiet seam, [12,16) is the first silent one.
  expect(quietestCut([loud, quiet, loud], 8, 30, 4)).toBe(14);
  expect(quietestCut([loud, loud], 0, 20, 4)).toBe(2);
  expect(quietestCut([loud], 0, 0, 4)).toBe(0);
});
