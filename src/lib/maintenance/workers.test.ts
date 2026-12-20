import { afterEach, beforeEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { recordPass, recordWaiting, resetPassLedgerForTests } from "./passLedger";
import { readBackgroundWork, resetBackgroundWorkersForTests, trackBackgroundWorker } from "./workers";

let state = "", previous: string | undefined;
beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  state = fs.mkdtempSync(path.join(os.tmpdir(), "llv-background-workers-"));
  process.env.LLV_STATE_DIR = state;
  resetPassLedgerForTests(); resetBackgroundWorkersForTests();
});
afterEach(() => {
  resetPassLedgerForTests(); resetBackgroundWorkersForTests();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(state, { recursive: true, force: true });
});

const child = (pid: number) => Object.assign(new EventEmitter(), { pid }) as unknown as ChildProcess;

test("the report lists each tracked process with its usage, current job, last results and deferrals", async () => {
  const sweep = child(101);
  const tracked = trackBackgroundWorker("disk-cleanup", sweep);
  tracked.job("attempt-temp");
  const start = Date.now();
  recordPass("disk-cleaner", { at: new Date(start - 60_000).toISOString(), outcome: "owners-unreadable", removed: 0, errors: 1 });
  recordPass("worktrees", { at: new Date(start - 120_000).toISOString(), outcome: "done", removed: 2, errors: 0 });
  recordWaiting("attempt-temp", "memory", new Date(start - 1000).toISOString());
  let cpu = 1, at = start + 10_000;
  const read = () => readBackgroundWork({ cleaner: "on", now: () => at,
    usage: async () => ({ rssBytes: 200 * 1024 ** 2, cpuSeconds: cpu, processes: 2 }) });
  const first = await read();
  const worker = first.workers.find(row => row.id === "disk-cleanup")!;
  expect(worker).toMatchObject({ running: true, rssBytes: 200 * 1024 ** 2, job: "attempt-temp",
    waiting: [{ kind: "attempt-temp", reason: "memory" }] });
  expect(worker.passes.map(row => [row.kind, row.outcome, !!row.nextAt])).toEqual(
    [["disk-cleaner", "owners-unreadable", true], ["worktrees", "done", false]]);
  // The second reading measures CPU over the time between readings.
  cpu = 3; at += 10_000;
  expect((await read()).workers.find(row => row.id === "disk-cleanup")!.cpuPercent).toBeCloseTo(20, 5);
  sweep.emit("close");
  const closed = (await read()).workers.find(row => row.id === "disk-cleanup")!;
  expect(closed).toMatchObject({ running: false, cpuPercent: null, rssBytes: null, job: null });
});

test("every background worker is listed, including those that never ran, and an unmeasurable one stays running", async () => {
  trackBackgroundWorker("file-scan", child(202));
  const work = await readBackgroundWork({ cleaner: "forced-off", usage: async () => null });
  expect(work.cleaner).toBe("forced-off");
  expect(work.workers.map(row => [row.id, row.running, row.passes.length])).toEqual([
    ["disk-cleanup", false, 0], ["file-scan", true, 0], ["account-migrations", false, 0], ["release-retention", false, 0]]);
  expect(work.workers[1]).toMatchObject({ cpuPercent: null, rssBytes: null });
});
