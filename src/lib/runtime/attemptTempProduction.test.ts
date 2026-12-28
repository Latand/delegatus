import fs from "node:fs";
import { createHash } from "node:crypto";
import * as attemptRemoval from "./attemptTempRemoval";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { buildPipeline, savePipelines, findPipelineRecord, loadPipelines, pipelineIdentity } from "@/lib/pipelines/store";
import type { PipelineStageAttempt } from "@/lib/pipelines/types";
import { materializeOwnedStructuredHostAccess, materializeStructuredHostAccess, tempOwnerForConversation } from "./structuredSpawn";
import { AgentRegistry, closeAgentRegistryForTests } from "@/lib/agent/registry";
import { beginLegacySpawnFixture } from "@/lib/agent/registryTestFixtures";
import { stageGitReceiptDirectory } from "@/lib/git/stageAttemptGuard";
import { withAgentConfigSandbox } from "./agentConfigSandbox";
import { runTempSweep, scanProcesses, sweepStaleTempDirs, type ProcessScan } from "@/lib/tempSweep";
import { statePath } from "@/lib/configDir";
import * as attemptTempFilesystem from "./attemptTempFilesystem";
import * as mutationFence from "./attemptMutationFence";
import { attemptReferencesClear, RepositoryLinkInventory } from "./attemptTempFilesystem";
import { holdFinishedRoot, finishedLane, nameInReport } from "./attemptTempRetention.testSupport";
import { ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS, attemptScratchExpiry } from "./attemptScratchPolicy";
import { attemptScratchAuthority } from "./attemptTempProduction";
import { RecordedCheckStore, recordedRootHeld } from "@/lib/recordedChecks/store";
import { attemptTempJournalPath } from "@/lib/tempSweep";
import { plantKeepMarker, removeKeepMarkers } from "./keepMarker.testSupport";
import { AttemptTempStore, EXPIRED_HOLD_RETRY_MS } from "./attemptTempRetention";
import { runAttemptTempSweep } from "./attemptTempProduction";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";
import { writeEnvelope } from "@/lib/recordedChecks/wire";
import { realParentPass, restoreEnvironment } from "./attemptTempPressure.testSupport";
import { oldestWorkExpiry, seedWorkScratchFixture, WORK_TICK } from "./attemptTempProduction.testSupport";

test("a production tick schedules a parked terminal failure and retains a passed reopened cursor", async () => {
  const { AttemptTempStore } = await import("./attemptTempRetention");
  const { runAttemptTempSweep } = await import("./attemptTempProduction");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-parked-failure-")); roots.push(root);
  isolateState(root);
  const now = Date.parse("2026-10-20T12:30:00.000Z"), clock = spyOn(Date, "now").mockReturnValue(now);
  const p = finishedLane(root, "2026-10-01T00:00:00Z"); p.state = "running";
  p.cursor = { stageId: "build", state: "pending", input: null, activatedBy: null };
  const completedAt = "2026-10-20T12:00:00.000Z";
  const attempt: PipelineStageAttempt = { n: 1, state: "failed", launchId: "parked-launch", effectiveRole: p.stages[0]!.effectiveRole,
    conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: "2026-10-20T11:00:00.000Z", completedAt, input: null, activatedBy: null, output: "failed", verdict: { status: "fail" }, error: null };
  p.runs = [{ stageId: "build", attempts: [attempt] }];
  savePipelines([p]);
  const owner = { launchId: attempt.launchId!, retainUntilClose: false, createdAt: Date.parse("2026-10-20T11:00:00Z") };
  const directory = statePath("scratch", "llv-stage-parked"); fs.mkdirSync(directory, { recursive: true });
  const store = new AttemptTempStore();
  try {
    store.register({ directory, pipelineId: p.id, launchId: owner.launchId, retainUntilClose: false, createdAt: owner.createdAt });
    expect(await runAttemptTempSweep({ scan: () => ({ ownNamespace: null, processes: [] }) },
      { NODE_ENV: "test", LLV_TEMP_SWEEP: "on" })).not.toBeNull();
    expect(store.retentionExpiry(directory)).toBe(Date.parse(completedAt) + ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS);
    p.runs[0]!.attempts[0] = { ...attempt, state: "passed" }; savePipelines([p]);
    expect(attemptScratchExpiry(p, owner)).toBeNull();
  } finally { store.close(); clock.mockRestore(); }
});

test("a restarted scheduled sweep restores a quarantined root before expiry and permits reopening", async () => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempAuthority } = await import("./attemptTempProduction");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-crash-before-expiry-")); roots.push(root); isolateState(root);
  const now = Date.parse("2035-01-15T00:00:00Z"), clock = spyOn(Date, "now").mockReturnValue(now);
  const pipeline = finishedLane(root, new Date(now - 60 * 60_000).toISOString()); savePipelines([pipeline]);
  const directory = statePath("scratch", "llv-stage-crash"); fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "payload"), "retained payload");
  const store = new AttemptTempStore(); let storeClosed = false;
  try {
    await holdFinishedRoot(directory, pipeline.id, "", [], "crash-launch");
    store.register({ directory, pipelineId: pipeline.id, launchId: "crash-launch", retainUntilClose: false, createdAt: now - 2 * 60 * 60_000 });
    const stat = fs.lstatSync(directory), trash = path.join(path.dirname(directory), `.delegatus-trash-${path.basename(directory)}-crash`);
    fs.renameSync(directory, trash);
    fs.writeFileSync(attemptTempJournalPath(directory), JSON.stringify({ directory, trash, uid: stat.uid,
      identity: `${stat.dev}:${stat.ino}`, disposable: true }));
    store.queueTrashIntent(directory, `${stat.dev}:${stat.ino}`);
    store.close(); storeClosed = true; // The next tick opens a fresh ledger after the owner process died.
    const restarted = new AttemptTempStore();
    try {
      const authority: NonNullable<Parameters<typeof sweepAttemptTemps>[1]["authority"]> = (owner, inventory) => attemptTempAuthority(owner, inventory, () => now);
      const report = await sweepAttemptTemps(restarted, { now: () => now, authority,
        state: async (owner, inventory) => (await authority(owner, inventory)).state,
        scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true, scheduledOnly: true });
      expect(report.removed).toBe(0);
      expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("retained payload");
      expect(fs.existsSync(trash)).toBeFalse();
      expect(restarted.owner(directory)).toMatchObject({ pipelineId: pipeline.id, launchId: "crash-launch" });
      const reopened = structuredClone(pipeline); reopened.state = "running"; reopened.cursor = { stageId: "build", state: "pending", input: null, activatedBy: null };
      expect(() => savePipelines([reopened])).not.toThrow();
      const terminal = structuredClone(reopened); terminal.state = "completed"; terminal.cursor = null;
      terminal.runs = [{ stageId: "build", attempts: [{ n: 1, state: "passed", launchId: "crash-launch",
        effectiveRole: terminal.stages[0]!.effectiveRole, conversationId: "fixture", sessionId: null,
        agentPath: null, paneId: null, flowId: null, startedAt: new Date(now - 60_000).toISOString(),
        completedAt: new Date(now).toISOString(), input: null, activatedBy: null, output: "passed", verdict: { status: "pass" }, error: null }] }];
      savePipelines([terminal]);
      const { recordingAttemptTempState } = await import("./attemptTempProduction");
      await recordingAttemptTempState(restarted)(restarted.owner(directory)!);
      expect(restarted.retentionExpiry(directory)).not.toBeNull();
    } finally { restarted.close(); }
  } finally { if (!storeClosed) store.close(); clock.mockRestore(); }
});

test.each([false, true])("all roots of an acknowledged check await expiry after clock rollback (restart=%p)", async restart => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempAuthority } = await import("./attemptTempProduction");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-sibling-rollback-")); roots.push(root);
  const expired = Date.parse("2026-11-01T00:00:01Z"), cutoff = expired - 1000, beforeExpiry = expired - 86400000;
  let now = expired;
  const p = finishedLane(root, "2026-10-25T00:00:00Z"); savePipelines([p]);
  const directories = ["first", "sibling"].map(name => path.join(root, `llv-stage-${name}`));
  const filename = path.join(root, "owners.sqlite"), store = new AttemptTempStore(filename);
  for (const [index, directory] of directories.entries()) {
    fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "payload"), "retained data");
    store.register({ directory, pipelineId: p.id, launchId: "retention-launch", retainUntilClose: true, createdAt: index + 1 });
  }
  const id = await holdFinishedRoot(directories[0], p.id, "", directories.slice(1));
  const write = RecordedCheckStore.prototype.write;
  const acknowledgement = spyOn(RecordedCheckStore.prototype, "write").mockImplementation(async function (this: RecordedCheckStore, ...args: Parameters<typeof write>) {
    const result = await write.apply(this, args);
    if (args[0].acknowledgement?.disposition === "expired-with-lane") now = beforeExpiry;
    return result;
  });
  const authority: NonNullable<Parameters<typeof sweepAttemptTemps>[1]["authority"]> = (owner, inventory) => attemptTempAuthority(owner, inventory, () => now);
  const options = { now: () => now, authority, state: async (owner: Parameters<typeof authority>[0], inventory: Parameters<typeof authority>[1]) => (await authority(owner, inventory)).state,
    maxRoots: 1, references: async () => true, scan: () => ({ ownNamespace: null, processes: [] }) };
  const sweep = async () => {
    if (!restart) return sweepAttemptTemps(store, options);
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"), filename, String(now), "production"],
      { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, error).toBe(0);
    return JSON.parse(output);
  };
  try {
    expect((await sweepAttemptTemps(store, options)).removed).toBe(0);
    const checks = new RecordedCheckStore();
    try { expect(checks.get(id)?.acknowledgement?.disposition).toBe("expired-with-lane"); } finally { checks.close(); }
    for (const directory of directories) {
      expect(recordedRootHeld(directory)).toBeFalse();
      expect(store.requiredRootExpiry(directory)).toBe(cutoff);
    }
    now = beforeExpiry + 60001;
    // The sibling was outside the first page; force both visits before expiry.
    for (const directory of directories) store.release(directory);
    for (let n = 0; n < directories.length; n++) {
      const report = await sweep();
      expect(report.checked).toBe(1); expect(report.removed).toBe(0); expect(report.errors).toBe(0);
    }
    for (const directory of directories) expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("retained data");
    now = expired;
    for (const directory of directories) store.release(directory);
    for (let n = 0; n < directories.length; n++) expect((await sweep()).removed).toBe(1);
    for (const directory of directories) { expect(fs.existsSync(directory)).toBeFalse(); expect(store.has(directory)).toBeFalse(); }
  } finally { acknowledgement.mockRestore(); store.close(); }
}, 30_000);

test.each(["acknowledgement", "quarantine", "removal"] as const)(
  "previously held roots retain their expiry across clock rollback at %s and a process restart", async boundary => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempAuthority } = await import("./attemptTempProduction");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-clock-rollback-")); roots.push(root);
  const expired = Date.parse("2026-11-01T00:00:01Z"), beforeExpiry = expired - 86400000;
  let now = expired, rolledBack = false;
  const p = finishedLane(root, "2026-10-25T00:00:00Z"); savePipelines([p]);
  const directory = path.join(root, "llv-stage-clock-rollback"); fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "payload"), "retained data");
  const filename = path.join(root, "owners.sqlite"), store = new AttemptTempStore(filename);
  store.register({ directory, pipelineId: p.id, launchId: "retention-launch", retainUntilClose: true, createdAt: 1 });
  const id = await holdFinishedRoot(directory);
  const rollback = () => { now = beforeExpiry; rolledBack = true; };
  const write = RecordedCheckStore.prototype.write;
  const acknowledgement = spyOn(RecordedCheckStore.prototype, "write").mockImplementation(async function (this: RecordedCheckStore, ...args: Parameters<typeof write>) {
    const result = await write.apply(this, args);
    if (boundary === "acknowledgement" && args[0].acknowledgement?.disposition === "expired-with-lane") rollback();
    return result;
  });
  const rename = fs.renameSync.bind(fs);
  const quarantine = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    rename(from, to);
    if (boundary === "quarantine" && from === directory && path.basename(String(to)).startsWith(".delegatus-trash-")) rollback();
  });
  const authority: NonNullable<Parameters<typeof sweepAttemptTemps>[1]["authority"]> = (owner, inventory) => attemptTempAuthority(owner, inventory, () => now);
  const options = { now: () => now, authority, state: async (owner: Parameters<typeof authority>[0], inventory: Parameters<typeof authority>[1]) => (await authority(owner, inventory)).state,
    references: async () => true, scan: () => ({ ownNamespace: null, processes: [] }) };
  try {
    const report = await sweepAttemptTemps(store, { ...options, ...(boundary === "removal" ? { remove: async (target, _guard, dispatch) => {
      rollback();
      if (!dispatch()) throw new Error("attempt temp deferred: clock rollback before removal");
      await fs.promises.rm(target, { recursive: true });
    } } : {}) });
    expect(rolledBack).toBeTrue(); expect(report.removed).toBe(0); expect(report.errors).toBe(0);
    expect(store.requiredRootExpiry(directory)).toBe(Date.parse("2026-11-01T00:00:00Z"));
    store.release(directory); // Force the next process to inspect before expiry.
    const checks = new RecordedCheckStore();
    try { expect(checks.get(id)?.acknowledgement?.disposition).toBe("expired-with-lane"); } finally { checks.close(); }
  } finally { acknowledgement.mockRestore(); quarantine.mockRestore(); store.close(); }
  // A new OS process must honor the persisted prerequisite, even though the
  // check is already acknowledged and its root is no longer held.
  const fixture = path.join(import.meta.dir, "attemptTempRetention.fixture.ts");
  const restart = Bun.spawn([process.execPath, fixture, filename, String(beforeExpiry + 60001), "closed"],
    { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  const [output, error, exit] = await Promise.all([new Response(restart.stdout).text(), new Response(restart.stderr).text(), restart.exited]);
  expect(exit, error).toBe(0); expect(JSON.parse(output).checked).toBe(1); expect(JSON.parse(output).removed).toBe(0);
  expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("retained data");
  const recovered = new AttemptTempStore(filename);
  try { now = expired; expect((await sweepAttemptTemps(recovered, options)).removed).toBe(1); }
  finally { recovered.close(); }
});

test.each([["root", false], ["copy", false], ["root", true], ["copy", true]] as const)(
  "a protected %s quarantine releases retry and reopen after owner death (already restored=%p)", async (kind, restored) => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempAuthority } = await import("./attemptTempProduction");
  const { sweepEvidenceCopies } = await import("./attemptEvidenceCopies");
  const { digest } = await import("@/lib/recordedChecks/wire");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-protected-replay-")); roots.push(root);
  isolateState(root); // The copy case writes its marker through statePath().
  const now = Date.parse("2026-11-01T00:00:01Z"), p = finishedLane(root, "2026-10-01T00:00:00Z");
  p.merge = { state: "blocked", by: null, repository: "fixture/repository", prNumber: 1,
    policyChangedAt: p.closedAt!, reviewedHead: "a".repeat(40), chain: [], updates: [], seenChecks: [], head: null, headSeenAt: null,
    lastChecks: null, readAt: null, nextReadAt: null, requestedAt: p.closedAt!, mergedHead: null, mergeCommit: null, method: null,
    mergedAt: null, attempts: 0, reason: null, blockedAt: null, updatedAt: p.closedAt! };
  savePipelines([p]);
  const directory = kind === "root" ? path.join(root, "llv-stage-protected-replay") : statePath("evidence", "attempt-temp", digest(root));
  fs.mkdirSync(path.join(directory, "nested"), { recursive: true });
  plantKeepMarker(path.join(directory, "nested", ".delegatus-keep"));
  fs.writeFileSync(path.join(directory, "payload"), "keep data");
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  if (kind === "root") store.register({ directory, pipelineId: p.id, launchId: "retention-launch", retainUntilClose: true, createdAt: 1 });
  else store.registerCopy({ destination: directory, pipelineId: p.id, launchId: "copy", kind: "lane", createdAt: 1, expiresAt: 1, checkedAt: 0, bytes: 4096 });
  const fixture = path.join(import.meta.dir, "attemptTempRetention.fixture.ts");
  const owner = Bun.spawn([process.execPath, fixture, "--claim-hold", p.id, directory],
    { env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  try {
    const reader = owner.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n"); reader.releaseLock();
    const stat = fs.lstatSync(directory), trash = path.join(path.dirname(directory), `.delegatus-trash-${path.basename(directory)}-replay`);
    fs.renameSync(directory, trash);
    fs.writeFileSync(attemptTempJournalPath(directory), JSON.stringify({ directory, trash, uid: stat.uid, identity: `${stat.dev}:${stat.ino}`, disposable: true }));
    if (restored) fs.renameSync(trash, directory); // Crash before journal cancellation.
    owner.stdin.end(); expect(await owner.exited).toBe(0);
    const queued = structuredClone(p); queued.merge!.state = "queued"; queued.merge!.attempts++; queued.merge!.updatedAt = new Date(now).toISOString();
    expect(() => savePipelines([queued])).toThrow("retirement pending");
    const authority: NonNullable<Parameters<typeof sweepAttemptTemps>[1]["authority"]> = (owner, inventory) => attemptTempAuthority(owner, inventory, () => now);
    for (let i = 0; i < 3; i++) {
      const report = await (kind === "root" ? sweepAttemptTemps : sweepEvidenceCopies)(store, { now: () => now + i * 60001,
        authority, state: async (owner, inventory) => (await authority(owner, inventory)).state,
        references: async () => true, scan: () => ({ ownNamespace: null, processes: [] }) });
      expect(report.removed).toBe(0); expect(report.errors).toBe(0);
    }
    expect(fs.existsSync(trash)).toBeFalse(); expect(fs.existsSync(attemptTempJournalPath(directory))).toBeFalse();
    expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("keep data");
    expect(fs.existsSync(path.join(directory, "nested", ".delegatus-keep"))).toBeTrue();
    expect(() => savePipelines([queued])).not.toThrow();
    queued.state = "running"; expect(() => savePipelines([queued])).not.toThrow();
  } finally { owner.stdin.end(); await owner.exited; store.close(); }
});

test.each(["identity", "occupied", "binding"] as const)("refused quarantine cancellation preserves a changed %s and its claim", async change => {
  const { claimAttemptRetirement } = await import("@/lib/pipelines/store");
  const { restoreRefusedAttemptTrash } = await import("@/lib/pipelines/retirementClaim");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-cancel-fence-")); roots.push(root);
  // Releasing with a pending journal consumes the admission. The refused
  // claim must survive that release, so give each case its own claim store.
  isolateState(root);
  const p = finishedLane(root, "2026-10-01T00:00:00Z"); savePipelines([p]);
  const directory = path.join(root, "llv-stage-cancel"), trash = path.join(root, ".delegatus-trash-llv-stage-cancel-replay");
  fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "payload"), "keep data");
  const stat = fs.lstatSync(directory), identity = `${stat.dev}:${stat.ino}`;
  const release = await claimAttemptRetirement(p.id, directory);
  fs.renameSync(directory, trash);
  const journal = attemptTempJournalPath(directory);
  fs.writeFileSync(journal, JSON.stringify({ directory: change === "binding" ? directory + "-other" : directory,
    trash, identity: change === "identity" ? "0:0" : identity, uid: stat.uid, disposable: true }));
  if (change === "occupied") { fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "payload"), "replacement"); }
  try {
    expect(() => restoreRefusedAttemptTrash(directory, identity)).toThrow("changed");
    expect(fs.existsSync(journal)).toBeTrue(); expect(fs.readFileSync(path.join(trash, "payload"), "utf8")).toBe("keep data");
    if (change === "occupied") expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("replacement");
    release(); p.state = "running"; expect(() => savePipelines([p])).toThrow("retirement pending");
  } finally { release(); }
});

test.each([null, "invalid-clock"])("unknown completed attempt clock preserves the real hold and automatic copy (%p)", async completedAt => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempAuthority } = await import("./attemptTempProduction");
  const { sweepEvidenceCopies } = await import("./attemptEvidenceCopies");
  const { digest } = await import("@/lib/recordedChecks/wire");
  const now = Date.parse("2026-11-01T00:00:01Z"), root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-unknown-clock-")); roots.push(root);
  const directory = path.join(root, "llv-stage-clock"); fs.mkdirSync(directory);
  const p = finishedLane(root, "2026-10-01T00:00:00Z");
  p.runs = [{ stageId: "build", attempts: [{ n: 1, state: "passed", effectiveRole: p.stages[0].effectiveRole,
    launchId: "retention-launch", conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: p.closedAt!, completedAt, input: null, activatedBy: null, output: null, verdict: null, error: null }] }];
  savePipelines([p]);
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  const copy = statePath("evidence", "attempt-temp", digest(root)); fs.mkdirSync(copy, { recursive: true });
  const authority: NonNullable<Parameters<typeof sweepAttemptTemps>[1]["authority"]> = (owner, inventory) => attemptTempAuthority(owner, inventory, () => now);
  const options = { now: () => now, authority, state: async (owner: Parameters<typeof authority>[0], inventory: Parameters<typeof authority>[1]) => (await authority(owner, inventory)).state,
    references: async () => true, scan: () => ({ ownNamespace: null, processes: [] }) };
  try {
    store.register({ directory, pipelineId: p.id, launchId: "retention-launch", retainUntilClose: true, createdAt: 1 });
    store.registerCopy({ destination: copy, pipelineId: p.id, launchId: "copy", kind: "lane", createdAt: 1, expiresAt: 1, checkedAt: 0, bytes: 4096 });
    await holdFinishedRoot(directory);
    expect((await sweepAttemptTemps(store, options)).removed).toBe(0); expect(recordedRootHeld(directory)).toBeTrue();
    expect((await sweepEvidenceCopies(store, options)).removed).toBe(0); expect(fs.existsSync(copy)).toBeTrue();
  } finally { store.close(); }
});

test.each([["root", "retry"], ["root", "reopen"], ["copy", "retry"], ["copy", "reopen"]])(
  "retry admission is fenced throughout asynchronous %s removal (%s)", async (kind, mutation) => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempAuthority } = await import("./attemptTempProduction");
  const { sweepEvidenceCopies } = await import("./attemptEvidenceCopies");
  const { digest } = await import("@/lib/recordedChecks/wire");
  const now = Date.parse("2026-11-01T00:00:01Z"), root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-retry-fence-")); roots.push(root);
  const directory = kind === "root" ? path.join(root, "llv-stage-retry") : statePath("evidence", "attempt-temp", digest(root));
  fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(path.join(directory, "payload"), "previous evidence");
  const p = finishedLane(root, "2026-10-01T00:00:00Z");
  p.merge = { state: "blocked", by: null, repository: "fixture/repository", prNumber: 1,
    policyChangedAt: p.closedAt!, reviewedHead: "a".repeat(40), chain: [], updates: [], seenChecks: [], head: null, headSeenAt: null,
    lastChecks: null, readAt: null, nextReadAt: null, requestedAt: p.closedAt!, mergedHead: null, mergeCommit: null, method: null,
    mergedAt: null, attempts: 0, reason: null, blockedAt: null, updatedAt: p.closedAt! };
  savePipelines([p]);
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  const authority: NonNullable<Parameters<typeof sweepAttemptTemps>[1]["authority"]> = (owner, inventory) => attemptTempAuthority(owner, inventory, () => now);
  let observed = false;
  const rm = attemptRemoval.removeTreeWithinAttemptBudget;
  const removal = spyOn(attemptRemoval, "removeTreeWithinAttemptBudget").mockImplementation(async (target, started) => {
    if (path.basename(String(target)).startsWith(".delegatus-trash-")) {
      const reopened = structuredClone(p);
      if (mutation === "reopen") reopened.state = "running";
      else { reopened.merge!.state = "queued"; reopened.merge!.attempts++; reopened.merge!.updatedAt = new Date(now).toISOString(); }
      expect(() => savePipelines([reopened])).toThrow("retirement pending");
      expect(findPipelineRecord(p.id)?.state).toBe("completed"); expect(findPipelineRecord(p.id)?.merge?.state).toBe("blocked"); observed = true;
      const independent = buildPipeline({ id: "independent-retention", task: "Independent", project: "fixture", repoDir: root,
        stages: [], state: "draft", srcPath: null, srcConversationId: null, now: p.closedAt! });
      expect(() => savePipelines([p, independent])).not.toThrow();
      await Promise.resolve();
      expect(() => savePipelines([reopened])).toThrow("retirement pending");
    }
    return rm(target, started);
  });
  try {
    if (kind === "root") { store.register({ directory, pipelineId: p.id, launchId: "retention-launch", retainUntilClose: true, createdAt: 1 }); await holdFinishedRoot(directory); }
    else store.registerCopy({ destination: directory, pipelineId: p.id, launchId: "copy", kind: "lane", createdAt: 1, expiresAt: 1, checkedAt: 0, bytes: 4096 });
    const options = { now: () => now, authority, state: async (owner: Parameters<typeof authority>[0], inventory: Parameters<typeof authority>[1]) => (await authority(owner, inventory)).state,
      references: async () => true, scan: () => ({ ownNamespace: null, processes: [] }) };
    expect((await (kind === "root" ? sweepAttemptTemps(store, options) : sweepEvidenceCopies(store, options))).removed).toBe(1);
    expect(observed).toBeTrue(); expect(fs.existsSync(directory)).toBeFalse();
    p.state = "running"; expect(() => savePipelines([p])).not.toThrow();
  } finally { removal.mockRestore(); store.close(); }
});

test.each([false, true])("a retirement claim recovers after owner death (pending journal=%p)", async pending => {
  const { AttemptTempStore } = await import("./attemptTempRetention");
  const now = Date.parse("2026-11-01T00:00:01Z"), root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-claim-restart-")); roots.push(root);
  isolateState(root);
  const directory = path.join(root, "llv-stage-restart"); fs.mkdirSync(directory);
  const p = finishedLane(root, "2026-10-01T00:00:00Z"); savePipelines([p]);
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  store.register({ directory, pipelineId: p.id, launchId: "retention-launch", retainUntilClose: false, createdAt: 1 }); store.close();
  const fixture = path.join(import.meta.dir, "attemptTempRetention.fixture.ts");
  const owner = Bun.spawn([process.execPath, fixture, "--claim-hold", p.id, directory], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  try {
    const reader = owner.stdout.getReader();
    const ready = await reader.read(); expect(new TextDecoder().decode(ready.value)).toBe("ready\n"); reader.releaseLock();
    const reopened = structuredClone(p); reopened.state = "running";
    expect(() => savePipelines([reopened])).toThrow("retirement pending");
    if (pending) {
      const { attemptTempJournalPath } = await import("@/lib/tempSweep");
      const trash = path.join(root, ".delegatus-trash-llv-stage-restart-replay"), stat = fs.lstatSync(directory);
      fs.renameSync(directory, trash);
      fs.writeFileSync(attemptTempJournalPath(directory), JSON.stringify({ directory, trash, uid: stat.uid,
        identity: `${stat.dev}:${stat.ino}`, disposable: true }));
    } else {
      // Forgetting a ledger entry alone cannot prove removal.
      const settled = new AttemptTempStore(path.join(root, "owners.sqlite"));
      try { settled.forget(directory); } finally { settled.close(); }
    }
    owner.stdin.end(); expect(await owner.exited).toBe(0);
    expect(() => savePipelines([reopened])).toThrow("retirement pending");
    if (!pending) {
      expect(fs.existsSync(directory)).toBeTrue();
      fs.rmSync(directory, { recursive: true });
      expect(() => savePipelines([reopened])).not.toThrow();
      return;
    }
    const recovery = Bun.spawn([process.execPath, fixture, path.join(root, "owners.sqlite"), String(now), "expired"],
      { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const [output, error, exit] = await Promise.all([new Response(recovery.stdout).text(), new Response(recovery.stderr).text(), recovery.exited]);
    expect(exit, error).toBe(0); expect(JSON.parse(output).removed).toBe(1);
    expect(() => savePipelines([reopened])).not.toThrow();
  } finally { owner.stdin.end(); await owner.exited; }
});

test("seven-day retention settles an unread check and retires its root in one visit", async () => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempAuthority } = await import("./attemptTempProduction");
  const now = Date.parse("2026-11-01T00:00:01Z");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-expiry-")); roots.push(root);
  const directory = path.join(root, "llv-stage-expired"); fs.mkdirSync(directory);
  const p = buildPipeline({ id: "retention-lane", task: "Retention", project: "fixture", repoDir: root,
    stages: [{ id: "build", kind: "run", prompt: "Fixture", next: null,
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
    srcPath: null, srcConversationId: null, now: "2026-10-24T00:00:00Z" });
  p.state = "completed"; p.cursor = null; p.closedAt = "2026-10-25T00:00:00Z"; savePipelines([p]);
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  try {
    store.register({ directory, pipelineId: p.id, launchId: "retention-launch", retainUntilClose: true, createdAt: now - 9 * 86400000 });
    const identity = store.owner(directory)!.identity, id = await holdFinishedRoot(directory);
    const authority: NonNullable<Parameters<typeof sweepAttemptTemps>[1]["authority"]> = (owner, inventory) => attemptTempAuthority(owner, inventory, () => now);
    const report = await sweepAttemptTemps(store, { now: () => now, state: async (owner, inventory) => (await authority(owner, inventory)).state,
      authority, scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true });
    expect(report.errors).toBe(0); expect(report.removed).toBe(1);
    expect(fs.existsSync(directory)).toBeFalse(); expect(store.has(directory)).toBeFalse(); expect(recordedRootHeld(directory)).toBeFalse();
    const checks = new RecordedCheckStore();
    try {
      expect(checks.get(id)?.acknowledgement).toMatchObject({ disposition: "expired-with-lane", actor: "retention", at: now });
      expect(checks.rootRetirement(directory, identity)).toMatchObject({ outcome: { state: "completed" } });
    } finally { checks.close(); }
  } finally { store.close(); }
});

test.each([false, true])("six-day retention keeps the check and excludes human pins from reclaimable bytes (keep=%p)", async keep => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempAuthority } = await import("./attemptTempProduction");
  const now = Date.parse("2026-11-01T00:00:00Z"), expiresAt = now + 86400000;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-six-days-")); roots.push(root);
  const directory = path.join(root, "llv-stage-held"); fs.mkdirSync(directory);
  if (keep) plantKeepMarker(path.join(directory, ".delegatus-keep"));
  const p = finishedLane(root, "2026-10-26T00:00:00Z"); savePipelines([p]);
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  try {
    store.register({ directory, pipelineId: p.id, launchId: "retention-launch", retainUntilClose: true, createdAt: now - 9 * 86400000 });
    const id = await holdFinishedRoot(directory);
    const authority: NonNullable<Parameters<typeof sweepAttemptTemps>[1]["authority"]> = (owner, inventory) => attemptTempAuthority(owner, inventory, () => now);
    const report = await sweepAttemptTemps(store, { now: () => now, state: async (owner, inventory) => (await authority(owner, inventory)).state,
      authority, scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true });
    expect(report.removed).toBe(0); expect(recordedRootHeld(directory)).toBeTrue();
    expect(store.owner(directory)?.checkedAt).toBe(expiresAt);
    expect(store.retentionExpiry(directory)).toBe(expiresAt);
    expect(store.retention(now).upcomingBytes > 0).toBe(!keep);
    const checks = new RecordedCheckStore();
    try { expect(checks.get(id)?.acknowledgement).toBeNull(); } finally { checks.close(); }
  } finally { store.close(); }
});

test("lane revision and a clock moving backwards revoke expiry after awaited observations", async () => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempAuthority } = await import("./attemptTempProduction");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-expiry-fence-")); roots.push(root);
  let now = Date.parse("2026-11-01T00:00:01Z");
  const p = finishedLane(root, "2026-10-25T00:00:00Z"); savePipelines([p]);
  const directory = path.join(root, "llv-stage-fenced"); fs.mkdirSync(directory);
  const owner = { directory, pipelineId: p.id, launchId: "retention-launch", retainUntilClose: true, createdAt: 1 };
  const observation = await attemptTempAuthority(owner, undefined, () => now);
  expect(observation.state).toBe("expired");
  now -= 86400000; expect(observation.isCurrent()).toBeFalse();
  now += 86400000;
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  try {
    store.register(owner); await holdFinishedRoot(directory);
    const write = RecordedCheckStore.prototype.write;
    const changed = spyOn(RecordedCheckStore.prototype, "write").mockImplementation(async function (this: RecordedCheckStore, row, revision, authority, waitMs) {
      if (row.acknowledgement?.disposition === "expired-with-lane") { p.state = "running"; savePipelines([p]); }
      return write.call(this, row, revision, authority, waitMs);
    });
    try {
      const authority: NonNullable<Parameters<typeof sweepAttemptTemps>[1]["authority"]> = (owner, inventory) => attemptTempAuthority(owner, inventory, () => now);
      const report = await sweepAttemptTemps(store, { now: () => now, authority, state: async (owner, inventory) => (await authority(owner, inventory)).state,
        references: async () => true, scan: () => ({ ownNamespace: null, processes: [] }) });
      expect(report.removed).toBe(0); expect(report.errors).toBe(1); expect(recordedRootHeld(directory)).toBeTrue();
    } finally { changed.mockRestore(); }
  } finally { store.close(); }
});

test("an unheld recent root retires immediately and its evidence copy inherits the lane clock", async () => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempAuthority } = await import("./attemptTempProduction");
  const { sweepEvidenceCopies } = await import("./attemptEvidenceCopies");
  let now = Date.parse("2026-11-01T01:00:00Z");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-recent-")); roots.push(root);
  const directory = path.join(root, "llv-stage-recent"); fs.mkdirSync(path.join(directory, ".artifacts"), { recursive: true });
  fs.writeFileSync(path.join(directory, ".artifacts", "frame.png"), "evidence");
  const p = finishedLane(root, "2026-11-01T00:00:00Z"); savePipelines([p]);
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  const authority: NonNullable<Parameters<typeof sweepAttemptTemps>[1]["authority"]> = (owner, inventory) => attemptTempAuthority(owner, inventory, () => now);
  const options = { now: () => now, state: async (owner: Parameters<typeof authority>[0], inventory: Parameters<typeof authority>[1]) => (await authority(owner, inventory)).state,
    authority, scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true };
  try {
    store.register({ directory, pipelineId: p.id, launchId: "retention-launch", retainUntilClose: true, createdAt: now - 3600000 });
    expect((await sweepAttemptTemps(store, options)).removed).toBe(1);
    const parent = statePath("evidence", "attempt-temp");
    const destination = fs.readdirSync(parent).map(name => path.join(parent, name)).find(name => store.copy(name)?.pipelineId === p.id)!;
    expect(store.copy(destination)?.expiresAt).toBe(Date.parse("2026-11-08T00:00:00Z"));
    const manifest = JSON.parse(fs.readFileSync(path.join(destination, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({ pipelineId: p.id, launchId: "retention-launch" });
    expect((await sweepEvidenceCopies(store, options)).removed).toBe(0);
    now = Date.parse("2026-11-08T00:00:01Z");
    expect((await sweepEvidenceCopies(store, options)).removed).toBe(1);
    expect(fs.existsSync(destination)).toBeFalse();
  } finally { store.close(); }
});

test("retrying preservation recreates a missing copy before expiry and stops doing so after expiry", async () => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempAuthority } = await import("./attemptTempProduction");
  const { sweepEvidenceCopies } = await import("./attemptEvidenceCopies");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-copy-producer-")); roots.push(root);
  const directory = path.join(root, "llv-stage-producer"); fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "frame.png"), "source evidence");
  let now = Date.parse("2026-11-01T01:00:00Z"), references = 0;
  const p = finishedLane(root, "2026-11-01T00:00:00Z"); savePipelines([p]);
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  const authority: NonNullable<Parameters<typeof sweepAttemptTemps>[1]["authority"]> = (owner, inventory) => attemptTempAuthority(owner, inventory, () => now);
  const options = { now: () => now, authority,
    state: async (owner: Parameters<typeof authority>[0], inventory: Parameters<typeof authority>[1]) => (await authority(owner, inventory)).state,
    // The second observation refuses deletion after preservation. Each retry
    // must then run the real preservation producer again.
    references: async () => ++references % 2 === 1, scan: () => ({ ownNamespace: null, processes: [] }) };
  try {
    store.register({ directory, pipelineId: p.id, launchId: "retention-launch", retainUntilClose: false, createdAt: now });
    expect((await sweepAttemptTemps(store, options)).removed).toBe(0);
    const parent = statePath("evidence", "attempt-temp");
    const destination = fs.readdirSync(parent).map(name => path.join(parent, name)).find(name => store.copy(name))!;
    const prior = path.join(root, "previous-copy"); fs.renameSync(destination, prior);
    store.defer(directory, 0);
    expect((await sweepAttemptTemps(store, options)).removed).toBe(0);
    expect(fs.existsSync(destination)).toBeTrue();
    expect(fs.lstatSync(destination).ino).not.toBe(fs.lstatSync(prior).ino);
    now = Date.parse("2026-11-08T00:00:01Z");
    expect((await sweepEvidenceCopies(store, { ...options, references: async () => true })).removed).toBe(1);
    for (let tick = 0; tick < 3; tick++) {
      store.defer(directory, 0);
      expect((await sweepAttemptTemps(store, options)).removed).toBe(0);
      expect(fs.existsSync(destination)).toBeFalse();
    }
    store.defer(directory, 0);
    expect((await sweepAttemptTemps(store, { ...options, references: async () => true })).removed).toBe(1);
    expect(fs.existsSync(destination)).toBeFalse();
  } finally { store.close(); }
});

test.each(["needs_decision", "pending"] as const)("a lane completed while an attempt was %s expires its scratch seven days after the close", async state => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempAuthority, recordingAttemptTempState } = await import("./attemptTempProduction");
  const now = Date.parse("2026-11-01T00:00:01Z");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-parked-")); roots.push(root);
  const directory = path.join(root, "llv-stage-parked"); fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "payload"), "scratch of a parked attempt");
  const p = finishedLane(root, "2026-10-20T00:00:00Z");
  // Parking leaves completedAt unset, and the later close does not stamp it.
  p.runs = [{ stageId: "build", attempts: [{ n: 1, state, effectiveRole: p.stages[0]!.effectiveRole,
    launchId: "parked-launch", conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: "2026-10-19T00:00:00Z", completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: "waiting for the operator" }] }];
  savePipelines([p]);
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  const authority: NonNullable<Parameters<typeof sweepAttemptTemps>[1]["authority"]> = (owner, inventory) => attemptTempAuthority(owner, inventory, () => now);
  try {
    store.register({ directory, pipelineId: p.id, launchId: "parked-launch", retainUntilClose: false, createdAt: now - 14 * 86400000 });
    expect(await authority(store.owner(directory)!, new RepositoryLinkInventory())).toMatchObject({ state: "expired", expiresAt: Date.parse("2026-10-27T00:00:00Z") });
    const report = await sweepAttemptTemps(store, { now: () => now, state: recordingAttemptTempState(store, authority), authority,
      scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true });
    expect(report).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(directory)).toBeFalse(); expect(store.has(directory)).toBeFalse();
  } finally { store.close(); }
});

test("a finished-lane root held by linked evidence records its retention end and leads the first page after it", async () => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempAuthority, recordingAttemptTempState } = await import("./attemptTempProduction");
  const closed = Date.parse("2026-10-30T00:00:00Z"), expiresAt = closed + 7 * 86400000;
  let now = closed + 86400000;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-linked-")); roots.push(root);
  const p = finishedLane(root, new Date(closed).toISOString());
  const open = buildPipeline({ id: "open-lane", task: "Open", project: "fixture", repoDir: root, stages: p.stages,
    srcPath: null, srcConversationId: null, now: "2026-10-01T00:00:00Z" });
  open.state = "running"; savePipelines([p, open]);
  const target = path.join(root, "outside.png"); fs.writeFileSync(target, "kept outside the root");
  const linked = path.join(root, "llv-stage-linked"); fs.mkdirSync(linked);
  fs.symlinkSync(target, path.join(linked, "frame.png"));
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  const authority: NonNullable<Parameters<typeof sweepAttemptTemps>[1]["authority"]> = (owner, inventory) => attemptTempAuthority(owner, inventory, () => now);
  const sweep = (maxRoots: number) => sweepAttemptTemps(store, { now: () => now, maxRoots, state: recordingAttemptTempState(store, authority), authority,
    scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true });
  try {
    store.register({ directory: linked, pipelineId: p.id, launchId: "retention-launch", retainUntilClose: false, createdAt: closed - 86400000 });
    const held = await sweep(1);
    expect(held.outcomes).toEqual([expect.objectContaining({ directory: linked, disposition: "failed", reason: "linked attempt evidence" })]);
    expect(store.retentionExpiry(linked)).toBe(expiresAt);
    // Open-lane roots the round robin would visit before it.
    for (let n = 0; n < 6; n++) {
      const directory = path.join(root, `llv-stage-open-${n}`); fs.mkdirSync(directory);
      store.register({ directory, pipelineId: open.id, launchId: `open-${n}`, retainUntilClose: false, createdAt: closed - 10 * 86400000 });
    }
    now = expiresAt + 1;
    const report = await sweep(2);
    expect(report.outcomes[0]).toMatchObject({ directory: linked, disposition: "removed" });
    expect(fs.existsSync(linked)).toBeFalse(); expect(fs.readFileSync(target, "utf8")).toBe("kept outside the root");
  } finally { store.close(); }
});

test.each(["running", "paused", "needs_decision", "teardown", "merge", "attempt", "unconfirmed"])("unfinished lane %s never expires an old check hold", async kind => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempAuthority } = await import("./attemptTempProduction");
  const now = Date.parse("2026-11-01T00:00:00Z");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-unfinished-")); roots.push(root);
  const directory = path.join(root, "llv-stage-unfinished"); fs.mkdirSync(directory);
  const p = finishedLane(root, "2026-10-01T00:00:00Z");
  if (["running", "paused", "needs_decision"].includes(kind)) p.state = kind as typeof p.state;
  else if (kind === "teardown") {
    p.state = "closed";
    p.closeTeardown = { id: "teardown", phase: "pending", waitingForActivation: false, acknowledgeHosts: false, flow: null };
    p.closeReport = { status: "pending", pending: [], stopped: [], alreadyStopped: [], unconfirmed: [], reviewers: [], acknowledged: [], stillRunning: [], notes: [], worktree: null };
  }
  else if (kind === "merge") p.merge = { state: "queued", by: null, repository: "fixture/repository", prNumber: null,
    policyChangedAt: p.closedAt!, reviewedHead: "a".repeat(40), chain: [], updates: [], seenChecks: [], head: null, headSeenAt: null,
    lastChecks: null, readAt: null, nextReadAt: null, requestedAt: p.closedAt!, mergedHead: null, mergeCommit: null, method: null,
    mergedAt: null, attempts: 0, reason: null, blockedAt: null, updatedAt: p.closedAt! };
  else if (kind === "attempt") p.runs = [{ stageId: "build", attempts: [{ n: 1, state: "running", effectiveRole: p.stages[0].effectiveRole,
    launchId: "retention-launch", conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: p.closedAt!, completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null }] }];
  else p.unconfirmedHosts = [{ conversationId: "fixture", agentPath: null, paneId: null,
    stageId: "build", attempt: 1, operationId: null, detail: "termination unconfirmed", at: p.closedAt! }];
  savePipelines([p]);
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  try {
    store.register({ directory, pipelineId: p.id, launchId: "retention-launch", retainUntilClose: true, createdAt: now - 30 * 86400000 });
    await holdFinishedRoot(directory);
    const authority: NonNullable<Parameters<typeof sweepAttemptTemps>[1]["authority"]> = (owner, inventory) => attemptTempAuthority(owner, inventory, () => now);
    expect((await sweepAttemptTemps(store, { now: () => now, state: async (owner, inventory) => (await authority(owner, inventory)).state,
      authority, scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true })).removed).toBe(0);
    expect(recordedRootHeld(directory)).toBeTrue(); expect(fs.existsSync(directory)).toBeTrue();
  } finally { store.close(); }
});

const roots: string[] = [];
const stateRestores: Array<() => void> = [];
/** Points LLV_STATE_DIR inside a test's own root until the test ends, passed or failed. */
function isolateState(root: string): void {
  const prior = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  stateRestores.push(() => { if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior; });
  // Initialize custody before the sweep. Reopening a legacy database during
  // the mutation fence can emit a WAL attribute change on Linux.
  new RecordedCheckStore().close();
}
// The shared registry handle belongs to one test's state directory: a tick that
// reclaims over the cap opens it, and the next test must open its own.
afterEach(() => { removeKeepMarkers(); closeAgentRegistryForTests(); for (const restore of stateRestores.splice(0).reverse()) restore(); savePipelines([]); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const modeledBytesPerHour = (removedBytes: number, elapsedMs: number) => removedBytes * 3600000 / (60000 + elapsedMs);

test("hourly reclaim model includes sweep duration before the scheduler's minute wait", () => {
  const bytesPerRun = 537_133_056;
  expect(modeledBytesPerHour(bytesPerRun, 7_390) / 1e9).toBeCloseTo(28.70, 1);
  expect(modeledBytesPerHour(bytesPerRun, 5_600) / 1e9).toBeCloseTo(29.48, 1);
  expect(modeledBytesPerHour(bytesPerRun, 7_390)).toBeLessThan(bytesPerRun * 3600000 / 60000);
});

// These fixtures own no containers. Keep the real process and checkout guards,
// with a fixed container observation independent of host container churn.
const references = (original: string, current: string, scan: ProcessScan) =>
  attemptReferencesClear(original, current, scan, async () => true);

const emptyScan = () => ({ ownNamespace: null, processes: [] });
const workPorts = { scan: emptyScan, availableBytes: () => 412e9 };
const workMode: NodeJS.ProcessEnv = { NODE_ENV: "test", LLV_TEMP_SWEEP: "on" };

test("a legacy scratch custody reader sees a newly created check ledger", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-custody-")); roots.push(root); isolateState(root);
  savePipelines([finishedLane(root, "2035-01-15T00:00:00Z")]);
  const { recordedRootHeld } = await import("../recordedChecks/store");
  expect(recordedRootHeld(root)).toBeFalse();
  await holdFinishedRoot(root);
  expect(recordedRootHeld(root)).toBeTrue();
});

test.skipIf(process.platform !== "linux").each(["completed", "closed"] as const)(
  "a %s lane retires unreleased scratch after grace, a missing checkout and a live holder", async terminal => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "scratch-terminal-")); roots.push(root); isolateState(root);
    const { runAttemptTempSweep } = await import("./attemptTempProduction");
    const start = Date.parse("2035-01-15T00:00:00Z"), close = start + 60_000, due = close + 15 * 60_000;
    const clock = spyOn(Date, "now").mockReturnValue(start);
    const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "off" });
    const store = new AttemptTempStore();
    let fd: number | undefined;
    try {
      const repo = path.join(root, "repo"); fs.mkdirSync(repo);
      const lane = finishedLane(repo, new Date(close).toISOString());
      const launchId = "fixture-launch", conversationId = "conversation_fixture" as const;
      const attempt: PipelineStageAttempt = { n: 1, state: "running", launchId, conversationId,
        effectiveRole: lane.stages[0]!.effectiveRole, sessionId: null, agentPath: null, paneId: null, flowId: null,
        startedAt: new Date(start).toISOString(), completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null };
      lane.state = "running"; lane.closedAt = null; lane.runs = [{ stageId: "build", attempts: [attempt] }];
      const other = { ...lane, ...pipelineIdentity("other", lane.task, repo), id: "other", checkoutVerified: true as const, runs: [{ stageId: "build", attempts: [] }] };
      savePipelines([lane, other]);
      expect(tempOwnerForConversation(registry, "conversation_wrong", launchId).pipelineId).toBeNull();
      const access = await materializeOwnedStructuredHostAccess(false, { ...process.env, HOME: root }, null,
        () => tempOwnerForConversation(registry, conversationId, launchId));
      const directory = access.scratchDirectory!, file = path.join(directory, "payload");
      fs.writeFileSync(file, "held");
      for (const dir of [directory, access.env.LLV_AGENT_SANDBOX_ROOT!])
        expect(store.owner(dir)).toMatchObject({ pipelineId: lane.id, launchId, released: 0 });
      const tick = () => runAttemptTempSweep({ ...workPorts, references, scan: (): ProcessScan => ({
        ownNamespace: null, processes: fd === undefined ? [] : [{ pid: process.pid, namespace: null, stamped: false,
          paths: [fs.readlinkSync(`/proc/self/fd/${fd}`)] }],
      }) }, workMode);
      await tick();
      expect(store.retentionExpiry(directory)).toBeNull();
      expect(fs.existsSync(file)).toBeTrue();
      attempt.state = "passed"; attempt.completedAt = new Date(close).toISOString();
      lane.state = terminal; lane.closedAt = attempt.completedAt;
      savePipelines([lane, other]);
      clock.mockReturnValue(due - 1);
      expect((await tick())?.removed).toBe(0);
      expect(store.retentionExpiry(directory)).toBe(due);
      clock.mockReturnValue(due);
      const proof = await attemptScratchAuthority(store.owner(directory)!);
      expect(proof.isCurrent()).toBeTrue();
      fs.mkdirSync(other.worktreeDir, { recursive: true });
      expect(proof.isCurrent()).toBeFalse();
      fs.rmdirSync(other.worktreeDir);
      fd = fs.openSync(file, "r");
      expect((await tick())?.outcomes).toContainEqual(expect.objectContaining({ directory, disposition: "live", reasonCode: "reference_observer_hold" }));
      expect(fs.existsSync(file)).toBeTrue();
      fs.closeSync(fd); fd = undefined;
      clock.mockReturnValue(due + 31 * 60_000);
      expect((await tick())?.removed).toBe(1);
      expect(store.has(directory)).toBeFalse();
      expect(fs.existsSync(directory)).toBeFalse();
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      registry.close(); store.close(); clock.mockRestore();
    }
  });

async function productionFixtureTick(at: number, args: readonly string[] = [], env: NodeJS.ProcessEnv = process.env) {
  // Bun's own default is the environment this process started with, which still
  // names the state directory from before isolateState moved it.
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"),
    "--production-report", String(at), "--fixture-container-inventory", ...args],
  { stdout: "pipe", stderr: "pipe", env });
  const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(code, errors).toBe(0);
  return JSON.parse(output.trim().split("\n").at(-1)!);
}

function workScratchFixture(total: number, overdue: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-work-shape-"));
  roots.push(root);
  isolateState(root);
  return seedWorkScratchFixture(root, total, overdue);
}

test.skipIf(process.platform !== "linux")("a leading reclaim hold is superseded by the later expiry removal in the persisted tick report", async () => {
  const { store, directories: [directory] } = workScratchFixture(1, 1);
  const at = WORK_TICK + 120_000;
  try {
    const recent = new Date(at - 60 * 60_000);
    fs.utimesSync(path.join(directory!, "payload"), recent, recent);
    fs.utimesSync(directory!, recent, recent);
    fs.writeFileSync(statePath("attempt-temp-report.json"), JSON.stringify({ condition: { mode: "on", overCap: true, failing: false },
      overCap: { checked: 0, ended: "budget", capBytes: 0 } }));
    const report = await productionFixtureTick(at, [], { ...process.env, LLV_ATTEMPT_TEMP_CAP_BYTES: "0" });
    expect(report.overCap.held).toHaveProperty("recently_touched");
    expect(report).toMatchObject({ stageScratch: { removed: 1, held: 0, deferred: 0 } });
    const persisted = JSON.parse(fs.readFileSync(statePath("attempt-temp-report.json"), "utf8"));
    expect(persisted.stageScratch).toEqual({ removed: 1, held: 0, deferred: 0 });
    expect(fs.existsSync(directory!)).toBeFalse();
  } finally { store.close(); }
}, 45_000);

test.each([
  "released", "early-release", "unreleased", "running", "cursor", "process", "retained",
  "custody", "linked", "keep", "intent", "vanished", "checkout",
] as const)("production handles recently ended stage scratch with %s", async scenario => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prompt-scratch-release-")); roots.push(root);
  isolateState(root);
  const repo = path.join(root, "repo"); fs.mkdirSync(repo);
  const started = WORK_TICK - 120_000, completed = WORK_TICK - 60_000;
  const lane = finishedLane(repo, new Date(completed).toISOString());
  lane.state = "running"; lane.closedAt = null;
  fs.mkdirSync(lane.worktreeDir, { recursive: true });
  if (scenario === "cursor") lane.cursor = { stageId: "build", state: "pending", input: null, activatedBy: null };
  const launchId = "prompt-release-launch";
  lane.runs = [{ stageId: "build", attempts: [{ n: 1, state: "running", launchId, effectiveRole: lane.stages[0]!.effectiveRole,
    conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: new Date(started).toISOString(), completedAt: null,
    input: null, activatedBy: null, output: null, verdict: null, error: null }] }];
  savePipelines([lane]);
  const directory = statePath("scratch", "llv-stage-prompt"); fs.mkdirSync(directory, { recursive: true });
  const payload = path.join(directory, "tmp", "data.png");
  const uv = path.join(directory, "tmp", "relay-round.fixture", "uv");
  const reviewCache = path.join(directory, "tmp", "review-cache");
  const cachePaths = [uv, reviewCache, ...["go-build", "mod", "venv", "home/.cache/pip"].map(name => path.join(directory, "tmp", name))];
  const evidence = statePath("evidence", lane.id, "review.log");
  fs.mkdirSync(path.dirname(evidence), { recursive: true });
  fs.writeFileSync(evidence, "retained");
  for (const cache of cachePaths) {
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(cache, "entry"), "package");
  }
  const allocation = 1024 ** 2;
  fs.writeFileSync(payload, Buffer.alloc(allocation, 7));
  const store = new AttemptTempStore();
  const clock = spyOn(Date, "now").mockReturnValue(WORK_TICK);
  const unchanged = RepositoryLinkInventory.prototype.unchangedAll;
  const checkout = spyOn(RepositoryLinkInventory.prototype, "unchangedAll")
    .mockImplementation(function (this: RepositoryLinkInventory) { return scenario !== "checkout" && unchanged.call(this); });
  try {
    store.register({ directory, pipelineId: lane.id, launchId, retainUntilClose: scenario === "retained", createdAt: started });
    if (scenario !== "unreleased" && scenario !== "released") store.release(directory);
    // The host may release the root and a prior tick may measure it while the
    // attempt's completion is still pending. Start with that stale size.
    store.measure(directory, 4096, completed - 1);
    if (scenario !== "running") {
      const attempt = lane.runs[0]!.attempts[0]!;
      attempt.state = "passed"; attempt.completedAt = new Date(completed).toISOString();
      savePipelines([lane]);
    }
    if (scenario === "released") store.release(directory);
    if (scenario === "custody") await holdFinishedRoot(directory, lane.id, "", [], launchId);
    if (scenario === "linked") nameInReport(payload);
    if (scenario === "keep") plantKeepMarker(path.join(directory, ".delegatus-keep"));
    if (scenario === "intent" || scenario === "vanished") {
      // Keep the recovery page busy with an earlier intent. This root must
      // reach the ordinary visit with its stale intent still in the ledger.
      const earlier = path.join(path.dirname(directory), "llv-stage-ahead0"); fs.mkdirSync(earlier);
      const stat = fs.lstatSync(earlier);
      store.queueTrashIntent(earlier, `${stat.dev}:${stat.ino}`);
      store.queueTrashIntent(directory, store.owner(directory)!.identity);
      if (scenario === "vanished") fs.rmSync(directory, { recursive: true });
    }
    const scan = (): ProcessScan => ({ ownNamespace: null, processes: scenario === "process"
      ? [{ pid: 123, namespace: null, stamped: false, cwd: path.join(directory, "tmp"), paths: [path.join(directory, "tmp")] }] : [] });
    // For the early release, preparation skips the recent measurement.
    clock.mockReturnValue(completed + 1);
    const first = (await runAttemptTempSweep({
      ...workPorts, scan, ...(scenario === "process" ? {} : { references }),
    }, workMode))!;
    expect(first.errors).toBe(0);
    expect(fs.readFileSync(evidence, "utf8")).toBe("retained");
    if (scenario === "released" || scenario === "early-release" || scenario === "intent" || scenario === "vanished") {
      expect(first.removed, JSON.stringify(first.outcomes)).toBe(scenario === "vanished" ? 0 : 1);
      if (scenario !== "vanished") expect(first.removedBytes).toBeGreaterThanOrEqual(allocation);
      expect(store.bytes()).toBe(0);
      expect(store.has(directory)).toBeFalse();
      expect(fs.existsSync(directory)).toBeFalse();
      return;
    }
    expect(first.removed).toBe(0);
    expect(fs.statSync(payload).size).toBe(allocation);
    expect(cachePaths.map(cache => fs.readFileSync(path.join(cache, "entry"), "utf8"))).toEqual(cachePaths.map(() => "package"));
    const reasons = { process: "process_reference", custody: "recorded_evidence_lifetime", linked: "linked_evidence_hold",
      keep: "keep_marker", checkout: "checkout_changed" } as const;
    if (scenario in reasons) expect(first.outcomes.find(row => row.directory === directory)?.reasonCode)
      .toBe(reasons[scenario as keyof typeof reasons]);
    if (scenario === "unreleased") expect(store.retentionExpiry(directory)).toBe(completed + ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS);
    if (scenario === "running" || scenario === "cursor" || scenario === "retained") {
      expect((await attemptScratchAuthority(store.owner(directory)!)).state).toBe("live");
      expect(store.retentionExpiry(directory)).toBeNull();
    }
    if (scenario === "checkout") {
      const retryAt = Date.now() + 60_000;
      expect(store.owner(directory)?.checkedAt).toBe(retryAt);
      checkout.mockRestore();
      expect(await productionFixtureTick(retryAt)).toMatchObject({ removed: 1, errors: 0 });
      expect(fs.existsSync(directory)).toBeFalse();
    }
  } finally { checkout.mockRestore(); clock.mockRestore(); store.close(); }
});

test("absent allocation entries and recurring deferrals leave a path to the tail of the due ledger", async () => {
  const count = 2050;
  const { store, directories } = workScratchFixture(count, count);
  const deep = directories[count - 2]!;
  const firstPage = new Set(store.due(WORK_TICK, 32, true).map(owner => owner.directory));
  const absent = Array.from({ length: 4 }, (_, index) => statePath("scratch", `llv-stage-absent${index}`));
  const live = statePath("scratch", "llv-stage-live");
  const clock = spyOn(Date, "now");
  const measureBatch = spyOn(attemptTempFilesystem, "measureAttemptAllocations");
  const realMeasureBatch = measureBatch.getMockImplementation()!;
  let deepObservation: number | undefined;
  measureBatch.mockImplementation(async (...args) => {
    const result = await realMeasureBatch(...args);
    deepObservation = result.get(deep)?.bytes;
    return result;
  });
  try {
    for (const [index, directory] of absent.entries()) {
      fs.mkdirSync(directory);
      store.register({ directory, pipelineId: "young-lane", launchId: `absent-${index}`,
        retainUntilClose: false, createdAt: WORK_TICK - 20 * 86400_000 });
      fs.rmSync(directory, { recursive: true });
    }
    const pipeline = finishedLane(path.dirname(live), new Date(WORK_TICK - 3 * 86400_000).toISOString());
    pipeline.state = "paused";
    const liveLane = { ...pipeline, ...pipelineIdentity("live-lane", pipeline.task, pipeline.repoDir), id: "live-lane" };
    fs.mkdirSync(path.join(liveLane.worktreeDir!, ".git"), { recursive: true });
    savePipelines([...loadPipelines(), liveLane]);
    fs.mkdirSync(live);
    store.register({ directory: live, pipelineId: "live-lane", launchId: "live-launch", retainUntilClose: true, createdAt: WORK_TICK - 1 });
    store.retainRoot(live, WORK_TICK - 1);
    fs.writeFileSync(path.join(live, "payload"), "live data");
    fs.writeFileSync(path.join(deep, "payload"), Buffer.alloc(8 * 1024 ** 2, 1));
    store.measure(deep, 0, 0);
    // Recycled names still have due ledger entries. Their old identities must
    // be refused cheaply while the scheduler walks past them.
    const db = new Database(store.filename);
    try {
      const replace = db.query("UPDATE roots SET identity='fixture-replaced' WHERE directory=?");
      db.transaction(() => {
        for (const directory of directories) if (directory !== deep && !firstPage.has(directory)) replace.run(directory);
      })();
    } finally { db.close(); }

    const seen = new Set<string>();
    expect(store.allocationDue(WORK_TICK, 64).map(owner => owner.directory)).toContain(deep);
    const maxTicks = Math.ceil((count + 1) / 32) + 1;
    for (let i = 0; i < maxTicks && fs.existsSync(deep); i++) {
      clock.mockReturnValue(WORK_TICK + i * 60_000);
      const report = i === 1 ? await productionFixtureTick(Date.now()) : (await runAttemptTempSweep({ ...workPorts, references: (original, current, scan) => {
        if (firstPage.has(original)) throw new AttemptTempBudgetDeferred("attempt protection inventory checkpointed; retry next tick");
        return references(original, current, scan);
      } }, workMode))!;
      expect(report.pressure).toBeFalse();
      expect(report.errors).toBe(0);
      for (const row of report.outcomes) seen.add(row.directory);
      if (i === 0) {
        expect(measureBatch).toHaveBeenCalled();
        expect(measureBatch.mock.calls[0]![0]).toContain(deep);
        expect(deepObservation).toBeGreaterThanOrEqual(8 * 1024 ** 2);
        expect(store.owner(deep)?.bytes).toBeGreaterThanOrEqual(8 * 1024 ** 2);
      }
      if (i === 1) {
        expect(report.checked).toBe(32);
        expect(report.outcomes.some((row: { directory: string }) => firstPage.has(row.directory))).toBeFalse();
        expect(store.owner(deep)?.bytes).toBeGreaterThanOrEqual(8 * 1024 ** 2);
      }
    }
    expect(seen.size).toBeGreaterThanOrEqual(count);
    expect(store.has(deep)).toBeFalse();
    expect(fs.existsSync(deep)).toBeFalse();
    expect(fs.readFileSync(path.join(live, "payload"), "utf8")).toBe("live data");
    expect([...firstPage].every(directory => fs.existsSync(directory))).toBeTrue();
  } finally { measureBatch.mockRestore(); clock.mockRestore(); store.close(); }
  // Allow for all 66 scheduled pages on a busy disk. maxTicks still bounds
  // the number of sweeps needed to reach the last allocation.
}, 900_000);

test("registered live allocation is measured over cap and a pending quarantine keeps its bytes", async () => {
  const { store } = workScratchFixture(0, 0);
  const live = statePath("scratch", "llv-stage-allocation"), gone = statePath("scratch", "llv-stage-quarantine");
  const clock = spyOn(Date, "now").mockReturnValue(WORK_TICK);
  const payloadBytes = 2 * 1024 ** 2, quarantineBytes = 32 * 1024;
  try {
    const lane = finishedLane(path.dirname(live), new Date(WORK_TICK - 3 * 86400_000).toISOString());
    lane.state = "running";
    savePipelines([lane]);
    for (const directory of [live, gone]) {
      fs.mkdirSync(directory);
      store.register({ directory, pipelineId: lane.id, launchId: path.basename(directory),
        retainUntilClose: false, createdAt: WORK_TICK - 1 });
    }
    fs.writeFileSync(path.join(live, "payload"), Buffer.alloc(payloadBytes, 1));
    store.measure(gone, quarantineBytes, 0);
    const stat = fs.lstatSync(gone), identity = `${stat.dev}:${stat.ino}`;
    const trash = statePath("scratch", ".delegatus-trash-llv-stage-quarantine-fixture");
    fs.renameSync(gone, trash);
    fs.writeFileSync(attemptTempJournalPath(gone), JSON.stringify({ directory: gone, trash, identity, uid: stat.uid, disposable: true }));
    store.queueTrashIntent(gone, identity);
    const report = await runAttemptTempSweep(workPorts, { ...workMode, LLV_ATTEMPT_TEMP_CAP_BYTES: String(payloadBytes / 2) });
    // Production ticks report the allocation; the leased Cleaner pass owns
    // pressure retirement under the current mainline scheduling contract.
    expect(report).toMatchObject({ pressure: false, removed: 0 });
    expect(report!.overCapBytes).toBeGreaterThan(0);
    expect(report!.bytes).toBeGreaterThanOrEqual(payloadBytes + quarantineBytes);
    expect(store.owner(live)?.bytes).toBeGreaterThanOrEqual(payloadBytes);
    expect(store.owner(gone)?.bytes).toBe(quarantineBytes);
    expect(fs.existsSync(trash)).toBeTrue();
    expect(fs.statSync(path.join(live, "payload")).size).toBe(payloadBytes);
  } finally { clock.mockRestore(); store.close(); }
});

test("production allocation deduplicates links across root pages and reassigns the charge after retirement", async () => {
  const { store, directories } = workScratchFixture(70, 1);
  const clock = spyOn(Date, "now").mockReturnValue(WORK_TICK + 61_000);
  const [charged, ...rest] = directories;
  const survivor = rest.at(-1)!;
  const first = path.join(charged!, "registry.bin"), last = path.join(survivor, "registry.bin");
  const sharedBytes = 8 * 1024 ** 2;
  fs.writeFileSync(first, Buffer.alloc(sharedBytes, 9)); fs.linkSync(first, last);
  const sweepEnv = { ...workMode, LLV_ATTEMPT_TEMP_CAP_BYTES: String(4 * 1024 ** 2) };
  try {
    const firstTick = await runAttemptTempSweep({ ...workPorts, references: async () => true }, sweepEnv);
    expect(firstTick?.removed).toBe(1);
    expect(fs.existsSync(charged!)).toBeFalse();
    expect(fs.statSync(last).size).toBe(sharedBytes);

    clock.mockReturnValue(WORK_TICK + 122_000);
    const secondTick = await runAttemptTempSweep({ ...workPorts, references: async () => true }, sweepEnv);
    expect(secondTick?.overCapBytes).toBeGreaterThan(0);
    expect(store.owner(survivor)?.bytes).toBeGreaterThanOrEqual(sharedBytes);
    expect(store.bytes()).toBeGreaterThanOrEqual(sharedBytes);
    expect(store.bytes()).toBeLessThan(10 * 1024 ** 2);
    expect(fs.existsSync(survivor)).toBeTrue();
  } finally { clock.mockRestore(); store.close(); }
});

test("work-shaped zero-reclaim page reaches the root overdue by 624407 seconds", async () => {
  const { store, directories } = workScratchFixture(5, 5);
  const clock = spyOn(Date, "now").mockReturnValue(WORK_TICK);
  const [first, second, third, fourth, oldest] = directories;
  try {
    expect(store.oldestEligibleRootAgeSeconds(WORK_TICK)).toBe(624407);
    const report = await runAttemptTempSweep({ ...workPorts, references: async original => {
      if (original === first || original === second) throw new AttemptTempBudgetDeferred("checkout link inventory exceeded its time budget");
      return original !== third && original !== fourth;
    } }, workMode);
    expect(report).toMatchObject({ removed: 1, deferred: 2, held: 2 });
    expect(report?.outcomes.map(row => [row.directory, row.reasonCode])).toEqual([
      [oldest, "retired"], [first, "checkout_budget"], [second, "checkout_budget"],
      [third, "reference_observer_hold"], [fourth, "reference_observer_hold"],
    ]);
    expect(fs.existsSync(oldest!)).toBeFalse();
    expect(directories.slice(0, 4).every(directory => fs.existsSync(directory))).toBeTrue();
  } finally { clock.mockRestore(); store.close(); }
});

test("work-shaped unattributed copy report recognizes a legacy copy of registered scratch", async () => {
  const { store, directories: [original] } = workScratchFixture(1, 1);
  const clock = spyOn(Date, "now").mockReturnValue(WORK_TICK);
  try {
    const { identity } = store.owner(original!)!;
    const name = createHash("sha256").update(original!).update("\0").update(identity).digest("hex");
    const copy = statePath("evidence", "attempt-temp", name);
    fs.mkdirSync(copy, { recursive: true });
    writeEnvelope(path.join(copy, "manifest.json"), { original, identity });
    store.registerCopy({ destination: copy, pipelineId: null, launchId: "legacy", kind: "unattributed",
      createdAt: WORK_TICK - 10 * 86400_000, expiresAt: null, checkedAt: 0, bytes: 4096 });
    store.checkpointCopies("", true);
    const otherSource = path.join(path.dirname(original!), "llv-stage-unbound");
    const otherName = createHash("sha256").update(otherSource).update("\0").update(identity).digest("hex");
    const other = statePath("evidence", "attempt-temp", otherName);
    fs.mkdirSync(other);
    writeEnvelope(path.join(other, "manifest.json"), { original: otherSource, identity });
    store.registerCopy({ ...store.copy(copy)!, destination: other, bytes: 8192 });
    const tick = () => runAttemptTempSweep({ ...workPorts, references: async () => false }, workMode);
    const report = await tick();
    expect(report).toMatchObject({ held: 1, copies: { adopted: 0, sourceAttributed: 1, removed: 0,
      unattributed: { count: 1, bytes: 8192 } } });
    expect(fs.existsSync(copy)).toBeTrue();
    expect(store.has(original!)).toBeTrue();
    expect(store.copy(copy)?.kind).toBe("unattributed"); // Attribution gives the legacy copy no removal authority.
    expect(store.copyLedgerPage("", 10)).toContainEqual({ destination: copy, kind: "unattributed" });
    expect(store.dueCopies(WORK_TICK, 10)).toEqual([]);
    expect((await tick())?.copies).toMatchObject({ sourceAttributed: 0, unattributed: { count: 1, bytes: 8192 } });
    store.forgetCopy(copy);
    expect(store.unattributedCopies()).toEqual({ count: 1, bytes: 8192 });
  } finally { clock.mockRestore(); store.close(); }
});

test("attributing a legacy copy before its registered source retires survives the sealed cursor", async () => {
  const { store, directories: [original] } = workScratchFixture(1, 1);
  const clock = spyOn(Date, "now").mockReturnValue(WORK_TICK);
  try {
    const { identity } = store.owner(original!)!;
    const name = createHash("sha256").update(original!).update("\0").update(identity).digest("hex");
    const copy = statePath("evidence", "attempt-temp", name);
    fs.mkdirSync(copy, { recursive: true });
    writeEnvelope(path.join(copy, "manifest.json"), { original, identity });
    store.registerCopy({ destination: copy, pipelineId: null, launchId: "legacy", kind: "unattributed",
      createdAt: WORK_TICK - 10 * 86400_000, expiresAt: null, checkedAt: 0, bytes: 4096 });
    store.checkpointCopies("", true);
    store.checkpointCopySource("", true);
    const report = await runAttemptTempSweep({ ...workPorts, references }, workMode);
    expect(report).toMatchObject({ removed: 1, copies: { adopted: 0, removed: 0, sourceAttributed: 1,
      unattributed: { count: 0, bytes: 0 } } });
    expect(store.has(original!)).toBeFalse();
    expect(fs.existsSync(original!)).toBeFalse();
    expect(fs.existsSync(copy)).toBeTrue();
    expect(store.copy(copy)?.expiresAt).toBeNull();
    expect(store.dueCopies(WORK_TICK, 10)).toEqual([]);
  } finally { clock.mockRestore(); store.close(); }
});

test.each([false, true])("a verified legacy copy is bound before its source retires (discovery sealed=%p)", async sealed => {
  const { store, directories: [original] } = workScratchFixture(1, 1);
  const clock = spyOn(Date, "now").mockReturnValue(WORK_TICK);
  try {
    const { identity } = store.owner(original!)!;
    const name = createHash("sha256").update(original!).update("\0").update(identity).digest("hex");
    const copy = statePath("evidence", "attempt-temp", name);
    fs.mkdirSync(copy, { recursive: true });
    writeEnvelope(path.join(copy, "manifest.json"), { original, identity });
    store.checkpointCopies("", sealed);
    const report = await runAttemptTempSweep({ ...workPorts, references }, workMode);
    expect(report).toMatchObject({ removed: 1, copies: { removed: 0, sourceAttributed: 1, unattributed: { count: 0, bytes: 0 } } });
    expect(fs.existsSync(original!)).toBeFalse();
    expect(fs.existsSync(copy)).toBeTrue();
    expect(store.copy(copy)).toMatchObject({ pipelineId: null, launchId: "legacy", kind: "unattributed" });
    expect(store.dueCopies(WORK_TICK + 2 * 3600000, 10)).toEqual([]);
  } finally { clock.mockRestore(); store.close(); }
});

test.each(["report-linked payload", "replaced destination"] as const)("an attributed legacy copy preserves %s after its source retires", async control => {
  const { store, directories: [original] } = workScratchFixture(1, 1);
  let now = WORK_TICK;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const { identity } = store.owner(original!)!;
    const name = createHash("sha256").update(original!).update("\0").update(identity).digest("hex");
    const copy = statePath("evidence", "attempt-temp", name);
    fs.mkdirSync(copy, { recursive: true });
    const payload = path.join(copy, "frame.png");
    fs.writeFileSync(payload, "legacy payload");
    writeEnvelope(path.join(copy, "manifest.json"), { original, identity });
    expect(store.copyCursor().done).toBe(0);
    if (control === "report-linked payload") nameInReport(payload);
    const discovery = await runAttemptTempSweep({ ...workPorts, references: async () => false }, workMode);
    expect(discovery).toMatchObject({ held: 1, removed: 0, copies: { adopted: 1, removed: 0 } });
    expect(fs.readFileSync(path.join(original!, "payload"), "utf8")).toBe("fixture");
    expect(fs.readFileSync(payload, "utf8")).toBe("legacy payload");
    const retryAt = store.owner(original!)!.checkedAt;
    if (control === "replaced destination") {
      fs.renameSync(copy, copy + "-previous");
      fs.mkdirSync(copy);
      fs.writeFileSync(payload, "replacement inode");
    }
    now += 2 * 60_000;
    expect(retryAt).toBeGreaterThan(now);
    const beforeRetry = await runAttemptTempSweep({ ...workPorts, references }, workMode);
    now = retryAt;
    const retired = await runAttemptTempSweep({ ...workPorts, references }, workMode);
    expect(retired?.removed).toBe(1);
    expect(fs.existsSync(original!)).toBeFalse();
    expect([beforeRetry?.copies.removed, retired?.copies.removed, fs.existsSync(payload)]).toEqual([0, 0, true]);
    expect(fs.readFileSync(payload, "utf8"))
      .toBe(control === "replaced destination" ? "replacement inode" : "legacy payload");
    if (control === "replaced destination")
      expect(fs.readFileSync(path.join(copy + "-previous", "frame.png"), "utf8")).toBe("legacy payload");
    expect(store.copy(copy)).toMatchObject({ kind: "unattributed", pipelineId: null, expiresAt: null });
  } finally { clock.mockRestore(); store.close(); }
});

test.each([true, false])("a source registered after the copy cursors seal is checked across helper restarts (binding matches=%p)", async matches => {
  const { store } = workScratchFixture(0, 0);
  const original = statePath("scratch", "llv-stage-late-source");
  fs.mkdirSync(original, { mode: 0o700 });
  fs.writeFileSync(path.join(original, "payload"), "late source");
  const stat = fs.lstatSync(original), identity = `${stat.dev}:${stat.ino}`;
  const name = createHash("sha256").update(original).update("\0").update(identity).digest("hex");
  const copy = statePath("evidence", "attempt-temp", name);
  fs.mkdirSync(copy, { recursive: true });
  writeEnvelope(path.join(copy, "manifest.json"), { original, identity, launchId: matches ? "late-launch" : "other-launch" });
  const capture = path.join(copy, "frame.png");
  fs.writeFileSync(capture, Buffer.alloc(8192, 1));
  store.registerCopy({ destination: copy, pipelineId: null, launchId: "legacy", kind: "unattributed",
    createdAt: WORK_TICK, expiresAt: null, checkedAt: WORK_TICK, bytes: 8192 });
  try {
    const unbound = { count: 1, bytes: 8192 };
    expect((await productionFixtureTick(WORK_TICK)).copies.unattributed).toEqual(unbound);
    expect((await productionFixtureTick(WORK_TICK + 60_000)).copies.unattributed).toEqual(unbound);
    expect(store.copyCursor().done).toBe(1);
    expect(store.copySourceCursor().done).toBe(1);

    const pipeline = finishedLane(path.dirname(original), new Date(WORK_TICK - 10 * 86400_000).toISOString());
    savePipelines([pipeline]);
    store.register({ directory: original, pipelineId: pipeline.id, launchId: "late-launch",
      retainUntilClose: true, createdAt: WORK_TICK - 10 * 86400_000 });
    store.retainRoot(original, Date.parse(pipeline.closedAt!) + ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS);
    const liveArgs = [`--live-root=${original}`];
    const repaired = await productionFixtureTick(WORK_TICK + 120_000, liveArgs);
    const restarted = await productionFixtureTick(WORK_TICK + 180_000, liveArgs);
    const unattributed = matches ? { count: 0, bytes: 0 } : unbound;
    expect(repaired).toMatchObject({ held: 1, removed: 0, copies: { sourceAttributed: matches ? 1 : 0, removed: 0, unattributed } });
    expect(restarted.copies).toMatchObject({ sourceAttributed: 0, removed: 0, unattributed });
    expect(store.copy(copy)).toMatchObject({ kind: "unattributed", bytes: 8192, expiresAt: null });
    expect(fs.readFileSync(path.join(original, "payload"), "utf8")).toBe("late source");
    expect(fs.readFileSync(capture)).toEqual(Buffer.alloc(8192, 1));
  } finally { store.close(); }
});

test.skipIf(process.platform !== "linux")("expired roots retry a slow checkout walk across helper restarts while holders and recent roots keep their files", async () => {
  const due = 12;
  const { store, directories } = workScratchFixture(due + 2, due);
  const [linked, live] = directories as [string, string, ...string[]];
  const checkout = path.join(path.dirname(store.filename), "consumer");
  const consumer = buildPipeline({ id: "slow-consumer", task: "Read stage output", project: "fixture", repoDir: checkout,
    stages: findPipelineRecord("retention-lane")!.stages, srcPath: null, srcConversationId: null, now: new Date(WORK_TICK).toISOString() });
  consumer.state = "paused";
  consumer.pausedState = "running";
  const unknown = statePath("scratch", "llv-stage-unbound");
  try {
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
    fs.symlinkSync(linked, path.join(checkout, "input"));
    savePipelines([...loadPipelines(), consumer]);
    fs.mkdirSync(unknown);
    fs.writeFileSync(path.join(unknown, "payload"), "fixture");
    store.register({ directory: unknown, pipelineId: "missing-owner", launchId: "unbound-launch",
      retainUntilClose: true, createdAt: WORK_TICK - 10 * 86400_000 });
    store.retainRoot(unknown, WORK_TICK - 1);
    const tick = (at: number) => productionFixtureTick(at, [`--slow-checkout=${checkout}`, `--live-root=${live}`]);
    const first = await tick(WORK_TICK);
    expect(first).toMatchObject({ removed: 0, removedBytes: 0, deferred: due, errors: 0 });
    expect(first.outcomes.filter((row: { reasonCode: string }) => row.reasonCode === "checkout_budget")).toHaveLength(due);
    const waiting = await tick(WORK_TICK + 60_000);
    expect(waiting).toMatchObject({ checked: 0, removed: 0, unexaminedBytes: waiting.bytes });
    expect(waiting.bytes).toBeGreaterThan(0);

    const expired = directories.slice(2, due);
    let removed = 0;
    for (let page = 0; page < due && removed < expired.length; page++) {
      const report = await tick(WORK_TICK + (15 + page) * 60_000);
      const retired = report.outcomes.filter((row: { disposition: string }) => row.disposition === "removed");
      expect(report.errors).toBe(0);
      expect(report.checked).toBeGreaterThan(0);
      expect(report.removed).toBe(retired.length);
      if (retired.length) expect(report.removedBytes).toBeGreaterThan(0);
      expect(report.removedBytes).toBe(retired.reduce((sum: number, row: { bytes: number }) => sum + row.bytes, 0));
      for (const row of retired) expect(expired).toContain(row.directory);
      removed += report.removed;
    }
    expect(removed).toBe(expired.length);
    for (const directory of expired) {
      expect(fs.existsSync(directory)).toBeFalse();
      expect(store.has(directory)).toBeFalse();
    }
    for (const directory of [linked, live, unknown, ...directories.slice(due)]) {
      expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("fixture");
      expect(store.has(directory)).toBeTrue();
    }
  } finally { store.close(); }
}, 60_000);

function pausedScratchConsumer(checkout: string) {
  fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
  const consumer = buildPipeline({ id: "scratch-consumer", task: "Read stage scratch", project: "fixture", repoDir: checkout,
    stages: findPipelineRecord("retention-lane")!.stages, srcPath: null, srcConversationId: null, now: new Date(WORK_TICK).toISOString() });
  consumer.state = "paused";
  consumer.pausedState = "running";
  return consumer;
}

test.skipIf(process.platform !== "linux").each(["unchanged checkout", "new link"] as const)(
  "a checkout walk resumes after a helper restart and verifies a %s",
  async variant => {
    const { store, directories: [target] } = workScratchFixture(2, 2);
    const checkout = path.join(path.dirname(store.filename), "consumer");
    try {
      savePipelines([...loadPipelines(), pausedScratchConsumer(checkout)]);
      fs.mkdirSync(path.join(checkout, "one", "two", "three", "four"), { recursive: true });
      const args = [`--checkout-window=${checkout}`];
      const first = await productionFixtureTick(WORK_TICK, args);
      expect(first.fixtureCheckoutListings).toEqual([".", "one"]);
      expect(first.stageScratch).toEqual({ removed: 0, held: 0, deferred: 2 });
      expect(first.outcomes.every((row: { reasonCode: string }) => row.reasonCode === "checkout_budget")).toBeTrue();
      const one = path.join(checkout, "one");
      if (variant === "new link") {
        fs.symlinkSync(target!, path.join(one, "late-link"));
        fs.utimesSync(one, new Date(WORK_TICK - 2000), new Date(WORK_TICK - 2000));
      }
      const second = await productionFixtureTick(WORK_TICK + 15 * 60_000, args);
      expect(second.fixtureCheckoutListings).toEqual(variant === "new link"
        ? ["one", path.join("one", "two")] : [path.join("one", "two"), path.join("one", "two", "three")]);
      expect(second.stageScratch).toEqual({ removed: 0, held: 0, deferred: 2 });
      const third = await productionFixtureTick(WORK_TICK + 30 * 60_000, args);
      expect(third.fixtureCheckoutListings).toContain(path.join("one", "two", "three", "four"));
      expect(third.fixtureCheckoutListings).not.toContain(".");
      expect(third.stageScratch).toEqual(variant === "new link"
        ? { removed: 1, held: 1, deferred: 0 } : { removed: 2, held: 0, deferred: 0 });
      if (variant === "new link") {
        expect(third.outcomes).toContainEqual(expect.objectContaining({ directory: target, reasonCode: "checkout_link_reference" }));
        expect(fs.readFileSync(path.join(target!, "payload"), "utf8")).toBe("fixture");
      } else expect(fs.existsSync(target!)).toBeFalse();
    } finally { store.close(); }
  }, 45_000);

test.skipIf(process.platform !== "linux")("fresh helpers drain more than one expiry page while a live stage, an open file and a checkout link keep their roots", async () => {
  const { store, directories } = workScratchFixture(69, 69);
  const linked = directories[0]!, opened = directories[1]!, running = directories.at(-1)!;
  const checkout = path.join(path.dirname(store.filename), "consumer");
  const holder = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"), "--hold-open", path.join(opened, "payload")],
    { cwd: path.dirname(store.filename), stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  try {
    const ready = holder.stdout.getReader();
    try { expect(new TextDecoder().decode((await ready.read()).value)).toBe("ready\n"); }
    finally { ready.releaseLock(); }
    const live = findPipelineRecord("oldest-lane")!;
    live.state = "running"; live.closedAt = null;
    live.cursor = { stageId: "build", state: "pending", input: null, activatedBy: null };
    const attempt: PipelineStageAttempt = { n: 1, state: "running", launchId: "fixture-launch-68", effectiveRole: live.stages[0]!.effectiveRole,
      conversationId: "live-stage-fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
      startedAt: new Date(WORK_TICK).toISOString(), completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null };
    live.runs = [{ stageId: "build", attempts: [attempt] }];
    const consumer = pausedScratchConsumer(checkout);
    live.repoDir = checkout;
    Object.assign(live, pipelineIdentity(live.id, live.task, checkout));
    fs.mkdirSync(path.join(live.worktreeDir, ".git"), { recursive: true });
    fs.symlinkSync(linked, path.join(checkout, "input"));
    savePipelines([...loadPipelines().filter(lane => lane.id !== live.id), live, consumer]);
    const held = [linked, opened, running];
    const eligible = directories.filter(directory => !held.includes(directory));
    let removed = 0;
    for (let tick = 0; tick < 6 && removed < eligible.length; tick++) {
      const report = await productionFixtureTick(WORK_TICK + tick * 60_000, [`--held-pid=${holder.pid}`]);
      expect(report.errors).toBe(0);
      expect(report.expiryPage.checked).toBeLessThanOrEqual(32);
      expect(report.stageScratch.removed).toBeGreaterThan(0);
      if (tick === 0) {
        expect(report.stageScratch.removed).toBeLessThan(eligible.length);
        expect(report.outcomes).toContainEqual(expect.objectContaining({ directory: linked, reasonCode: "checkout_link_reference" }));
        expect(report.outcomes).toContainEqual(expect.objectContaining({ directory: opened, disposition: "live" }));
      }
      removed += report.stageScratch.removed;
      for (const directory of held) expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("fixture");
    }
    expect(removed).toBe(eligible.length);
    expect(eligible.every(directory => !store.has(directory) && !fs.existsSync(directory))).toBeTrue();
    expect(held.every(directory => store.has(directory))).toBeTrue();
  } finally {
    holder.stdin.end();
    await holder.exited;
    store.close();
  }
}, 90_000);

test.skipIf(process.platform !== "linux")("a quarantined EACCES root waits for retry while the rest of the expiry page is removed", async () => {
  const { store, directories: [first, second, denied] } = workScratchFixture(3, 3);
  try {
    const report = await productionFixtureTick(WORK_TICK, [`--deny-quarantine=${path.basename(denied!)}`]);
    const retryAt = WORK_TICK + EXPIRED_HOLD_RETRY_MS, journal = attemptTempJournalPath(denied!);
    expect(report.outcomes[0]).toMatchObject({ directory: denied, reasonCode: "retirement_permissions", retryAt });
    expect(report.stageScratch).toEqual({ removed: 2, held: 1, deferred: 0 });
    expect(report.errors).toBe(1);
    expect([first!, second!].every(directory => !store.has(directory) && !fs.existsSync(directory))).toBeTrue();
    const { trash, identity } = JSON.parse(fs.readFileSync(journal, "utf8"));
    expect(fs.readFileSync(path.join(trash, "payload"), "utf8")).toBe("fixture");
    expect(store.owner(denied!)).toMatchObject({ checkedAt: retryAt, identity });

    const waiting = await productionFixtureTick(WORK_TICK + 60_000);
    expect(waiting.stageScratch.removed).toBe(0);
    expect(fs.existsSync(trash)).toBeTrue();
    const retried = await productionFixtureTick(retryAt);
    expect(retried.stageScratch.removed).toBe(1);
    expect(store.has(denied!)).toBeFalse();
    expect(fs.existsSync(trash)).toBeFalse();
    expect(fs.existsSync(journal)).toBeFalse();
  } finally { store.close(); }
}, 45_000);

test("expensive expired proofs keep their next retry across fresh helpers", async () => {
  const { store, directories: [directory] } = workScratchFixture(1, 1);
  const tick = async (at: number, fail: boolean) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"),
      "--production-report", String(at), "--fixture-container-inventory",
      ...(fail ? [`--checkout-budget-root=${path.basename(directory!)}`] : [])],
    { stdout: "pipe", stderr: "pipe" });
    const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, errors).toBe(0);
    return JSON.parse(output.trim().split("\n").at(-1)!);
  };
  try {
    const retryAt = WORK_TICK + 15 * 60_000;
    expect(await tick(WORK_TICK, true)).toMatchObject({ checked: 1, deferred: 1, removed: 0,
      outcomes: [expect.objectContaining({ reasonCode: "checkout_budget", retryAt })] });
    expect(store.owner(directory!)?.checkedAt).toBe(retryAt);
    expect(store.allocationDue(WORK_TICK + 60_000)).toEqual([]);
    expect(await tick(WORK_TICK + 60_000, false)).toMatchObject({ checked: 0, removed: 0 });
    expect(fs.readFileSync(path.join(directory!, "payload"), "utf8")).toBe("fixture");
    expect(await tick(retryAt, false)).toMatchObject({ checked: 1, removed: 1, errors: 0 });
    expect(fs.existsSync(directory!)).toBeFalse();
  } finally { store.close(); }
}, 15_000);

test.each([
  ["low space", 1, "100000000000", true],
  ["configured cap", 412e9, "1", false],
] as const)("scheduled tick keeps ordinary expiry under %s", async (_label, freeBytes, capBytes, lowSpace) => {
  const { store, directories: [expired, young] } = workScratchFixture(2, 1);
  const clock = spyOn(Date, "now").mockReturnValue(WORK_TICK);
  try {
    const report = await runAttemptTempSweep({ scan: emptyScan, availableBytes: () => freeBytes, references },
      { ...workMode, LLV_ATTEMPT_TEMP_CAP_BYTES: capBytes });
    expect(report).toMatchObject({ lowSpace, pressure: false, pass: null, rootPageLimit: 32, expiryPage: { checked: 1, removed: 1 }, removed: 1 });
    expect(fs.existsSync(expired!)).toBeFalse();
    expect(fs.readFileSync(path.join(young!, "payload"), "utf8")).toBe("fixture");
    expect(store.activePressurePass()).toBeNull();
  } finally { clock.mockRestore(); store.close(); }
});

test("a scheduled checkout proof above the cap waits between minute ticks and retries when due", async () => {
  const { store, directories: [directory] } = workScratchFixture(1, 1);
  const previousCap = process.env.LLV_ATTEMPT_TEMP_CAP_BYTES;
  process.env.LLV_ATTEMPT_TEMP_CAP_BYTES = "1";
  const tick = async (at: number, fail: boolean) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"),
      "--production-report", String(at), "--fixture-container-inventory",
      ...(fail ? [`--checkout-budget-root=${path.basename(directory!)}`] : [])],
    { stdout: "pipe", stderr: "pipe" });
    const [output, errors, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, errors).toBe(0);
    return JSON.parse(output.trim().split("\n").at(-1)!);
  };
  try {
    const retryAt = WORK_TICK + 15 * 60_000;
    const failed = await tick(WORK_TICK, true);
    expect(failed).toMatchObject({ pressure: false, checked: 1, deferred: 1, removed: 0,
      outcomes: [expect.objectContaining({ reasonCode: "checkout_budget", retryAt })] });
    expect(store.owner(directory!)?.checkedAt).toBe(retryAt);
    expect(await tick(WORK_TICK + 60_000, false)).toMatchObject({ checked: 0, removed: 0 });
    expect(fs.readFileSync(path.join(directory!, "payload"), "utf8")).toBe("fixture");
    expect(await tick(retryAt, false)).toMatchObject({ checked: 1, removed: 1, errors: 0 });
    expect(fs.existsSync(directory!)).toBeFalse();
  } finally {
    if (previousCap === undefined) delete process.env.LLV_ATTEMPT_TEMP_CAP_BYTES;
    else process.env.LLV_ATTEMPT_TEMP_CAP_BYTES = previousCap;
    store.close();
  }
}, 15_000);

test("a scheduled namespace proof above the cap persists its retry across ticks", async () => {
  const { store, directories: [directory] } = workScratchFixture(1, 1);
  const previousCap = process.env.LLV_ATTEMPT_TEMP_CAP_BYTES;
  process.env.LLV_ATTEMPT_TEMP_CAP_BYTES = "1";
  let now = WORK_TICK, failProof = true;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const remove = attemptTempFilesystem.removeAttemptTree;
  const injected = spyOn(attemptTempFilesystem, "removeAttemptTree").mockImplementation(async (...args) => {
    if (failProof) {
      failProof = false;
      throw new AttemptTempBudgetDeferred("attempt namespace time budget exhausted");
    }
    return remove(...args);
  });
  try {
    const retryAt = WORK_TICK + 15 * 60_000;
    const failed = await runAttemptTempSweep({ ...workPorts, references }, workMode);
    expect(failed).toMatchObject({ pressure: false, checked: 1, deferred: 1, removed: 0,
      outcomes: [expect.objectContaining({ reasonCode: "namespace_budget", retryAt })] });
    expect(store.owner(directory!)?.checkedAt).toBe(retryAt);
    now = WORK_TICK + 60_000;
    expect(await runAttemptTempSweep({ ...workPorts, references }, workMode)).toMatchObject({ checked: 0, removed: 0 });
    expect(fs.readFileSync(path.join(directory!, "payload"), "utf8")).toBe("fixture");
    now = retryAt;
    expect(await runAttemptTempSweep({ ...workPorts, references }, workMode)).toMatchObject({ checked: 1, removed: 1 });
    expect(fs.existsSync(directory!)).toBeFalse();
  } finally {
    injected.mockRestore(); clock.mockRestore();
    if (previousCap === undefined) delete process.env.LLV_ATTEMPT_TEMP_CAP_BYTES;
    else process.env.LLV_ATTEMPT_TEMP_CAP_BYTES = previousCap;
    store.close();
  }
}, 15_000);

test("an incomplete preparation sample is followed by a full post-completion allocation sample", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-incomplete-allocation-")); roots.push(root); isolateState(root);
  const now = Date.parse("2035-01-15T00:02:00Z"), clock = spyOn(Date, "now").mockReturnValue(now), MiB = 1024 ** 2;
  const completedAt = new Date(now - 10 * 86400_000).toISOString();
  const pipeline = buildPipeline({ id: "allocation-timeout-lane", task: "Allocation completion", project: "fixture", repoDir: root,
    stages: [{ id: "build", kind: "run", prompt: "Fixture", next: null,
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
    srcPath: null, srcConversationId: null, now: "2035-01-15T00:00:00Z" });
  pipeline.state = "completed";
  pipeline.cursor = null;
  pipeline.closedAt = completedAt;
  const attempt = { n: 1, state: "failed" as const, launchId: "allocation-timeout-launch", effectiveRole: pipeline.stages[0]!.effectiveRole,
    conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: new Date(now - 10 * 86400_000 - 60_000).toISOString(), completedAt, input: null, activatedBy: null,
    output: "complete", verdict: null, error: null };
  pipeline.runs = [{ stageId: "build", attempts: [attempt] }];
  fs.mkdirSync(path.join(pipeline.worktreeDir!, ".git"), { recursive: true }); savePipelines([pipeline]);
  const directory = path.join(statePath("scratch"), "llv-stage-allocation-timeout"); fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "allocation.bin"), Buffer.alloc(8 * MiB, 3));
  const store = new AttemptTempStore();
  const measureRoot = spyOn(attemptTempFilesystem, "measureAttemptAllocation");
  const realMeasure = measureRoot.getMockImplementation()!;
  let measurementCount = 0;
  measureRoot.mockImplementation(async (...args) => ++measurementCount <= 2
    ? { bytes: 4096, unreadable: true } : realMeasure(...args));
  try {
    store.register({ directory, pipelineId: pipeline.id, launchId: attempt.launchId, retainUntilClose: false,
      createdAt: Date.parse(attempt.startedAt) });
    store.measure(directory, 4096, now - 60_000);
    store.release(directory);
    const report = await runAttemptTempSweep({ scan: emptyScan, references, availableBytes: () => 400e9 },
      { NODE_ENV: "test", LLV_TEMP_SWEEP: "on" });
    expect(report).toMatchObject({ removed: 0, errors: 0 });
    expect(report?.outcomes.find(row => row.directory === directory)?.reasonCode).toBe("allocation_incomplete");
    expect(fs.existsSync(directory)).toBeTrue();
    measureRoot.mockImplementation(realMeasure);
    clock.mockReturnValue(now + 30 * 60_000);
    const complete = await runAttemptTempSweep({ scan: emptyScan, references, availableBytes: () => 400e9 },
      { NODE_ENV: "test", LLV_TEMP_SWEEP: "on" });
    expect(complete).toMatchObject({ removed: 1, errors: 0 });
    expect(complete?.removedBytes).toBeGreaterThanOrEqual(8 * MiB);
    expect(fs.existsSync(directory)).toBeFalse();
  } finally { measureRoot.mockRestore(); clock.mockRestore(); store.close(); }
});

test.skipIf(process.platform !== "linux")("permission repair progress retries next minute and retires a 3,395-directory module cache", async () => {
  const { store, directories: [directory] } = workScratchFixture(1, 1);
  const cache = path.join(directory!, "go", "pkg", "mod"), groups: string[] = [];
  fs.mkdirSync(cache, { recursive: true });
  for (let group = 0; group < 54; group++) {
    const folder = path.join(cache, `group-${String(group).padStart(2, "0")}`); fs.mkdirSync(folder); groups.push(folder);
    const children = group < 52 ? 62 : 58;
    for (let child = 0; child < children; child++) fs.mkdirSync(path.join(folder, `module-${String(child).padStart(2, "0")}`));
  }
  for (const folder of groups) {
    for (const entry of fs.readdirSync(folder)) fs.chmodSync(path.join(folder, entry), 0o555);
    fs.chmodSync(folder, 0o555);
  }
  // One cache root plus 54 group and 3,340 module directories.
  expect(groups.length + groups.reduce((total, group) => total + fs.readdirSync(group).length, 0) + 1).toBe(3395);
  const previousCap = process.env.LLV_ATTEMPT_TEMP_CAP_BYTES;
  process.env.LLV_ATTEMPT_TEMP_CAP_BYTES = "1";
  let now = WORK_TICK, slices = 0, progressed = false;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const remove = attemptTempFilesystem.removeAttemptTree;
  const injected = spyOn(attemptTempFilesystem, "removeAttemptTree").mockImplementation(async (...args) => {
    if (slices < 2) {
      const cacheRoot = path.join(args[0], "go", "pkg", "mod");
      if (slices === 0) {
        fs.chmodSync(path.join(cacheRoot, "group-00"), 0o755);
      } else {
        for (const group of fs.readdirSync(cacheRoot)) {
          const folder = path.join(cacheRoot, group);
          fs.chmodSync(folder, 0o755);
          for (const child of fs.readdirSync(folder)) fs.chmodSync(path.join(folder, child), 0o755);
        }
      }
      slices++;
      progressed = true;
      throw new AttemptTempBudgetDeferred("attempt permission repair time budget exhausted");
    }
    return remove(...args);
  });
  try {
    const deferred = await runAttemptTempSweep({ ...workPorts, references }, workMode);
    expect(deferred).toMatchObject({ checked: 1, deferred: 1, removed: 0,
      outcomes: [expect.objectContaining({ reasonCode: "permission_budget", retryAt: WORK_TICK + 60_000 })] });
    expect(progressed).toBeTrue();
    let report;
    for (let tick = 1; tick <= 3; tick++) {
      now = WORK_TICK + tick * 60_000;
      report = await runAttemptTempSweep({ ...workPorts, references }, workMode);
      if (report?.removed) break;
      expect(report?.outcomes.some(outcome => outcome.reasonCode === "permission_budget")).toBeTrue();
      expect(slices).toBe(tick + 1);
    }
    expect(report).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(directory!)).toBeFalse();
  } finally {
    injected.mockRestore(); clock.mockRestore();
    if (previousCap === undefined) delete process.env.LLV_ATTEMPT_TEMP_CAP_BYTES;
    else process.env.LLV_ATTEMPT_TEMP_CAP_BYTES = previousCap;
    const makeWritable = (directory: string) => {
      try { fs.chmodSync(directory, 0o700); } catch { return; }
      for (const entry of fs.readdirSync(directory, { withFileTypes: true }))
        if (entry.isDirectory() && !entry.isSymbolicLink()) makeWritable(path.join(directory, entry.name));
    };
    makeWritable(path.dirname(directory!));
    store.close();
  }
}, 480_000);

test("a scheduled mutation fence deadline above the cap backs off across fresh helpers", async () => {
  const { store, directories: [directory] } = workScratchFixture(1, 1);
  const env = { ...process.env, LLV_ATTEMPT_TEMP_CAP_BYTES: "1" };
  const timeout = ["--fixture-mutation-fence=timeout"];
  try {
    const retryAt = WORK_TICK + 15 * 60_000;
    const failed = await productionFixtureTick(WORK_TICK, timeout, env);
    const persisted = store.owner(directory!)?.checkedAt;
    let extraProofs = 0;
    for (const minutes of [1, 2, 3, 4, 14]) {
      const idle = await productionFixtureTick(WORK_TICK + minutes * 60_000, timeout, env);
      expect(idle).toMatchObject({ pressure: false, lowSpace: false, removed: 0, reclaimedBytes: 0 });
      extraProofs += idle.fixtureMutationFences;
    }
    expect(fs.readFileSync(path.join(directory!, "payload"), "utf8")).toBe("fixture");
    expect(fs.existsSync(attemptTempJournalPath(directory!))).toBeFalse();
    const due = await productionFixtureTick(retryAt, ["--fixture-mutation-fence=observe"], env);
    expect(due).toMatchObject({ pressure: false, checked: 1, removed: 1, errors: 0 });
    expect(due.fixtureMutationFences).toBeGreaterThan(0);
    expect(fs.existsSync(directory!)).toBeFalse();
    expect(extraProofs).toBe(0);
    expect(failed).toMatchObject({ pressure: false, lowSpace: false, checked: 1, deferred: 1, removed: 0, fixtureMutationFences: 1,
      outcomes: [expect.objectContaining({ reasonCode: "mutation_fence_budget", retryAt })] });
    expect(persisted).toBe(retryAt);
  } finally { store.close(); }
}, 15_000);

function quarantineWorkRoot(store: AttemptTempStore, directory: string) {
  const owner = store.owner(directory)!;
  const name = createHash("sha256").update(directory).update("\0").update(owner.identity).digest("hex");
  const copy = statePath("evidence", "attempt-temp", name);
  fs.mkdirSync(copy, { recursive: true });
  writeEnvelope(path.join(copy, "manifest.json"), { original: directory, identity: owner.identity,
    pipelineId: owner.pipelineId, launchId: owner.launchId });
  store.registerCopy({ destination: copy, pipelineId: null, launchId: "legacy", kind: "unattributed",
    createdAt: WORK_TICK, expiresAt: null, checkedAt: WORK_TICK, bytes: 4096 });
  store.queueTrashIntent(directory, owner.identity);
  const trash = path.join(path.dirname(directory), `.delegatus-trash-${path.basename(directory)}-fixture`);
  fs.renameSync(directory, trash);
  writeEnvelope(attemptTempJournalPath(directory), { directory, trash, uid: fs.lstatSync(trash).uid,
    identity: owner.identity, disposable: true });
  return trash;
}

test("journaled trash above the cap resumes when the mutation fence backoff expires", async () => {
  const { store, directories: [directory] } = workScratchFixture(1, 1);
  const env = { ...process.env, LLV_ATTEMPT_TEMP_CAP_BYTES: "1" };
  try {
    store.defer(directory!, WORK_TICK + 15 * 60_000);
    const trash = quarantineWorkRoot(store, directory!);
    const starting = await productionFixtureTick(WORK_TICK + 60_000, ["--fixture-mutation-fence=observe"], env);
    expect(starting).toMatchObject({ pressure: false, removed: 0, fixtureMutationFences: 0,
      outcomes: [expect.objectContaining({ reasonCode: "recovery_binding_scan" })] });
    const early = await productionFixtureTick(WORK_TICK + 120_000, ["--fixture-mutation-fence=observe"], env);
    expect(early).toMatchObject({ removed: 0, fixtureMutationFences: 0 });
    const resumed = await productionFixtureTick(WORK_TICK + 15 * 60_000, ["--fixture-mutation-fence=observe"], env);
    expect(resumed).toMatchObject({ pressure: false, checked: 1, removed: 1, errors: 0 });
    expect(resumed.fixtureMutationFences).toBeGreaterThan(0);
    expect(fs.existsSync(trash)).toBeFalse();
    expect(fs.existsSync(attemptTempJournalPath(directory!))).toBeFalse();
    expect(store.has(directory!)).toBeFalse();
  } finally { store.close(); }
}, 15_000);

test("a process first seen by retirement scan reports its live reference", async () => {
  const { store, directories: [directory] } = workScratchFixture(1, 1);
  const clock = spyOn(Date, "now").mockReturnValue(WORK_TICK);
  let scans = 0;
  try {
    const report = await runAttemptTempSweep({ ...workPorts, references,
      scan: () => ++scans < 4 ? emptyScan() : ({ ownNamespace: null, processes: [
        { pid: 41, namespace: null, stamped: false, cwd: directory!, paths: [directory!] },
      ] }),
    }, workMode);
    expect(report).toMatchObject({ checked: 1, removed: 0, outcomes: [expect.objectContaining({
      disposition: "live", reasonCode: "process_reference",
    })] });
    expect(fs.readFileSync(path.join(directory!, "payload"), "utf8")).toBe("fixture");
  } finally { clock.mockRestore(); store.close(); }
});

test.skipIf(process.platform !== "linux").each(["missing scan", "unreadable process"] as const)("expired scratch survives a %s when checking its holders", async failure => {
  const { store, directories: [directory] } = workScratchFixture(1, 1);
  const clock = spyOn(Date, "now").mockReturnValue(WORK_TICK);
  const validate = mutationFence.attemptMutationCurrent;
  let atDispatch = false;
  const fence = spyOn(mutationFence, "attemptMutationCurrent").mockImplementation((...args) => {
    atDispatch = true;
    return validate(...args);
  });
  try {
    const scan = (): ProcessScan => {
      if (failure === "missing scan") return { ...emptyScan(), unverified: true };
      if (!atDispatch) return emptyScan();
      return { ownNamespace: null, processes: [{ pid: 41, namespace: null, stamped: false, paths: [], uninspectable: "ssh-agent" }] };
    };
    const held = await runAttemptTempSweep({ ...workPorts, scan, references }, workMode);
    expect(held).toMatchObject({ checked: 1, removed: 0, removedBytes: 0,
      outcomes: [expect.objectContaining({ disposition: "held", reasonCode: "process_scan_unverified" })] });
    expect(fs.readFileSync(path.join(directory!, "payload"), "utf8")).toBe("fixture");
    clock.mockReturnValue(store.owner(directory!)!.checkedAt);
    const clear = await runAttemptTempSweep({ ...workPorts, references }, workMode);
    expect(clear).toMatchObject({ checked: 1, removed: 1 });
    expect(fs.existsSync(directory!)).toBeFalse();
  } finally { fence.mockRestore(); clock.mockRestore(); store.close(); }
});

test.each([false, true])("a process first seen by the quarantine scan reports its live reference (journal replay=%p)", async replay => {
  const { store, directories: [directory] } = workScratchFixture(1, 1);
  let now = WORK_TICK;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const trash = replay ? quarantineWorkRoot(store, directory!) : null;
    if (trash) {
      store.defer(directory!, now + 15 * 60_000);
      const starting = await runAttemptTempSweep({ ...workPorts, references }, workMode);
      expect(starting).toMatchObject({ removed: 0, outcomes: [expect.objectContaining({ reasonCode: "recovery_binding_scan" })] });
      now += 15 * 60_000;
    }
    let quarantineReads = 0, quarantine: string | undefined, injected = false;
    const report = await runAttemptTempSweep({ ...workPorts,
      references: async (_original, current) => {
        if (current !== directory) { quarantine = current; quarantineReads++; }
        return true;
      },
      scan: () => {
        // Fresh retirement runs one quarantine eligibility check and replay
        // runs two. Each check observes references twice before the scan.
        if (!quarantine || !injected && quarantineReads !== (replay ? 4 : 2)) return emptyScan();
        injected = true;
        return { ownNamespace: null, processes: [{ pid: 41, namespace: null, stamped: false, paths: [quarantine] }] };
      },
    }, workMode);
    expect(injected).toBeTrue();
    expect(quarantineReads).toBe(replay ? 4 : 2);
    // A refused replay cancels its journaled rename, so a late holder finds
    // the root and its data back at the original path.
    if (trash) expect(fs.existsSync(trash)).toBeFalse();
    expect(fs.readFileSync(path.join(directory!, "payload"), "utf8")).toBe("fixture");
    expect(report).toMatchObject({ removed: 0, errors: 0, liveHeld: 1, outcomes: [expect.objectContaining({
      directory, disposition: "live", reasonCode: "process_reference",
    })] });
  } finally { clock.mockRestore(); store.close(); }
});

test.skipIf(process.env.LLV_ATTEMPT_TEMP_WORK_BENCHMARK !== "1")("work-shaped measurement over one hour of minute ticks", async () => {
  const { store, directories } = workScratchFixture(812, 4);
  let now = WORK_TICK;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const samples: { ms: number; cpu: number; checked: number; deferred: number; held: number }[] = [];
  let last = performance.now(), maxGap = 0;
  const timer = setInterval(() => {
    const at = performance.now();
    maxGap = Math.max(maxGap, at - last);
    last = at;
  }, 5);
  try {
    const budgetRoots = new Set(directories.slice(0, 2));
    for (const directory of budgetRoots) {
      for (let n = 0; n < 384; n++) fs.mkdirSync(path.join(directory, String(n).padStart(4, "0")));
    }
    for (let n = 0; n < 692; n++) store.registerCopy({
      destination: statePath("evidence", "attempt-temp", n.toString(16).padStart(64, "0")), pipelineId: null, launchId: "legacy",
      kind: "unattributed", createdAt: now, expiresAt: null, checkedAt: now, bytes: 67_052_024,
    });
    store.checkpointCopies("", true);
    last = performance.now();
    for (let n = 0; n < 60; n++) {
      now = WORK_TICK + 60_000 * n;
      const start = performance.now();
      const report = (await runAttemptTempSweep({ ...workPorts, references: async original => {
        if (budgetRoots.has(original)) throw new AttemptTempBudgetDeferred("checkout link inventory exceeded its time budget");
        return false;
      } }, workMode))!;
      samples.push({ ms: performance.now() - start, cpu: report.cleanup.sweepCpuSeconds, checked: report.checked,
        deferred: report.deferred, held: report.held });
      expect(report.removed).toBe(0);
      expect(report.reclaimedBytes).toBe(0);
      await Bun.sleep(0);
    }
    const times = samples.map(sample => sample.ms).sort((a, b) => a - b);
    console.log(JSON.stringify({ fixture: "work-no-reclaim", ticks: samples.length, medianMs: times[29],
      p95Ms: times[56], maxMs: times[59], maxHeartbeatGapMs: maxGap,
      cpuSeconds: samples.reduce((sum, sample) => sum + sample.cpu, 0),
      checked: samples.reduce((sum, sample) => sum + sample.checked, 0),
      deferred: samples.reduce((sum, sample) => sum + sample.deferred, 0), first: samples[0] }));
  } finally { clearInterval(timer); clock.mockRestore(); store.close(); }
}, 60_000);

test.skipIf(process.env.LLV_ATTEMPT_TEMP_WORK_BENCHMARK !== "1")("work-shaped idle CPU above the cap with scheduled mutation fence timeouts", async () => {
  const { store, directories } = workScratchFixture(812, 4);
  let now = WORK_TICK, proofs = 0, cpuSeconds = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const fence = mutationFence.attemptMutationCurrent;
  const deadline = spyOn(mutationFence, "attemptMutationCurrent").mockImplementation((watches, validate, _budget, authority) => {
    proofs++;
    return fence(watches, validate, 0, authority);
  });
  try {
    const budgetRoots = new Set(directories.slice(0, 2));
    for (const directory of budgetRoots) {
      for (let n = 0; n < 384; n++) fs.mkdirSync(path.join(directory, String(n).padStart(4, "0")));
    }
    for (let n = 0; n < 692; n++) store.registerCopy({
      destination: statePath("evidence", "attempt-temp", n.toString(16).padStart(64, "0")), pipelineId: null, launchId: "legacy",
      kind: "unattributed", createdAt: now, expiresAt: null, checkedAt: now, bytes: 67_052_024,
    });
    store.checkpointCopies("", true);
    for (let n = 0; n < 60; n++) {
      now = WORK_TICK + 60_000 * n;
      const report = (await runAttemptTempSweep({ ...workPorts, references: async original => budgetRoots.has(original) },
        { ...workMode, LLV_ATTEMPT_TEMP_CAP_BYTES: "1" }))!;
      expect(report).toMatchObject({ pressure: false, lowSpace: false, removed: 0, reclaimedBytes: 0 });
      cpuSeconds += report.cleanup.sweepCpuSeconds;
    }
    console.log(JSON.stringify({ fixture: "work-cap-pressure-idle", ticks: 60, proofs, cpuSeconds, reclaimedBytes: 0 }));
  } finally { deadline.mockRestore(); clock.mockRestore(); store.close(); }
}, 120_000);

test.skipIf(process.env.LLV_ATTEMPT_TEMP_WORK_BENCHMARK !== "1")("work-shaped Viewer-side heartbeat during an overdue page", async () => {
  const { store } = workScratchFixture(812, 279);
  const env = { ...process.env };
  const config = statePath("work-heartbeat.json");
  fs.writeFileSync(config, JSON.stringify({ now: WORK_TICK, freeBytes: 412e9, realClock: true, measureCost: 0 }));
  process.env.LLV_PRESSURE_FIXTURE = config;
  process.env.LLV_TEMP_SWEEP = "on";
  let last = performance.now(), maxGap = 0, beats = 0;
  const timer = setInterval(() => {
    const at = performance.now();
    maxGap = Math.max(maxGap, at - last);
    last = at;
    beats++;
  }, 5);
  try {
    const start = performance.now();
    const report = await realParentPass(true);
    expect(report.errors).toBe(0);
    expect(report.checked).toBeGreaterThanOrEqual(4);
    expect(beats).toBeGreaterThan(0);
    console.log(JSON.stringify({ fixture: "work-viewer-heartbeat", ms: performance.now() - start,
      maxHeartbeatGapMs: maxGap, beats, cpuSeconds: report.cleanup.sweepCpuSeconds, checked: report.checked, removed: report.removed }));
  } finally {
    clearInterval(timer);
    store.close();
    restoreEnvironment(env);
  }
}, 45_000);

test.skipIf(process.env.LLV_ATTEMPT_TEMP_BENCHMARK !== "1")("retention benchmark: 727 roots under two CPU writers and one synced disk writer", async () => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempState } = await import("./attemptTempProduction");
  const { RepositoryLinkInventory } = await import("./attemptTempFilesystem");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-retention-benchmark-")); roots.push(root);
  const role = { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } as const;
  const pipeline = buildPipeline({ id: "benchmark-lane", task: "Inventory", project: "fixture", repoDir: root,
    stages: [{ id: "build", kind: "run", prompt: "Fixture", next: null, effectiveRole: role }],
    srcPath: null, srcConversationId: null, now: "2026-10-22T12:00:00Z" });
  pipeline.state = "running";
  pipeline.runs = [{ stageId: "build", attempts: [{ n: 1, state: "passed", launchId: "benchmark-launch", effectiveRole: role,
    conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: "2026-10-22T12:00:00Z", completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null }] }];
  const checkout = pipeline.worktreeDir!;
  fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
  for (let n = 0; n < 1024; n++) fs.symlinkSync(path.join(root, "absent", String(n)), path.join(checkout, `link-${n}`));
  savePipelines([pipeline]);
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  const inventories = new Set<InstanceType<typeof RepositoryLinkInventory>>();
  const targets = RepositoryLinkInventory.prototype.targets;
  const observed = spyOn(RepositoryLinkInventory.prototype, "targets").mockImplementation(function (this: InstanceType<typeof RepositoryLinkInventory>, repository: string) {
    inventories.add(this); return targets.call(this, repository);
  });
  const loads: ReturnType<typeof Bun.spawn>[] = [];
  try {
    for (let n = 0; n < 727; n++) {
      const directory = path.join(root, `llv-stage-${String(n).padStart(4, "0")}`); fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, "data"), Buffer.alloc(n < 32 ? 16 * 1024 ** 2 : 4096));
      store.register({ directory, pipelineId: pipeline.id, launchId: "benchmark-launch", retainUntilClose: false, createdAt: 1 });
      store.release(directory); store.measure(directory, n < 32 ? 16 * 1024 ** 2 : 4096);
    }
    for (const kind of ["cpu", "cpu", "io"]) {
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"), "--load", kind, path.join(root, "load-file")],
        { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
      loads.push(child);
      const ready = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(ready.value)).toBe("ready\n");
    }
    const load = () => process.platform === "linux" ? fs.readFileSync("/proc/loadavg", "utf8").trim().split(/\s+/).slice(0, 3).map(Number) : os.loadavg();
    const before = load(), start = performance.now();
    const report = await sweepAttemptTemps(store, { now: () => 1000 + performance.now() - start, maxRoots: 32, capBytes: 0,
      state: attemptTempState, references: async () => true, scan: () => ({ ownNamespace: null, processes: [] }) });
    const elapsedMs = performance.now() - start;
    console.log("[attempt-temp benchmark] " + JSON.stringify({ registryRoots: 727, checkoutLinks: 1024,
      ownedLoad: { cpuWorkers: 2, syncedDiskWriters: 1, writeBytes: 1024 ** 2 }, hostCpus: os.cpus().length,
      loadBefore: before, loadAfter: load(), elapsedMs, checked: report.checked, removed: report.removed,
      removedBytes: report.removedBytes, errors: report.errors,
      checkoutWalks: [...inventories].reduce((sum, inventory) => sum + inventory.walks.length, 0),
      modeledBytesPerHour: modeledBytesPerHour(report.removedBytes, elapsedMs) }));
    expect(report).toMatchObject({ checked: 32, removed: 32, errors: 0 });
  } finally {
    for (const child of loads) child.kill();
    await Promise.all(loads.map(child => child.exited));
    observed.mockRestore(); store.close();
  }
}, 180_000);

test("the real sweep keeps open-lane roots without reading checkout inventories", async () => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempState } = await import("./attemptTempProduction");
  const { RepositoryLinkInventory } = await import("./attemptTempFilesystem");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-production-inventory-")); roots.push(root);
  const role = { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } as const;
  const pipeline = buildPipeline({ id: "inventory-lane", task: "Inventory", project: "fixture", repoDir: root,
    stages: [{ id: "build", kind: "run", prompt: "Fixture", next: null, effectiveRole: role }],
    srcPath: null, srcConversationId: null, now: "2026-10-22T12:00:00Z" });
  pipeline.state = "running";
  pipeline.runs = [{ stageId: "build", attempts: [{ n: 1, state: "passed", launchId: "inventory-launch", effectiveRole: role,
    conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: "2026-10-22T12:00:00Z", completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null }] }];
  fs.mkdirSync(path.join(pipeline.worktreeDir!, ".git"), { recursive: true });
  savePipelines([pipeline]);
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  const inventories = new Set<InstanceType<typeof RepositoryLinkInventory>>();
  const targets = RepositoryLinkInventory.prototype.targets;
  const observed = spyOn(RepositoryLinkInventory.prototype, "targets").mockImplementation(function (this: InstanceType<typeof RepositoryLinkInventory>, repository: string) {
    inventories.add(this); return targets.call(this, repository);
  });
  try {
    for (let n = 0; n < 8; n++) {
      const directory = path.join(root, `llv-stage-${n}`); fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, "data"), Buffer.alloc(4096));
      store.register({ directory, pipelineId: pipeline.id, launchId: "inventory-launch", retainUntilClose: false, createdAt: 1 });
    }
    const report = await sweepAttemptTemps(store, { now: () => 2, maxRoots: 8, capBytes: 0,
      state: attemptTempState, references: async () => true, scan: () => ({ ownNamespace: null, processes: [] }) });
    expect(report).toMatchObject({ checked: 8, removed: 0, liveHeld: 8, errors: 0 });
    expect([...inventories].reduce((sum, inventory) => sum + inventory.walks.length, 0)).toBe(0);
  } finally { observed.mockRestore(); store.close(); }
});

test("a checkout link created after the first authority inventory keeps its attempt root", async () => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempState } = await import("./attemptTempProduction");
  const { attemptReferencesClear, RepositoryLinkInventory } = await import("./attemptTempFilesystem");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-late-checkout-link-")); roots.push(root);
  const role = { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } as const;
  const pipeline = buildPipeline({ id: "late-link-lane", task: "Late checkout link", project: "fixture", repoDir: root,
    stages: [{ id: "build", kind: "run", prompt: "Fixture", next: null, effectiveRole: role }],
    srcPath: null, srcConversationId: null, now: "2026-10-22T12:00:00Z" });
  pipeline.state = "closed"; pipeline.cursor = null; pipeline.closedAt = "2026-10-22T12:02:00Z";
  pipeline.runs = [{ stageId: "build", attempts: [{ n: 1, state: "passed", launchId: "late-link-launch", effectiveRole: role,
    conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: "2026-10-22T12:00:00Z", completedAt: "2026-10-22T12:01:00Z", input: null, activatedBy: null, output: null, verdict: null, error: null }] }];
  fs.mkdirSync(path.join(pipeline.worktreeDir!, ".git"), { recursive: true });
  savePipelines([pipeline]);
  const directory = path.join(root, "llv-stage-late-link"); fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "data"), Buffer.alloc(4096));
  const checkoutLink = path.join(pipeline.worktreeDir!, "nested", "node_modules");
  fs.mkdirSync(path.dirname(checkoutLink), { recursive: true });
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  store.register({ directory, pipelineId: pipeline.id, launchId: "late-link-launch", retainUntilClose: false, createdAt: 1 });
  store.release(directory); store.measure(directory, 4096);
  let inventory: InstanceType<typeof RepositoryLinkInventory> | undefined;
  let injected = false;
  const targets = RepositoryLinkInventory.prototype.targets;
  const observed = spyOn(RepositoryLinkInventory.prototype, "targets").mockImplementation(function (this: InstanceType<typeof RepositoryLinkInventory>, repository: string) {
    const read = targets.call(this, repository);
    return read.then(found => {
      if (!injected && repository === pipeline.worktreeDir) {
        injected = true;
        fs.symlinkSync(directory, checkoutLink, "dir");
      }
      return found;
    });
  });
  try {
    const report = await sweepAttemptTemps(store, { now: () => 2, maxRoots: 1, capBytes: 0,
      state: (owner, current) => { inventory = current; return attemptTempState(owner, current); },
      references: (original, current, scan) => attemptReferencesClear(original, current, scan, async () => true, inventory!),
      scan: () => ({ ownNamespace: null, processes: [{ pid: 123, namespace: null, stamped: false, cwd: pipeline.worktreeDir!, paths: [pipeline.worktreeDir!] }] }) });
    expect(injected).toBeTrue();
    expect(report).toMatchObject({ removed: 0, errors: 0, held: 1, liveHeld: 1 });
    expect(fs.existsSync(directory)).toBeTrue();
    expect(fs.lstatSync(checkoutLink).isSymbolicLink()).toBeTrue();
  } finally { observed.mockRestore(); store.close(); }
});

test.skipIf(process.platform !== "linux")("unregistered retirement refreshes checkout links after a prior root is removed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unregistered-late-link-boundary-")); roots.push(root); isolateState(root);
  const { AttemptTempStore } = await import("./attemptTempRetention");
  const { runUnregisteredScratchPass } = await import("./unregisteredScratch");
  const { removeTreeWithinAttemptBudget } = await import("./attemptTempRemoval");
  const scratch = statePath("scratch"); fs.mkdirSync(scratch, { recursive: true });
  const first = path.join(scratch, "llv-stage-bndra1"), second = path.join(scratch, "llv-stage-bndrb2");
  const checkout = path.join(root, "consumer"); fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
  for (const directory of [first, second]) { fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "payload"), "fixture"); }
  const old = new Date(Date.now() - 48 * 60 * 60_000);
  for (const directory of [first, second]) { fs.utimesSync(path.join(directory, "payload"), old, old); fs.utimesSync(directory, old, old); }
  const link = path.join(checkout, "late-stage-root");
  const store = new AttemptTempStore();
  let injected = false;
  try {
    const report = await runUnregisteredScratchPass(store, {
      mode: "on", now: () => Date.now(), availableBytes: () => 100e9,
      scan: () => ({ ownNamespace: null, processes: [{ pid: process.pid, namespace: null, stamped: false, cwd: checkout, paths: [checkout] }] }),
      references: async () => true, containers: async () => true,
      remove: async (target, ...args) => {
        const result = await removeTreeWithinAttemptBudget(target, ...args);
        if (target === first && !injected) { fs.symlinkSync(second, link, "dir"); injected = true; }
        return result;
      },
    });
    expect(injected).toBeTrue();
    if (!report) throw new Error("unregistered scratch pass did not return a report");
    expect(report.removed).toBe(1);
    expect(fs.readFileSync(path.join(second, "payload"), "utf8")).toBe("fixture");
    expect(fs.lstatSync(link).isSymbolicLink()).toBeTrue();
  } finally { store.close(); }
});

test.skipIf(process.platform !== "linux")("unregistered quarantine replay rechecks a checkout link added before its retry", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "unregistered-quarantine-link-")); roots.push(root); isolateState(root);
  const { AttemptTempStore } = await import("./attemptTempRetention");
  const { runUnregisteredScratchPass } = await import("./unregisteredScratch");
  const { removeTreeWithinAttemptBudget } = await import("./attemptTempRemoval");
  const scratch = statePath("scratch"); fs.mkdirSync(scratch, { recursive: true });
  const directory = path.join(scratch, "llv-stage-quara1"), checkout = path.join(root, "consumer");
  fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "payload"), "fixture");
  fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
  const old = new Date(Date.now() - 48 * 60 * 60_000);
  fs.utimesSync(path.join(directory, "payload"), old, old); fs.utimesSync(directory, old, old);
  const stat = fs.lstatSync(directory), identity = `${stat.dev}:${stat.ino}`;
  const claimSuffix = ["1".repeat(8), "1".repeat(4), "4" + "1".repeat(3), "8" + "1".repeat(3), "1".repeat(12)].join("-");
  const tombstone = path.join(scratch, `.delegatus-trash-claim-${identity.replace(":", "-")}-${claimSuffix}`);
  const link = path.join(checkout, "late-quarantine");
  const store = new AttemptTempStore(); let now = Date.now(), calls = 0;
  const ports = (remove?: typeof removeTreeWithinAttemptBudget) => ({ mode: "on" as const, now: () => now,
    availableBytes: () => 100e9,
    scan: () => ({ ownNamespace: null, processes: [{ pid: process.pid, namespace: null, stamped: false, cwd: checkout, paths: [checkout] }] }),
    references: async () => true, containers: async () => true, ...(remove ? { remove } : {}) });
  try {
    const refused = async (target: string, mutationStarted: () => void, runner?: Parameters<typeof removeTreeWithinAttemptBudget>[2],
      expected?: string, account?: Parameters<typeof removeTreeWithinAttemptBudget>[4]) => {
      calls++;
      if (calls === 1) {
        fs.renameSync(target, tombstone); mutationStarted();
        throw Object.assign(new Error("EACCES: fixture removal refused"), { code: "EACCES", claimedDirectory: tombstone });
      }
      if (calls === 2) throw Object.assign(new Error("EACCES: fixture retry refused"), { code: "EACCES" });
      return removeTreeWithinAttemptBudget(target, mutationStarted, runner, expected, account);
    };
    const first = await runUnregisteredScratchPass(store, ports(refused));
    expect(first?.errors).toBe(1); expect(fs.readFileSync(path.join(tombstone, "payload"), "utf8")).toBe("fixture");
    fs.symlinkSync(tombstone, link, "dir");
    now += 7 * 60 * 60_000;
    const held = await runUnregisteredScratchPass(store, ports());
    expect(held?.removed).toBe(0); expect(fs.readFileSync(path.join(tombstone, "payload"), "utf8")).toBe("fixture");
    fs.unlinkSync(link); now += 61 * 60_000;
    const retried = await runUnregisteredScratchPass(store, ports());
    expect(retried?.finishedInterrupted).toBe(1); expect(fs.existsSync(tombstone)).toBeFalse();
  } finally { store.close(); }
});

test("a paused lane's repository checkout keeps a released producer payload with an empty process scan", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-paused-checkout-owner-")); roots.push(root); isolateState(root);
  const completedAt = "2035-01-15T00:01:00.000Z", now = Date.parse("2035-01-15T00:02:00.000Z");
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const producer = buildPipeline({ id: "ended-producer", task: "Ended scratch producer", project: "fixture", repoDir: root,
    stages: [{ id: "build", kind: "run", prompt: "Fixture", next: null,
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
    srcPath: null, srcConversationId: null, now: "2035-01-15T00:00:00Z" });
  producer.state = "completed"; producer.closedAt = completedAt; producer.cursor = null;
  const attempt = { n: 1, state: "failed" as const, launchId: "ended-producer-attempt", effectiveRole: producer.stages[0]!.effectiveRole,
    conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: "2035-01-15T00:00:00.000Z", completedAt, input: null, activatedBy: null, output: "done", verdict: null, error: null };
  producer.runs = [{ stageId: "build", attempts: [attempt] }];
  const consumerRepo = path.join(root, "consumer-repository"); fs.mkdirSync(path.join(consumerRepo, ".git"), { recursive: true });
  const consumer = buildPipeline({ id: "paused-consumer", task: "Paused checkout consumer", project: "fixture", repoDir: consumerRepo,
    stages: [{ id: "build", kind: "run", prompt: "Fixture", next: null,
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
    srcPath: null, srcConversationId: null, now: "2035-01-15T00:00:00Z" });
  consumer.state = "paused"; consumer.pausedState = "running";
  fs.mkdirSync(path.join(producer.worktreeDir!, ".git"), { recursive: true });
  const checkout = consumer.worktreeDir!;
  fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
  const directory = path.join(statePath("scratch"), "llv-stage-Pr0d01"); fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "payload"), Buffer.alloc(4 * 1024 ** 2, 9));
  const link = path.join(consumer.repoDir, "node_modules", "producer-payload"); fs.mkdirSync(path.dirname(link), { recursive: true }); fs.symlinkSync(directory, link, "dir");
  savePipelines([producer, consumer]);
  const store = new AttemptTempStore();
  try {
    store.register({ directory, pipelineId: producer.id, launchId: attempt.launchId, retainUntilClose: false,
      createdAt: Date.parse(attempt.startedAt) });
    expect((await attemptScratchAuthority(store.owner(directory)!)).state).toBe("closed");
    const ports = { scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true, availableBytes: () => 400e9 };
    const sweepEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", LLV_TEMP_SWEEP: "on", LLV_ATTEMPT_TEMP_CAP_BYTES: String(2 * 1024 ** 2) };
    const pressured = await runAttemptTempSweep(ports, sweepEnv);
    expect(pressured).toMatchObject({ removed: 0,
      overCap: expect.objectContaining({ held: expect.objectContaining({ checkout_link_reference: expect.anything() }) }) });
    expect(fs.readFileSync(path.join(directory, "payload")).byteLength).toBe(4 * 1024 ** 2);
    fs.unlinkSync(link);
    clock.mockReturnValue(now + 60_000);
    let released;
    for (let tick = 0; tick < 3; tick++) {
      released = await runAttemptTempSweep(ports, sweepEnv);
      if (released?.removed) break;
      clock.mockReturnValue(now + (tick + 2) * 60_000);
    }
    expect(released).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(directory)).toBeFalse();
  } finally { store.close(); clock.mockRestore(); }
});

test("a planned checkout on an unrelated draft does not delay an expired scratch root", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-draft-checkout-retirement-")); roots.push(root); isolateState(root);
  const now = Date.parse("2035-01-15T00:16:00.000Z"), clock = spyOn(Date, "now").mockReturnValue(now);
  const producer = finishedLane(root, "2035-01-15T00:00:30.000Z");
  const attempt = { n: 1, state: "passed" as const, launchId: "draft-retirement-attempt", effectiveRole: producer.stages[0]!.effectiveRole,
    conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: "2035-01-15T00:00:00.000Z", completedAt: "2035-01-15T00:00:30.000Z", input: null, activatedBy: null, output: "done", verdict: { status: "pass" as const }, error: null };
  producer.runs = [{ stageId: "build", attempts: [attempt] }];
  const draft = buildPipeline({ id: "unrelated-draft", task: "Unprovisioned draft", project: "fixture", repoDir: root,
    stages: [{ id: "build", kind: "run", prompt: "Fixture", next: null,
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
    srcPath: null, srcConversationId: null, now: "2035-01-15T00:00:00Z" });
  savePipelines([producer, draft]);
  const directory = path.join(statePath("scratch"), "llv-stage-draft-independent"); fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "payload"), "released");
  const store = new AttemptTempStore();
  try {
    store.register({ directory, pipelineId: producer.id, launchId: attempt.launchId, retainUntilClose: false, createdAt: Date.parse(attempt.startedAt) });
    store.release(directory);
    const report = await runAttemptTempSweep({ scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true,
      availableBytes: () => 400e9 }, { NODE_ENV: "test", LLV_TEMP_SWEEP: "on" });
    expect(report).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(directory)).toBeFalse();
  } finally { store.close(); clock.mockRestore(); }
});

test.each(["warm", "cold", "cold during provisioning"] as const)("an absent established paused checkout holds scratch after a %s start", async start => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-missing-paused-checkout-")); roots.push(root); isolateState(root);
  const now = Date.parse("2035-01-15T00:02:00.000Z"), clock = spyOn(Date, "now").mockReturnValue(now);
  const producer = buildPipeline({ id: "missing-checkout-producer", task: "Expired producer", project: "fixture", repoDir: path.join(root, "producer"),
    stages: [{ id: "build", kind: "run", prompt: "Fixture", next: null,
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
    srcPath: null, srcConversationId: null, now: "2035-01-15T00:00:00Z" });
  const consumer = buildPipeline({ id: "unresolved-paused-checkout", task: "Previously established consumer", project: "fixture", repoDir: path.join(root, "gone-repository"),
    stages: [{ id: "build", kind: "run", prompt: "Fixture", next: null,
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
    srcPath: null, srcConversationId: null, now: "2035-01-15T00:00:00Z" });
  consumer.state = "paused";
  if (start === "cold during provisioning") {
    consumer.pausedState = "provisioning"; consumer.checkoutVerified = true;
  } else {
    consumer.pausedState = "running"; consumer.lastPassedCommit = "a".repeat(40);
  }
  fs.mkdirSync(path.join(producer.repoDir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(producer.worktreeDir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(consumer.repoDir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(consumer.worktreeDir, ".git"), { recursive: true });
  const completedAt = "2035-01-15T00:01:00.000Z";
  producer.state = "paused"; producer.pausedState = "running";
  producer.runs = [{ stageId: "build", attempts: [{ n: 1, state: "failed", launchId: "unresolved-producer-attempt",
    effectiveRole: producer.stages[0]!.effectiveRole, conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: "2035-01-15T00:00:00.000Z", completedAt, input: null, activatedBy: null, output: "done", verdict: null, error: null }] }];
  if (start === "cold") {
    consumer.lastPassedCommit = "";
    consumer.runs = [{ stageId: "build", attempts: [{ ...producer.runs[0]!.attempts[0]!, launchId: "unresolved-consumer-attempt" }] }];
  }
  savePipelines([producer, consumer]);
  const directory = path.join(statePath("scratch"), "llv-stage-unresolved-consumer"); fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "payload"), "keep");
  const retainedCheckout = start === "cold during provisioning" ? consumer.worktreeDir : consumer.repoDir;
  const link = path.join(retainedCheckout, "node_modules", "producer-payload");
  fs.mkdirSync(path.dirname(link), { recursive: true }); fs.symlinkSync(directory, link, "dir");
  const store = new AttemptTempStore();
  try {
    store.register({ directory, pipelineId: producer.id, launchId: "unresolved-producer-attempt", retainUntilClose: false, createdAt: Date.parse("2035-01-15T00:00:00Z") });
    store.release(directory);
    const ports = { scan: () => ({ ownNamespace: null, processes: [] }), references: async () => true, availableBytes: () => 400e9 };
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test", LLV_TEMP_SWEEP: "on" };
    const first = await runAttemptTempSweep(ports, env);
    expect(first).toMatchObject({ removed: 0 });
    expect(first?.outcomes).toContainEqual(expect.objectContaining({ directory, reasonCode: "checkout_link_reference" }));
    const unavailable = retainedCheckout + "-offline";
    fs.renameSync(retainedCheckout, unavailable);
    clock.mockReturnValue(now + 60_000);
    const report = start === "warm" ? await runAttemptTempSweep(ports, env) : await productionFixtureTick(Date.now());
    expect(report).toMatchObject({ removed: 0, errors: 0 });
    expect(report?.outcomes).toContainEqual(expect.objectContaining({ directory, reasonCode: "checkout_unreadable" }));
    expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("keep");
    fs.renameSync(unavailable, retainedCheckout);
    clock.mockReturnValue(store.owner(directory)!.checkedAt + 1);
    const restored = await productionFixtureTick(Date.now());
    expect(restored.outcomes).toContainEqual(expect.objectContaining({ directory, reasonCode: "checkout_link_reference" }));
    fs.unlinkSync(link);
    const cleared = await productionFixtureTick(store.owner(directory)!.checkedAt + 1);
    expect(cleared).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(directory)).toBeFalse();
  } finally { store.close(); clock.mockRestore(); }
});

test.each([0, 1, 2, 3, 4])("a restored checkout holds scratch across consumer await boundary %i (zero is the removal control)", async boundary => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempState } = await import("./attemptTempProduction");
  const { RepositoryLinkInventory } = await import("./attemptTempFilesystem");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-restored-checkout-")); roots.push(root);
  const role = { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } as const;
  const pipeline = buildPipeline({ id: "restored-lane", task: "Checkout restoration", project: "fixture", repoDir: root,
    stages: [{ id: "build", kind: "run", prompt: "Fixture", next: null, effectiveRole: role }],
    srcPath: null, srcConversationId: null, now: "2026-10-22T12:00:00Z" });
  pipeline.state = "closed"; pipeline.cursor = null; pipeline.closedAt = "2026-10-22T12:02:00Z";
  pipeline.runs = [{ stageId: "build", attempts: [{ n: 1, state: "passed", launchId: "restored-launch", effectiveRole: role,
    conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: "2026-10-22T12:00:00Z", completedAt: "2026-10-22T12:01:00Z", input: null, activatedBy: null, output: null, verdict: null, error: null }] }];
  const repository = pipeline.worktreeDir!;
  roots.push(repository, repository + "-previous");
  fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
  savePipelines([pipeline]);
  const directory = path.join(root, "llv-stage-restored"); fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "data"), "retained payload");
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  store.register({ directory, pipelineId: pipeline.id, launchId: "restored-launch", retainUntilClose: false, createdAt: 1 });
  store.release(directory); store.measure(directory, 4096);
  const exists = fs.existsSync;
  let observations = 0, restored = false;
  let inventory: InstanceType<typeof RepositoryLinkInventory>;
  try {
    const report = await sweepAttemptTemps(store, { now: () => 2, maxRoots: 1, capBytes: 0,
      state: (owner, current) => { inventory = current; return attemptTempState(owner, current); },
      references: async (original, current, scan) => {
        const clear = await attemptReferencesClear(original, current, scan, async () => true, inventory!);
        if (++observations === boundary) {
          fs.renameSync(repository, repository + "-previous");
          fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
          fs.symlinkSync(directory, path.join(repository, "dependency"), "dir");
          restored = true;
        }
        return clear;
      },
      scan: () => ({ ownNamespace: null, processes: [{ pid: 123, namespace: null, stamped: false, cwd: repository, paths: [repository] }] }) });
    if (boundary === 0) {
      expect(report).toMatchObject({ removed: 1, errors: 0 });
      expect(observations).toBeGreaterThanOrEqual(4);
      expect(exists(directory)).toBeFalse();
    } else {
      expect(restored).toBeTrue();
      expect(report.removed).toBe(0);
      // Absence now refuses the inventory. The earlier presence mismatch
      // still returns unknown; both paths must preserve the same payload.
      expect(report.held + report.errors).toBe(1);
      if (report.errors) expect(report.outcomes[0]!.reason).toContain("ENOENT");
      expect(fs.readFileSync(path.join(directory, "data"), "utf8")).toBe("retained payload");
      expect(fs.readlinkSync(path.join(repository, "dependency"))).toBe(directory);
    }
  } finally { store.close(); }
});

test.each(["first launch", "rehost"])("production schedules scratch on attempt completion, cancels on reopen and retires after the next completion (%s)", async generation => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-stage-production-")); roots.push(root);
  // The launcher and the minute worker must agree on the owned config parent.
  const home = process.env.HOME;
  process.env.HOME = root;
  stateRestores.push(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  isolateState(root);
  const { AttemptTempStore } = await import("./attemptTempRetention");
  const { runAttemptTempSweep } = await import("./attemptTempProduction");
  const start = Date.parse("2026-10-22T12:00:00Z");
  let now = start;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const role = { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } as const;
  const pipeline = buildPipeline({ id: "temp-lane", task: "Temp lifetime", project: "fixture", repoDir: path.join(root, "repo"),
    stages: [{ id: "build", kind: "run", prompt: "Fixture", next: null, effectiveRole: role }],
    srcPath: null, srcConversationId: null, now: "2026-10-22T12:00:00Z" });
  pipeline.state = "running";
  pipeline.cursor = null;
  fs.mkdirSync(path.join(pipeline.repoDir, ".git"), { recursive: true });
  const registry = new AgentRegistry(path.join(root, "registry.json"), undefined, undefined, { sqliteMode: "off" });
  const begun = beginLegacySpawnFixture(registry, { engine: "codex", cwd: pipeline.worktreeDir!, transport: "structured" });
  if (begun.kind !== "created") throw new Error("fixture receipt missing");
  const { conversationId } = begun.receipt;
  registry.rememberMembership(conversationId, { kind: "pipeline", containerId: pipeline.id, role: "builder",
    slot: "build:1", stageId: "build", stageOrder: 0, round: 1, parentConversationId: null });
  const attempt: PipelineStageAttempt = { n: 1, state: "running", launchId: "temp-launch", effectiveRole: role,
    conversationId, sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: "2026-10-22T12:00:00Z", completedAt: null, input: null, activatedBy: null,
    output: null, verdict: null, error: null };
  pipeline.runs = [{ stageId: "build", attempts: [attempt] }];
  fs.mkdirSync(pipeline.worktreeDir!, { recursive: true });
  savePipelines([pipeline]);
  const newHost = generation === "rehost" ? "replacement-host-id" : attempt.launchId!;
  const stageReceipt = stageGitReceiptDirectory(attempt.launchId!);
  expect(tempOwnerForConversation(registry, conversationId, newHost, stageGitReceiptDirectory("another-attempt")).launchId).toBe(newHost);
  const access = await materializeOwnedStructuredHostAccess({ readOnly: false, sandbox: "full" }, { ...process.env }, null,
    () => tempOwnerForConversation(registry, conversationId, newHost, stageReceipt));
  const sandbox = access.env.LLV_AGENT_SANDBOX_ROOT;
  fs.writeFileSync(path.join(access.env.TMPDIR!, "review-export"), "settled scratch");
  const directories = [access.scratchDirectory!, sandbox!];
  let liveScratch = false;
  const scan = () => ({ ownNamespace: null, processes: liveScratch
    ? [{ pid: 41, namespace: null, stamped: false, cwd: access.scratchDirectory!, paths: [access.scratchDirectory!] }] : [] });
  const tick = (mode = "on") => runAttemptTempSweep({ scan, references }, { NODE_ENV: "test", LLV_TEMP_SWEEP: mode });
  const store = new AttemptTempStore();
  const deadlines = () => directories.map(directory => store.retentionExpiry(directory));
  const finish = () => {
    attempt.state = "passed"; attempt.completedAt = new Date(now).toISOString();
    attempt.output = "done"; attempt.verdict = { status: "pass" };
    savePipelines([pipeline]);
    return now + ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS;
  };
  try {
    expect(directories.map(directory => store.owner(directory)?.launchId ?? null)).toEqual([attempt.launchId, attempt.launchId]);
    await tick(); await tick(); await tick(); // Complete the initial audit.
    expect(deadlines()).toEqual([null, null]);
    now += 60_000;
    const first = finish();
    const scheduled = await tick();
    expect(deadlines()).toEqual([first, first]);
    expect(scheduled).toMatchObject({ checked: 0, inventoryWalks: 0, backfill: { checked: 0 }, recovery: { entries: 0 } });
    expect(directories.map(directory => store.owner(directory)?.released)).toEqual([0, 0]);
    pipeline.cursor = { stageId: "build", state: "committing", input: null, activatedBy: null };
    savePipelines([pipeline]);
    expect((await tick())?.checked).toBe(0);
    expect(deadlines()).toEqual([null, null]);
    pipeline.cursor = null;
    attempt.state = "running"; attempt.completedAt = null; attempt.verdict = null; savePipelines([pipeline]);
    expect((await tick())?.checked).toBe(0);
    expect(deadlines()).toEqual([null, null]);
    now = first + 60_000;
    expect((await tick())?.removed).toBe(0);
    expect(fs.readFileSync(path.join(access.env.TMPDIR!, "review-export"), "utf8")).toBe("settled scratch");
    const second = finish();
    await tick();
    expect(deadlines()).toEqual([second, second]);
    now = second - 1;
    expect((await tick())?.checked).toBe(0);
    now = second;
    const checkout = pipeline.worktreeDir!, saved = checkout + "-saved";
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
    for (const [index, directory] of directories.entries()) fs.symlinkSync(directory, path.join(checkout, `dependency-${index}`), "dir");
    expect(await tick()).toMatchObject({ checked: 2, removed: 0, liveHeld: 2 });
    fs.renameSync(checkout, saved);
    now += 30 * 60_000;
    expect(await tick()).toMatchObject({ checked: 2, removed: 0, operatorHeld: 2 });
    for (const index of directories.keys()) fs.unlinkSync(path.join(saved, `dependency-${index}`));
    fs.renameSync(saved, checkout);
    now += 30 * 60_000;
    const preview = await tick("dry-run");
    expect(preview).toMatchObject({ removed: 2, reclaimedBytes: 0, cleanup: { reclaimedBytesLastHour: 0 } });
    expect(directories.every(directory => fs.existsSync(directory))).toBeTrue();
    now += 60_000;
    liveScratch = true;
    expect(await tick()).toMatchObject({ checked: 2, removed: 1, liveHeld: 1, errors: 0 });
    expect(fs.existsSync(access.scratchDirectory!)).toBeTrue();
    liveScratch = false;
    now += 30 * 60_000;
    const retired = await tick();
    expect(retired).toMatchObject({ checked: 1, removed: 1, errors: 0 });
    expect(directories.some(directory => fs.existsSync(directory) || store.has(directory))).toBeFalse();
  } finally { store.close(); clock.mockRestore(); }
});

test("scheduled scratch adoption recovers a recorded attempt and holds an ambiguous sibling", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-scratch-custody-")); roots.push(root);
  isolateState(root);
  const { AttemptTempStore } = await import("./attemptTempRetention");
  const { runAttemptTempSweep } = await import("./attemptTempProduction");
  const now = Date.parse("2035-01-15T00:00:00Z"), clock = spyOn(Date, "now").mockReturnValue(now);
  const completedAt = "2035-01-06T00:00:00Z", launchId = "legacy-scratch-launch";
  const lane = finishedLane(root, completedAt);
  lane.runs = [{ stageId: "build", attempts: [{ n: 1, state: "passed", launchId,
    effectiveRole: lane.stages[0]!.effectiveRole, conversationId: "fixture", sessionId: null, agentPath: null,
    paneId: null, flowId: null, startedAt: completedAt, completedAt, input: null,
    activatedBy: null, output: "finished", verdict: { status: "pass" }, error: null }] }];
  savePipelines([lane]);
  const known = statePath("scratch", "llv-stage-Stale1"), unknown = statePath("scratch", "llv-stage-Stale2");
  for (const directory of [known, unknown]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(directory, "data"), "scratch");
  }
  // The sibling is ambiguous because something wrote to it within the last day: an ownerless
  // root idle for 24 hours with no live reference is removed by the unregistered-scratch pass.
  const recent = new Date(now - 3_600_000);
  fs.utimesSync(path.join(unknown, "data"), recent, recent); fs.utimesSync(unknown, recent, recent);
  const store = new AttemptTempStore();
  try {
    store.adopt(now - 1); // Simulate the old production ledger's ownerless rows.
    expect(store.owner(known)?.launchId).toBe("adopted");
    await holdFinishedRoot(known, lane.id, "", [], launchId);
    const report = await runAttemptTempSweep({ references, scan: () => ({ ownNamespace: null, processes: [] }) },
      { NODE_ENV: "test", LLV_TEMP_SWEEP: "on" });
    expect(report).toMatchObject({ adopted: 1, removed: 1, errors: 0 });
    expect(store.has(known)).toBeFalse();
    expect(fs.existsSync(known)).toBeFalse();
    expect(store.owner(unknown)).toMatchObject({ pipelineId: null, launchId: "adopted" });
    expect(fs.readFileSync(path.join(unknown, "data"), "utf8")).toBe("scratch");
  } finally { store.close(); clock.mockRestore(); }
});

test("a failed configuration marker rolls back registration of both attempt roots", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "attempt-register-failure-")); roots.push(root);
  isolateState(root);
  const { AttemptTempStore } = await import("./attemptTempRetention");
  const store = new AttemptTempStore(), write = fs.writeFileSync, directories: string[] = [];
  const marker = spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
    if (typeof file === "string" && path.basename(file) === ".delegatus-attempt-owner") {
      directories.push(path.dirname(file));
      if (path.basename(path.dirname(file)).startsWith("llv-stage-config-")) throw new Error("fixture configuration marker refused");
    }
    return write(file, data, options);
  });
  try {
    expect(() => materializeStructuredHostAccess({ sandbox: "full", readOnly: false }, { ...process.env, HOME: root }, null,
      undefined, { pipelineId: "fixture-lane", launchId: "fixture-launch", retainUntilClose: false })).toThrow("fixture configuration marker refused");
    expect(directories).toHaveLength(2);
    expect(directories.map(directory => [store.has(directory), fs.existsSync(directory)])).toEqual([[false, false], [false, false]]);
  } finally { marker.mockRestore(); store.close(); }
});

test.skipIf(process.platform !== "linux").each(["live child", "mount", "linked evidence", "broken git pointer", "unknown checkout", "swap", "last handoff swap"] as const)(
  "an expired production root keeps its data when protected by %s", async protection => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "scheduled-protection-")); roots.push(root);
    isolateState(root);
    const at = Date.parse("2035-01-15T00:00:00Z");
    const lane = finishedLane(root, "2035-01-13T00:00:00Z"); savePipelines([lane]);
    const directory = statePath("scratch", "llv-stage-parent");
    fs.mkdirSync(path.join(directory, "checkout"), { recursive: true });
    const payload = path.join(directory, "frame.png"); fs.writeFileSync(payload, "protected data");
    const { AttemptTempStore } = await import("./attemptTempRetention");
    const { runAttemptTempSweep } = await import("./attemptTempProduction");
    const store = new AttemptTempStore();
    store.register({ directory, pipelineId: lane.id, launchId: "prior-launch", retainUntilClose: true, createdAt: at - 3 * 86400000 });
    store.close();
    const clock = spyOn(Date, "now").mockReturnValue(at);
    const restore: Array<() => void> = [];
    let scan = (): ProcessScan => ({ ownNamespace: null, processes: [] });
    let child: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
    let preserved = payload, swapped = false;
    try {
      if (protection === "live child") {
        child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"), "--hold"],
          { cwd: directory, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
        const reader = child.stdout.getReader();
        try { expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n"); }
        finally { reader.releaseLock(); }
        const proc = path.join(root, "proc"); fs.mkdirSync(proc);
        fs.symlinkSync("/proc/self", path.join(proc, "self"));
        fs.symlinkSync(`/proc/${child.pid}`, path.join(proc, String(child.pid)));
        scan = () => scanProcesses(proc, [directory]);
        expect(scan().processes).toHaveLength(1);
      } else if (protection === "mount") {
        const read = fs.readFileSync.bind(fs);
        const mounted = spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
          const value = read(file, options as BufferEncoding);
          return file === "/proc/self/mountinfo" ? `${value}\n431 24 0:1 / ${directory}/checkout rw - tmpfs tmpfs rw\n` : value;
        }) as typeof fs.readFileSync);
        restore.push(() => mounted.mockRestore());
      } else if (protection === "linked evidence") nameInReport(payload);
      else if (protection === "broken git pointer") fs.writeFileSync(path.join(directory, "checkout", ".git"), "gitdir: missing\n");
      else if (protection === "unknown checkout") {
        fs.mkdirSync(path.join(directory, "checkout", ".git"));
        fs.writeFileSync(path.join(directory, "checkout", ".git", "config"), "local-only repository data");
      }
      else if (protection === "last handoff swap") {
        const remove = attemptRemoval.removeTreeWithinAttemptBudget;
        const replace = spyOn(attemptRemoval, "removeTreeWithinAttemptBudget").mockImplementation(async (target, started, ...args) =>
          remove(target, () => {
            started();
            const claim = fs.readdirSync(path.dirname(directory)).map(name => path.join(path.dirname(directory), name))
              .find(name => path.basename(name).startsWith(".delegatus-trash-claim-"));
            if (claim && !swapped) {
              const saved = path.join(root, "claimed-original"); fs.renameSync(claim, saved);
              fs.mkdirSync(claim); fs.writeFileSync(path.join(claim, "replacement"), "new owner");
              preserved = path.join(saved, "frame.png"); swapped = true;
            }
          }, ...args));
        restore.push(() => replace.mockRestore());
      } else {
        const rename = fs.renameSync.bind(fs);
        const replace = spyOn(fs, "renameSync").mockImplementation((from, to) => {
          rename(from, to);
          if (from !== directory || !path.basename(String(to)).startsWith(".delegatus-trash-")) return;
          const saved = path.join(root, "original"); rename(to, saved);
          fs.mkdirSync(to); fs.writeFileSync(path.join(String(to), "replacement"), "new owner");
          preserved = path.join(saved, "frame.png"); swapped = true;
        });
        restore.push(() => replace.mockRestore());
      }
      const report = await runAttemptTempSweep({
        scan, ...(protection === "live child" ? {} : { references }),
      }, { NODE_ENV: "test", LLV_TEMP_SWEEP: "on" });
      expect(report).toMatchObject({ checked: 1, removed: 0, reclaimedBytes: 0 });
      const reasons = {
        "live child": "process_reference", mount: "mount_boundary", "linked evidence": "linked_evidence_hold",
        "broken git pointer": "git_boundary", "unknown checkout": "git_boundary",
      } as const;
      if (protection in reasons) expect(report?.outcomes[0]?.reasonCode).toBe(reasons[protection as keyof typeof reasons]);
      expect(fs.readFileSync(preserved, "utf8")).toBe("protected data");
      if (protection === "swap" || protection === "last handoff swap") {
        expect(swapped).toBeTrue();
        const journal = JSON.parse(fs.readFileSync(attemptTempJournalPath(directory), "utf8"));
        expect(fs.readFileSync(path.join(journal.trash, "replacement"), "utf8")).toBe("new owner");
        expect(fs.readFileSync(preserved, "utf8")).toBe("protected data");
      }
    } finally {
      for (const stop of restore.reverse()) stop();
      clock.mockRestore();
      if (child) { child.stdin.end(); await child.exited; }
    }
  });


test("foreign and gate-named directories with no creation record survive registration, the capped tick and the legacy sweep", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-foreign-survival-")); roots.push(root);
  const foreign = ["merge-gate-state-fixture", "merge-privacy-state-fixture", "delegatus-local-gate-fixture", "delegatus-cpu-wait.fixture", "unrelated-project-cache"]
    .map(name => { const directory = path.join(root, name); fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "data"), "foreign"); return directory; });
  const orphan = path.join(root, "llv-stage-orphan"); fs.mkdirSync(orphan); fs.writeFileSync(path.join(orphan, "data"), "owned");
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const production = await import("./attemptTempProduction");
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  const now = Date.now() + 30 * 86400000;
  try {
    for (const directory of foreign) {
      expect(() => store.register({ directory, pipelineId: null, launchId: "foreign", retainUntilClose: false, createdAt: 0 })).toThrow("not an owned directory");
      expect(fs.existsSync(path.join(directory, ".delegatus-attempt-owner"))).toBeFalse();
    }
    store.register({ directory: orphan, pipelineId: "missing-lane", launchId: "orphan", retainUntilClose: false, createdAt: now - 2 * 86400000 });
    const report = await sweepAttemptTemps(store, { now: () => now, state: production.attemptTempState, references,
      capBytes: 0, scan: () => ({ ownNamespace: null, processes: [] }) });
    expect(report.removed).toBe(1); expect(fs.existsSync(orphan)).toBeFalse();
    const legacy = await runTempSweep({ NODE_ENV: "test", LLV_TEMP_SWEEP: "on", LLV_TEMP_SWEEP_MAX_AGE_HOURS: "24" },
      { roots: [{ path: root, via: "" }], now: () => now, scan: { ownNamespace: null, processes: [] } });
    expect(legacy?.removed).toEqual([]);
    for (const directory of foreign) expect(fs.readFileSync(path.join(directory, "data"), "utf8")).toBe("foreign");
  } finally { store.close(); }
});

test.each(["due", "upcoming"] as const)("the persisted %s forecast clears after a pin across repeats and a process restart", async timing => {
  const { AttemptTempStore } = await import("./attemptTempRetention");
  const { runAttemptTempSweep } = await import("./attemptTempProduction");
  const { digest } = await import("@/lib/recordedChecks/wire");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "retention-report-pin-")); roots.push(root);
  const priorState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  const now = Date.parse("2026-11-01T00:00:01Z"), clock = spyOn(Date, "now").mockReturnValue(now);
  const pipeline = finishedLane(root, timing === "due" ? "2026-10-25T00:00:00Z" : "2026-10-31T00:00:00Z");
  const expiresAt = Date.parse(pipeline.closedAt!) + 7 * 86400000;
  savePipelines([pipeline]);
  const destination = statePath("evidence", "attempt-temp", digest("report-pin"));
  fs.mkdirSync(destination, { recursive: true });
  plantKeepMarker(path.join(destination, ".delegatus-keep"));
  const store = new AttemptTempStore();
  store.registerCopy({ destination, pipelineId: pipeline.id, launchId: "copy", kind: "lane",
    createdAt: 1, expiresAt, checkedAt: 0, bytes: 4096 });
  store.close();
  const file = statePath("attempt-temp-report.json");
  fs.writeFileSync(file, JSON.stringify({ condition: { mode: "on", overCap: false, failing: false },
    retention: { periodDays: 7, dueBytes: timing === "due" ? 4096 : 0,
      upcomingBytes: timing === "upcoming" ? 4096 : 0, until: expiresAt, partial: false } }));
  try {
    for (let n = 0; n < 2; n++) {
      const report = await runAttemptTempSweep({ scan: () => ({ ownNamespace: null, processes: [] }) },
        { ...process.env, LLV_TEMP_SWEEP: "on" });
      expect(report!.retention).toMatchObject({ dueBytes: 0, upcomingBytes: 0, until: null });
      expect(JSON.parse(fs.readFileSync(file, "utf8")).retention).toEqual(report!.retention);
    }
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "attemptTempRetention.fixture.ts"), "--production-report", String(now + 60001)],
      { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit, error).toBe(0);
    const report = JSON.parse(output.trim().split("\n").at(-1)!);
    expect(JSON.parse(fs.readFileSync(file, "utf8")).retention).toEqual(report.retention);
    expect(fs.existsSync(path.join(destination, ".delegatus-keep"))).toBeTrue();
  } finally { clock.mockRestore(); process.env.LLV_STATE_DIR = priorState; }
});

test("quiet minute ticks refresh CPU metrics without repeating journal lines", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-idle-tick-")); roots.push(root);
  isolateState(root);
  const { runAttemptTempSweep } = await import("./attemptTempProduction");
  const { AttemptTempStore } = await import("./attemptTempRetention");
  const report = statePath("attempt-temp-report.json");
  fs.rmSync(report, { force: true });
  const lines: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  const scan = () => ({ ownNamespace: null, processes: [] });
  // Each call opens its own ledger and keeps nothing in memory, as a restarted helper does.
  const tick = async (env: Record<string, string> = {}) => { lines.length = 0; await runAttemptTempSweep({ scan }, { NODE_ENV: "test", LLV_TEMP_SWEEP: "on", ...env }); return [...lines]; };
  try {
    expect(await tick()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(report, "utf8")).cleanup).toMatchObject({
      sweepCpuSeconds: expect.any(Number), sweepCpuSecondsLastHour: expect.any(Number),
    });
    const held = path.join(root, "llv-stage-held"); fs.mkdirSync(held); fs.writeFileSync(path.join(held, "data"), Buffer.alloc(8192));
    const store = new AttemptTempStore();
    try {
      store.register({ directory: held, pipelineId: "missing-lane", launchId: "held", retainUntilClose: false, createdAt: Date.now() });
      store.measure(held, 8192);
    }
    finally { store.close(); }
    const over = await tick({ LLV_ATTEMPT_TEMP_CAP_BYTES: "0" });
    expect(over).toHaveLength(1); expect(over[0]).toContain("measured bytes over cap");
    expect(JSON.parse(fs.readFileSync(report, "utf8")).condition).toEqual({ mode: "on", overCap: true, failing: false });
    expect(JSON.parse(fs.readFileSync(report, "utf8")).summary).toContain("budget deferred");
    expect(JSON.parse(fs.readFileSync(report, "utf8")).summary).toContain("held by evidence");
    const recovered = await tick();
    expect(recovered).toHaveLength(1); expect(recovered[0]).toContain("0 measured bytes over cap");
    const written = fs.readFileSync(report, "utf8");
    expect(await tick()).toEqual([]);
    expect(await tick()).toEqual([]);
    expect(JSON.parse(fs.readFileSync(report, "utf8")).cleanup.sweepCpuSeconds).toBeGreaterThanOrEqual(0);
    expect(written).toContain("sweepCpuSecondsLastHour");
  } finally { log.mockRestore(); }
});


test.each(["passed", "failed", "needs_decision", "skipped", "committing"] as const)("production authority handles %s and holds declared evidence until close", async state => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-production-state-")); roots.push(root);
  const role = { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } as const;
  const pipeline = buildPipeline({ id: "state-lane", task: "Temp authority", project: "fixture", repoDir: path.join(root, "repo"),
    stages: [{ id: "build", kind: "run", prompt: "Fixture", next: null, effectiveRole: role }],
    srcPath: null, srcConversationId: null, now: "2026-10-22T12:00:00Z" });
  pipeline.state = "running";
  pipeline.runs = [{ stageId: "build", attempts: [{ n: 1, state, launchId: "state-launch", effectiveRole: role,
    conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: "2026-10-22T12:00:00Z", completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null }] }];
  fs.mkdirSync(pipeline.worktreeDir!, { recursive: true });
  savePipelines([pipeline]);
  const { attemptTempState } = await import("./attemptTempProduction");
  const owner = { directory: path.join(root, "llv-stage-fixture"), pipelineId: pipeline.id, launchId: "state-launch", retainUntilClose: false, createdAt: 1 };
  expect(await attemptTempState(owner)).toBe("live");
  pipeline.runs[0]!.attempts[0]!.retiredLaunches = [{ launchId: "prior-launch", conversationId: null,
    error: "startup retired", retiredAt: "2026-10-22T12:01:00Z" }]; savePipelines([pipeline]);
  const retiredAt = Date.parse("2026-10-22T12:01:00Z"), dueAt = retiredAt + ATTEMPT_SCRATCH_EXPIRY_OFFSET_MS;
  expect(await attemptScratchAuthority({ ...owner, launchId: "prior-launch" }, undefined, () => dueAt - 1)).toMatchObject({ state: "closed", expiresAt: dueAt });
  expect(await attemptScratchAuthority({ ...owner, launchId: "prior-launch" }, undefined, () => dueAt)).toMatchObject({ state: "expired", expiresAt: dueAt });
  expect(await attemptTempState({ ...owner, launchId: "prior-launch", retainUntilClose: true })).toBe("live");
  expect(await attemptTempState({ ...owner, launchId: "prior-launch", createdAt: retiredAt + 1 })).toBe("live");
  expect(await attemptTempState({ ...owner, launchId: "unrecorded-launch" })).toBe("unknown");
  fs.mkdirSync(path.join(pipeline.worktreeDir!, "nested"), { recursive: true });
  fs.symlinkSync(path.join(owner.directory, "packages"), path.join(pipeline.worktreeDir!, "nested/node_modules"), "dir");
  expect(await attemptTempState(owner)).toBe("live");
  pipeline.stages[0]!.effectiveRole = { ...role, access: "read-only" };
  pipeline.stages[0]!.outputs = ["evidence"]; savePipelines([pipeline]);
  expect(await attemptTempState(owner)).toBe("live");
  expect(await attemptTempState({ ...owner, directory: path.join(root, "llv-stage-config-fixture") })).toBe("live");
  for (const terminal of ["completed", "closed"] as const) {
    if (state !== "committing") pipeline.runs[0]!.attempts[0]!.completedAt = "2026-10-22T12:01:00Z";
    pipeline.state = terminal; pipeline.cursor = null; pipeline.closedAt = "2026-10-22T12:02:00Z"; savePipelines([pipeline]);
    const { attemptTempAuthority } = await import("./attemptTempProduction");
    expect((await attemptTempAuthority(owner, undefined, () => Date.parse("2026-10-22T13:00:00Z"))).state).toBe(state === "committing" ? "live" : "closed");
  }
});


test.each([false, true])("production access gives managed scratch and durable evidence (restricted=%p)", async restricted => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "production-managed-scratch-")); roots.push(root); isolateState(root);
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const { structuredHostAccessPolicy } = await import("./structuredSpawn");
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { admittedAs, lexicalAllowedRoots } = await import("@/lib/artifact/localFile");
  const profile = emptyLaunchProfile(restricted ? { readOnly: true, sandbox: "restricted" } : {});
  const access = materializeStructuredHostAccess(structuredHostAccessPolicy(profile), { ...process.env }, null,
    undefined, { pipelineId: "evidence-lane", launchId: "evidence-launch", retainUntilClose: false });
  const store = new AttemptTempStore();
  try {
    expect(access.env.TMPDIR?.startsWith(statePath("scratch") + path.sep)).toBeTrue();
    expect(store.has(access.scratchDirectory!)).toBeTrue();
    const evidence = statePath("evidence/evidence-lane/frame.png");
    expect(access.env.LLV_EVIDENCE_DIR).toBe(path.dirname(evidence));
    fs.writeFileSync(evidence, "frame");
    const allowed = lexicalAllowedRoots();
    expect(admittedAs(evidence, allowed)).toBe("evidence");
    expect(admittedAs(evidence.replace(".png", ".svg"), allowed)).toBeNull();
    expect(admittedAs(evidence.replace(".png", ".json"), allowed)).toBeNull();
    access.cleanup();
    await sweepAttemptTemps(store, { state: async () => "closed", references, scan: () => ({ ownNamespace: null, processes: [] }) });
    expect(fs.existsSync(access.scratchDirectory!)).toBeFalse();
    await sweepStaleTempDirs({ roots: [{ path: statePath("scratch"), via: "" }], maxAgeMs: 0,
      scan: { ownNamespace: null, processes: [] } });
    expect(fs.readFileSync(evidence, "utf8")).toBe("frame");
  } finally { store.close(); }
});


test.each(process.platform === "win32" ? ["intact", "missing", "operator"] : ["intact", "missing", "operator", "redirected"])("a real agent child requires its managed config proof (%s)", async proof => {
  const { emptyLaunchProfile } = await import("@/lib/accounts/migration/contracts");
  const { structuredHostAccessPolicy } = await import("./structuredSpawn");
  const access = materializeStructuredHostAccess(structuredHostAccessPolicy(emptyLaunchProfile({ sandbox: "full" })), { ...process.env }, null, undefined,
    { pipelineId: null, launchId: "state-child", retainUntilClose: false });
  const env = withAgentConfigSandbox({ NODE_ENV: "test", TMPDIR: access.env.TMPDIR, HOME: access.env.HOME }, access.env);
  try {
    if (proof === "missing") fs.unlinkSync(path.join(access.env.LLV_AGENT_SANDBOX_ROOT!, ".delegatus-attempt-owner"));
    if (proof === "redirected") {
      const config = path.join(access.env.LLV_AGENT_SANDBOX_ROOT!, "config");
      fs.renameSync(config, config + "-saved");
      const outside = path.join(env.HOME!, ".config"); fs.mkdirSync(outside, { recursive: true });
      fs.symlinkSync(outside, config, "dir");
    }
    const child = Bun.spawn([process.execPath, "-e", `
      const ownership = await import(${JSON.stringify(path.join(import.meta.dir, "../stateOwnership.ts"))});
      ownership.setStateOwnershipPathsForTests({home: process.env.HOME, tempRoots: []});
      const { stateDir } = await import(${JSON.stringify(path.join(import.meta.dir, "../configDir.ts"))});
      const { assertStateStartupMutation } = await import(${JSON.stringify(path.join(import.meta.dir, "../stateOwnership.ts"))});
      const directory = ${proof === "operator" ? 'require("node:path").join(process.env.HOME, ".config/delegatus/state")' : 'stateDir()'};
      assertStateStartupMutation(directory, "fixture startup");
      console.log(directory);
    `], { env, stdout: "pipe", stderr: "pipe" });
    const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (proof === "intact") {
      expect({ code, error }).toEqual({ code: 0, error: "" });
      expect(out.trim()).toBe(env.LLV_STATE_DIR!);
    } else {
      expect(code).not.toBe(0); expect(error).toContain(proof === "operator" ? "StateStartupMutationRefused" : "OperatorStateUnderTestError"); expect(out).toBe("");
    }
  } finally { access.cleanup(); }
});


test.each(["closed", "completed"] as const)("an absent open-lane checkout holds scratch until the lane is %s and its consumer exits", async terminal => {
  const { AttemptTempStore, sweepAttemptTemps } = await import("./attemptTempRetention");
  const { attemptTempState } = await import("./attemptTempProduction");
  const { RepositoryLinkInventory } = await import("./attemptTempFilesystem");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-absent-lane-")); roots.push(root);
  const role = { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } as const;
  const pipeline = buildPipeline({ id: "absent-lane", task: "Checkout lifetime", project: "fixture", repoDir: root,
    stages: [{ id: "build", kind: "run", prompt: "Fixture", next: null, effectiveRole: role }],
    srcPath: null, srcConversationId: null, now: "2026-10-22T12:00:00Z" });
  pipeline.state = "running";
  pipeline.runs = [{ stageId: "build", attempts: [{ n: 1, state: "passed", launchId: "absent-launch", effectiveRole: role,
    conversationId: "fixture", sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: "2026-10-22T12:00:00Z", completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null }] }];
  const repository = pipeline.worktreeDir!; roots.push(repository);
  savePipelines([pipeline]);
  const directory = path.join(root, "llv-stage-absent"); fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "payload"), "keep");
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  store.register({ directory, pipelineId: pipeline.id, launchId: "absent-launch", retainUntilClose: false, createdAt: 1 });
  let now = 1000;
  const processes: ProcessScan["processes"] = [];
  const sweep = () => sweepAttemptTemps(store, { now: () => now, maxRoots: 1, state: attemptTempState, references,
    scan: () => ({ ownNamespace: null, processes }) });
  try {
    const owner = store.owner(directory)!;
    expect(await attemptTempState(owner)).toBe("live");
    expect(await sweep()).toMatchObject({ removed: 0, held: 1, errors: 0 });
    expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("keep");
    // Closing a lane releases its own missing-checkout hold. A separate live
    // consumer still owns its link even after the producer lane closes.
    fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
    fs.symlinkSync(directory, path.join(repository, "dependency"), "dir");
    processes.push({ pid: 42, namespace: null, stamped: false, cwd: repository, paths: [repository] });
    now += 60001;
    expect(await sweep()).toMatchObject({ removed: 0, liveHeld: 1, errors: 0 });
    pipeline.runs[0]!.attempts[0]!.completedAt = "2026-10-22T12:01:00Z";
    pipeline.state = terminal; pipeline.cursor = null; pipeline.closedAt = "2026-10-22T12:02:00Z"; savePipelines([pipeline]);
    now += 60001;
    expect(await sweep()).toMatchObject({ removed: 0, liveHeld: 1, errors: 0 });
    // The next sweep owns a fresh inventory. No vanished consumer entry or
    // missing terminal checkout survives as a permanent negative-cache hold.
    processes.length = 0; fs.rmSync(repository, { recursive: true });
    const { attemptTempAuthority } = await import("./attemptTempProduction");
    expect((await attemptTempAuthority(owner, new RepositoryLinkInventory(), () => Date.parse("2026-10-22T13:00:00Z"))).state).toBe("closed");
    now += 60001;
    expect(await sweep()).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(directory)).toBeFalse();
  } finally { store.close(); }
});
