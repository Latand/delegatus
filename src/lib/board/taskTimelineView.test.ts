import { expect, test } from "bun:test";
import { translate } from "@/lib/i18n";
import type { TranscriptWork } from "./attemptWork";
import { DAY, HOUR, LOUD_SLIPS, anchorShift, attemptSegment, clipSpan, compareTimelineRows, dueMark, lateDuration, localDays, pageTo, startWords, tickOrigin, timelineDuration, timelineWindow, workSegments } from "./taskTimelineView";

const NOW = Date.parse("2026-11-13T08:10:00Z");
const t = (locale: "en" | "uk") => ((key: string, params?: Record<string, string | number>) => translate(locale, key as never, params as never)) as never;

test("the window is one span wide, ends past now at the hour, and pages back by its own width", () => {
  const live = timelineWindow(NOW, 24, null);
  expect(live.end - live.start).toBe(24 * HOUR);
  expect(live.end).toBe(Date.parse("2026-11-13T14:00:00Z"));
  expect(live.paged).toBe(false);
  const page = pageTo(live.liveEnd, 24, Date.parse("2026-10-30T05:58:00Z"));
  const paged = timelineWindow(NOW, 24, page);
  expect(paged.paged).toBe(true);
  expect(paged.liveEnd).toBe(live.liveEnd);
  // The stage's start sits 5 % of a window from the left edge.
  expect((Date.parse("2026-10-30T05:58:00Z") - paged.start) / (24 * HOUR)).toBeCloseTo(0.05, 6);
  // A stage inside the live window pages nowhere: the window stays live.
  expect(timelineWindow(NOW, 24, pageTo(live.liveEnd, 24, NOW - HOUR)).paged).toBe(false);
});

test("segments: a start and a work end run, a start alone ticks, a live attempt without a start makes the live mark, never past the clock", () => {
  expect(attemptSegment({ startedAtMs: NOW - 2 * HOUR, workEndAtMs: NOW - HOUR, live: false }, NOW)).toEqual({ kind: "span", startMs: NOW - 2 * HOUR, endMs: NOW - HOUR });
  expect(attemptSegment({ startedAtMs: NOW - 2 * HOUR, workEndAtMs: NOW + HOUR, live: true }, NOW)).toEqual({ kind: "span", startMs: NOW - 2 * HOUR, endMs: NOW });
  expect(attemptSegment({ startedAtMs: NOW - 2 * HOUR, workEndAtMs: null, live: false }, NOW)).toEqual({ kind: "tick", startMs: NOW - 2 * HOUR });
  expect(attemptSegment({ startedAtMs: null, workEndAtMs: null, live: true }, NOW)).toEqual({ kind: "live" });
  expect(attemptSegment({ startedAtMs: null, workEndAtMs: NOW, live: false }, NOW)).toBeNull();
  expect(attemptSegment({ startedAtMs: NOW + 1, workEndAtMs: null, live: true }, NOW)).toBeNull();
  expect(attemptSegment({ startedAtMs: NOW - HOUR, workEndAtMs: NOW - 2 * HOUR, live: false }, NOW)).toBeNull();
});

test("a span is clipped to the lane at both edges and keeps a visible minimum", () => {
  const view = timelineWindow(NOW, 24, null);
  expect(clipSpan(view.start - 5 * DAY, view.start - DAY, view, 800)).toBeNull();
  expect(clipSpan(view.end + HOUR, view.end + 2 * HOUR, view, 800)).toBeNull();
  const clipped = clipSpan(view.start - 14 * DAY, NOW, view, 800)!;
  expect(clipped.left).toBe(0);
  expect(clipped.left + clipped.width).toBeLessThanOrEqual(800);
  const thin = clipSpan(NOW - 60_000, NOW - 59_000, view, 800)!;
  expect(thin.width).toBeGreaterThanOrEqual(3);
  const edge = clipSpan(view.end - 1000, view.end + HOUR, view, 800)!;
  expect(edge.left + edge.width).toBeLessThanOrEqual(800);
});

test("the due date is a flag in the window, an edge marker outside it, red with its lateness when past", () => {
  const view = timelineWindow(NOW, 24, null);
  const inside = dueMark(new Date(NOW + 4 * HOUR).toISOString(), NOW, view, 800)!;
  expect(inside).toMatchObject({ place: "in", overdue: false, lateMs: 0 });
  expect("x" in inside && inside.x).toBeCloseTo((NOW + 4 * HOUR - view.start) / (24 * HOUR) * 800, 6);
  expect(dueMark(new Date(NOW + 74 * HOUR).toISOString(), NOW, view, 800)).toMatchObject({ place: "after", overdue: false });
  const late = dueMark(new Date(NOW - 96 * HOUR).toISOString(), NOW, view, 800)!;
  expect(late).toMatchObject({ place: "before", overdue: true, lateMs: 96 * HOUR });
  // Overdue by two hours is still inside a day's window, drawn red there.
  expect(dueMark(new Date(NOW - 2 * HOUR).toISOString(), NOW, view, 800)).toMatchObject({ place: "in", overdue: true, lateMs: 2 * HOUR });
  expect(dueMark(undefined, NOW, view, 800)).toBeNull();
  expect(dueMark("not a date", NOW, view, 800)).toBeNull();
});

test("the anchor keeps a text of any width inside the lane while its pole stays under it", () => {
  for (const [x, lane, text] of [[0, 410, 230], [205, 410, 230], [410, 410, 230], [390, 390, 230], [12, 795, 120]] as const) {
    const left = x - anchorShift(x, lane) / 100 * text;
    expect(left).toBeGreaterThanOrEqual(-1e-9);
    expect(left + text).toBeLessThanOrEqual(lane + 1e-9);
    expect(x).toBeGreaterThanOrEqual(left);
    expect(x).toBeLessThanOrEqual(left + text);
  }
});

test("durations of two days or more are written in days, in both languages", () => {
  expect(timelineDuration(340 * HOUR, "uk", t("uk"))).toBe("14 д");
  expect(timelineDuration(340 * HOUR, "en", t("en"))).toBe("14d");
  expect(timelineDuration(2 * DAY, "uk", t("uk"))).toBe("2 д");
  expect(timelineDuration(2 * DAY - 1000, "uk", t("uk"))).toBe("47 год 59 хв");
  expect(timelineDuration(66 * 60_000, "en", t("en"))).toBe("1h 6m");
});

test.each([
  ["uk", [[59_000, "<1 хв"], [60_000, "1 хв"], [(50 * 60 + 44) * 1000, "50 хв"], [((26 * 60 + 36) * 60 + 59) * 1000, "26 год 36 хв"], [(47 * 60 + 59) * 60_000, "47 год 59 хв"], [48 * HOUR, "2 д"]]],
  ["en", [[59_000, "<1m"], [60_000, "1m"], [(50 * 60 + 44) * 1000, "50m"], [((26 * 60 + 36) * 60 + 59) * 1000, "26h 36m"], [(47 * 60 + 59) * 60_000, "47h 59m"], [48 * HOUR, "2d"]]],
] as const)("durations are whole minutes with no seconds and read under a minute in words (%s)", (locale, cases) => {
  for (const [ms, words] of cases) expect(timelineDuration(ms, locale, t(locale))).toBe(words);
});

test("a task's start reads as the time today and the date otherwise, whatever the window", () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  expect(zone).toBeTruthy();
  const today = new Date(NOW); today.setHours(1, 5, 0, 0);
  expect(startWords(today.getTime(), NOW, "en")).toBe("01:05");
  const earlier = new Date(NOW); earlier.setDate(earlier.getDate() - 14); earlier.setHours(12, 0, 0, 0);
  const day = String(earlier.getDate()).padStart(2, "0"), month = String(earlier.getMonth() + 1).padStart(2, "0");
  expect(startWords(earlier.getTime(), NOW, "uk")).toBe(`${day}.${month}`);
  expect(startWords(earlier.getTime(), NOW, "en")).toBe(`${day}/${month}`);
});

test("rows order by due date, overdue first, no date last, then start and id", () => {
  const rows = [
    { id: "d", dueAt: undefined, startMs: 1 },
    { id: "c", dueAt: "2026-11-15T00:00:00Z", startMs: 5 },
    { id: "b", dueAt: "2026-11-15T00:00:00Z", startMs: 2 },
    { id: "a", dueAt: "2026-11-09T00:00:00Z", startMs: 9 },
    { id: "e", dueAt: "2026-11-15T00:00:00Z", startMs: 2 },
    { id: "f", dueAt: undefined, startMs: null },
  ];
  expect(rows.sort(compareTimelineRows).map(row => row.id)).toEqual(["a", "b", "e", "c", "d", "f"]);
});

const MIN = 60_000;
const lifecycle = { startedAtMs: NOW - 26 * HOUR, endAtMs: NOW - HOUR, live: false, workEndAtMs: NOW - HOUR, observedTurn: null };
const evidence = (windows: TranscriptWork["windows"], lastRecordAt: number | null = null, complete = true): TranscriptWork => ({ windows, lastRecordAt, complete });

test("work segments: a 25-hour lifecycle with two 20-minute turns is two spans of 40 minutes in all, and the lifecycle itself is never a span", () => {
  const first = NOW - 20 * HOUR, second = NOW - 5 * HOUR;
  const result = workSegments(lifecycle, evidence([[first, first + 20 * MIN], [second, second + 20 * MIN]]), NOW);
  expect(result).toEqual({ kind: "windows", spans: [[first, first + 20 * MIN], [second, second + 20 * MIN]] });
  if (result.kind !== "windows") throw new Error("windows expected");
  expect(result.spans.reduce((sum, [from, to]) => sum + (to - from), 0)).toBe(40 * MIN);
  expect(result.spans.some(([from, to]) => from === lifecycle.startedAtMs && to === lifecycle.endAtMs)).toBe(false);
});

test("work segments: turns partly outside the lifecycle are clipped to it, and a transcript with no turn inside it draws nothing thick", () => {
  const start = lifecycle.startedAtMs!;
  expect(workSegments(lifecycle, evidence([[start - HOUR, start + 10 * MIN], [lifecycle.endAtMs! - 10 * MIN, lifecycle.endAtMs! + HOUR]]), NOW))
    .toEqual({ kind: "windows", spans: [[start, start + 10 * MIN], [lifecycle.endAtMs! - 10 * MIN, lifecycle.endAtMs!]] });
  expect(workSegments(lifecycle, evidence([[start - 5 * HOUR, start - 4 * HOUR]]), NOW)).toEqual({ kind: "windows", spans: [] });
});

test("work segments: no evidence and no observed turn on a settled attempt is none; an observed closed turn is one span equal to that turn", () => {
  expect(workSegments(lifecycle, undefined, NOW)).toEqual({ kind: "none" });
  expect(workSegments(lifecycle, null, NOW)).toEqual({ kind: "none" });
  const turn = { startedAtMs: NOW - 3 * HOUR, endAtMs: NOW - 2 * HOUR };
  expect(workSegments({ ...lifecycle, observedTurn: turn }, null, NOW)).toEqual({ kind: "windows", spans: [[turn.startedAtMs, turn.endAtMs]] });
});

test("work segments: a live attempt's open turn runs from its start to now, with no start and no evidence it is the fixed live mark, and an unread transcript counts as no evidence", () => {
  const live = { startedAtMs: NOW - 2 * HOUR, endAtMs: null, live: true, workEndAtMs: NOW, observedTurn: null };
  expect(workSegments(live, evidence([[NOW - 30 * MIN, null]]), NOW)).toEqual({ kind: "windows", spans: [[NOW - 30 * MIN, NOW]] });
  expect(workSegments({ ...live, startedAtMs: null }, null, NOW)).toEqual({ kind: "live" });
  expect(workSegments(live, evidence([[NOW - 30 * MIN, NOW - 10 * MIN]], NOW, false), NOW)).toEqual({ kind: "live" });
  expect(workSegments(lifecycle, evidence([[NOW - 20 * HOUR, NOW - 19 * HOUR]], NOW, false), NOW)).toEqual({ kind: "none" });
});

test("lateness is whole minutes under an hour, whole hours under two days and whole days after, in both languages", () => {
  for (const locale of ["uk", "en"] as const) {
    const words = (ms: number) => lateDuration(ms, locale, t(locale));
    expect(words(59 * MIN + 40_000)).toBe(locale === "uk" ? "59 хв" : "59m");
    expect(words(18 * HOUR + 6 * MIN)).toBe(locale === "uk" ? "18 год" : "18h");
    expect(words(2 * DAY + 3 * HOUR)).toBe(timelineDuration(2 * DAY, locale, t(locale)));
    expect(words(2 * DAY + 3 * HOUR)).not.toContain("3");
  }
  expect(lateDuration(30_000, "en", t("en"))).toBe(timelineDuration(30_000, "en", t("en")));
  expect(LOUD_SLIPS).toBe(5);
});

test("the overdue summary reads one for a single task and a maximum for several, in both languages", () => {
  for (const locale of ["uk", "en"] as const) {
    const one = translate(locale, "timeline.group.overdue" as never, { count: 1, duration: "18 год" } as never);
    const many = translate(locale, "timeline.group.overdue" as never, { count: 4, duration: "18 год" } as never);
    expect(one).toContain("1");
    expect(many).toContain("4");
    expect(one).not.toBe(many.replace("4", "1"));
    expect(one).not.toContain("найдовше");
  }
});

test("tick origin: with a six-hour step the ticks land on 00, 06, 12 and 18 in the viewer's zone, and the local days keep their midnights across a DST change", () => {
  const previous = process.env.TZ;
  process.env.TZ = "Europe/Kyiv";
  try {
    const start = Date.parse("2026-11-13T05:17:00Z");
    const ticks: number[] = [];
    for (let ms = tickOrigin(start, 6); ms <= start + 24 * HOUR; ms += 6 * HOUR) ticks.push(ms);
    expect(ticks.map(ms => new Date(ms).getHours())).toEqual([12, 18, 0, 6]);
    for (const ms of ticks) expect(new Date(ms).getHours() % 6).toBe(0);
    expect(tickOrigin(start, 6)).toBeGreaterThanOrEqual(start);
    // Across the last-Sunday-of-October change (2026-10-25) a 72 h window still has a midnight line on each local day.
    const crossing = { start: Date.parse("2026-10-24T08:00:00Z"), end: Date.parse("2026-10-27T08:00:00Z"), liveEnd: 0, paged: false };
    const days = localDays(crossing);
    expect(days.map(day => new Date(day.start).getHours())).toEqual([0, 0, 0, 0]);
    expect(days.map(day => new Date(day.start).getDate())).toEqual([24, 25, 26, 27]);
    expect((days[1]!.end - days[1]!.start) / HOUR).toBe(25);
  } finally {
    if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
  }
});
