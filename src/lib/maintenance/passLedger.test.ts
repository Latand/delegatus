import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { BACKOFF_STEPS_MS, CAPPED_RETRY_MS, SCAN_CAP_RETRY_MS, backoffUntil, clearBackoff, noteDiskObservation, passState, readPassState, recordPass, recordWaiting,
  resetPassLedgerForTests, type PassResult } from "./passLedger";

const NOW = Date.UTC(2026, 10, 30, 14);
const HOUR = 3_600_000;
let state = "", previous: string | undefined;

beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  state = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pass-ledger-"));
  process.env.LLV_STATE_DIR = state;
  resetPassLedgerForTests();
});
afterEach(() => {
  resetPassLedgerForTests();
  if (previous === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(state, { recursive: true, force: true });
});

const pass = (offset: number, fields: Partial<PassResult> = {}): PassResult =>
  ({ at: new Date(NOW + offset).toISOString(), outcome: "done", removed: 0, errors: 3, ...fields });

test("failed passes that removed nothing wait 1 h, 4 h, 16 h, then a day", () => {
  expect(BACKOFF_STEPS_MS).toEqual([HOUR, 4 * HOUR, 16 * HOUR, 24 * HOUR]);
  for (const [index, wait] of [HOUR, 4 * HOUR, 16 * HOUR, 24 * HOUR, 24 * HOUR].entries()) {
    recordPass("worktrees", pass(index));
    expect(backoffUntil("worktrees", NOW + index)).toBe(NOW + index + wait);
    expect(passState("worktrees").failures).toBe(index + 1);
  }
  expect(backoffUntil("worktrees", NOW + 4 + 24 * HOUR)).toBeNull();
});

test("a pass ended at its memory or time cap, or by the kernel, waits one interval however often it repeats", () => {
  expect(CAPPED_RETRY_MS).toBe(HOUR);
  const capped: Partial<PassResult>[] = [{ outcome: "memory-cap" }, { outcome: "time-cap" }, { outcome: "failed", termination: "SIGKILL" }];
  for (const fields of capped) {
    resetPassLedgerForTests(); fs.rmSync(path.join(state, "maintenance"), { recursive: true, force: true });
    for (let index = 0; index < 6; index++) {
      const at = index * HOUR;
      recordPass("worktrees", pass(at, { errors: 1, ...fields }));
      expect(passState("worktrees").failures).toBe(index + 1);
      expect(backoffUntil("worktrees", NOW + at)).toBe(NOW + at + HOUR);
    }
    // A restarted Viewer reads the same one-interval wait.
    resetPassLedgerForTests();
    expect(backoffUntil("worktrees", NOW + 5 * HOUR)).toBe(NOW + 6 * HOUR);
  }
  // Other failures still grow.
  resetPassLedgerForTests(); fs.rmSync(path.join(state, "maintenance"), { recursive: true, force: true });
  recordPass("temp", pass(0, { outcome: "failed" }));
  recordPass("temp", pass(HOUR, { outcome: "failed" }));
  expect(backoffUntil("temp", NOW + HOUR)).toBe(NOW + HOUR + 4 * HOUR);
});

test("a removal, a clean pass and every failure outcome are told apart", () => {
  for (const outcome of ["failed", "memory-cap", "time-cap", "owners-unreadable"] as const) {
    resetPassLedgerForTests(); fs.rmSync(path.join(state, "maintenance"), { recursive: true, force: true });
    recordPass("temp", pass(0, { outcome, errors: 0 }));
    expect(backoffUntil("temp", NOW)).toBe(NOW + HOUR);
  }
  recordPass("temp", pass(1, { removed: 1 }));
  expect(passState("temp")).toMatchObject({ failures: 0, notBefore: null });
  recordPass("temp", pass(2));
  recordPass("temp", pass(3, { errors: 0 }));
  expect(passState("temp")).toMatchObject({ failures: 0, notBefore: null });
  recordPass("file-scan", pass(0, { outcome: "failed" }), { backoff: false });
  expect(passState("file-scan")).toMatchObject({ failures: 0, notBefore: null, last: { outcome: "failed" } });
});

test("a disk that got worse ends any job's wait; a stable one keeps it, in this process and the next", () => {
  const disk = (freeBytes: number, critical: boolean) => ({ episode: "first", volumes: [{ volume: "fixture", critical, freeBytes }] });
  const MINUTE = 60_000;
  noteDiskObservation(disk(1000, false));
  recordPass("worktrees", pass(0));
  noteDiskObservation(disk(900, false));
  expect(backoffUntil("worktrees", NOW + 20 * MINUTE)).toBe(NOW + HOUR);
  // A volume that turns critical ends the wait at once.
  noteDiskObservation(disk(100, true));
  expect(backoffUntil("worktrees", NOW + MINUTE)).toBeNull();
  // A restarted process holds the wait until it has read the disk itself, then judges it by the recorded reading.
  resetPassLedgerForTests();
  expect(passState("worktrees").disk).toEqual(disk(1000, false));
  expect(backoffUntil("worktrees", NOW + MINUTE)).toBe(NOW + HOUR);
  noteDiskObservation(disk(100, true));
  recordPass("worktrees", pass(HOUR));
  resetPassLedgerForTests();
  noteDiskObservation(disk(100, true));
  expect(backoffUntil("worktrees", NOW + 3 * HOUR)).toBe(NOW + 5 * HOUR);
  // Half of that space gone, past the spacing, ends it once more.
  noteDiskObservation(disk(50, true));
  expect(backoffUntil("worktrees", NOW + HOUR + 14 * MINUTE)).toBe(NOW + 5 * HOUR);
  expect(backoffUntil("worktrees", NOW + HOUR + 15 * MINUTE)).toBeNull();
});

test("a back-off belongs to its scope and ends on an explicit clear", () => {
  recordPass("disk-cleaner", pass(0), { scope: "project-a:on" });
  recordPass("disk-cleaner", pass(1), { scope: "project-a:on" });
  expect(backoffUntil("disk-cleaner", NOW + 2, "project-a:on")).toBe(NOW + 1 + 4 * HOUR);
  expect(backoffUntil("disk-cleaner", NOW + 2, "project-a:dry-run")).toBeNull();
  recordPass("disk-cleaner", pass(2), { scope: "project-a:dry-run" });
  expect(passState("disk-cleaner").failures).toBe(1);
  clearBackoff("disk-cleaner");
  expect(passState("disk-cleaner")).toMatchObject({ failures: 0, notBefore: null, last: { errors: 3 } });
});

test("the back-off and the last result survive a real restart, and an unreadable record starts clean", async () => {
  recordPass("attempt-temp", pass(0, { peakRssBytes: 1024 }));
  const child = Bun.spawn([process.execPath, "-e", `
    import { backoffUntil, passState, recordPass } from ${JSON.stringify(path.join(import.meta.dir, "passLedger.ts"))};
    console.log(JSON.stringify({ until: backoffUntil("attempt-temp", ${NOW + 1}), last: passState("attempt-temp").last }));
    recordPass("attempt-temp", ${JSON.stringify(pass(10))});
  `], { env: { ...process.env, LLV_STATE_DIR: state }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0);
  expect(JSON.parse(out)).toEqual({ until: NOW + HOUR, last: pass(0, { peakRssBytes: 1024 }) });
  // Another process's newer record is read off the loop.
  expect((await readPassState("attempt-temp")).failures).toBe(2);
  fs.writeFileSync(path.join(state, "maintenance", "worktrees.json"), "{ torn");
  expect(passState("worktrees")).toEqual({ last: null, failures: 0, notBefore: null });
});

test("a deferral note keeps the last result and a later pass drops it", async () => {
  recordPass("temporary-data", pass(0));
  recordWaiting("temporary-data", "memory", new Date(NOW + 5).toISOString());
  expect(await readPassState("temporary-data")).toMatchObject({ failures: 1, waiting: { reason: "memory" }, last: { errors: 3 } });
  recordPass("temporary-data", pass(10, { removed: 1 }));
  expect(passState("temporary-data").waiting).toBeUndefined();
});

test.each(["memory-cap", "time-cap"] as const)("a %s file scan waits one fixed pause that never grows and a success clears it", (outcome) => {
  expect(SCAN_CAP_RETRY_MS).toBe(30_000);
  for (const round of [0, 1, 2]) {
    const at = round * 100_000;
    recordPass("file-scan", pass(at, { outcome, reason: outcome }));
    expect(passState("file-scan")).toMatchObject({ failures: 0, notBefore: NOW + at + SCAN_CAP_RETRY_MS });
    expect(backoffUntil("file-scan", NOW + at + SCAN_CAP_RETRY_MS - 1)).toBe(NOW + at + SCAN_CAP_RETRY_MS);
    expect(backoffUntil("file-scan", NOW + at + SCAN_CAP_RETRY_MS)).toBeNull();
  }
  // A reload keeps the pause and shortens a longer wait an older Viewer saved.
  const file = path.join(state, "maintenance", "file-scan.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  fs.writeFileSync(file, JSON.stringify({ ...saved, failures: 6, notBefore: NOW + 200_000 + 600_000 }));
  resetPassLedgerForTests();
  expect(passState("file-scan")).toMatchObject({ failures: 0, notBefore: NOW + 200_000 + SCAN_CAP_RETRY_MS });
  recordPass("file-scan", pass(300_000, { errors: 0 }));
  expect(passState("file-scan")).toMatchObject({ failures: 0, notBefore: null, last: { outcome: "done" } });
});
