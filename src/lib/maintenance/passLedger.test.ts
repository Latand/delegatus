import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { BACKOFF_STEPS_MS, CLEANUP_BACKOFF_STEPS_MS, CAPPED_RETRY_MS, SCAN_CAP_RETRY_MS, backoffUntil, clearBackoff, noteDiskObservation, passLedgerHost, passState, readPassState, recordPass, recordPassOpened, recordWaiting,
  resetPassLedgerForTests, type PassResult } from "./passLedger";

const NOW = Date.UTC(2026, 10, 30, 14);
const HOUR = 3_600_000, MINUTE = 60_000;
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

test("a cleanup pass that failed waits minutes and never a day; an account inventory keeps its hours", () => {
  expect(CLEANUP_BACKOFF_STEPS_MS).toEqual([5 * MINUTE, 10 * MINUTE, 20 * MINUTE, 30 * MINUTE]);
  for (const kind of ["worktrees", "temp", "attempt-temp", "temporary-data", "release-retention"] as const) {
    for (const [index, wait] of [5, 10, 20, 30, 30, 30, 30, 30, 30].entries()) {
      recordPass(kind, pass(index));
      expect(backoffUntil(kind, NOW + index)).toBe(NOW + index + wait * MINUTE);
      expect(passState(kind).failures).toBe(index + 1);
    }
    expect(backoffUntil(kind, NOW + 8 + 30 * MINUTE)).toBeNull();
  }
  expect(BACKOFF_STEPS_MS).toEqual([HOUR, 4 * HOUR, 16 * HOUR, 24 * HOUR]);
  for (const [index, wait] of [HOUR, 4 * HOUR, 16 * HOUR, 24 * HOUR, 24 * HOUR].entries()) {
    recordPass("account-migrations", pass(index));
    expect(backoffUntil("account-migrations", NOW + index)).toBe(NOW + index + wait);
  }
});

test("a day's wait an older Viewer saved ends within the longest wait of today", () => {
  recordPass("worktrees", pass(0));
  const file = path.join(state, "maintenance", "worktrees.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), failures: 8, notBefore: NOW + 24 * HOUR }));
  resetPassLedgerForTests();
  expect(passState("worktrees").failures).toBe(8);
  expect(backoffUntil("worktrees", NOW + 29 * MINUTE)).toBe(NOW + 30 * MINUTE);
  expect(backoffUntil("worktrees", NOW + 30 * MINUTE)).toBeNull();
});

test("a pass keeps its start through failures and restarts until it finishes, and the last end and removal stay known", () => {
  const at = (offset: number) => new Date(NOW + offset).toISOString();
  recordPassOpened("worktrees", at(0));
  recordPass("worktrees", pass(HOUR, { outcome: "memory-cap" }));
  resetPassLedgerForTests();
  recordPassOpened("worktrees", at(2 * HOUR));
  expect(passState("worktrees")).toMatchObject({ openedAt: at(0), failures: 1 });
  expect(passState("worktrees").doneAt).toBeUndefined();
  recordPass("worktrees", pass(3 * HOUR, { errors: 0, removed: 2 }));
  expect(passState("worktrees").openedAt).toBeUndefined();
  recordPassOpened("worktrees", at(4 * HOUR));
  recordPass("worktrees", pass(5 * HOUR, { outcome: "failed" }));
  clearBackoff("worktrees");
  resetPassLedgerForTests();
  expect(passState("worktrees")).toMatchObject({ failures: 0, notBefore: null, openedAt: at(4 * HOUR), doneAt: at(3 * HOUR), removedAt: at(3 * HOUR) });
});

test("a pass ended at its memory or time cap, or by the kernel, waits ten minutes however often it repeats", () => {
  expect(CAPPED_RETRY_MS).toBe(10 * MINUTE);
  const capped: Partial<PassResult>[] = [{ outcome: "memory-cap" }, { outcome: "time-cap" }, { outcome: "failed", termination: "SIGKILL" }];
  for (const fields of capped) {
    resetPassLedgerForTests(); fs.rmSync(path.join(state, "maintenance"), { recursive: true, force: true });
    for (let index = 0; index < 6; index++) {
      const at = index * HOUR;
      recordPass("worktrees", pass(at, { errors: 1, ...fields }));
      expect(passState("worktrees").failures).toBe(index + 1);
      expect(backoffUntil("worktrees", NOW + at)).toBe(NOW + at + 10 * MINUTE);
    }
    // A restarted Viewer reads the same wait.
    resetPassLedgerForTests();
    expect(backoffUntil("worktrees", NOW + 5 * HOUR)).toBe(NOW + 5 * HOUR + 10 * MINUTE);
  }
  // Other failures still grow.
  resetPassLedgerForTests(); fs.rmSync(path.join(state, "maintenance"), { recursive: true, force: true });
  recordPass("temp", pass(0, { outcome: "failed" }));
  recordPass("temp", pass(HOUR, { outcome: "failed" }));
  expect(backoffUntil("temp", NOW + HOUR)).toBe(NOW + HOUR + 10 * MINUTE);
});

test("a removal, a clean pass and every failure outcome are told apart", () => {
  for (const outcome of ["failed", "memory-cap", "time-cap", "owners-unreadable"] as const) {
    resetPassLedgerForTests(); fs.rmSync(path.join(state, "maintenance"), { recursive: true, force: true });
    recordPass("temp", pass(0, { outcome, errors: 0 }));
    expect(backoffUntil("temp", NOW)).toBe(NOW + (outcome.endsWith("cap") ? 10 : 5) * MINUTE);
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
  noteDiskObservation(disk(1000, false));
  recordPass("account-migrations", pass(0));
  noteDiskObservation(disk(900, false));
  expect(backoffUntil("account-migrations", NOW + 20 * MINUTE)).toBe(NOW + HOUR);
  // A volume that turns critical ends the wait at once.
  noteDiskObservation(disk(100, true));
  expect(backoffUntil("account-migrations", NOW + MINUTE)).toBeNull();
  // A restarted process holds the wait until it has read the disk itself, then judges it by the recorded reading.
  resetPassLedgerForTests();
  expect(passState("account-migrations").disk).toEqual(disk(1000, false));
  expect(backoffUntil("account-migrations", NOW + MINUTE)).toBe(NOW + HOUR);
  noteDiskObservation(disk(100, true));
  recordPass("account-migrations", pass(HOUR));
  resetPassLedgerForTests();
  noteDiskObservation(disk(100, true));
  expect(backoffUntil("account-migrations", NOW + 3 * HOUR)).toBe(NOW + 5 * HOUR);
  // Half of that space gone, past the spacing, ends it once more.
  noteDiskObservation(disk(50, true));
  expect(backoffUntil("account-migrations", NOW + HOUR + 14 * MINUTE)).toBe(NOW + 5 * HOUR);
  expect(backoffUntil("account-migrations", NOW + HOUR + 15 * MINUTE)).toBeNull();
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
  expect(JSON.parse(out)).toEqual({ until: NOW + 5 * MINUTE, last: pass(0, { peakRssBytes: 1024 }) });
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

test("a ledger carried from another machine keeps its last result but brings no failures and no wait; this machine's wait survives a restart", async () => {
  const file = path.join(state, "maintenance", "worktrees.json");
  // The record as the old machine left it on 2026-12-17: twenty failures and a
  // day's wait, written before records named their machine.
  const carried = { last: { at: new Date(NOW).toISOString(), outcome: "failed", removed: 0, errors: 1, durationMs: 5646, peakRssBytes: 485330944 },
    failures: 20, notBefore: NOW + 24 * HOUR, disk: { episode: null, volumes: [{ volume: "64513", freeBytes: 654667378688, critical: false }] } };
  for (const host of [undefined, "0123456789abcdef0123456789abcdef"]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...carried, ...(host ? { host } : {}) }));
    resetPassLedgerForTests();
    expect(passState("worktrees")).toEqual({ last: carried.last as PassResult, failures: 0, notBefore: null });
    expect(backoffUntil("worktrees", NOW + HOUR)).toBeNull();
    expect((await readPassState("worktrees")).notBefore).toBeNull();
  }
  // The first failure here counts from one and names this machine.
  recordPass("worktrees", pass(2 * HOUR, { outcome: "failed", errors: 1 }));
  expect(passState("worktrees")).toMatchObject({ failures: 1, notBefore: NOW + 2 * HOUR + 5 * MINUTE });
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  expect(written.host).toBe(passLedgerHost());
  expect(written.host).toMatch(/^[0-9a-f]{32}$/);
  // A restarted process on this machine computes the same identity and keeps the wait.
  const child = Bun.spawn([process.execPath, "-e", `
    import { backoffUntil, passLedgerHost, passState } from ${JSON.stringify(path.join(import.meta.dir, "passLedger.ts"))};
    console.log(JSON.stringify({ host: passLedgerHost(), until: backoffUntil("worktrees", ${NOW + 2 * HOUR + 1}), failures: passState("worktrees").failures }));
  `], { env: { ...process.env, LLV_STATE_DIR: state }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0);
  expect(JSON.parse(out)).toEqual({ host: passLedgerHost(), until: NOW + 2 * HOUR + 5 * MINUTE, failures: 1 });
  // Moving that record to another machine again drops its wait there.
  fs.writeFileSync(file, JSON.stringify({ ...written, host: "fedcba9876543210fedcba9876543210" }));
  resetPassLedgerForTests();
  expect(passState("worktrees")).toMatchObject({ failures: 0, notBefore: null, last: { outcome: "failed" } });
}, 30_000);

test("a bounded wait never outlasts its bound however often the pass fails, and a cap or clean pass keeps its own rule", () => {
  for (let index = 0; index < 5; index++) {
    const at = index * HOUR;
    recordPass("disk-cleaner", pass(at), { scope: "fixture:on", maxWaitMs: 4 * MINUTE });
    expect(passState("disk-cleaner")).toMatchObject({ failures: index + 1, notBefore: NOW + at + 4 * MINUTE });
  }
  recordPass("disk-cleaner", pass(5 * HOUR, { outcome: "time-cap" }), { scope: "fixture:on", maxWaitMs: 7 * MINUTE });
  expect(passState("disk-cleaner")).toMatchObject({ failures: 6, notBefore: NOW + 5 * HOUR + 7 * MINUTE });
  recordPass("disk-cleaner", pass(6 * HOUR, { errors: 0 }), { scope: "fixture:on", maxWaitMs: 4 * MINUTE });
  expect(passState("disk-cleaner")).toMatchObject({ failures: 0, notBefore: null });
  // Without a bound the same failures still grow.
  recordPass("temp", pass(0)); recordPass("temp", pass(1)); recordPass("temp", pass(2));
  expect(passState("temp").notBefore).toBe(NOW + 2 + 20 * MINUTE);
});
