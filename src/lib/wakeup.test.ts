import { describe, expect, test } from "bun:test";

import { harnessKind, parseScheduleWakeup } from "./wakeup";

const TS = Date.parse("2026-07-07T10:09:45.030Z");

/* Mirrors the parser's fireAtFromClock: a clock-only result's HH:MM:SS anchored
   to the record's UTC day (deterministic across the scanner and browser zones). */
function utcClockEpoch(tsMs: number, h: number, m: number, s: number): number {
  const d = new Date(tsMs);
  d.setUTCHours(h, m, s, 0);
  let e = d.getTime();
  if (e < tsMs - 60_000) e += 86_400_000;
  return e;
}

describe("harnessKind", () => {
  test("maps the harness self-scheduling tools", () => {
    expect(harnessKind("ScheduleWakeup")).toBe("wakeup");
    expect(harnessKind("CronCreate")).toBe("cron");
    expect(harnessKind("Monitor")).toBe("monitor");
    expect(harnessKind("Bash")).toBeNull();
  });
});

describe("parseScheduleWakeup", () => {
  test("derives fire time from timestamp + delaySeconds", () => {
    const info = parseScheduleWakeup(
      { delaySeconds: 1200, reason: "Fallback", prompt: "Continue writing the issue" },
      TS,
    );
    expect(info.fireAt).toBe(TS + 1200 * 1000);
    expect(info.delaySeconds).toBe(1200);
    expect(info.reason).toBe("Fallback");
  });

  test("the resolved delay is authoritative over the requested delay", () => {
    const info = parseScheduleWakeup(
      { delaySeconds: 120, reason: "r", prompt: "p" },
      TS,
      "Next wakeup scheduled for 17:00:00 (in 135s).",
    );
    // ts + the resolved 135s wins over the requested 120s (timezone-independent).
    expect(info.delaySeconds).toBe(135);
    expect(info.fireAt).toBe(TS + 135 * 1000);
  });

  test("uses ts + the resolved delay when the input lacks a delay", () => {
    const info = parseScheduleWakeup(
      { reason: "r", prompt: "p" },
      TS,
      "Next wakeup scheduled for 13:30:00 (in 1215s). Nothing more to do this turn.",
    );
    expect(info.delaySeconds).toBe(1215);
    expect(info.fireAt).toBe(TS + 1215 * 1000);
  });

  test("uses the resolved (in Ns) when the result carries no absolute clock", () => {
    const info = parseScheduleWakeup({ reason: "r", prompt: "p" }, TS, "Rescheduled — in 1215s.");
    expect(info.delaySeconds).toBe(1215);
    expect(info.fireAt).toBe(TS + 1215 * 1000);
  });

  test("falls back to the UTC-anchored clock when no delay is available", () => {
    const info = parseScheduleWakeup({ reason: "r", prompt: "p" }, TS, "Next wakeup scheduled for 13:30:00.");
    expect(info.delaySeconds).toBeNull();
    // Clock-only results are interpreted as UTC so scanner and feed agree.
    expect(info.fireAt).toBe(utcClockEpoch(TS, 13, 30, 0));
    const d = new Date(info.fireAt!);
    expect(d.getUTCHours()).toBe(13);
    expect(d.getUTCMinutes()).toBe(30);
  });

  test("is total on garbage input", () => {
    expect(parseScheduleWakeup(null, null)).toEqual({ fireAt: null, delaySeconds: null, reason: "" });
    expect(parseScheduleWakeup("nope", TS)).toEqual({ fireAt: null, delaySeconds: null, reason: "" });
  });
});
