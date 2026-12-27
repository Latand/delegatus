import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { closeAgentRegistryForTests } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import { passState, recordPass, recordWaiting, resetPassLedgerForTests } from "@/lib/maintenance/passLedger";
import { pipelineIdentity, savePipelines } from "@/lib/pipelines/store";
import { sweepPressureCheckpoint } from "@/lib/pipelines/sweepWalkAdmission";
import { attemptTempTally, scheduledSweep } from "@/lib/pipelines/worktreeSweepWorker";
import { SWEEP_YIELD_RSS_BYTES } from "@/lib/maintenance/limits";
import { FileTransactionBusyError, type SweepLegacyProofGap, legacySweepWriterEnded, sweepAdmissionDecisions, sweepClaimRefusal, sweepLegacyProofPorts, sweepLegacyRefusal, withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { attemptRetentionCategory, attemptScratchCategories } from "@/lib/state/diskPressure";
import { seatTickMachineLine } from "@/lib/monitor/seatTickSources";
import { protectedPathsFile } from "@/lib/maintenance/protectedPaths";
import { scanProcesses, attemptTempSweepStatus } from "@/lib/tempSweep";
import { attemptTempRemaining, ATTEMPT_TEMP_REPLY_MARGIN_MS, sweepMonotonicNow, withAttemptTempDeadline } from "./attemptTempDeadline";
import * as evidenceCopies from "./attemptEvidenceCopies";
import * as filesystem from "./attemptTempFilesystem";
import { ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS } from "./attemptScratchPolicy";
import { attemptTempConfigParent } from "./attemptTempPaths";
import { runAttemptTempSweep } from "./attemptTempProduction";
import { AttemptTempStore, scheduledRootWindow, sweepAttemptTemps, type AttemptTempSweepOptions } from "./attemptTempRetention";
import { finishedLane } from "./attemptTempRetention.testSupport";
import { plantKeepMarker, removeKeepMarkers } from "./keepMarker.testSupport";

const NOW = Date.UTC(2035, 0, 15), DAY = 86_400_000;
const env = { NODE_ENV: "test", LLV_TEMP_SWEEP: "on" } as const;
const ports = { availableBytes: () => 400e9, scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true };
const prior = { HOME: process.env.HOME, LLV_STATE_DIR: process.env.LLV_STATE_DIR };
let root: string, now: number;
const restore: (() => void)[] = [];
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "scratch-progress-")));
  process.env.HOME = root;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  fs.mkdirSync(statePath(), { recursive: true });
  now = NOW;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  restore.push(() => clock.mockRestore());
});
afterEach(() => {
  for (const reset of restore.splice(0).reverse()) reset();
  removeKeepMarkers();
  closeAgentRegistryForTests();
  resetPassLedgerForTests();
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

const report = () => JSON.parse(fs.readFileSync(statePath("attempt-temp-report.json"), "utf8"));
function register(store: AttemptTempStore, names: string[], expired = true) {
  const directories = names.map(name => path.join(attemptTempConfigParent(), "llv-stage-config-" + name.padStart(6, "0")));
  for (const directory of directories) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  store.register(...directories.map(directory => ({ directory, launchId: path.basename(directory),
    pipelineId: "retention-lane", retainUntilClose: true, createdAt: NOW - 5 * DAY })));
  if (expired) for (const directory of directories) {
    store.retainRoot(directory, NOW - 3 * DAY + ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS);
    store.measure(directory, 4096, now);
  }
  return directories;
}

test("the production allocation worker gets one bounded page and rotates past an empty reply under churn", async () => {
  const lane = finishedLane(root, new Date(NOW - DAY).toISOString());
  lane.state = "running";
  savePipelines([lane]);
  const store = new AttemptTempStore();
  const pages: string[][] = [];
  const sample = spyOn(filesystem, "measureAttemptAllocations").mockImplementation(async directories => {
    pages.push([...directories]);
    if (pages.length === 1) return new Map();
    return new Map(directories.map(directory => [directory, { identity: store.owner(directory)!.identity, bytes: 8192, links: [] }]));
  });
  try {
    const directories = register(store, Array.from({ length: 2048 }, (_, i) => String(i)), false);
    await runAttemptTempSweep(ports, env);
    expect(pages[0]).toEqual(directories.slice(0, 64));
    expect(store.owner(directories[0]!)).toMatchObject({ measuredAt: 0, allocationAttemptAt: NOW });
    expect(store.owner(directories[1]!)!.allocationAttemptAt).toBe(0);
    for (let tick = 1; tick <= 32; tick++) {
      now += 61_000;
      const [arrival] = register(store, ["x" + tick], false);
      store.forget(arrival!);
      const result = await runAttemptTempSweep(ports, env);
      expect(result?.removed).toBe(0);
      expect(pages[tick]!.length).toBeLessThanOrEqual(64);
    }
    expect(pages.slice(1).flat()).toEqual(directories.slice(1));
    expect(store.owner(directories.at(-1)!)!.bytes).toBe(8192);
    expect(directories.every(directory => fs.existsSync(directory))).toBeTrue();
  } finally { sample.mockRestore(); store.close(); }
}, 120_000);

test("a bounded expiry round wraps to a newly due earlier root despite later arrivals across a helper restart", async () => {
  const lane = finishedLane(root, new Date(NOW - 3 * DAY).toISOString());
  savePipelines([lane]);
  const store = new AttemptTempStore();
  let target: string, prefix: string;
  try {
    store.upgradeScratchRetention();
    [target, prefix] = register(store, ["000001", "000002"]) as [string, string];
    store.defer(target, NOW + 60_000);
    const first = store.routineDue(now, 1)[0]!;
    expect(first.directory).toBe(prefix);
    store.checkpointRoutine(first);
    store.checkpointOverCap(store.overCapPage(now, 1)[0]!);
    plantKeepMarker(path.join(prefix, ".delegatus-keep"));
    const arrivals = register(store, Array.from({ length: 48 }, (_, i) => String(i + 10)));
    for (const directory of arrivals) plantKeepMarker(path.join(directory, ".delegatus-keep"));
    now += 61_000;
    expect(store.overCapPage(now, 1)).toEqual([]);
  } finally { store.close(); }
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"),
    "--production-report", String(now), "--fixture-container-inventory"], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, err).toBe(0);
  const tick = JSON.parse(out.trim().split("\n").at(-1)!);
  expect(tick.outcomes[0]).toMatchObject({ directory: target, reasonCode: "retired" });
  expect(tick).toMatchObject({ checked: 32, removed: 1, status: "partial" });
  expect(fs.existsSync(target)).toBeFalse();
  expect(fs.existsSync(prefix)).toBeTrue();
  expect(fs.readdirSync(attemptTempConfigParent()).filter(name => name.startsWith("llv-stage-config-"))).toHaveLength(49);
}, 45_000);

test("expensive unknown roots spend their windows once before a safe suffix gets its turn", async () => {
  savePipelines([finishedLane(root, new Date(NOW - 3 * DAY).toISOString())]);
  const store = new AttemptTempStore();
  store.upgradeScratchRetention();
  const [first, second, safe, active, pinned] = register(store, ["1", "2", "3", "4", "5"]) as [string, string, string, string, string];
  for (const directory of [first, second]) store.measure(directory, 0, now);
  plantKeepMarker(path.join(pinned, ".delegatus-keep"));
  let elapsed = 0;
  const clock = spyOn(process.hrtime, "bigint").mockImplementation(() => BigInt(elapsed) * BigInt(1_000_000));
  const visits: string[] = [];
  const sample = spyOn(filesystem, "measureAttemptAllocations").mockResolvedValue(new Map());
  const measure = spyOn(filesystem, "measureAttemptAllocation").mockImplementation(async directory => {
    visits.push(directory);
    if (directory === first || directory === second) {
      elapsed += Math.ceil(attemptTempRemaining());
      return { bytes: 0, unreadable: true };
    }
    return { bytes: 4096, unreadable: false };
  });
  try {
    const tick = () => runAttemptTempSweep({ ...ports,
      scan: () => ({ ownNamespace: null, processes: [{ pid: 41, namespace: null, stamped: false, paths: [active] }] }),
      references: async original => original !== active,
    }, env);
    expect(await tick()).toMatchObject({ durationMs: 30_000, removed: 0, status: "partial" });
    expect(visits).toEqual([first]);
    now += 61_000;
    expect(await tick()).toMatchObject({ durationMs: 30_000, removed: 1, status: "partial" });
    expect(visits.slice(0, 3)).toEqual([first, second, safe]);
    expect(fs.existsSync(safe)).toBeFalse();
    expect([first, second, active, pinned].every(directory => fs.existsSync(directory))).toBeTrue();
    expect(report().stageScratch).toEqual({ removed: 1, held: 2, deferred: 1 });
  } finally { measure.mockRestore(); sample.mockRestore(); clock.mockRestore(); store.close(); }
}, 30_000);

test("a changed release binding during the reference read prevents dispatch", async () => {
  savePipelines([finishedLane(root, new Date(NOW - 3 * DAY).toISOString())]);
  const store = new AttemptTempStore();
  const [directory] = register(store, ["1"]) as [string];
  let changed = false;
  try {
    const result = await runAttemptTempSweep({ ...ports, references: async () => {
      if (!changed) { changed = true; store.release(directory); }
      return true;
    } }, env);
    expect(changed).toBeTrue();
    expect(result?.removed).toBe(0);
    expect(fs.existsSync(directory)).toBeTrue();
    expect(store.owner(directory)?.released).toBe(1);
  } finally { store.close(); }
});

test("unverified allocation and process reads keep both roots and publish current failures without delaying the next page", async () => {
  savePipelines([finishedLane(root, new Date(NOW - 3 * DAY).toISOString())]);
  const store = new AttemptTempStore();
  const [opaque, uncertain] = register(store, ["000001", "000002"]) as [string, string];
  const measure = spyOn(filesystem, "measureAttemptAllocation").mockImplementation(async directory =>
    ({ bytes: 4096, unreadable: directory === opaque }));
  let references = 0;
  try {
    const run = () => runAttemptTempSweep({ ...ports, scan: () => ({ ...ports.scan(), unverified: true }),
      references: async () => { references++; return true; } }, { ...env, LLV_ATTEMPT_TEMP_CAP_BYTES: "1" });
    await scheduledSweep("attempt-temp", run, { now: () => now, tally: attemptTempTally, waiting: () => null });
    expect(report()).toMatchObject({ status: "partial", condition: { overCap: true, failing: true }, observationErrors: 2,
      stageScratch: { held: 2, removed: 0 }, reclaimedBytes: 0 });
    expect(report().outcomes.map((row: { reasonCode: string }) => row.reasonCode)).toEqual(["allocation_incomplete", "process_scan_unverified"]);
    expect(passState("attempt-temp")).toMatchObject({ notBefore: null, last: { errors: 2, removed: 0 } });
    expect(references).toBe(0);
    const status = attemptTempSweepStatus();
    expect(status?.expired).toEqual({ roots: 2, bytes: store.bytes() });
    expect(seatTickMachineLine(null, undefined, status)).toContain("2 expired roots");
    expect([opaque, uncertain].every(directory => fs.existsSync(directory))).toBeTrue();
    now += 31 * 60_000;
    expect(scheduledRootWindow(store.due(now, 1, true)[0]!)).toBe(30_000);
    measure.mockRestore();
    const completed = await runAttemptTempSweep(ports, env);
    expect(completed).toMatchObject({ status: "completed", removed: 2 });
    expect(report()).toMatchObject({ at: new Date(now).toISOString(), condition: { failing: false }, observationErrors: 0 });
    expect(attemptTempSweepStatus()).toMatchObject({ removed: 2, held: 0, deferred: 0 });
  } finally { measure.mockRestore(); store.close(); }
}, 30_000);

test("an expired tick, a failed open and a later supervisor stop never replay old success counters", async () => {
  const file = statePath("attempt-temp-report.json");
  fs.writeFileSync(file, JSON.stringify({ at: new Date(NOW - DAY).toISOString(), stageScratch: { removed: 42, held: 0, deferred: 0 } }));
  const monotonic = spyOn(process.hrtime, "bigint").mockReturnValue(BigInt(0));
  restore.push(() => monotonic.mockRestore());
  let scans = 0;
  expect(await withAttemptTempDeadline(ATTEMPT_TEMP_REPLY_MARGIN_MS, () => runAttemptTempSweep({
    ...ports, scan: () => { scans++; return ports.scan(); },
  }, env))).toBeNull();
  expect(scans).toBe(0);
  expect(report()).toMatchObject({ at: new Date(now).toISOString(), status: "blocked", durationMs: 0, reason: "budget" });
  expect(attemptTempSweepStatus()).toEqual({ at: new Date(now).toISOString(), status: "blocked" });
  now += 60_000;
  fs.mkdirSync(statePath("attempt-temp.sqlite"));
  await expect(runAttemptTempSweep(ports, env)).rejects.toThrow();
  expect(report()).toMatchObject({ at: new Date(now).toISOString(), status: "failed", condition: { failing: true } });
  fs.rmdirSync(statePath("attempt-temp.sqlite"));
  now += 60_000;
  await runAttemptTempSweep(ports, env);
  expect(report().status).toBe("completed");
  now += 60_000;
  recordPass("attempt-temp", { at: new Date(now).toISOString(), removed: 0, errors: 1, outcome: "memory-cap" });
  expect(attemptTempSweepStatus()).toEqual({ at: new Date(now).toISOString(), status: "memory-cap" });
  now += 60_000;
  recordWaiting("attempt-temp", "busy", new Date(now).toISOString());
  expect(attemptTempSweepStatus()).toEqual({ at: new Date(now).toISOString(), status: "busy" });
});

test("busy admission replaces previous counts and a preview records no physical removal", async () => {
  savePipelines([finishedLane(root, new Date(NOW - 3 * DAY).toISOString())]);
  const store = new AttemptTempStore();
  const [directory] = register(store, ["1"]) as [string];
  const monotonic = spyOn(process.hrtime, "bigint").mockReturnValue(BigInt(0));
  let scans = 0;
  try {
    fs.writeFileSync(statePath("attempt-temp-report.json"), JSON.stringify({
      at: new Date(NOW - DAY).toISOString(), stageScratch: { removed: 99, held: 0, deferred: 0 } }));
    await withFileTransactionAsync(store.filename + ".sweep", "recorded-check handoff", async () => {
      const result = await withAttemptTempDeadline(ATTEMPT_TEMP_REPLY_MARGIN_MS + 150, () =>
        runAttemptTempSweep({ ...ports, scan: () => { scans++; return ports.scan(); } }, env));
      expect(result).toBeNull();
      expect(scans).toBe(0);
      expect(report()).toMatchObject({ status: "blocked", reason: "busy", condition: { overCap: null } });
      expect(attemptTempSweepStatus()).toEqual({ at: new Date(now).toISOString(), status: "blocked" });
    });
    now += 60_000;
    const preview = await runAttemptTempSweep(ports, { ...env, LLV_TEMP_SWEEP: "dry-run" });
    expect(preview).toMatchObject({ mode: "dry-run", removed: 1, stageScratch: { removed: 0 } });
    expect(attemptTempTally(preview)?.removed).toBe(0);
    expect(fs.existsSync(directory)).toBeTrue();
    expect(store.owner(directory)).not.toBeNull();
  } finally { monotonic.mockRestore(); store.close(); }
}, 15_000);

test("the sweep lock survives a conflicting PID identity and serializes recorded custody", async () => {
  const file = statePath("attempt-temp.sqlite.sweep"), lock = file + ".write-lock";
  let calls = 0;
  await withFileTransactionAsync(file, "attempt-temp sweep admission", async () => {
    const owner = JSON.parse(fs.readFileSync(lock, "utf8"));
    fs.writeFileSync(lock, JSON.stringify({ ...owner, startIdentity: "another-namespace" }));
    await expect(withFileTransactionAsync(file, "recorded-check handoff", () => calls++, { waitMs: 150 }))
      .rejects.toBeInstanceOf(FileTransactionBusyError);
    expect(JSON.parse(fs.readFileSync(lock, "utf8")).token).toBe(owner.token);
  });
  expect(calls).toBe(0);
  await withFileTransactionAsync(file, "recorded-check acknowledgement", () => calls++);
  expect(calls).toBe(1);
});

test("legacy and malformed claims without kernel proof remain untouched", async () => {
  const file = statePath("attempt-temp.sqlite.sweep"), lock = file + ".write-lock";
  for (const [raw, gap] of [["{", "claim_unreadable"], [JSON.stringify({ pid: 2147483646, startIdentity: null, token: "old" }), "no_start_identity"]] as const) {
    fs.writeFileSync(lock, raw);
    fs.utimesSync(lock, 1, 1);
    const refused = withFileTransactionAsync(file, "attempt-temp sweep admission", () => true, { waitMs: 150 });
    await expect(refused).rejects.toBeInstanceOf(FileTransactionBusyError);
    await expect(refused).rejects.toMatchObject({ reasonCode: "legacy_lock_unproven", claim: path.basename(lock), gap });
    expect(fs.readFileSync(lock, "utf8")).toBe(raw);
    expect(sweepLegacyRefusal(file)).toMatchObject({ claim: path.basename(lock), gap });
  }
});

test("a current-protocol claim the sweeper cannot open or verify stays under its own reason and alarms unless load explains it", async () => {
  savePipelines([finishedLane(root, new Date(NOW - 3 * DAY).toISOString())]);
  const store = new AttemptTempStore();
  const [directory] = register(store, ["1"]) as [string];
  const file = store.filename + ".sweep", lock = file + ".write-lock";
  // The reader's open of a claim (ticket or lock) fails as it does for a
  // claim another user wrote (EACCES) or under descriptor pressure (EMFILE).
  // Each admission's own draft opens normally.
  let failure: string | null = null;
  const open = fsp.open.bind(fsp);
  const opens = spyOn(fsp, "open").mockImplementation((async (...args: Parameters<typeof fsp.open>) => {
    if (failure && String(args[0]).startsWith(lock) && args[1] === "r+")
      throw Object.assign(new Error(`${failure}: refused`), { code: failure });
    return open(...args);
  }) as typeof fsp.open);
  restore.push(() => opens.mockRestore());
  const monotonic = spyOn(process.hrtime, "bigint").mockReturnValue(BigInt(0));
  restore.push(() => monotonic.mockRestore());
  const tick = (margin = 150) => withAttemptTempDeadline(ATTEMPT_TEMP_REPLY_MARGIN_MS + margin, () => runAttemptTempSweep(ports, env));
  // Every surface, for a tick refused behind the claim and then for a tick
  // stopped by its budget before any admission, which carries the note.
  const surfaces = async (reason: string, transient: boolean) => {
    expect(await tick()).toBeNull();
    const observedAt = new Date(now).toISOString();
    for (const cause of [transient ? "busy" : "sweep_claim_unverifiable", "budget"]) {
      const at = new Date(now).toISOString();
      expect(report()).toMatchObject({ at, status: "blocked", reason: cause, condition: { failing: true },
        sweepClaim: { reason, transient, at: observedAt } });
      expect(report().legacyLock).toBeUndefined();
      expect(report().summary).toContain(transient ? "admission retries" : `Alarm sweep_claim_unverifiable: `);
      if (!transient) expect(report().summary).not.toContain("retries");
      expect(sweepLegacyRefusal(file)).toBeNull();
      const status = attemptTempSweepStatus(), line = seatTickMachineLine(null, undefined, status);
      if (transient) {
        expect(status).toEqual({ at, status: "blocked" });
        expect(line).toBe(`Last stage scratch sweep at ${at} (blocked). Counts unavailable.`);
      } else {
        expect(status).toEqual({ at, status: "blocked", alarm: "sweep_claim_unverifiable", alarmReason: reason });
        expect(line).toContain(`, alarm sweep_claim_unverifiable (${reason}): `);
        expect(line).not.toContain("previous lock protocol");
        // The helper then records the tick as waiting; the alarm stands.
        recordWaiting("attempt-temp", "busy", at);
        expect(attemptTempSweepStatus()).toEqual({ at, status: "busy", alarm: "sweep_claim_unverifiable", alarmReason: reason });
      }
      expect(fs.existsSync(directory)).toBeTrue();
      if (cause !== "budget") {
        now += 60_000;
        expect(await tick(0)).toBeNull();
      }
    }
  };
  try {
    for (const [code, transient] of [["EACCES", false], ["EMFILE", true]] as const) {
      now += 60_000;
      // A live writer of this release holds the journal.
      await withFileTransactionAsync(file, "recorded-check handoff", async () => {
        const raw = fs.readFileSync(lock, "utf8");
        failure = code;
        try {
          await expect(withFileTransactionAsync(file, "recorded-check handoff", () => true, { waitMs: 150 })).rejects.toMatchObject({
            name: "SweepClaimUnverifiableError", reasonCode: "sweep_claim_unverifiable", reason: `open:${code}`, transient });
          expect(sweepClaimRefusal(file)).toMatchObject({ reason: `open:${code}`, transient });
          now += 60_000;
          await surfaces(`open:${code}`, transient);
        } finally { failure = null; }
        expect(fs.readFileSync(lock, "utf8")).toBe(raw);
      });
    }
    // A current-protocol record copied onto another inode proves nothing
    // about that inode, and no live holder explains it: it stays, named for
    // what it is, and every admission waits behind it.
    const copied = JSON.stringify({ pid: 2147483646, startIdentity: null, token: crypto.randomUUID(), role: "unowned", sweepFence: "kernel-v1:1:1" });
    fs.writeFileSync(lock, copied, { mode: 0o600 });
    now += 60_000;
    await expect(withFileTransactionAsync(file, "recorded-check handoff", () => true, { waitMs: 150 })).rejects.toMatchObject({
      name: "SweepClaimUnverifiableError", reason: "kernel_claim_mismatch", transient: false });
    now += 60_000;
    await surfaces("kernel_claim_mismatch", false);
    expect(report().sweepClaim.claim).toBe(path.basename(lock));
    expect(fs.readFileSync(lock, "utf8")).toBe(copied);
    // Once the record is gone, the next tick reaches the journal and the
    // refusal and its alarm leave every surface.
    fs.rmSync(lock);
    now += 60_000;
    await runAttemptTempSweep(ports, env);
    expect(report().sweepClaim).toBeUndefined();
    expect(sweepClaimRefusal(file)).toBeNull();
    expect(report().status).not.toBe("blocked");
    expect(attemptTempSweepStatus()?.alarm).toBeUndefined();
  } finally { store.close(); }
}, 30_000);

test("an admission that ends by abort records the claims it found and the ones it recovered", async () => {
  const file = statePath("attempt-temp.sqlite.sweep");
  // A writer of the previous protocol that is still running.
  const live = legacyClaim(file);
  const proc = processTable({ processes: [["100", "500"], ["300", "777"]] });
  const readdir = fsp.readdir.bind(fsp);
  let abortDuringProof: AbortController | null = null;
  const reads = spyOn(fsp, "readdir").mockImplementation((async (...args: Parameters<typeof fsp.readdir>) => {
    if (String(args[0]) === proc) abortDuringProof?.abort();
    return readdir(...args);
  }) as typeof fsp.readdir);
  restore.push(() => reads.mockRestore());
  const admit = async () => {
    const controller = abortDuringProof = new AbortController();
    const decisions = sweepAdmissionDecisions(file);
    await expect(withFileTransactionAsync(file, "attempt-temp sweep admission", () => true, { waitMs: 1500, signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
    return sweepAdmissionDecisions(file) - decisions;
  };
  // The claim still stands: the aborted admission records it, as a refusal would.
  expect(await admit()).toBe(1);
  expect(sweepLegacyRefusal(file)).toMatchObject({ claim: path.basename(live.ticket), gap: "start_time_in_use" });
  expect(fs.readFileSync(live.ticket, "utf8")).toBe(live.raw);
  // The writer ends; the aborted admission recovers the claim and counts as
  // a decision, so a tick that saw it no longer carries the old alarm.
  fs.rmSync(path.join(proc, "300"), { recursive: true });
  now += 60_000;
  expect(await admit()).toBe(1);
  expect(fs.existsSync(live.ticket)).toBeFalse();
  expect(Date.parse(sweepLegacyRefusal(file)!.at)).toBeLessThan(now);
  // The lock's hard link to the same record goes at the next admission.
  abortDuringProof = null;
  let calls = 0;
  await withFileTransactionAsync(file, "attempt-temp sweep admission", () => calls++, { waitMs: 1500 });
  expect([calls, fs.existsSync(file + ".write-lock")]).toEqual([1, false]);
  expect(sweepLegacyRefusal(file)).toBeNull();
});

test("two successors recover the same ended writer once despite PID reuse", async () => {
  const file = statePath("attempt-temp.sqlite.sweep"), lock = file + ".write-lock";
  const child = Bun.spawn([process.execPath, "-e", `
    import { withFileTransactionAsync } from ${JSON.stringify(path.join(import.meta.dir, "../state/fileTransaction.ts"))};
    await withFileTransactionAsync(${JSON.stringify(file)}, "recorded-check handoff", () => process.exit(17));
  `], { stdout: "ignore", stderr: "pipe" });
  expect(await child.exited, await new Response(child.stderr).text()).toBe(17);
  const owner = JSON.parse(fs.readFileSync(lock, "utf8"));
  fs.writeFileSync(lock, JSON.stringify({ ...owner, pid: process.pid, startIdentity: null }));
  // The admission clock stands still, so no deadline can decide this case on
  // a loaded runner. Only recovery admits both; without it each contender
  // spends its bounded attempts and is refused.
  const frozen = performance.now();
  const clock = spyOn(performance, "now").mockReturnValue(frozen);
  restore.push(() => clock.mockRestore());
  let active = 0, peak = 0, writes = 0;
  const enter = () => withFileTransactionAsync(file, "attempt-temp sweep admission", async () => {
    peak = Math.max(peak, ++active);
    try { await fs.promises.stat(lock); writes++; } finally { active--; }
  }, { waitMs: 1500 });
  const results = await Promise.allSettled([enter(), enter()]);
  expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled"]);
  expect([peak, writes]).toEqual([1, 2]);
  expect(fs.existsSync(lock)).toBeFalse();
  expect(fs.readdirSync(file + ".write-locks")).toEqual([]);
}, 120_000);

// A process table in the shape /proc presents, for the legacy-claim proof.
function processTable(options: { namespace?: string; mount?: string; processes: [string, string][]; timeNamespaces?: Record<string, string> }) {
  const proc = path.join(root, "proc");
  fs.mkdirSync(proc, { recursive: true });
  const self = options.processes[0]![0];
  for (const [pid, ticks] of options.processes) {
    fs.mkdirSync(path.join(proc, pid, "ns"), { recursive: true });
    fs.writeFileSync(path.join(proc, pid, "stat"), `${pid} (writer) S ${Array(18).fill("0").join(" ")} ${ticks} 0 0\n`);
    fs.symlinkSync(options.timeNamespaces?.[pid] ?? "time:[4026531834]", path.join(proc, pid, "ns", "time"));
  }
  fs.symlinkSync(options.namespace ?? "pid:[4026531836]", path.join(proc, self, "ns", "pid"));
  fs.writeFileSync(path.join(proc, self, "mountinfo"), `22 1 0:21 / ${proc} ${options.mount ?? "rw,nosuid - proc proc rw"}\n`);
  fs.symlinkSync(self, path.join(proc, "self"));
  const before = sweepLegacyProofPorts.procRoot;
  sweepLegacyProofPorts.procRoot = proc;
  restore.push(() => { sweepLegacyProofPorts.procRoot = before; });
  return proc;
}
/** A claim as the previous protocol wrote it: a ticket and its hard link. */
function legacyClaim(file: string, pid = 4321, ticks = "777") {
  // Written before this run's own admissions, so it sorts ahead of them.
  const queue = file + ".write-locks", ticket = path.join(queue, `${String(Date.UTC(2026, 0, 1)).padStart(16, "0")}-${pid}-${crypto.randomUUID()}.json`);
  fs.mkdirSync(queue, { recursive: true, mode: 0o700 });
  const raw = JSON.stringify({ pid, startIdentity: `${pid}:${ticks}`, token: crypto.randomUUID(), role: "unowned" });
  fs.writeFileSync(ticket, raw, { mode: 0o600 });
  fs.linkSync(ticket, file + ".write-lock");
  return { ticket, raw };
}

test("a legacy claim is proven ended only by a complete process table from the initial namespaces", async () => {
  const record = JSON.stringify({ pid: 4321, startIdentity: "4321:777", token: "t" });
  // The writer's PID now names another process; only start times count.
  processTable({ processes: [["100", "500"], ["4321", "900"]] });
  expect(await legacySweepWriterEnded(record)).toEqual({ ended: true });
  const gaps: [Parameters<typeof processTable>[0], SweepLegacyProofGap, string?][] = [
    [{ processes: [["100", "500"], ["300", "777"]] }, "start_time_in_use"],
    [{ processes: [["100", "500"]], namespace: "pid:[4026532001]" }, "not_initial_pid_namespace"],
    [{ processes: [["100", "500"]], mount: "rw,nosuid - proc proc rw,hidepid=2" }, "process_table_hidden"],
    [{ processes: [["100", "500"], ["300", "1"]], timeNamespaces: { "300": "time:[4026532002]" } }, "time_namespace"],
    [{ processes: [["100", "500"]] }, "no_start_identity", JSON.stringify({ pid: 4321, startIdentity: null, token: "t" })],
    [{ processes: [["100", "500"]] }, "claim_unreadable", "{\"pid\":43"],
  ];
  for (const [table, gap, raw] of gaps) {
    for (const reset of restore.splice(1).reverse()) reset();
    fs.rmSync(path.join(root, "proc"), { recursive: true, force: true });
    processTable(table);
    expect(await legacySweepWriterEnded(raw ?? record)).toEqual({ ended: false, gap });
  }
  // An unreadable process entry leaves the table incomplete.
  fs.rmSync(path.join(root, "proc", "100", "stat"));
  fs.mkdirSync(path.join(root, "proc", "100", "stat"));
  expect(await legacySweepWriterEnded(record)).toEqual({ ended: false, gap: "process_table_unreadable" });
});

test("a base-format claim left by an exited writer is recovered at the next admission", async () => {
  const file = statePath("attempt-temp.sqlite.sweep");
  const { ticket } = legacyClaim(file);
  processTable({ processes: [["100", "500"], ["4321", "900"]] });
  let calls = 0;
  await withFileTransactionAsync(file, "attempt-temp sweep admission", () => calls++, { waitMs: 1500 });
  expect(calls).toBe(1);
  expect(fs.existsSync(file + ".write-lock")).toBeFalse();
  expect(fs.existsSync(ticket)).toBeFalse();
  expect(sweepLegacyRefusal(file)).toBeNull();
});

test("a base-format claim from a live writer stays and every tick names it until the writer ends", async () => {
  savePipelines([finishedLane(root, new Date(NOW - 3 * DAY).toISOString())]);
  const store = new AttemptTempStore();
  const [directory] = register(store, ["1"]) as [string];
  const file = store.filename + ".sweep", lock = file + ".write-lock";
  const { ticket, raw } = legacyClaim(file);
  const proc = processTable({ processes: [["100", "500"], ["300", "777"]] });
  const monotonic = spyOn(process.hrtime, "bigint").mockReturnValue(BigInt(0));
  try {
    await expect(withFileTransactionAsync(file, "recorded-check handoff", () => true, { waitMs: 150 }))
      .rejects.toMatchObject({ name: "SweepLegacyClaimError", reasonCode: "legacy_lock_unproven", gap: "start_time_in_use" });
    for (let tick = 0; tick < 2; tick++) {
      now += 60_000;
      expect(await withAttemptTempDeadline(ATTEMPT_TEMP_REPLY_MARGIN_MS + 150, () => runAttemptTempSweep(ports, env))).toBeNull();
      expect(report()).toMatchObject({ status: "blocked", reason: "legacy_lock_unproven", condition: { failing: true },
        legacyLock: { claim: path.basename(ticket), gap: "start_time_in_use" } });
      expect(attemptTempSweepStatus()).toEqual({ at: new Date(now).toISOString(), status: "blocked", alarm: "legacy_lock_unproven" });
      // The sweep helper then records the tick as waiting, as production
      // does for a null report; the alarm still shows beside it.
      recordWaiting("attempt-temp", "busy", new Date(now).toISOString());
      expect(attemptTempSweepStatus()).toEqual({ at: new Date(now).toISOString(), status: "busy", alarm: "legacy_lock_unproven" });
      expect([fs.readFileSync(lock, "utf8"), fs.readFileSync(ticket, "utf8")]).toEqual([raw, raw]);
      expect(fs.existsSync(directory)).toBeTrue();
    }
    // Ticks that stop before any sweep admission learn nothing new about the
    // claim: a budget stop and a busy ledger database each keep the alarm,
    // with the time it was last observed, in every surface.
    const observedAt = report().legacyLock.at;
    const holdDatabase = () => {
      const peer = new Database(store.filename);
      peer.exec("BEGIN IMMEDIATE");
      return () => { peer.exec("ROLLBACK"); peer.close(); };
    };
    for (const [cause, margin, hold] of [["budget", 0, null], ["busy", 150, holdDatabase]] as const) {
      now += 60_000;
      const release = hold?.();
      try {
        expect(await withAttemptTempDeadline(ATTEMPT_TEMP_REPLY_MARGIN_MS + margin, () => runAttemptTempSweep(ports, env))).toBeNull();
      } finally { release?.(); }
      expect(report()).toMatchObject({ at: new Date(now).toISOString(), status: "blocked", reason: cause, condition: { failing: true },
        legacyLock: { claim: path.basename(ticket), gap: "start_time_in_use", at: observedAt } });
      const status = attemptTempSweepStatus();
      expect(status).toEqual({ at: new Date(now).toISOString(), status: "blocked", alarm: "legacy_lock_unproven" });
      expect(seatTickMachineLine(null, undefined, status)).toContain(", alarm legacy_lock_unproven: ");
      recordWaiting("attempt-temp", "busy", new Date(now).toISOString());
      expect(attemptTempSweepStatus()).toEqual({ at: new Date(now).toISOString(), status: "busy", alarm: "legacy_lock_unproven" });
      expect([fs.readFileSync(lock, "utf8"), fs.readFileSync(ticket, "utf8")]).toEqual([raw, raw]);
    }
    // The writer exits: no process started at its tick any more.
    fs.rmSync(path.join(proc, "300"), { recursive: true });
    now += 60_000;
    await runAttemptTempSweep(ports, env);
    expect(report().legacyLock).toBeUndefined();
    expect(report().status).not.toBe("blocked");
    expect([fs.existsSync(lock), fs.existsSync(ticket), fs.existsSync(directory)]).toEqual([false, false, false]);
  } finally { monotonic.mockRestore(); store.close(); }
}, 30_000);

test("an interrupted tick keeps the ledger's measured size for disk-pressure attribution", async () => {
  const GiB = 1024 ** 3, measuredAt = new Date(NOW - 60_000).toISOString();
  const retention = { periodDays: 7, dueBytes: GiB, upcomingBytes: 0, until: null };
  fs.writeFileSync(statePath("attempt-temp-report.json"), JSON.stringify({ at: measuredAt, status: "completed", bytes: 140 * GiB,
    capBytes: 100 * GiB, retention, stageScratch: { removed: 0, held: 0, deferred: 0 } }));
  const store = new AttemptTempStore();
  const monotonic = spyOn(process.hrtime, "bigint").mockReturnValue(BigInt(0));
  try {
    // A recorded-check handoff holds the journal for the whole tick.
    await withFileTransactionAsync(store.filename + ".sweep", "recorded-check handoff", async () => {
      expect(await withAttemptTempDeadline(ATTEMPT_TEMP_REPLY_MARGIN_MS + 150, () => runAttemptTempSweep(ports, env))).toBeNull();
    });
  } finally { monotonic.mockRestore(); store.close(); }
  expect(report()).toMatchObject({ status: "blocked", reason: "busy", bytes: 140 * GiB, bytesMeasuredAt: measuredAt, capBytes: 100 * GiB, retention });
  const [ledger, untracked] = attemptScratchCategories(report(), passState("attempt-temp"), 150 * GiB);
  expect(ledger).toMatchObject({ bytes: 140 * GiB });
  expect(ledger!.name).toContain(measuredAt);
  expect(untracked).toEqual({ name: "Scratch поза обліком розміру", bytes: 10 * GiB });
  // A helper killed after that (no report of its own) changes nothing either.
  now += 60_000;
  recordPass("attempt-temp", { at: new Date(now).toISOString(), removed: 0, errors: 1, outcome: "memory-cap" });
  expect(attemptScratchCategories(report(), passState("attempt-temp"), 150 * GiB).map(row => row.bytes)).toEqual([140 * GiB, 10 * GiB]);
  // A ledger never measured is unknown, never untracked scratch.
  expect(attemptScratchCategories({ at: measuredAt, status: "blocked" }, passState("attempt-temp"), 150 * GiB))
    .toEqual([{ name: "Scratch (обсяг обліку спроб ще не виміряно)", bytes: 150 * GiB }]);
  // A tick that runs to its end with an error is "failed", but it measured
  // the ledger itself: its category is the plain retention one.
  now += 60_000;
  const copies = spyOn(evidenceCopies, "sweepEvidenceCopies").mockRejectedValue(new Error("copy listing failed"));
  try { await runAttemptTempSweep(ports, env); } finally { copies.mockRestore(); }
  const completed = report();
  expect(completed).toMatchObject({ at: new Date(now).toISOString(), bytesMeasuredAt: new Date(now).toISOString(), status: "failed" });
  expect(completed.errors).toBeGreaterThan(0);
  expect(completed.stageScratch).toBeDefined();
  expect(attemptScratchCategories(completed, passState("attempt-temp"), 150 * GiB)[0])
    .toEqual({ name: attemptRetentionCategory(completed.retention), bytes: completed.bytes });
});

test("a large ledger finishes over bounded ticks when every helper reaches its memory yield mark mid-page", async () => {
  // Every root is in the ledger; one in 25 belongs to the finished lane and
  // is due, the rest to an open lane whose checkout was never established.
  const lane = finishedLane(root, new Date(NOW - 3 * DAY).toISOString()), openRepo = path.join(root, "open-repo");
  fs.mkdirSync(openRepo);
  savePipelines([lane, { ...lane, ...pipelineIdentity("open-lane", lane.task, openRepo), id: "open-lane", repoDir: openRepo,
    state: "running", closedAt: null }]);
  const store = new AttemptTempStore();
  store.upgradeScratchRetention();
  const names = Array.from({ length: 1200 }, (_, i) => String(i));
  const due = register(store, names.filter((_, i) => i % 25 === 3));
  const open = names.filter((_, i) => i % 25 !== 3).map(name => path.join(attemptTempConfigParent(), "llv-stage-config-" + name.padStart(6, "0")));
  for (const directory of open) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  store.register(...open.map(directory => ({ directory, launchId: path.basename(directory), pipelineId: "open-lane",
    retainUntilClose: true, createdAt: NOW - 5 * DAY })));
  for (const directory of open) store.measure(directory, 4096, now);
  const pinned = new Set(due.filter((_, i) => i % 13 === 5));
  const active = new Set(due.filter((_, i) => i % 17 === 7));
  for (const directory of pinned) plantKeepMarker(path.join(directory, ".delegatus-keep"));
  const eligible = due.filter(directory => !pinned.has(directory) && !active.has(directory));
  // A deterministic helper: its clock moves only with the work it does, and
  // its resident size grows with every reference proof until the production
  // checkpoint (the same constant the walk uses) asks the tick to stop.
  let elapsed = 0, rss = 0, yields = 0;
  const clock = spyOn(process.hrtime, "bigint").mockImplementation(() => BigInt(elapsed) * BigInt(1_000_000));
  const calm = (file: string) => file.endsWith("meminfo") ? "MemTotal: 67108864 kB\nMemAvailable: 60000000 kB\n"
    : "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n";
  const MiB = 1024 ** 2, perProof = 6 * MiB, baseline = 300 * MiB;
  const removedPerTick: number[] = [], tickMs: number[] = [], removedWhenYielded: number[] = [];
  try {
    for (let tick = 0; tick < 400 && eligible.some(directory => fs.existsSync(directory)); tick++) {
      now += 61_000;
      rss = baseline; // A recycled helper starts below the yield mark.
      const checkpoint = sweepPressureCheckpoint(true, calm, sweepMonotonicNow, () => rss);
      let yielded = false;
      const pause = (at: number) => { const stop = checkpoint(at); if (stop && !yielded) { yielded = true; yields++; } return stop; };
      const before = eligible.filter(directory => fs.existsSync(directory)).length, wall = performance.now();
      // A root the mark interrupted mid-visit waits out its proof retry window.
      const dueBefore = eligible.filter(directory => fs.existsSync(directory) && store.owner(directory)!.checkedAt <= now).length;
      const result = await withAttemptTempDeadline(sweepMonotonicNow() + 60_000, () => runAttemptTempSweep({ ...ports,
        scan: () => ({ ownNamespace: null, processes: [{ pid: 41, namespace: null, stamped: false, paths: [...active] }] }),
        references: async original => { elapsed += 300; rss += perProof; return !active.has(original); },
      }, env), pause);
      const after = eligible.filter(directory => fs.existsSync(directory)).length;
      removedPerTick.push(before - after); tickMs.push(Math.round(performance.now() - wall));
      if (yielded) removedWhenYielded.push(before - after);
      // No tick that had a due eligible root is wasted, yielded or not.
      if (dueBefore > 0) expect(before - after).toBeGreaterThan(0);
      if (tick % 3 === 0) console.error(`[large ledger] tick ${tick}: ${after} eligible left, ${removedPerTick.at(-1)} removed in ${tickMs.at(-1)} ms`);
      // The helper stops at its mark and records honest, partial counters.
      expect(rss).toBeLessThan(SWEEP_YIELD_RSS_BYTES + 2 * perProof);
      if (result) expect(result.removed).toBe(before - after);
    }
    console.error(`[large ledger] ${removedPerTick.length} ticks, ${yields} yields, slowest tick ${Math.max(...tickMs)} ms`);
    expect(eligible.filter(directory => fs.existsSync(directory))).toEqual([]);
    expect([...pinned, ...active].every(directory => fs.existsSync(directory))).toBeTrue();
    expect(open.every(directory => fs.existsSync(directory) && store.owner(directory) !== null)).toBeTrue();
    // The mark stopped many ticks mid-page, and none of those ticks was wasted.
    expect(yields).toBeGreaterThanOrEqual(5);
    expect(removedWhenYielded.every(count => count > 0)).toBeTrue();
    // Bounded: pages of the due set plus one proof retry window for interrupted roots.
    expect(removedPerTick.length).toBeLessThanOrEqual(Math.ceil(eligible.length / 4) + 20);
    expect(store.owner(eligible[0]!)).toBeNull();
  } finally { clock.mockRestore(); store.close(); }
}, 240_000);

test("pressure visits large expired roots once per round and a new arrival waits behind the tail", () => {
  const store = new AttemptTempStore();
  try {
    const [small, large] = register(store, ["1", "2"]) as [string, string];
    store.measure(large, 2e9, now);
    store.rootEligible(large, false);
    expect(store.expiredScratch(now)).toEqual({ roots: 2, bytes: 2e9 + 4096 });
    expect(store.largestExpired(now, 1)[0]?.directory).toBe(large);
    store.defer(large, now + 60_000);
    now += 61_000;
    const [arrival] = register(store, ["3"]) as [string];
    store.measure(arrival, 4e9, now);
    expect(store.largestExpired(now, 1)[0]?.directory).toBe(small);
    store.forget(small);
    expect(store.largestExpired(now, 1)[0]?.directory).toBe(arrival);
    store.retainRoot(large, now + 0.5);
    expect(store.expiredScratch(now)).toEqual({ roots: 1, bytes: 4e9 });
    expect(store.expiredScratch(now + 1)).toEqual({ roots: 2, bytes: 6e9 });
  } finally { store.close(); }
});

test("an unreadable process inventory records one reason across ledger reopens and allows recovery", async () => {
  savePipelines([finishedLane(root, new Date(NOW - 3 * DAY).toISOString())]);
  const store = new AttemptTempStore();
  const [directory] = register(store, ["4"]) as [string];
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const unknown = () => runAttemptTempSweep({ ...ports, scan: () => ({ ...ports.scan(), unverified: true }) }, env);
    expect((await unknown())?.outcomes[0]?.reasonCode).toBe("process_scan_unverified");
    now += 60_000;
    expect((await unknown())?.checked).toBe(0);
    now += 31 * 60_000;
    expect((await unknown())?.removed).toBe(0);
    expect(log.mock.calls.filter(call => call[1] === "process_scan_unverified")).toHaveLength(1);
    expect(fs.existsSync(directory)).toBeTrue();
    now += 31 * 60_000;
    expect((await runAttemptTempSweep(ports, env))?.removed).toBe(1);
    expect(store.expiredScratch(now)).toEqual({ roots: 0, bytes: 0 });
  } finally { log.mockRestore(); store.close(); }
});

test("a ledger entry outside both creation namespaces cannot extend the sweep", async () => {
  savePipelines([finishedLane(root, new Date(NOW - 3 * DAY).toISOString())]);
  const store = new AttemptTempStore();
  try {
    const directory = path.join(root, "llv-stage-999999");
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "payload"), "private");
    store.register({ directory, launchId: "foreign", pipelineId: "retention-lane", retainUntilClose: true, createdAt: NOW - 5 * DAY });
    store.retainRoot(directory, NOW - DAY);
    const [safe] = register(store, ["1"]) as [string];
    const report = await runAttemptTempSweep(ports, env);
    expect(report?.outcomes).toContainEqual(expect.objectContaining({ directory, reasonCode: "root_ancestry_changed" }));
    expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("private");
    expect(fs.existsSync(safe)).toBeFalse();
  } finally { store.close(); }
});

test("a completed snapshot survives a later fence timeout and a helper restart, then sees a late pin", async () => {
  savePipelines([finishedLane(root, new Date(NOW - 3 * DAY).toISOString())]);
  const store = new AttemptTempStore();
  const [directory] = register(store, ["5"]) as [string];
  const nested = path.join(directory, "nested");
  fs.mkdirSync(nested);
  const tick = async (mode: string) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"),
      "--production-report", String(now), "--fixture-container-inventory", "--fixture-mutation-fence=" + mode],
    { stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    return JSON.parse(out.trim().split("\n").at(-1)!);
  };
  try {
    expect((await tick("timeout")).outcomes[0]?.reasonCode).toBe("mutation_fence_budget");
    const { AttemptProtectionInventory } = await import("./attemptProtectionInventory");
    expect(AttemptProtectionInventory.exists(directory)).toBeTrue();
    plantKeepMarker(path.join(nested, ".delegatus-keep"));
    now = store.owner(directory)!.checkedAt;
    expect((await tick("observe")).outcomes[0]?.reasonCode).toBe("protection_changed");
    expect(fs.existsSync(nested)).toBeTrue();
    now = store.owner(directory)!.checkedAt;
    expect((await tick("observe")).outcomes[0]?.reasonCode).toBe("keep_marker");
    removeKeepMarkers();
    now = store.owner(directory)!.checkedAt;
    expect((await tick("observe")).removed).toBe(1);
    expect(fs.existsSync(directory)).toBeFalse();
  } finally { store.close(); }
}, 60_000);

const expiry = (): AttemptTempSweepOptions => ({ ...ports, scheduledOnly: true, requireExpired: true, now: () => now,
  state: async () => "expired",
  authority: async () => ({ state: "expired", expiresAt: NOW - DAY, revision: "fixed", isCurrent: () => true }) });

test.each(["original", "quarantine"])("a separate internal gitdir protects local commits and edits at %s", async phase => {
  const store = new AttemptTempStore();
  const [directory] = register(store, ["1"]) as [string];
  const repo = path.join(directory, "work"), metadata = path.join(directory, "metadata");
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  try {
    fs.mkdirSync(repo);
    git("init", "-q", "--separate-git-dir", metadata);
    fs.writeFileSync(path.join(repo, "tracked"), "committed");
    git("add", "tracked");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture", "commit", "-qm", "local");
    const commit = git("rev-parse", "HEAD");
    fs.writeFileSync(path.join(repo, "tracked"), "edit");
    if (phase === "quarantine") fs.renameSync(path.join(repo, ".git"), path.join(repo, "pointer"));
    const rename = fs.renameSync;
    const move = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (phase === "quarantine" && from === directory && typeof to === "string")
        rename(path.join(to, "work/pointer"), path.join(to, "work/.git"));
    });
    try {
      const run = await sweepAttemptTemps(store, expiry());
      expect(run).toMatchObject({ removed: 0, errors: 0 });
      expect(run.outcomes[0]?.reasonCode).toBe("git_boundary");
      expect(move.mock.calls.some(([from]) => from === directory)).toBe(phase === "quarantine");
    } finally { move.mockRestore(); }
    expect(git("rev-parse", "HEAD")).toBe(commit);
    expect(git("show", "HEAD:tracked")).toBe("committed");
    expect(fs.readFileSync(path.join(repo, "tracked"), "utf8")).toBe("edit");
  } finally { store.close(); }
});

test.skipIf(process.platform !== "linux")("a live relative argument with spaces keeps its symlink input until exit", async () => {
  const store = new AttemptTempStore();
  const [directory] = register(store, ["1"]) as [string];
  const cwd = path.join(root, "consumer"), proc = path.join(root, "proc"), payload = path.join(directory, "payload");
  fs.mkdirSync(cwd); fs.mkdirSync(proc);
  fs.writeFileSync(payload, "data");
  fs.symlinkSync(payload, path.join(cwd, "input file"));
  const child = Bun.spawn(["sh", "-c", 'cat "$1" && read -r line', "fixture", "input file"], {
    cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH },
  });
  const errors = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  try {
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("data");
      fs.symlinkSync("/proc/" + child.pid, path.join(proc, String(child.pid)));
      const scan = () => scanProcesses(proc);
      expect(scan().processes[0]?.references).toContain("input file");
      expect(filesystem.attemptProcessReferencesClear(directory, directory, scan())).toBeFalse();
      const run = await sweepAttemptTemps(store, { ...expiry(), scan,
        references: (original, current, sample) => filesystem.attemptReferencesClear(original, current, sample, async () => true) });
      expect(run.removed).toBe(0);
      expect(fs.readFileSync(payload, "utf8")).toBe("data");
    } finally {
      child.stdin.write("done\n"); child.stdin.end();
      await Promise.all([reader.read(), errors, child.exited]);
    }
    expect(child.exitCode, await errors).toBe(0);
    now = store.owner(directory)!.checkedAt;
    expect((await sweepAttemptTemps(store, { ...expiry(), scan: () => scanProcesses(proc) })).removed).toBe(1);
  } finally { store.close(); }
});

test.each(["original", "trash", "malformed"])("the protected list changes after rename (%s)", async mode => {
  const store = new AttemptTempStore();
  const [directory] = register(store, ["1"]) as [string];
  const file = protectedPathsFile(), payload = path.join(directory, "payload");
  fs.writeFileSync(payload, "data");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{}");
  const log = spyOn(console, "error").mockImplementation(() => {});
  let changed = false;
  try {
    const run = await sweepAttemptTemps(store, { ...expiry(), references: async (original, current) => {
      if (current !== original && !changed) {
        changed = true;
        fs.writeFileSync(file, mode === "malformed" ? "{" : JSON.stringify({ paths: [
          { path: path.join(mode === "original" ? original : current, "payload"), reason: "retain" }] }));
      }
      return true;
    } });
    expect(changed).toBeTrue();
    expect(run.outcomes[0]?.reasonCode).toBe("skipped_protected");
    expect(fs.readFileSync(payload, "utf8")).toBe("data");
    if (mode === "malformed") {
      now = store.owner(directory)!.checkedAt;
      expect((await sweepAttemptTemps(store, expiry())).outcomes[0]?.reasonCode).toBe("skipped_protected");
      expect(log.mock.calls.filter(call => String(call[1]).includes("invalid JSON"))).toHaveLength(1);
    }
    fs.writeFileSync(file, "{}");
    now = store.owner(directory)!.checkedAt;
    expect((await sweepAttemptTemps(store, expiry())).removed).toBe(1);
  } finally { log.mockRestore(); store.close(); }
});

test("a keep marker added during free-space accounting revokes native dispatch", async () => {
  const store = new AttemptTempStore();
  const [directory] = register(store, ["1"]) as [string];
  fs.writeFileSync(path.join(directory, "payload"), "data");
  const statfs = fs.statfsSync;
  let pinned = false;
  const read = spyOn(fs, "statfsSync").mockImplementation(((file: fs.PathLike, options: never) => {
    if (file === path.dirname(directory) && !pinned) {
      const trash = fs.readdirSync(file).find(name => name.startsWith(".delegatus-trash-"));
      if (trash) { plantKeepMarker(path.join(file, trash, ".delegatus-keep")); pinned = true; }
    }
    return statfs(file, options);
  }) as typeof fs.statfsSync);
  try {
    const run = await sweepAttemptTemps(store, expiry());
    expect(pinned).toBeTrue();
    expect(run).toMatchObject({ removed: 0, reclaimedBytes: 0 });
    expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("data");
    expect(fs.existsSync(path.join(directory, ".delegatus-keep"))).toBeTrue();
  } finally { read.mockRestore(); store.close(); }
});

test("ordinary log metadata changes allow all three visits to retire on the first pass", async () => {
  const store = new AttemptTempStore();
  const directories = register(store, ["1", "2", "3"]);
  const checkout = path.join(root, "checkout"), log = path.join(checkout, "log");
  fs.mkdirSync(path.join(checkout, ".git"), { recursive: true }); fs.writeFileSync(log, "");
  const visited = new Set<string>();
  try {
    const run = await sweepAttemptTemps(store, { ...expiry(),
      authority: async () => ({ state: "expired", revision: "fixed", isCurrent: () => true, checkout }),
      references: async original => {
        if (!visited.has(original)) { visited.add(original); fs.utimesSync(log, 1, visited.size); }
        return true;
      },
    });
    expect(visited.size).toBe(3);
    expect(run.removed).toBe(3);
    expect(directories.some(file => fs.existsSync(file))).toBeFalse();
  } finally { store.close(); }
});

test.skipIf(process.platform !== "linux").each(["short", "restored", "listing", "modified listing"])(
  "fresh helpers resume an interrupted protection snapshot (%s)", async scenario => {
    const store = new AttemptTempStore();
    const [directory] = register(store, ["1"]) as [string];
    const nested = path.join(directory, "nested");
    fs.mkdirSync(nested);
    for (let i = 0; i < 8; i++) fs.writeFileSync(path.join(nested, String(i)), "payload");
    const tick = async (mode: string) => {
      now = Math.max(now, store.owner(directory)!.checkedAt);
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"),
        "--snapshot-slice", String(now), mode, directory], { stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(code, err).toBe(0);
      return JSON.parse(out.trim().split("\n").at(-1)!);
    };
    try {
      if (scenario.endsWith("listing")) {
        expect((await tick("listing")).names).toHaveLength(4);
        const firstPage = await tick("listing");
        expect(firstPage.names.length).toBeGreaterThan(0);
        if (scenario === "listing") {
          const seen = [...firstPage.names];
          for (let i = 0; i < 4 && fs.existsSync(directory); i++) {
            const next = await tick("listing");
            expect(next.names.length).toBeLessThanOrEqual(4);
            seen.push(...next.names);
          }
          expect(seen.sort()).toEqual(["0", "1", "2", "3", "4", "5", "6", "7"]);
          expect(fs.existsSync(directory)).toBeFalse();
          return;
        }
      } else {
        const first = await tick(scenario);
        expect(first.result.outcomes[0]?.reasonCode).toBe(scenario === "short" ? "tick_budget" : "root_budget");
        expect(first.names).toHaveLength(scenario === "short" ? 8 : 16);
        expect((await tick(scenario)).names).toEqual([]);
      }
      plantKeepMarker(path.join(nested, ".delegatus-keep"));
      expect((await tick("resume")).result.outcomes[0]?.reasonCode).toBe("protection_changed");
      expect((await tick("resume")).result.outcomes[0]?.reasonCode).toBe("keep_marker");
      expect(fs.readFileSync(path.join(nested, "7"), "utf8")).toBe("payload");
      removeKeepMarkers();
      expect((await tick("resume")).result.removed).toBe(1);
    } finally { store.close(); }
  }, 60_000);
