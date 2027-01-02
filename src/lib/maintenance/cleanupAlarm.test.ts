import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { seatTickSignalVersion } from "@/lib/monitor/seatTick";
import type { DiskPressure } from "@/lib/state/diskPressure";
import { cleanupAlarms, cleanupAlarmSignals, type CleanupAlarmInput } from "./cleanupAlarm";
import { recordPass, recordPassOpened, resetPassLedgerForTests, type PassState } from "./passLedger";

const NOW = Date.UTC(2026, 11, 22, 7), MINUTE = 60_000, HOUR = 60 * MINUTE, GiB = 1024 ** 3;
const at = (offset: number) => new Date(NOW + offset).toISOString();
const seat = { conversationId: "conversation_fixture", seatEpoch: 3 };
const done = (offset: number, removed = 0): PassState => ({ last: { at: at(offset), outcome: "done", removed, errors: 0 }, failures: 0, notBefore: null,
  doneAt: at(offset), ...(removed ? { removedAt: at(offset) } : {}) });
const disk = (level: "ok" | "warning", episode: string | null, freeGiB = 63): DiskPressure => ({ at: at(0), episode, warningBytes: 92 * GiB, criticalBytes: 5 * GiB,
  volumes: [{ volume: "1", roles: ["state"], freeBytes: freeGiB * GiB, totalBytes: 920 * GiB, level }],
  consumers: [{ kind: "temp", bytes: 40 * GiB, measuredAt: at(0) }, { kind: "worktrees", bytes: 120 * GiB, measuredAt: at(0) }] });
const input = (fields: Partial<CleanupAlarmInput> = {}): CleanupAlarmInput => ({ now: NOW, servingSince: NOW - 24 * HOUR, pressure: disk("ok", null, 300),
  passes: { worktrees: done(-20 * MINUTE), temp: done(-30 * MINUTE), "attempt-temp": done(-MINUTE), "temporary-data": done(-MINUTE, 1) }, ...fields });

let state = "", previous: string | undefined;
beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = state = fs.mkdtempSync(path.join(os.tmpdir(), "llv-cleanup-alarm-"));
  resetPassLedgerForTests();
});
afterEach(() => {
  resetPassLedgerForTests();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(state, { recursive: true, force: true });
});

test("passes that end on time on a healthy disk raise nothing", () => {
  expect(cleanupAlarms(input())).toEqual([]);
  // A pass under way inside its expected time, and two failures, are ordinary.
  expect(cleanupAlarms(input({ passes: { worktrees: { ...done(-3 * HOUR), openedAt: at(-110 * MINUTE) },
    temp: { ...done(-HOUR), openedAt: at(-20 * MINUTE), failures: 2, last: { at: at(-10 * MINUTE), outcome: "memory-cap", removed: 0, errors: 1 } } } }))).toEqual([]);
  // A finished pass whose rows had errors did its work.
  expect(cleanupAlarms(input({ passes: { temp: { ...done(-MINUTE), failures: 9, last: { at: at(-MINUTE), outcome: "done", removed: 0, errors: 2 } } } }))).toEqual([]);
});

test("a pass that has not finished in time names itself, the reason, the free space and the largest holders", () => {
  const worktrees: PassState = { ...done(-30 * HOUR), openedAt: at(-5 * HOUR), failures: 2, notBefore: NOW + 10 * MINUTE,
    last: { at: at(-MINUTE), outcome: "memory-cap", removed: 0, errors: 1, reason: "worktree sweep exceeded its 768 MiB memory cap" } };
  const [alarm, ...rest] = cleanupAlarms(input({ passes: { worktrees }, pressure: disk("warning", at(-10 * MINUTE)),
    worktrees: { keptCounts: { retention: 71, "ignored-files": 21, "in-use": 3 }, keptBytes: { retention: 28 * GiB, "ignored-files": 6 * GiB, "in-use": 0 } } }));
  expect(rest).toEqual([]);
  expect(alarm).toMatchObject({ id: "disk-cleaner:alarm:worktrees", episode: at(-5 * HOUR) });
  for (const fact of ["worktree sweep", "5 h", "768 MiB memory cap", "63.00 GiB of 920.00 GiB", "worktrees 120.00 GiB, temp 40.00 GiB", "retention 28.00 GiB (71)", at(10 * MINUTE)])
    expect(alarm!.label).toContain(fact);
});

test("three failed attempts raise the alarm before the pass is late, and a pass that stopped running raises it too", () => {
  const failing: PassState = { ...done(-2 * HOUR), openedAt: at(-40 * MINUTE), failures: 3, last: { at: at(-MINUTE), outcome: "failed", removed: 0, errors: 1, reason: "invalid report" } };
  expect(cleanupAlarms(input({ passes: { temp: failing } })).map(alarm => [alarm.id, alarm.episode])).toEqual([["disk-cleaner:alarm:temp", at(-40 * MINUTE)]]);
  expect(cleanupAlarms(input({ passes: { temp: done(-5 * HOUR) } })).map(alarm => alarm.id)).toEqual(["disk-cleaner:alarm:temp"]);
  expect(cleanupAlarms(input({ passes: { worktrees: { last: null, failures: 0, notBefore: null } } })).map(alarm => alarm.id)).toEqual(["disk-cleaner:alarm:worktrees"]);
  // An installation that never retired a release has no such job.
  expect(cleanupAlarms(input({ passes: { "release-retention": { last: null, failures: 0, notBefore: null } } }))).toEqual([]);
  // A Viewer that was off overnight first lets the interrupted pass go on.
  expect(cleanupAlarms(input({ servingSince: NOW - 10 * MINUTE, passes: { temp: failing, worktrees: { ...done(-30 * HOUR), openedAt: at(-20 * HOUR) } } }))).toEqual([]);
});

test("a disk below its warning line that no pass relieves raises one alarm, which any real removal or the recovery ends", () => {
  const low = disk("warning", at(-3 * HOUR));
  expect(cleanupAlarms(input({ pressure: low })).map(alarm => [alarm.id, alarm.episode])).toEqual([["disk-cleaner:alarm:nothing-freed", at(-3 * HOUR)]]);
  // The minute pass over small files does not relieve a disk; another pass does.
  const passes = input().passes;
  expect(cleanupAlarms(input({ pressure: low, passes: { ...passes, worktrees: done(-30 * MINUTE, 4) } }))).toEqual([]);
  expect(cleanupAlarms(input({ pressure: low, passes: { ...passes, worktrees: { ...done(-20 * MINUTE), removedAt: at(-4 * HOUR) } } }))).toHaveLength(1);
  expect(cleanupAlarms(input({ pressure: disk("warning", at(-20 * MINUTE)) }))).toEqual([]);
  expect(cleanupAlarms(input({ pressure: disk("ok", null, 200) }))).toEqual([]);
});

test("a seat is told once per cause, a successor seat again, and the alarm ends when the pass finishes", async () => {
  recordPassOpened("worktrees", at(-6 * HOUR));
  for (const offset of [-5, -4, -3]) recordPass("worktrees", { at: at(offset * HOUR), outcome: "failed", removed: 0, errors: 1, reason: "controller snapshot changed" });
  // The Viewer that raises the alarm is not the one that recorded the start.
  resetPassLedgerForTests();
  const read = (shown: string[] = [], now = NOW, to = seat) => cleanupAlarmSignals({ kinds: ["worktrees"], pressure: async () => disk("ok", null, 300), shown, seat: to,
    now, servingSince: NOW - 24 * HOUR });
  const [signal, ...rest] = await read();
  expect(rest).toEqual([]);
  expect(signal).toMatchObject({ id: "disk-cleaner:alarm:worktrees", actionable: true });
  const shown = [seatTickSignalVersion(signal!, seat)];
  expect(await read(shown, NOW + 5 * HOUR)).toEqual([]);
  expect(await read(shown, NOW, { ...seat, seatEpoch: 4 })).toHaveLength(1);
  recordPass("worktrees", { at: at(HOUR), outcome: "done", removed: 12, errors: 0 });
  expect(await read([], NOW + 2 * HOUR)).toEqual([]);
  // The next cause is another alarm.
  recordPassOpened("worktrees", at(2 * HOUR));
  expect(await read(shown, NOW + 5 * HOUR)).toHaveLength(1);
});

test("an unreadable volume observation still reports a pass that failed", async () => {
  recordPassOpened("temp", at(-3 * HOUR));
  expect(await cleanupAlarmSignals({ kinds: ["temp"], pressure: async () => { throw new Error("probe failed"); }, shown: [], seat, now: NOW, servingSince: 0 })).toHaveLength(1);
});
