import { expect, test } from "bun:test";

import { boardFailures, idleTraceEvent, idleWindow, spendReading, spread, type BoardSummary, type TraceEvent } from "./boardMainThreadReading";

const MAIN = { pid: 7, tid: 1 };
const RUN = "ThreadControllerImpl::RunTask";
/** A trace of one window whose marks stand at 1 s, holding `[at, duration]` tasks in milliseconds after the first mark. */
function trace(tasks: Array<[at: number, ms: number]>, windowMs = 60_000, more: TraceEvent[] = []): TraceEvent[] {
  const event = (name: string, at: number, ms?: number): TraceEvent => ({ ...MAIN, name, ph: ms === undefined ? "I" : "X", ts: (1000 + at) * 1000, ...(ms === undefined ? {} : { dur: ms * 1000 }) });
  return [event("mt-idle-start", 0), event(RUN, 1, 2), ...tasks.map(([at, ms]) => event(RUN, at, ms)), event("mt-idle-end", windowMs), ...more];
}
const idle = (tasks: Array<[number, number]>, windowMs?: number, more?: TraceEvent[]) => idleWindow(trace(tasks, windowMs, more), "mt-idle");
const quick = spread(Array.from({ length: 32 }, () => 20));
const run = (over: Partial<BoardSummary> = {}): BoardSummary => ({ hover: quick, press: quick, click: quick, type: quick, spend: spendReading(Array.from({ length: 32 }, () => 60)), idle: [idle([])], ...over });

test("a run inside every limit is accepted, one short idle task included", () => {
  expect(boardFailures(run())).toEqual([]);
  expect(boardFailures(run({ idle: [idle([]), idle([[30_000, 99]])] }))).toEqual([]);
});

test("one slow opening among 32 is a miss, though the p95 stays under the limit", () => {
  const spend = spendReading([...Array.from({ length: 31 }, () => 60), 182.1]);
  expect(spend).toMatchObject({ attempts: 32, count: 32, p95: 60, max: 182.1, missed: 1 });
  expect(boardFailures(run({ spend }))).toEqual(["cost bubble late or missing in 1 of 32 openings, slowest 182.1 ms"]);
});

test("a bubble that never came is a miss, and too few openings decide nothing", () => {
  const spend = spendReading([...Array.from({ length: 31 }, () => 60), null]);
  expect(spend).toMatchObject({ attempts: 32, count: 31, missed: 1 });
  expect(boardFailures(run({ spend }))).toHaveLength(1);
  expect(boardFailures(run({ spend: spendReading([60, 60]) }))).toEqual(["cost bubble asked for 2 times"]);
});

test("a pause that recurs every four seconds is refused, though no three seconds hold two", () => {
  const window = idle(Array.from({ length: 14 }, (_, n) => [n * 4000 + 100, 120] as [number, number]));
  expect(window).toMatchObject({ longest: 120, peak3s: 1 });
  expect(boardFailures(run({ idle: [window] }))).toEqual(["idle window 1: 14 long tasks", "idle window 1: a task of 120 ms"]);
});

test("one long pause is refused by its length, and two short ones by their count", () => {
  expect(boardFailures(run({ idle: [idle([]), idle([[9000, 121]])] }))).toEqual(["idle window 2: a task of 121 ms"]);
  expect(boardFailures(run({ idle: [idle([[9000, 100]])] }))).toEqual(["idle window 1: a task of 100 ms"]);
  expect(boardFailures(run({ idle: [idle([[9000, 50], [39_000, 50]])] }))).toEqual(["idle window 1: 2 long tasks"]);
  expect(boardFailures(run({ idle: [idle([[9000, 60], [11_000, 60]])] }))).toEqual(["idle window 1: 2 long tasks", "idle window 1: 2 long tasks in three seconds"]);
});

test("a window shorter than a minute is no acceptance", () => {
  expect(boardFailures(run({ idle: [idle([], 32_000)] }))).toEqual(["idle window 1 lasted 32000 ms"]);
  expect(boardFailures(run({ idle: [] }))).toEqual(["no idle window"]);
});

test("a gesture is held to its p95 and to enough answers", () => {
  expect(boardFailures(run({ hover: spread(Array.from({ length: 32 }, () => 101)), type: spread([20]) }))).toEqual(["hover p95 101 ms", "type answered 1 times"]);
});

test("the renderer's outer tasks are counted once, with collections and without other threads", () => {
  const at = (name: string, ms: number, dur: number, thread = MAIN): TraceEvent => ({ ...thread, name, ph: "X", ts: (1000 + ms) * 1000, dur: dur * 1000 });
  const window = idle([[5000, 80]], 60_000, [
    at(RUN, 5010, 60), at("MajorGC", 5005, 70), at(RUN, 20_000, 90, { pid: 7, tid: 2 }), at(RUN, -100, 90), at(RUN, 60_001, 90),
  ]);
  expect(window.tasks).toEqual([{ at: 5000, ms: 80, gcMs: 70 }]);
  expect(window.busyMs).toBe(82);
});

test("a trace without the window's marks or without tasks answers nothing", () => {
  expect(() => idleWindow(trace([]), "mt-other")).toThrow("no whole window");
  expect(() => idleWindow(trace([]).filter(event => event.name !== RUN), "mt-idle")).toThrow("no renderer task");
  expect(trace([]).every(idleTraceEvent)).toBe(true);
  expect(idleTraceEvent({ ...MAIN, name: "Layout", ph: "X", ts: 0, dur: 1 })).toBe(false);
});
