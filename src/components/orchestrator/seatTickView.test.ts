import { expect, test } from "bun:test";

import { translate, type MessageKey } from "@/lib/i18n";
import type { SeatTickSettingsAnswer } from "@/lib/monitor/seatTickSettingsAnswer";

import type { BoardMaintenanceAnswer, BoardMaintenanceRunSummary } from "@/lib/boardMaintenance/answer";

import { MAINTENANCE_FAILURES, SEAT_TICK_REASON_KEYS, maintenanceReading, seatTickIntervalWord, seatTickReading, seatTickRootRows, type SeatTickRootInput } from "./seatTickView";

/*
 * What the control says, as a pure function of the settings answer (#1681).
 *
 * The claims under test are the issue's two hard ones: the chip face is the
 * SCHEDULE and the dot is the STATE, never each other's; and a fact the Viewer
 * does not have reads as «unknown» rather than as an age computed from a
 * missing instant.
 */

const t = ((key: MessageKey, params?: Record<string, string | number>) => translate("en", key, params)) as never;
const NOW = Date.parse("2026-09-18T12:00:00.000Z");

type MaintenanceFixture = SeatTickSettingsAnswer & { maintenance: BoardMaintenanceAnswer };

function answer(overrides: Partial<MaintenanceFixture> = {}): MaintenanceFixture {
  return {
    maintenance: {
      enabled: false, intervalHours: 3, defaultIntervalHours: 3, minIntervalHours: 1, maxIntervalHours: 168,
      updatedAt: null, setBy: null, live: null, lastRun: null,
      nextEligibleAt: null, nextRunAt: null, waitingOn: "off", pauseReason: null, runsError: null,
    },
    project: "viewer",
    changed: false,
    at: "2026-09-18T12:00:00.000Z",
    actor: { kind: "gateway", conversationId: null, project: null, seatEpoch: null },
    settings: {
      project: "viewer",
      enabled: true,
      wakeIntervalMinutes: null,
      reason: null,
      monitorPrompt: null,
      until: null,
      updatedAt: null,
      setBy: null,
    },
    effective: {
      enabled: true,
      wakeIntervalMinutes: 60,
      reason: null,
      monitorPrompt: null,
      until: null,
      isDefault: true,
      configured: false,
      lapsed: false,
      updatedAt: null,
    },
    defaults: { project: "viewer", enabled: true, wakeIntervalMinutes: null, reason: null, monitorPrompt: null, until: null, updatedAt: null, setBy: null },
    defaultWakeIntervalMinutes: 60,
    monitorPromptLength: 0,
    cardText: null,
    policy: { checkIntervalMinutes: 5, staleAfterMinutes: 15, retryGuardWakes: 2 },
    state: null,
    stateError: null,
    lastRun: null,
    lastDelivery: null,
    journalError: null,
    ...overrides,
  };
}

function state(overrides: Partial<NonNullable<SeatTickSettingsAnswer["state"]>> = {}): NonNullable<SeatTickSettingsAnswer["state"]> {
  return {
    lastCheckAt: "2026-09-18T11:57:00.000Z",
    lastWakeAt: null,
    lastWakeReasons: [],
    outstandingWake: null,
    retryGuard: [],
    sourceGap: null,
    accountingGap: null,
    ...overrides,
  };
}

const read = (value: SeatTickSettingsAnswer | null, failed = false) => seatTickReading({ answer: value, failed }, NOW, t);

test("a queued wake waits for confirmation for one check, even if the reading is cached", () => {
  const preparedAt = new Date(NOW - 27_000).toISOString();
  const confirmingUntil = new Date(Date.parse(preparedAt) + 300_000).toISOString();
  const outstandingWake = { preparedAt, dispatch: "returned" as const, confirmingUntil };
  const value = answer({
    effective: { ...answer().effective, wakeIntervalMinutes: 40, isDefault: false },
    state: state({ lastCheckAt: preparedAt, outstandingWake }),
  });
  const pending = read(value);
  expect(pending.state).toBe("confirming");
  expect(pending.tone).toBe("pending");
  expect(pending.blocker).toBeNull();
  expect(pending.line).toBe("Tick: every 40 min · sent 27s ago, awaiting confirmation");
  /* The line that always stands keeps to the schedule; the wait is said where the tick is opened. */
  expect(pending.wakeLine).toBe("Wakes every 40 min · last check 27s ago");
  expect(pending.status.headline).toContain("awaiting confirmation");
  expect(pending.status.detail).toBeNull();
  expect(pending.sentence).toContain("confirmation");
  const later = (now: number) => seatTickReading({ answer: value, failed: false }, now, t);
  expect(later(Date.parse(confirmingUntil) - 1).state).toBe("confirming");
  /* Past the wait the tick settles the wake itself: nothing on the screen says it holds anything. */
  expect(later(Date.parse(confirmingUntil)).state).toBe("healthy");
});

test("a sent wake nobody confirmed is named on no line, and no next wake is promised while it stands", () => {
  const unconfirmed = answer({ state: state({
    lastWakeAt: "2026-09-18T11:30:00.000Z", lastWakeReasons: ["interval"],
    outstandingWake: { preparedAt: new Date(NOW).toISOString(), dispatch: "returned" },
  }) });
  for (const locale of ["en", "uk"] as const) {
    const words = ((key: MessageKey, params?: Record<string, string | number>) => translate(locale, key, params)) as never;
    const reading = seatTickReading({ answer: unconfirmed, failed: false }, NOW, words);
    const plain = seatTickReading({ answer: answer({ state: state({ lastWakeAt: "2026-09-18T11:30:00.000Z", lastWakeReasons: ["interval"] }) }), failed: false }, NOW, words);
    expect([reading.state, reading.tone, reading.blocker]).toEqual(["healthy", "ok", null]);
    /* Word for word the reading of a tick with no such wake, less its «next wake» clause. */
    expect([reading.line, reading.sentence, reading.status.headline]).toEqual([plain.line, plain.sentence, plain.status.headline]);
    expect(reading.wakeLine).toBe(reading.status.headline);
    expect(plain.status.detail!.startsWith(`${reading.status.detail} · `)).toBe(true);
  }
  /* A hold the operator can act on still shows through it. */
  expect(read(answer({ state: { ...unconfirmed.state!, accountingGap: "torn" } })).wakeLine).toContain("Next wake held");
  expect(read(answer({ state: { ...unconfirmed.state!, retryGuard: [{ kind: "stalled", wakes: 2 }] } })).state).toBe("blocked");
});

test("pending delivery never hides an independent blocker, stale checks or a pause", () => {
  const preparedAt = new Date(NOW - 27_000).toISOString();
  const outstandingWake = { preparedAt, dispatch: "returned" as const, confirmingUntil: new Date(NOW + 60_000).toISOString() };
  const base = state({ outstandingWake });
  expect(read(answer({ state: { ...base, sourceGap: { source: "children", gap: "unreadable", since: preparedAt } } })).blocker).toContain("unreadable");
  expect(read(answer({ state: base, checkErrorAlarm: { since: preparedAt, detail: "failure" } })).tone).toBe("warn");
  expect(read(answer({ state: { ...base, lastCheckAt: null } })).state).toBe("stale");
  expect(read(answer({ state: base, effective: { ...answer().effective, enabled: false } })).state).toBe("paused");
  for (const wake of [
    { preparedAt, dispatch: "active" as const },
    { ...outstandingWake, dispatch: "refused" as const },
  ]) expect(read(answer({ state: state({ outstandingWake: wake }) })).state).toBe("blocked");
});

test("an interval collapses only where it collapses exactly", () => {
  expect(seatTickIntervalWord(5, t)).toBe("every 5 min");
  /* Not «1 h»: one unit is no clearer than the number the operator typed. */
  expect(seatTickIntervalWord(60, t)).toBe("every 60 min");
  expect(seatTickIntervalWord(90, t)).toBe("every 90 min");
  expect(seatTickIntervalWord(120, t)).toBe("every 2 h");
  expect(seatTickIntervalWord(1440, t)).toBe("every 24 h");
  expect(seatTickIntervalWord(2880, t)).toBe("every 2 d");
});

test("healthy: the face is the schedule, the dot is the state, and the line carries both", () => {
  const reading = read(answer({ state: state() }));
  expect(reading.state).toBe("healthy");
  expect(reading.tone).toBe("ok");
  expect(reading.chip).toBe("hourly");
  expect(reading.line).toBe("Tick: every 60 min · last check 3m ago");
  expect(reading.sentence).toBe("Enabled; last check 3m ago.");
  expect(reading.blocker).toBeNull();
  expect(reading.offDefault).toBe(false);
  /* The status block's wake line: the state once, then the last and the next
     wake — no title, sentence, last-check row or "Blocker: none". */
  expect(reading.status).toEqual({
    headline: "Wakes: every 60 min · last check 3m ago",
    detail: "Last: never · next: at next check",
  });
});

test("a non-default interval changes the face and nothing about the dot", () => {
  const healthy = read(answer({
    settings: { ...answer().settings, wakeIntervalMinutes: 5, reason: "a release afternoon", updatedAt: "2026-09-18T10:00:00.000Z" },
    effective: { ...answer().effective, wakeIntervalMinutes: 5, reason: "a release afternoon", isDefault: false, configured: true, updatedAt: "2026-09-18T10:00:00.000Z" },
    state: state(),
  }));
  expect(healthy.chip).toBe("every 5 min");
  expect(healthy.tone).toBe("ok");
  expect(healthy.offDefault).toBe(true);
  expect(healthy.line).toBe("Tick: every 5 min · last check 3m ago");
});

test("stale: an enabled tick with no recent check reads as enabled AND stale, never as healthy", () => {
  const reading = read(answer({ state: state({ lastCheckAt: "2026-09-18T11:37:00.000Z" }) }));
  expect(reading.state).toBe("stale");
  expect(reading.tone).toBe("warn");
  /* The face still says the schedule: the tick IS configured hourly. */
  expect(reading.chip).toBe("hourly");
  expect(reading.line).toBe("Tick: every 60 min · stale: last check 23m ago");
  expect(reading.sentence).toBe("Stale: last check 23m ago (every 5 min).");
  expect(reading.sentence).not.toContain("checking;");
});

test("stale: a row with no check at all is stale rather than unknown, and no age is invented", () => {
  const reading = read(answer({ state: state({ lastCheckAt: null }) }));
  expect(reading.state).toBe("stale");
  expect(reading.line).toBe("Tick: every 60 min · stale: no check recorded");
  expect(reading.status.headline).toBe("Wakes: every 60 min · stale: no check recorded");
  /* Stale is explained once, in the detail line, with the cadence it missed. */
  expect(reading.status.detail).toBe("Checks run every 5 min — the tick may be down.");
});

test("blocked: the first thing holding the wake back is named, in the operator's order", () => {
  const outstanding = read(answer({
    state: state({
      outstandingWake: { preparedAt: "2026-09-18T10:00:00.000Z", dispatch: "refused" },
      retryGuard: [{ kind: "interval", wakes: 4 }],
    }),
  }));
  expect(outstanding.state).toBe("blocked");
  expect(outstanding.tone).toBe("warn");
  expect(outstanding.line).toBe("Tick: every 60 min · blocked: unresolved wake since 2h ago (dispatch refused)");
  /* The blocker is named once: the headline keeps the plain last check and the
     detail line carries the blocker. */
  expect(outstanding.status.headline).toBe("Wakes: every 60 min · last check 3m ago");
  expect(outstanding.status.detail).toBe("Held: unresolved wake since 2h ago (dispatch refused)");

  const guard = read(answer({ state: state({ retryGuard: [{ kind: "stalled", wakes: 2 }] }) }));
  expect(guard.blocker).toBe("retry guard: stalled lane (2 wakes with no change)");

  const gap = read(answer({ state: state({ sourceGap: { source: "pull-requests", gap: "api-unreachable", since: "2026-09-15T12:00:00.000Z" } }) }));
  expect(gap.blocker).toBe("source gap: pull requests since 3d ago (api-unreachable)");

  const migration = read(answer({ state: state({ accountingGap: "torn" }) }));
  expect(migration.blocker).toContain("accounting import is blocked");
});

test("repeated failed checks take precedence over an older source gap", () => {
  const reading = read(answer({
    checkErrorAlarm: { since: "2026-09-18T11:50:00.000Z", detail: "the project check exceeded its deadline" },
    state: state({ sourceGap: { source: "pull-requests", gap: "timed-out", since: "2026-09-18T10:00:00.000Z" } }),
  }));
  expect(reading.state).toBe("blocked");
  expect(reading.tone).toBe("warn");
  expect(reading.blocker).toBe("checks keep failing since 10m ago");
  expect(reading.status.detail).not.toContain("pull requests");
});

test("paused: the face says off, the dot is muted, and the status says so without a second sentence", () => {
  const reading = read(answer({
    settings: { ...answer().settings, enabled: false, reason: "nothing to do until Monday", updatedAt: "2026-09-18T10:00:00.000Z" },
    effective: { ...answer().effective, enabled: false, reason: "nothing to do until Monday", isDefault: false, configured: true, updatedAt: "2026-09-18T10:00:00.000Z" },
    state: state({ lastWakeAt: "2026-09-18T09:00:00.000Z", lastWakeReasons: ["interval"] }),
    lastDelivery: { at: "2026-09-18T09:00:00.000Z", outcome: "landed" },
  }));
  expect(reading.state).toBe("paused");
  expect(reading.tone).toBe("muted");
  expect(reading.chip).toBe("off");
  expect(reading.line).toBe("Tick: off since 2h ago · last check 3m ago");
  expect(reading.sentence).toBe("Off since 2h ago — no wakes are sent. Checks still run.");
  expect(reading.status).toEqual({ headline: "Wakes: off since 2h ago · last check 3m ago", detail: null });
  /* The last delivery is a Details fact now. */
  expect(reading.lastDelivery).toBe("landed · 3h ago");
});

test("paused and not checked: the pause is stated without claiming checks still run", () => {
  const off = {
    settings: { ...answer().settings, enabled: false, reason: "nothing to do until Monday", updatedAt: "2026-09-18T10:00:00.000Z" },
    effective: { ...answer().effective, enabled: false, reason: "nothing to do until Monday", isDefault: false, configured: true, updatedAt: "2026-09-18T10:00:00.000Z" },
  };
  /* The tick was paused deliberately AND its own checks have stopped. Both are
     facts about this project and the section may not assert only the first. */
  const stopped = read(answer({ ...off, state: state({ lastCheckAt: "2026-09-18T11:30:00.000Z" }) }));
  expect(stopped.state).toBe("paused");
  expect(stopped.chip).toBe("off");
  /* The dot reports the ACTUAL state, so it cannot stay the muted grey of a
     tick that is quiet on purpose and still being checked. */
  expect(stopped.tone).toBe("warn");
  expect(stopped.sentence).toBe("Off since 2h ago — no wakes are sent. Checks also stopped (last 30m ago).");
  expect(stopped.sentence).not.toContain("Checks still run");
  expect(stopped.line).toBe("Tick: off since 2h ago · stale: last check 30m ago");
  expect(stopped.status.detail).toBe("Checks run every 5 min — the tick may be down.");

  /* Paused with the checks still running keeps the original reading. */
  const checked = read(answer({ ...off, state: state() }));
  expect(checked.state).toBe("paused");
  expect(checked.tone).toBe("muted");
  expect(checked.sentence).toBe("Off since 2h ago — no wakes are sent. Checks still run.");

  /* A row with no check at all, while off: the same qualifier, no age. */
  const never = read(answer({ ...off, state: state({ lastCheckAt: null }) }));
  expect(never.tone).toBe("warn");
  expect(never.sentence).toContain("No check recorded.");
  expect(never.sentence).not.toContain("Checks still run");

  /* Off with NO row: nothing has been measured, so the pause is stated and
     the checks are reported as the unknown they are — never as «still run». */
  const noRow = read(answer({ ...off, state: null }));
  expect(noRow.state).toBe("paused");
  expect(noRow.tone).toBe("muted");
  expect(noRow.sentence).toBe("Off since 2h ago — no wakes are sent. State unknown: the tick has not recorded this project yet.");
  expect(noRow.sentence).not.toContain("Checks still run");
});

test("unknown: no row is a hollow dot and the word, with no age anywhere", () => {
  const reading = read(answer());
  expect(reading.state).toBe("unknown");
  expect(reading.tone).toBe("unknown");
  expect(reading.chip).toBe("hourly");
  expect(reading.line).toBe("Tick: every 60 min · state unknown");
  expect(reading.sentence).toBe("State unknown: the tick has not recorded this project yet.");
  expect(reading.status).toEqual({
    headline: "Wakes: every 60 min · state unknown",
    detail: "State unknown: the tick has not recorded this project yet.",
  });
  expect(reading.lastDelivery).toBe("unknown");
});

test("unknown: an unreadable row says which store failed, and the settings still read", () => {
  const reading = read(answer({ state: null, stateError: "the accounting is busy" }));
  expect(reading.state).toBe("unknown");
  expect(reading.sentence).toBe("State unknown: could not read the tick record.");
  expect(reading.chip).toBe("hourly");
});

test("a settings read that never answered says so, and claims nothing about the tick", () => {
  const failed = read(null, true);
  expect(failed.line).toBe("Tick: could not read");
  expect(failed.tone).toBe("unknown");
  expect(failed.status).toEqual({ headline: "Wakes: could not read", detail: null });
  expect(read(null).line).toBe("Tick: loading…");
});

test("the one wake line: the next wake and the interval while healthy, what holds it while blocked, else why nothing is due", () => {
  const healthy = answer({ state: state({ lastWakeAt: "2026-09-18T11:53:00.000Z", lastWakeReasons: ["interval"] }), effective: { ...answer().effective, wakeIntervalMinutes: 20, isDefault: false, configured: true } });
  expect(read(healthy).wakeLine).toBe("Next in 13 min · every 20 min");
  expect(read(answer({ state: state() })).wakeLine).toBe("Next at next check · every 60 min");
  const held = read(answer({ state: state({ outstandingWake: { preparedAt: "2026-09-18T10:00:00.000Z", dispatch: "refused" } }) }));
  expect(held.wakeLine).toBe("Held: unresolved wake since 2h ago (dispatch refused)");
  const stale = read(answer({ state: state({ lastCheckAt: null }) }));
  expect(stale.wakeLine).toBe("Wakes: every 60 min · stale: no check recorded");
  const off = read(answer({ state: state(), effective: { ...answer().effective, enabled: false } }));
  expect(off.wakeLine).toBe(off.status.headline);
  expect(off.wakeLine).not.toContain("Next wake");
  expect(read(null).wakeLine).toBe("Wakes: loading…");
  expect(read(null, true).wakeLine).toBe("Wakes: could not read");
});

/* #1771: a tick whose every wake is refused reads as enabled, checking and
   recently delivering. The last DELIVERED wake beside when the next one is due
   is what makes that visible on the board instead of by asking the seat. */
test("the next wake is read beside the last delivered one, and never invented (#1771)", () => {
  const detail = (value: SeatTickSettingsAnswer) => read(value).status.detail;
  const due = answer({ state: state({ lastWakeAt: "2026-09-18T11:30:00.000Z", lastWakeReasons: ["interval"] }) });
  /* An hour after the last landing, on the hour's cadence. */
  expect(detail(due)).toBe("Last: 30m ago · interval · next: in 30 min");

  /* The interval already spent: the next check is the answer, never an instant
     in the past dressed up as a schedule. */
  expect(detail(answer({ state: state({ lastWakeAt: "2026-09-18T09:00:00.000Z" }) }))).toBe("Last: 3h ago · next: at next check");
  /* A row that has never landed a wake is due at the next check too. */
  expect(detail(answer({ state: state() }))).toBe("Last: never · next: at next check");

  /* A fence is not a schedule: while something holds the next wake back, the
     line says so and names what, once. */
  const fenced = answer({
    state: state({ lastWakeAt: "2026-09-18T11:30:00.000Z", outstandingWake: { preparedAt: "2026-09-18T10:00:00.000Z", dispatch: "refused" } }),
  });
  expect(detail(fenced)).toBe("Held: unresolved wake since 2h ago (dispatch refused)");

  /* Off means nothing is due, and a project with no row says the word. */
  const off = answer({
    effective: { ...answer().effective, enabled: false },
    state: state({ lastWakeAt: "2026-09-18T11:30:00.000Z" }),
  });
  expect(detail(off)).toBeNull();
  expect(detail(answer())).toBe("State unknown: the tick has not recorded this project yet.");

  /* A long cadence collapses into hours rather than counting minutes. */
  const daily = answer({
    effective: { ...answer().effective, wakeIntervalMinutes: 1440 },
    state: state({ lastWakeAt: "2026-09-18T09:00:00.000Z" }),
  });
  expect(detail(daily)).toBe("Last: 3h ago · next: in 21 h");
});

test("both locales carry every wake reason", () => {
  for (const key of SEAT_TICK_REASON_KEYS) {
    expect(translate("en", key), `en ${key}`).not.toBe(key);
    expect(translate("uk", key), `uk ${key}`).not.toBe(key);
  }
});

/*
 * The board maintenance timer's reading (#2162): the states the UI brief names,
 * each as the words, the tone and the card it would show.
 */

function maintenance(overrides: Partial<BoardMaintenanceAnswer> = {}): BoardMaintenanceAnswer {
  return { ...answer().maintenance, ...overrides };
}

function run(overrides: Partial<BoardMaintenanceRunSummary> = {}): BoardMaintenanceRunSummary {
  return {
    runId: "run-1", taskId: "task-1", conversationId: "conv-1", state: "succeeded",
    claimedAt: "2026-09-18T09:00:00.000Z", launchedAt: "2026-09-18T09:00:05.000Z", endedAt: "2026-09-18T09:14:00.000Z",
    failure: null, counts: { writes: 14, tasks: 9, status: 4, closed: 2, created: 1, text: 5, details: 0, looks: 2 }, attentionCount: 3,
    ...overrides,
  };
}

const reading = (value: BoardMaintenanceAnswer | null | undefined, locale = "en") =>
  maintenanceReading(value, NOW, locale, ((key: MessageKey, params?: Record<string, string | number>) => translate(locale as "en" | "uk", key, params)) as never)!;

test("maintenance: an answer with no timer block shows no group", () => {
  expect(maintenanceReading(undefined, NOW, "en", t)).toBeNull();
  expect(maintenanceReading(null, NOW, "en", t)).toBeNull();
});

test("maintenance: off says so on its status line, with no card and no clause about a next run", () => {
  const r = reading(maintenance());
  expect(r.state).toBe("off");
  expect(r.tone).toBe("muted");
  expect(r.status).toEqual({ headline: "Maintenance off", segments: [] });
  expect(r.last).toEqual({ text: "never", links: [] });
  expect(r.next).toBe("off");
  expect(r.cardTaskId).toBeNull();
  expect(r.warning).toBeNull();
});

test("maintenance: on and never run names the first run at the next check", () => {
  const r = reading(maintenance({ enabled: true, intervalHours: 6, waitingOn: null, nextRunAt: "2026-09-18T12:05:00.000Z" }));
  expect(r.state).toBe("on");
  expect(r.tone).toBe("ok");
  expect(r.status.headline).toBe("Maintenance every 6 h · never run");
  expect(r.status.segments).toEqual([{ kind: "text", text: expect.stringMatching(/^first run ≈ \d{2}:\d{2}$/) }]);
  expect(r.next).toMatch(/^first run ≈ \d{2}:\d{2}$/);
});

test("maintenance: a live run reads as running, links its card and defers the next run", () => {
  const r = reading(maintenance({ enabled: true, waitingOn: "live-run", live: run({ state: "running", endedAt: null, taskId: "live-card" }), lastRun: run() }));
  expect(r.state).toBe("running");
  expect(r.status.headline).toMatch(/^Maintenance running since \d{2}:\d{2}$/);
  expect(r.status.segments).toEqual([]);
  expect(r.cardTaskId).toBe("live-card");
  expect(r.next).toBe("after current run");
});

test("maintenance: a succeeded run shows time, count, the need-you link to its card and the next run", () => {
  const r = reading(maintenance({ enabled: true, waitingOn: "interval", lastRun: run(), nextRunAt: "2026-09-18T12:10:00.000Z" }));
  expect(r.tone).toBe("ok");
  expect(r.status.headline).toMatch(/^Maintenance every 3 h · done \d{2}:\d{2}$/);
  expect(r.status.segments).toEqual([
    { kind: "text", text: "9 changed" },
    { kind: "card", text: "3 need you", taskId: "task-1" },
    { kind: "text", text: expect.stringMatching(/^next ≈ \d{2}:\d{2}$/) },
  ]);
  expect(r.last.text).toMatch(/^\d{2}:\d{2} · 9 changed$/);
  expect(r.last.links).toEqual([{ kind: "card", text: "3 need you", taskId: "task-1" }]);
  expect(r.next).toMatch(/^≈ \d{2}:\d{2}$/);
  expect(r.cardTaskId).toBe("task-1");
  /* One needs you, none needs you: the count is a plural and the link goes. */
  expect(reading(maintenance({ enabled: true, lastRun: run({ attentionCount: 1 }) })).status.segments[1]).toMatchObject({ kind: "card", text: "1 needs you" });
  const quiet = reading(maintenance({ enabled: true, lastRun: run({ attentionCount: 0 }) }));
  expect(quiet.last.links).toEqual([]);
  expect(quiet.status.segments).toContainEqual({ kind: "text", text: "nothing needs you" });
});

test("maintenance: a failed run is a warning with its reason by kind, never the engine's detail", () => {
  const r = reading(maintenance({
    enabled: true,
    lastRun: run({ state: "failed", failure: { kind: "no-account", detail: "/srv/engine/state.json refused" } }),
    nextRunAt: "2026-09-18T12:10:00.000Z",
  }));
  expect(r.tone).toBe("warn");
  expect(r.status.headline).toMatch(/^Maintenance every 3 h · failed \d{2}:\d{2}$/);
  expect(r.status.segments).toEqual([
    { kind: "text", text: "no Codex account available" },
    { kind: "accounts", text: "Accounts", engine: "codex" },
    { kind: "text", text: expect.stringMatching(/^retry ≈ \d{2}:\d{2}$/) },
  ]);
  expect(r.last.text).toMatch(/^Failed \d{2}:\d{2} · no Codex account available$/);
  expect(r.last.links).toEqual([{ kind: "accounts", text: "Accounts", engine: "codex" }]);
  expect(JSON.stringify(r)).not.toContain("/srv/engine");
  /* Only a missing account has the Accounts remedy. */
  const other = reading(maintenance({ enabled: true, lastRun: run({ state: "failed", failure: { kind: "host-died", detail: "" } }) }));
  expect(other.last.links).toEqual([]);
  /* A kind this build does not know still reads as a failure, not as blank. */
  const odd = reading(maintenance({ enabled: true, lastRun: run({ state: "failed", failure: { kind: "from-the-future" as never, detail: "" } }) }));
  expect(odd.last.text).toContain("unknown reason");
});

test("maintenance: a no-account run names the engine it launched on, and its Accounts link opens that engine", () => {
  const claude = reading(maintenance({ enabled: true, lastRun: run({ state: "failed", failure: { kind: "no-account", detail: "", engine: "claude" } }) }));
  expect(claude.status.segments).toContainEqual({ kind: "text", text: "no Claude account available" });
  expect(claude.status.segments).toContainEqual({ kind: "accounts", text: "Accounts", engine: "claude" });
  expect(claude.last.text).toMatch(/ · no Claude account available$/);
  expect(claude.last.links).toEqual([{ kind: "accounts", text: "Accounts", engine: "claude" }]);
  const uk = reading(maintenance({ enabled: true, lastRun: run({ state: "failed", failure: { kind: "no-account", detail: "", engine: "claude" } }) }), "uk");
  expect(uk.last.text).toContain("немає акаунта Claude");
  /* A record from before the engine was kept reads as the maintainer row's current engine. */
  const legacy = (engine: "claude" | "codex") => maintenanceReading(maintenance({ enabled: true, lastRun: run({ state: "failed", failure: { kind: "no-account", detail: "" } }) }), NOW, "en", t, engine);
  expect(legacy("claude")!.last.links).toEqual([{ kind: "accounts", text: "Accounts", engine: "claude" }]);
  expect(legacy("codex")!.last.links).toEqual([{ kind: "accounts", text: "Accounts", engine: "codex" }]);
});

test("maintenance: a hold says why the next run waits", () => {
  expect(reading(maintenance({ enabled: true, waitingOn: "deployment", nextRunAt: "2026-09-18T12:05:00.000Z" })).next).toBe("waiting for deployment");
  expect(reading(maintenance({ enabled: true, waitingOn: "no-seat" })).next).toBe("no orchestrator");
  /* No instant and nothing holding it: the checks themselves are off. */
  expect(reading(maintenance({ enabled: true, waitingOn: null, nextRunAt: null })).next).toBe("checks are off");
});

test("maintenance: wakes off pauses it, says so on both lines, and keeps the last result", () => {
  const r = reading(maintenance({ enabled: true, waitingOn: "wakes-off", pauseReason: "paused while wakes are off", lastRun: run(), nextRunAt: null }));
  expect(r.tone).toBe("muted");
  expect(r.next).toBe("paused (wakes off)");
  expect(r.status.segments).toContainEqual({ kind: "text", text: "paused (wakes off)" });
  expect(r.last.text).toMatch(/^\d{2}:\d{2} · 9 changed$/);
  /* A run that was already live carries the pause beside it. */
  const live = reading(maintenance({ enabled: true, waitingOn: "live-run", pauseReason: "paused while wakes are off", live: run({ state: "running", endedAt: null }) }));
  expect(live.status.segments).toEqual([{ kind: "text", text: "paused (wakes off)" }]);
});

test("maintenance: an unreadable run store warns and the setting still reads", () => {
  const r = reading(maintenance({ enabled: true, runsError: "store unreadable" }));
  expect(r.tone).toBe("warn");
  expect(r.warning).toContain("the setting still works");
  expect(r.status.headline).toBe("Maintenance every 3 h · never run");
});

test("maintenance: both locales carry every failure kind and the status words", () => {
  for (const key of Object.values(MAINTENANCE_FAILURES)) {
    expect(translate("en", key), `en ${key}`).not.toBe(key);
    expect(translate("uk", key), `uk ${key}`).not.toBe(key);
  }
  const uk = reading(maintenance({ enabled: true, lastRun: run() }), "uk");
  expect(uk.status.headline).toMatch(/^Обслуговування кожні 3 год · готово \d{2}:\d{2}$/);
  expect(uk.status.segments[0]).toEqual({ kind: "text", text: "змінено 9" });
  expect(uk.status.segments[1]).toEqual({ kind: "card", text: "3 чекають на вас", taskId: "task-1" });
  expect(reading(maintenance({ enabled: true, lastRun: run({ attentionCount: 1 }) }), "uk").status.segments[1]).toMatchObject({ text: "1 чекає на вас" });
  expect(uk.last.text).toMatch(/^\d{2}:\d{2} · змінено 9$/);
  const failed = reading(maintenance({ enabled: true, lastRun: run({ state: "failed", failure: { kind: "no-account", detail: "" } }) }), "uk");
  expect(failed.status.segments).toContainEqual({ kind: "accounts", text: "Акаунти", engine: "codex" });
  expect(failed.last.text).toMatch(/^Помилка \d{2}:\d{2} · /);
});

/*
 * The root list of the panel (docs/design/seat-ticker-menu/build-brief.md
 * §1.1): one row per section, its value on one line from the drafts Save
 * would store, and the auto-rotation hint by precedence.
 */

const tr = (locale: "en" | "uk") => ((key: MessageKey, params?: Record<string, string | number>) => translate(locale, key, params)) as never;

const order = (n: number) => ({ id: `o_00000000000${n}`, scope: "project" as const, term: "changed" as const, about: "other" as const, givenBy: "operator" as const,
  givenAt: "2026-09-18T09:00:00.000Z", question: `Order ${n}?`, decision: `Decision ${n}` });

function fullAnswer(overrides: Partial<MaintenanceFixture> = {}): MaintenanceFixture {
  return answer({
    state: state({ lastWakeAt: "2026-09-18T11:56:00.000Z" }),
    settings: { ...answer().settings, wakeIntervalMinutes: 10 },
    effective: { ...answer().effective, wakeIntervalMinutes: 10, isDefault: false },
    maintenance: maintenance({ enabled: true, intervalHours: 3, waitingOn: null, lastRun: run({ attentionCount: 2 }), nextRunAt: "2026-09-18T14:00:00.000Z" }),
    curation: { enabled: true, intervalHours: 6, live: null, lastRun: null, nextRunAt: "2026-09-18T18:00:00.000Z", waitingOn: null, runsError: null } as never,
    orders: { items: [order(1), order(2), order(3)] },
    autoRotate: { enabled: true, thresholdPercent: 77, defaultPercent: 50, minPercent: 50, maxPercent: 90, maxAgeHours: 24, defaultAgeHours: 6, maxAgeLimit: 168,
      compaction: { compactAtTokens: 167_000, rotateAtTokens: 154_000 }, windowKnown: true, lastAttempt: null, setBy: null, updatedAt: null, why: null },
    release: { enabled: true, askBeforePublish: true, minChanges: 30, minGapHours: 12, available: true,
      status: { live: null, lastRun: null, request: null, hold: null, observation: { reason: "changes", count: 12, lastTag: "v1.2.0" }, blocked: null } } as never,
    ...overrides,
  });
}

function rootInput(value: MaintenanceFixture, overrides: Partial<SeatTickRootInput> = {}): SeatTickRootInput {
  const r = value.autoRotate;
  return {
    record: value,
    reading: seatTickReading({ answer: value, failed: false }, NOW, t),
    wakes: { enabled: value.settings.enabled, interval: value.settings.wakeIntervalMinutes === null ? "" : String(value.settings.wakeIntervalMinutes) },
    notes: 0,
    struckOrders: [],
    autonomy: { enabled: false, hours: "8" },
    storedAutonomy: { state: "off", until: null },
    turbo: { state: "off", on: false, answer: null },
    maintenance: { enabled: value.maintenance?.enabled ?? false, hours: String(value.maintenance?.intervalHours ?? 3) },
    maintenanceView: maintenanceReading(value.maintenance, NOW, "en", t),
    curation: { enabled: value.curation?.enabled ?? false, hours: String(value.curation?.intervalHours ?? 6) },
    autoRotate: { enabled: r?.enabled ?? false, percent: String(r?.thresholdPercent ?? 50), hours: String(r?.maxAgeHours ?? 6) },
    release: { enabled: value.release?.enabled ?? false, ask: value.release?.askBeforePublish ?? true, changes: String(value.release?.minChanges ?? 30), clearHold: false },
    ...overrides,
  };
}

const rows = (input: SeatTickRootInput, locale: "en" | "uk" = "en") => seatTickRootRows(input, NOW, locale, tr(locale));
const valueOf = (input: SeatTickRootInput, key: string, locale: "en" | "uk" = "en") => rows(input, locale).find((row) => row.key === key);

test("root: ten rows in the brief's order, and five of them only where the record carries their section", () => {
  const all = rows(rootInput(fullAnswer()));
  expect(all.map((row) => row.key)).toEqual(["status", "autonomy", "turbo", "wakes", "orders", "maintenance", "curation", "autoRotate", "release", "details"]);
  expect(rows(rootInput(fullAnswer({ orders: undefined, maintenance: undefined as never, curation: undefined, autoRotate: undefined, release: undefined })), "en").map((row) => row.key))
    .toEqual(["status", "autonomy", "turbo", "wakes", "details"]);
  /* Unavailable releases have no row either. */
  const hidden = fullAnswer({ release: { ...fullAnswer().release!, available: false } });
  expect(rows(rootInput(hidden)).some((row) => row.key === "release")).toBe(false);
});

test("root: every row's value in English and Ukrainian, from the drafts", () => {
  const input = rootInput(fullAnswer(), { notes: 2 });
  expect(rows(input).map((row) => [row.title, row.value])).toEqual([
    ["Status", "next in 6 min"],
    ["Full autonomy", "off"],
    ["Turbo", "off"],
    ["Wakes", "every 10 min · 2\u00A0notes"],
    ["Orders in force", "3"],
    ["Maintenance", "2 need you"],
    ["Memory curator", "every 6 h"],
    ["Auto-rotation", "every 24 h"],
    ["Releases", "12/30 · ask"],
    ["Details", ""],
  ]);
  const ukInput = rootInput(fullAnswer(), { notes: 2, maintenanceView: maintenanceReading(fullAnswer().maintenance, NOW, "uk", tr("uk")) });
  ukInput.reading = seatTickReading({ answer: fullAnswer(), failed: false }, NOW, tr("uk"));
  expect(rows(ukInput, "uk").map((row) => [row.title, row.value])).toEqual([
    ["Стан", "наступне через 6 хв"],
    ["Повна автономія", "вимкнено"],
    ["Турбо", "вимкнено"],
    ["Пробудження", "кожні 10 хв · 2\u00A0нот."],
    ["Накази в\u00A0силі", "3"],
    ["Обслуговування", "2 чекають"],
    ["Куратор пам’яті", "кожні 6 год"],
    ["Авторотація", "раз на 24 год"],
    ["Релізи", "12/30 · питати"],
    ["Деталі", ""],
  ]);
  /* «раз на N год» is the real hours value, and 0 hours reads as the threshold. */
  const week = rootInput(fullAnswer(), { autoRotate: { enabled: true, percent: "77", hours: "168" } });
  expect(valueOf(week, "autoRotate", "uk")!.value).toBe("раз на 168 год");
  const percentOnly = rootInput(fullAnswer(), { autoRotate: { enabled: true, percent: "77", hours: "0" } });
  expect(valueOf(percentOnly, "autoRotate", "uk")!.value).toBe("від 77%");
  expect(valueOf(percentOnly, "autoRotate")!.value).toBe("at 77%");
});

test("root: the status row names the state, or the next wake while healthy", () => {
  expect(valueOf(rootInput(fullAnswer({ state: state() })), "status")!.value).toBe("at next check");
  expect(valueOf(rootInput(fullAnswer({ state: null })), "status")!.value).toBe("unknown");
  const paused = fullAnswer({ effective: { ...answer().effective, enabled: false } });
  expect(valueOf(rootInput(paused), "status")!.value).toBe("off");
  const stale = fullAnswer({ state: state({ lastCheckAt: "2026-09-18T11:00:00.000Z" }) });
  expect(valueOf(rootInput(stale), "status")).toMatchObject({ value: "stale", tone: "warn" });
  const blocked = fullAnswer({ state: state({ outstandingWake: { preparedAt: "2026-09-18T10:00:00.000Z", dispatch: "refused" } }) });
  expect(valueOf(rootInput(blocked), "status")).toMatchObject({ value: "held", tone: "warn" });
});

test("root: a sent wake nobody confirmed leaves the schedule on the status row, and promises no next wake", () => {
  const unconfirmed = { preparedAt: "2026-09-18T11:58:00.000Z", dispatch: "returned" as const };
  /* Overdue and not yet due alike: neither reads «at next check». */
  for (const lastWakeAt of ["2026-09-18T11:56:00.000Z", "2026-09-18T10:00:00.000Z"]) {
    const input = rootInput(fullAnswer({ state: state({ lastWakeAt, outstandingWake: unconfirmed }) }));
    expect([input.reading.next, input.reading.nextDue]).toEqual([null, false]);
    expect(valueOf(input, "status")).toMatchObject({ value: "every 10 min", tone: "ok" });
  }
});

test("root: the orders row counts what Save would leave, says when the list cannot be read, and is absent with none", () => {
  expect(valueOf(rootInput(fullAnswer(), { struckOrders: ["o_000000000002", "o_gone"] }), "orders")).toMatchObject({ value: "2", tone: "ok" });
  expect(valueOf(rootInput(fullAnswer({ orders: { items: null } })), "orders")).toMatchObject({ value: "read error", tone: "warn" });
  expect(valueOf(rootInput(fullAnswer({ orders: { items: [] } })), "orders")).toBeUndefined();
});

test("root: drafts override the stored values, so an unsaved edit shows on its row", () => {
  const value = fullAnswer();
  const input = rootInput(value, {
    wakes: { enabled: false, interval: "" },
    autonomy: { enabled: true, hours: "unlimited" },
    maintenance: { enabled: true, hours: "5" },
    curation: { enabled: false, hours: "6" },
    autoRotate: { enabled: true, percent: "60", hours: "12" },
    release: { enabled: true, ask: false, changes: "40", clearHold: false },
  });
  const byKey = Object.fromEntries(rows(input).map((row) => [row.key, row]));
  expect(byKey.wakes!.value).toBe("off");
  expect(byKey.autonomy).toMatchObject({ value: "no end", dot: "autonomy" });
  /* The attention count outranks the cadence; without it the drafted hours show. */
  expect(byKey.maintenance!.value).toBe("2 need you");
  const quiet = fullAnswer({ maintenance: maintenance({ enabled: true, waitingOn: null, lastRun: run({ attentionCount: 0 }) }) });
  expect(valueOf(rootInput(quiet, { maintenance: { enabled: true, hours: "5" } }), "maintenance")!.value).toBe("every 5 h");
  expect(byKey.curation).toMatchObject({ value: "off", tone: "muted" });
  expect(byKey.autoRotate!.value).toBe("every 12 h");
  expect(byKey.autoRotate!.hint!.text).toBe("Threshold 60%, compaction ~167k — rotates at 154k.");
  expect(byKey.release!.value).toBe("12/40 · auto");
  /* A timed autonomy draft ends hours from now; a kept one shows the stored end. */
  const timed = valueOf(rootInput(value, { autonomy: { enabled: true, hours: "8" } }), "autonomy")!.value;
  expect(timed).toMatch(/^until \d{2}:\d{2}$/);
  const kept = valueOf(rootInput(value, { autonomy: { enabled: true, hours: "keep" }, storedAutonomy: { state: "timed", until: "2026-09-18T18:00:00.000Z" } }), "autonomy")!.value;
  expect(kept).toMatch(/^until \d{2}:\d{2}$/);
});

test("root: the auto-rotation hint by precedence — failed, unknown window, compaction, percent only, standard", () => {
  const base = fullAnswer();
  const rotate = base.autoRotate!;
  const hint = (autoRotate: NonNullable<MaintenanceFixture["autoRotate"]>, hours = "24") =>
    valueOf(rootInput(fullAnswer({ autoRotate }), { autoRotate: { enabled: true, percent: "77", hours } }), "autoRotate")!;
  const failed = hint({ ...rotate, windowKnown: false, lastAttempt: { startedAt: "2026-09-18T11:00:00.000Z", nextAttemptAt: "2026-09-18T13:00:00.000Z" } as never });
  expect(failed.hint).toMatchObject({ warn: true, text: expect.stringMatching(/^Attempt at \d{2}:\d{2} failed — retry after \d{2}:\d{2}\.$/) });
  expect(failed.tone).toBe("warn");
  expect(hint({ ...rotate, windowKnown: false }).hint).toEqual({ text: "Model window unknown — context rotation will not trigger.", warn: true });
  expect(hint(rotate).hint).toEqual({ text: "Threshold 77%, compaction ~167k — rotates at 154k.", warn: false });
  expect(hint({ ...rotate, compaction: null }, "0").hint).toEqual({ text: "When idle; time-based rotation is off.", warn: false });
  expect(hint({ ...rotate, compaction: null }).hint).toEqual({ text: "Or at 77% context — when idle.", warn: false });
  /* Off: no hint at all. */
  expect(valueOf(rootInput(base, { autoRotate: { enabled: false, percent: "77", hours: "24" } }), "autoRotate")).toMatchObject({ value: "off", tone: "muted" });
  expect(valueOf(rootInput(base, { autoRotate: { enabled: false, percent: "77", hours: "24" } }), "autoRotate")!.hint).toBeUndefined();
});

test("root: the Ukrainian plural of the maintenance count", () => {
  const count = (attentionCount: number) => {
    const value = fullAnswer({ maintenance: maintenance({ enabled: true, waitingOn: null, lastRun: run({ attentionCount }) }) });
    return valueOf(rootInput(value), "maintenance", "uk")!.value;
  };
  expect([count(1), count(2), count(5), count(21)]).toEqual(["1 чекає", "2 чекають", "5 чекають", "21 чекає"]);
});

test("root: turbo, releases and details name their states", () => {
  const value = fullAnswer();
  const turbo = (state: string, on: boolean, episode: unknown, progress: unknown = null) =>
    valueOf(rootInput(value, { turbo: { state, on, answer: { episode, progress } as never } }), "turbo")!;
  expect(turbo("disabled", false, null).value).toBe("unavailable");
  expect(turbo("switching", true, { until: null, credits: { approved: false } }, { switched: 1, armed: 0, skipped: 0, failed: 1, pending: 3 }).value).toBe("switching 2/5");
  expect(turbo("on", true, { until: "2026-09-18T15:00:00.000Z", credits: { approved: true } })).toMatchObject({ value: expect.stringMatching(/^until \d{2}:\d{2} · credits$/), dot: "turbo" });
  expect(turbo("on", true, { until: null, credits: { approved: false } }).value).toBe("until off");
  const mismatch = fullAnswer({ release: { ...value.release!, status: { ...value.release!.status, observation: { reason: "release-version-mismatch", count: 3, lastTag: "v1" } } } as never });
  expect(valueOf(rootInput(mismatch), "release")).toMatchObject({ value: "version mismatch", tone: "warn" });
  const broken = fullAnswer({ journalError: "/srv/journal unreadable" });
  expect(valueOf(rootInput(broken), "details")).toMatchObject({ value: "read error", tone: "warn" });
  expect(valueOf(rootInput(value), "details")).toMatchObject({ value: "", noDot: true });
});
