import { Database } from "bun:sqlite";
import { plantKeepMarker, removeKeepMarkers } from "./keepMarker.testSupport";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { attemptTempJournalPath } from "@/lib/tempSweep";
import { statePath } from "@/lib/configDir";
import { appendCleanerErrors, cleanerJournal, cleanerJournalFile, createCleanerJournal, diskCleanerReportsFile } from "@/lib/cleaner/diskJournal";
import { diskCleanerSignals, recordDiskCleanerReport } from "@/lib/cleaner/diskReport";
import { openTaskReferencesEvidence } from "@/lib/cleaner/evidenceReferences";
import { seatTickSignalVersion } from "@/lib/monitor/seatTick";
import { createTask } from "@/lib/tasks/commands";
import { saveTasks } from "@/lib/tasks/store";
import { TemporaryDataStore, type TemporaryDataCandidate } from "./temporaryDataStore";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";
import { withAttemptTempDeadline, sweepMonotonicNow } from "./attemptTempDeadline";
import { sweepTemporaryData, temporaryDataProtection, TEMPORARY_DATA_RETENTION_MS as WEEK, type TemporaryDataPorts } from "./temporaryDataRetention";

const roots: string[] = [], stores: TemporaryDataStore[] = [];
const NOW = Date.UTC(2035, 0, 15);
const fixturePass = (label: string) => createHash("sha256").update(label).digest("hex").slice(0, 36);
afterEach(() => { removeKeepMarkers(); for (const store of stores.splice(0)) store.close(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture(directory = true, cleaner = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "temporary-retention-")); roots.push(root);
  const scope = path.join(root, cleaner ? "state" : "", "evidence"), candidate = path.join(scope, "lane", directory ? "captures" : "capture.png");
  fs.mkdirSync(path.dirname(candidate), { recursive: true });
  if (directory) { fs.mkdirSync(candidate); fs.writeFileSync(path.join(candidate, "screen.png"), "capture"); }
  else fs.writeFileSync(candidate, "capture");
  const store = new TemporaryDataStore(path.join(root, "retention.sqlite")); stores.push(store);
  const stat = fs.lstatSync(candidate);
  const row: TemporaryDataCandidate = { directory: candidate, scope, kind: "lane-evidence", owner: "lane-fixture", identity: `${stat.dev}:${stat.ino}`,
    adoptedAt: NOW - WEEK - 1, checkedAt: 0, bytes: 0, reason: "fixture" };
  store.register(row);
  const ports: TemporaryDataPorts = { now: () => NOW, mounts: () => [], claim: async () => () => {},
    authority: async () => ({ expiresAt: NOW - 1, reason: "young", revision: "one", current: () => true }), references: async () => true };
  return { root, store, row, ports };
}

test("unrelated state writes during every evidence check allow expired captures to retire", async () => {
  const { root, row, store, ports } = fixture();
  const prior = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  try {
    saveTasks([], statePath("tasks.json"));
    const writer = new Database(statePath("state.sqlite"));
    try {
      writer.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL; CREATE TABLE heartbeat (beat INTEGER)");
      // Drive a second connection on every read, including inside the final
      // mutation check. A timer alone can miss that synchronous interval.
      const remove = fs.promises.rm;
      let refusal = "removal never dispatched";
      const spy = spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
        if (String(target).includes(".delegatus-trash-")) {
          try { writer.exec("INSERT INTO heartbeat VALUES (2)"); refusal = "write succeeded"; }
          catch (error) { refusal = String(error); }
          // The slot must already be free when native removal yields.
          await Promise.resolve();
          writer.exec("INSERT INTO heartbeat VALUES (1)");
        }
        return remove(target, options);
      });
      const result = await sweepTemporaryData(store, { ...ports, taskReferences: (...args) => {
        writer.exec("INSERT INTO heartbeat VALUES (1)");
        return openTaskReferencesEvidence(...args);
      } }).finally(() => spy.mockRestore());
      expect(result, JSON.stringify(result.kept)).toMatchObject({ removed: 1, errors: 0 });
      expect(refusal).toMatch(/locked|busy/i);
      expect(writer.query<{ writes: number }, []>("SELECT COUNT(*) AS writes FROM heartbeat").get()!.writes).toBeGreaterThan(4);
      expect(fs.existsSync(row.directory)).toBeFalse();
    } finally { writer.close(); }
  } finally { if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior; }
});

test("an unreadable state database keeps the capture intact", async () => {
  const { root, row, store, ports } = fixture();
  const prior = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(root, "state");
  try {
    fs.mkdirSync(statePath("state.sqlite"), { recursive: true });
    const result = await sweepTemporaryData(store, { ...ports, taskReferences: openTaskReferencesEvidence });
    expect(result.removed).toBe(0);
    expect(fs.readFileSync(path.join(row.directory, "screen.png"), "utf8")).toBe("capture");
  } finally { if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior; }
});

test("an exhausted parent admits no evidence row and leaves the due page untouched", async () => {
  const { row, store, ports } = fixture();
  const result = await withAttemptTempDeadline(sweepMonotonicNow(), () => sweepTemporaryData(store, ports));
  expect(result).toMatchObject({ checked: 0, deferred: 1, removed: 0, errors: 0 });
  expect(store.due(NOW)[0]?.directory).toBe(row.directory);
  expect(fs.existsSync(row.directory)).toBeTrue();
});

test("an interrupted reference check rotates just its row and resumes behind untouched evidence", async () => {
  const { row, store, ports } = fixture();
  const other = row.directory + "-second";
  fs.cpSync(row.directory, other, { recursive: true });
  const stat = fs.lstatSync(other);
  store.register({ ...row, directory: other, identity: String(stat.dev) + ":" + stat.ino });
  let paused = false;
  const result = await withAttemptTempDeadline(sweepMonotonicNow() + 30000, () => sweepTemporaryData(store, {
    ...ports, references: async () => { paused = true; throw new AttemptTempBudgetDeferred("tick deadline exhausted"); },
  }), () => paused);
  expect(result).toMatchObject({ checked: 1, deferred: 2, removed: 0, errors: 0 });
  expect(store.due(NOW).map(r => r.directory)).toEqual([other]);
  expect(fs.existsSync(row.directory)).toBeTrue();
  expect(fs.existsSync(other)).toBeTrue();
  const next = await sweepTemporaryData(store, { ...ports, mode: "dry-run" });
  expect(next).toMatchObject({ checked: 1, wouldRemove: 1, removed: 0 });
});

test("Cleaner applies the seven-day tree-age guard to ownerless copies before and after quarantine", async () => {
  for (const age of [WEEK - 1, WEEK + 1]) {
    const f = fixture(), priorState = process.env.LLV_STATE_DIR;
    process.env.LLV_STATE_DIR = path.join(f.root, "state");
    try {
      const scope = statePath("evidence"), directory = path.join(scope, "copy-ownerless-fixture");
      fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(path.join(directory, "screen.png"), "capture");
      const timestamp = new Date(NOW - age), stat = fs.lstatSync(directory);
      fs.utimesSync(directory, timestamp, timestamp);
      fs.utimesSync(path.join(directory, "screen.png"), timestamp, timestamp);
      const row = { ...f.row, directory, scope, kind: "ownerless-copy" as const, identity: `${stat.dev}:${stat.ino}` };
      f.store.register(row);
      const journal: string[] = [];
      f.ports.cleaner = { id: fixturePass("ownerless-copy"), allowed: () => true,
        journal: phase => journal.push(phase), processClear: () => true };
      f.ports.mode = "on";
      const report = await sweepTemporaryData(f.store, f.ports);
      if (age < WEEK) {
        expect(fs.existsSync(directory)).toBeTrue();
        expect(journal).toEqual([]);
        expect(report.removed).toBe(0);
      } else {
        expect(fs.existsSync(directory), JSON.stringify({ report, journal })).toBeFalse();
        expect(journal).toEqual(["intent", "removed"]);
      }
    } finally { if (priorState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = priorState; }
  }
});

test.each(["indirect-tree", "identity-changed", "keep-marker"])("a Cleaner pass keeps a candidate held for %s with that reason and no error", async reason => {
  const f = fixture(true, true), prior = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(f.root, "state");
  try {
    if (reason === "indirect-tree") fs.symlinkSync(path.join(f.root, "elsewhere"), path.join(f.row.directory, "link"));
    else if (reason === "keep-marker") plantKeepMarker(path.join(f.row.directory, ".delegatus-keep"), "hold");
    else { fs.renameSync(f.row.directory, f.row.directory + "-original"); fs.mkdirSync(f.row.directory); }
    const pass = fixturePass(reason);
    createCleanerJournal(pass);
    f.store.record(f.row.directory, 0, 0, "fixture");
    const database = new TemporaryDataStore(f.store.filename); stores.push(database);
    const row = { ...f.row, scope: statePath("evidence"), directory: statePath("evidence", "lane", "captures") };
    fs.mkdirSync(path.dirname(row.directory), { recursive: true });
    fs.renameSync(f.row.directory, row.directory);
    const stat = fs.lstatSync(row.directory);
    database.forget(f.row.directory);
    database.register({ ...row, identity: reason === "identity-changed" ? f.row.identity : `${stat.dev}:${stat.ino}` });
    const report = await sweepTemporaryData(database, { ...f.ports, mode: "on",
      cleaner: { id: pass, allowed: () => true, journal: cleanerJournal(pass, "evidence"), processClear: () => true } });
    expect(report).toMatchObject({ checked: 1, removed: 0, errors: 0, kept: { [reason]: 1 } });
    expect(report.keptRows).toEqual([expect.objectContaining({ path: row.directory, reason })]);
    expect(fs.existsSync(row.directory)).toBeTrue();
  } finally { if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior; }
});

async function runRecovery(f: ReturnType<typeof fixture>, mode: string, time: number, pass?: string) {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "temporaryDataRetention.fixture.ts"), f.store.filename, mode, String(time),
    ...(pass ? [pass] : [])], { stdout: "pipe", stderr: "pipe" });
  const [output, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(await child.exited, error).toBe(0);
  return output;
}

test.each(["initial-path", "quarantined-url", "dispatch-url"] as const)("symlink followed by parent traversal protects open-task evidence at %s", async edge => {
  const f = fixture(true, true), prior = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(f.root, "state");
  try {
    const alias = path.join(f.root, "shortcut"), child = path.join(f.row.directory, "nested");
    fs.mkdirSync(child);
    const inode = fs.statSync(f.row.directory).ino, previousTarget = path.join(f.root, "unrelated");
    fs.mkdirSync(previousTarget);
    fs.symlinkSync(edge === "initial-path" ? child : previousTarget, alias);
    let linkReady = edge === "initial-path", linkHeld = false;
    const retarget = (target: string) => {
      fs.unlinkSync(alias); fs.symlinkSync(path.join(target, "nested"), alias);
      expect(fs.readFileSync(`${alias}/../screen.png`, "utf8")).toBe("capture");
      linkReady = true;
    };
    const details = edge === "initial-path" ? `See ${alias}/../screen.png` : `See [capture](file://${alias}/../screen.png)`;
    const task = createTask([], { project: "fixture", text: "Review the capture", placement: "unplaced", details }, [],
      { id: () => "alias-traversal-task", now: () => new Date(NOW).toISOString() });
    if (!task.ok) throw new Error(task.error);
    saveTasks(task.tasks, statePath("tasks.json"));
    let sawQuarantine = false, finalReads = 0;
    const pass = fixturePass("evidence-traversal");
    createCleanerJournal(pass);
    const report = await sweepTemporaryData(f.store, { ...f.ports, taskReferences: (row, authority, current) => {
      const held = openTaskReferencesEvidence(row, authority, current);
      if (linkReady && (edge === "initial-path" || current !== row.directory)) linkHeld ||= held;
      return held;
    },
      cleaner: { id: pass, allowed: () => true, journal: cleanerJournal(pass, "evidence"), processClear: (original, current) => {
        if (edge === "dispatch-url" && current !== original && ++finalReads === 3) retarget(current);
        return true;
      } },
      references: async (row, current) => {
        if (current !== row.directory) {
          sawQuarantine = true;
          if (edge === "quarantined-url") retarget(current);
        }
        return true;
      },
    });
    expect(report).toMatchObject({ removed: 0, errors: 0 });
    expect(sawQuarantine).toBe(edge !== "initial-path");
    if (edge === "dispatch-url") expect(finalReads).toBe(3);
    expect(linkHeld).toBeTrue();
    expect(fs.statSync(f.row.directory).ino).toBe(inode);
    expect(fs.readFileSync(path.join(f.row.directory, "screen.png"), "utf8")).toBe("capture");
    expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
  } finally {
    if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
  }
});

test.each([true, false])("evidence replay retries a failed report read across process exits (directory=%s)", async directory => {
  const f = fixture(directory, true), prior = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = path.join(f.root, "state");
  try {
    const owner = fixturePass("evidence-replay-owner"), successor = fixturePass("evidence-replay-successor");
    const project = "fixture-evidence", seat = { conversationId: "evidence-seat", seatEpoch: 1 };
    createCleanerJournal(owner); createCleanerJournal(successor);
    expect(await runRecovery(f, "cleaner-crash", NOW, owner)).toBe("quarantined\n");
    const journal = attemptTempJournalPath(f.row.directory);
    const intent = JSON.parse(fs.readFileSync(cleanerJournalFile(owner), "utf8").trim());
    expect(JSON.parse(fs.readFileSync(journal, "utf8")).cleaner).toEqual({ passId: owner, proof: intent.proof, bytes: intent.bytes });
    const diagnostic = { number: 1, operation: "evidence retention", path: "fixture/other", reason: "fixture inspection failed" };
    await appendCleanerErrors(owner, [diagnostic], NOW);
    await recordDiskCleanerReport({ id: owner, project, episode: null, mode: "on", startedAt: 1, before: [], errors: 1,
      finished: { at: 2, after: [], removed: { "attempt-temp": 0, release: 0, evidence: 0 }, kept: [], uncertain: 1, errors: 1,
        missingErrorDetails: 0, journalHasErrorDetails: true, incomplete: true } });
    const original = (await diskCleanerSignals(project))[0]!;
    const reference = `Журнал disk-cleaner/${owner}.ndjson`;
    expect(original.label).toContain(reference);
    const archiveBefore = fs.readFileSync(diskCleanerReportsFile(), "utf8");
    const trash = trashOf(f);
    const failed = JSON.parse(await runRecovery(f, "cleaner-report-emfile", NOW + 60001, successor));
    expect(failed).toMatchObject({ checked: 1, removed: 0, errors: 1,
      kept: { "Reconcile Cleaner report: Read pass journal: fixture report journal open failed: EMFILE": 1 } });
    expect(fs.existsSync(journal)).toBeTrue();
    expect(fs.existsSync(trash)).toBeFalse();
    expect(fs.existsSync(f.row.directory)).toBeFalse();
    expect(f.store.get(f.row.directory)).not.toBeNull();
    expect(fs.readFileSync(diskCleanerReportsFile(), "utf8")).toBe(archiveBefore);
    expect(await diskCleanerSignals(project)).toEqual([original]);
    const audit = fs.readFileSync(cleanerJournalFile(owner), "utf8");
    expect(audit.split("\n").filter(line => line.trim()).map(line => JSON.parse(line))).toEqual([
      intent, { phase: "error", ...diagnostic, at: new Date(NOW).toISOString() },
      { ...intent, phase: "removed", at: expect.any(String) },
    ]);
    await diskCleanerSignals(project, [seatTickSignalVersion(original, seat)], seat);

    expect(await runRecovery(f, "cleaner-recover-after-audit", NOW + 120002, successor)).toBe("removed\n");
    expect(fs.existsSync(journal)).toBeTrue();
    expect(fs.existsSync(trash)).toBeFalse();
    expect(fs.readFileSync(cleanerJournalFile(successor), "utf8")).toBe("");
    expect(fs.readFileSync(cleanerJournalFile(owner), "utf8")).toBe(audit);
    const reports = fs.readFileSync(diskCleanerReportsFile(), "utf8");
    expect(JSON.parse(reports)[0].finished).toMatchObject({ uncertain: 0, errors: 1, missingErrorDetails: 0,
      removedCount: 1, removed: { evidence: intent.bytes } });
    const corrected = await diskCleanerSignals(project);
    expect(corrected).toHaveLength(1);
    expect(corrected[0]!.label).toContain(reference);
    await diskCleanerSignals(project, [seatTickSignalVersion(corrected[0]!, seat)], seat);

    expect(JSON.parse(await runRecovery(f, "recover", NOW + 180003))).toMatchObject({ checked: 1, errors: 0 });
    expect(fs.existsSync(journal)).toBeFalse();
    expect(f.store.get(f.row.directory)).toBeNull();
    expect(await diskCleanerSignals(project)).toEqual([]);
    expect(fs.readFileSync(cleanerJournalFile(owner), "utf8")).toBe(audit);
    expect(fs.readFileSync(diskCleanerReportsFile(), "utf8")).toBe(reports);
  } finally {
    if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
  }
});

function trashOf(f: ReturnType<typeof fixture>) {
  return (JSON.parse(fs.readFileSync(attemptTempJournalPath(f.row.directory), "utf8")) as { trash: string }).trash;
}

for (const replay of [false, true]) {
  for (const mode of [0o555, 0o600]) {
    test(`permission hold restores the owner path (mode=${mode.toString(8)}, replay=${replay})`, async () => {
      const f = fixture(), inode = fs.lstatSync(f.row.directory).ino;
      const cache = path.join(f.row.directory, "gomod");
      fs.mkdirSync(cache); fs.writeFileSync(path.join(cache, "module"), "retained module");
      let target = f.row.directory;
      if (replay) {
        expect(await runRecovery(f, "crash", NOW)).toBe("quarantined\n");
        target = trashOf(f);
      }
      fs.chmodSync(path.join(target, "gomod"), mode);
      try {
        // Reproduce a legacy native-removal failure with its real intent left
        // behind, then recover in a new process with a reopened ledger.
        if (replay) await expect(fs.promises.rm(target, { recursive: true, force: true })).rejects.toMatchObject({ code: "EACCES" });
        for (const time of [NOW + 60001, NOW + 120002]) {
          const report = JSON.parse(await runRecovery(f, "recover", time));
          expect(report).toMatchObject({ checked: 1, removed: 0, kept: { "permission-repair-needed": 1 } });
          expect(fs.lstatSync(f.row.directory).ino).toBe(inode);
          expect(fs.statSync(cache).mode & 0o777).toBe(mode);
          // Reading a child of a directory without search permission must wait
          // until the test restores that permission in its cleanup.
          if (mode === 0o555) expect(fs.readFileSync(path.join(cache, "module"), "utf8")).toBe("retained module");
          expect(f.store.get(f.row.directory)?.reason).toBe("permission-repair-needed");
          expect(fs.readdirSync(path.dirname(f.row.directory)).filter(name => name.startsWith(".delegatus-trash-") || name.startsWith(".delegatus-sweep-"))).toEqual([]);
        }
      } finally {
        for (const current of new Set([target, f.row.directory, ...(fs.existsSync(attemptTempJournalPath(f.row.directory)) ? [trashOf(f)] : [])])) {
          if (fs.existsSync(path.join(current, "gomod"))) fs.chmodSync(path.join(current, "gomod"), 0o755);
        }
      }
      expect(fs.readFileSync(path.join(cache, "module"), "utf8")).toBe("retained module");
      expect(JSON.parse(await runRecovery(f, "recover", NOW + 180003))).toMatchObject({ removed: 1, errors: 0 });
      expect(f.store.get(f.row.directory)).toBeNull();
    });
  }
}

test.each([true, false])("crash after durable intent before rename recovers (directory=%s)", async directory => {
  const f = fixture(directory), inode = fs.lstatSync(f.row.directory).ino;
  expect(await runRecovery(f, "crash-before-rename", NOW)).toBe("intent-written\n");
  expect(fs.lstatSync(f.row.directory).ino).toBe(inode);
  const trash = trashOf(f);
  expect(fs.existsSync(trash)).toBeFalse();
  expect(JSON.parse(await runRecovery(f, "recover", NOW + 60001))).toMatchObject({ removed: 1, errors: 0 });
  expect(JSON.parse(await runRecovery(f, "recover", NOW + 120002))).toMatchObject({ checked: 0, removed: 0, errors: 0 });
  expect(fs.existsSync(f.row.directory)).toBeFalse();
  expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
  expect(f.store.get(f.row.directory)).toBeNull();
});

test("preservation written during downtime restores the quarantined owner path", async () => {
  const f = fixture(), inode = fs.lstatSync(f.row.directory).ino;
  expect(await runRecovery(f, "crash", NOW)).toBe("quarantined\n");
  const trash = trashOf(f), backup = "only preservation record\n";
  fs.writeFileSync(path.join(trash, "worktree-backup.json"), backup);
  for (const time of [NOW + 60001, NOW + 120002]) {
    expect(JSON.parse(await runRecovery(f, "recover", time))).toMatchObject({ removed: 0, errors: 1, kept: { "preservation-record": 1 } });
    expect(fs.lstatSync(f.row.directory).ino).toBe(inode);
    expect(fs.readFileSync(path.join(f.row.directory, "screen.png"), "utf8")).toBe("capture");
    expect(fs.readFileSync(path.join(f.row.directory, "worktree-backup.json"), "utf8")).toBe(backup);
    expect(fs.existsSync(trash)).toBeFalse();
    expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
  }
  fs.unlinkSync(path.join(f.row.directory, "worktree-backup.json"));
  expect(JSON.parse(await runRecovery(f, "recover", NOW + 180003))).toMatchObject({ removed: 1, errors: 0 });
  expect(f.store.get(f.row.directory)).toBeNull();
});

test("an open task discovered after restart restores its linked capture from quarantine", async () => {
  const f = fixture(), source = path.join(f.row.directory, "screen.png");
  const alias = path.join(f.root, "task-evidence-alias"); fs.symlinkSync(f.row.directory, alias, "dir");
  expect(await runRecovery(f, "crash", NOW)).toBe("quarantined\n");
  expect(() => fs.readFileSync(path.join(alias, "screen.png"), "utf8")).toThrow();
  const result = JSON.parse(await runRecovery(f, "task-held", NOW + 60001));
  expect(result).toMatchObject({ removed: 0, kept: { "referenced by an open task": 1 } });
  expect(fs.readFileSync(source, "utf8")).toBe("capture");
  expect(fs.readFileSync(path.join(alias, "screen.png"), "utf8")).toBe("capture");
  expect(f.store.get(f.row.directory)?.reason).toBe("referenced by an open task");
});

for (const directory of [true, false]) {
  test(`a refusal thrown after quarantine restores before releasing the claim (directory=${directory})`, async () => {
    const f = fixture(directory), inode = fs.lstatSync(f.row.directory).ino;
    let calls = 0, released = false;
    const report = await sweepTemporaryData(f.store, { ...f.ports,
      references: async () => { if (++calls === 2) throw new Error("references-unavailable"); return true; },
      claim: async () => () => {
        expect(fs.lstatSync(f.row.directory).ino).toBe(inode);
        expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
        released = true;
      },
    });
    expect(calls).toBe(2); expect(released).toBeTrue();
    expect(report).toMatchObject({ removed: 0, errors: 1, kept: { "references-unavailable": 1 } });
    expect(JSON.parse(await runRecovery(f, "recover", NOW + 60001))).toMatchObject({ removed: 1, errors: 0 });
  });

  for (const mode of ["crash-before-rename", "crash"]) {
    test(`dry-run preserves the ${mode} intent (directory=${directory})`, async () => {
      const f = fixture(directory);
      await runRecovery(f, mode, NOW);
      const journal = attemptTempJournalPath(f.row.directory), before = fs.readFileSync(journal, "utf8");
      const target = mode === "crash" ? trashOf(f) : f.row.directory, inode = fs.lstatSync(target).ino;
      const report = await sweepTemporaryData(f.store, { ...f.ports, now: () => NOW + 60001, mode: "dry-run",
        claim: async () => { throw new Error("dry-run claimed"); },
      });
      expect(report.removed).toBe(0);
      expect(fs.lstatSync(target).ino).toBe(inode);
      expect(fs.readFileSync(journal, "utf8")).toBe(before);
    });
  }

  test(`replay leaves a replaced trash identity and its journal untouched (directory=${directory})`, async () => {
    const f = fixture(directory);
    await runRecovery(f, "crash", NOW);
    const trash = trashOf(f), journal = attemptTempJournalPath(f.row.directory), before = fs.readFileSync(journal, "utf8");
    fs.renameSync(trash, trash + "-original");
    fs.writeFileSync(trash, "replacement");
    for (const time of [NOW + 60001, NOW + 120002]) {
      expect(JSON.parse(await runRecovery(f, "recover", time)).removed).toBe(0);
      expect(fs.existsSync(f.row.directory)).toBeFalse();
      expect(fs.readFileSync(trash, "utf8")).toBe("replacement");
      expect(fs.readFileSync(directory ? path.join(trash + "-original", "screen.png") : trash + "-original", "utf8")).toBe("capture");
      expect(fs.readFileSync(journal, "utf8")).toBe(before);
    }
  });

  for (const mode of ["references-held", "references-error", "authority-error"]) {
    test(`replay restores pre-dispatch ${mode} and later retires (directory=${directory})`, async () => {
      const f = fixture(directory), inode = fs.lstatSync(f.row.directory).ino;
      expect(await runRecovery(f, "crash", NOW)).toBe("quarantined\n");
      const trash = trashOf(f), reason = mode === "references-held" ? "live-reference" : mode === "references-error" ? "references-unavailable" : "authority-unavailable";
      for (const time of [NOW + 60001, NOW + 120002]) {
        expect(JSON.parse(await runRecovery(f, mode, time))).toMatchObject({ removed: 0, errors: mode === "references-held" ? 0 : 1, kept: { [reason]: 1 } });
        expect(fs.lstatSync(f.row.directory).ino).toBe(inode);
        expect(fs.readFileSync(directory ? path.join(f.row.directory, "screen.png") : f.row.directory, "utf8")).toBe("capture");
        expect(fs.existsSync(trash)).toBeFalse();
        expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
      }
      expect(JSON.parse(await runRecovery(f, "recover", NOW + 180003))).toMatchObject({ removed: 1, errors: 0 });
    });
  }

  test(`a crash after restoration completes intent cancellation (directory=${directory})`, async () => {
    const f = fixture(directory), inode = fs.lstatSync(f.row.directory).ino;
    expect(await runRecovery(f, "crash", NOW)).toBe("quarantined\n");
    expect(await runRecovery(f, "crash-after-restore", NOW + 60001)).toBe("restored\n");
    expect(fs.lstatSync(f.row.directory).ino).toBe(inode);
    expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeTrue();
    expect(JSON.parse(await runRecovery(f, "recover", NOW + 120002))).toMatchObject({ removed: 1, errors: 0 });
    expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
  });

  for (const control of ["replacement", "preservation", "binding", "both-paths"]) {
    test(`pre-rename recovery preserves ${control} (directory=${directory})`, async () => {
      const f = fixture(directory);
      expect(await runRecovery(f, "crash-before-rename", NOW)).toBe("intent-written\n");
      const journal = attemptTempJournalPath(f.row.directory), trash = trashOf(f), before = fs.readFileSync(journal, "utf8");
      if (control === "replacement") {
        fs.renameSync(f.row.directory, f.row.directory + "-original");
        if (directory) { fs.mkdirSync(f.row.directory); fs.writeFileSync(path.join(f.row.directory, "screen.png"), "replacement"); }
        else fs.writeFileSync(f.row.directory, "replacement");
      } else if (control === "preservation") plantKeepMarker(path.join(f.row.scope, ".delegatus-keep"), "hold");
      else if (control === "binding") fs.writeFileSync(journal, JSON.stringify({ ...JSON.parse(before), identity: "changed" }));
      else fs.writeFileSync(trash, "conflicting trash");
      const expectedJournal = fs.readFileSync(journal, "utf8"), inode = fs.lstatSync(f.row.directory).ino;
      for (const time of [NOW + 60001, NOW + 120002]) {
        const report = JSON.parse(await runRecovery(f, "recover", time));
        expect(report.removed).toBe(0); expect(report.errors).toBe(1);
        expect(fs.lstatSync(f.row.directory).ino).toBe(inode);
        expect(fs.readFileSync(directory ? path.join(f.row.directory, "screen.png") : f.row.directory, "utf8")).toBe(control === "replacement" ? "replacement" : "capture");
        if (control === "preservation") {
          expect(report.kept["keep-marker"]).toBe(1);
          expect(fs.existsSync(journal)).toBeFalse();
        } else expect(fs.readFileSync(journal, "utf8")).toBe(expectedJournal);
      }
      if (control === "preservation") {
        removeKeepMarkers();
        expect(JSON.parse(await runRecovery(f, "recover", NOW + 180003))).toMatchObject({ removed: 1, errors: 0 });
      }
    });
  }
}

test.each([false, true])("a native removal failure retains partial-removal custody until replay (replay=%s)", async replay => {
  const f = fixture(), remove = fs.promises.rm;
  if (replay) await runRecovery(f, "crash", NOW);
  let trash = "";
  const spy = spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
    if (String(target).includes(".delegatus-trash-")) {
      trash = String(target); fs.unlinkSync(path.join(trash, "screen.png"));
      throw new Error("native-removal-interrupted");
    }
    return remove(target, options);
  });
  try {
    expect(await sweepTemporaryData(f.store, { ...f.ports, now: () => NOW + (replay ? 60001 : 0) })).toMatchObject({ removed: 0, errors: 1, kept: { "native-removal-interrupted": 1 } });
    expect(fs.existsSync(f.row.directory)).toBeFalse();
    expect(fs.existsSync(trash)).toBeTrue();
    expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeTrue();
  } finally { spy.mockRestore(); }
  expect(JSON.parse(await runRecovery(f, "recover", NOW + 120002))).toMatchObject({ removed: 1, errors: 0 });
  expect(fs.existsSync(trash)).toBeFalse();
  expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
});

test.each([true, false])("expired evidence is removed through a journal (directory=%s)", async directory => {
  const f = fixture(directory);
  const report = await sweepTemporaryData(f.store, f.ports);
  expect(report.removed).toBe(1); expect(report.removedBytes).toBeGreaterThan(0);
  expect(fs.existsSync(f.row.directory)).toBeFalse(); expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
  expect(f.store.get(f.row.directory)).toBeNull();
});

test.each([true, false])("dry-run leaves every candidate and journal untouched (directory=%s)", async directory => {
  const f = fixture(directory), before = fs.lstatSync(f.row.directory);
  const report = await sweepTemporaryData(f.store, { ...f.ports, mode: "dry-run", claim: async () => { throw new Error("dry-run claimed"); } });
  expect(report.wouldRemove).toBe(1); expect(report.removed).toBe(0);
  expect(fs.lstatSync(f.row.directory).ino).toBe(before.ino); expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
});

test.each(["young", "open-lane", "owner-missing"])("%s authority retains evidence", async reason => {
  const f = fixture();
  const report = await sweepTemporaryData(f.store, { ...f.ports, authority: async () => ({ expiresAt: reason === "young" ? NOW + 1 : null, reason, revision: "one", current: () => true }) });
  expect(report.removed).toBe(0); expect(report.kept[reason]).toBe(1); expect(fs.existsSync(f.row.directory)).toBeTrue();
});

test.each(["ancestor", "descendant"])("a %s keep marker retains evidence", async where => {
  const f = fixture(); plantKeepMarker(path.join(where === "ancestor" ? path.dirname(f.row.directory) : f.row.directory, ".delegatus-keep"), "keep");
  const report = await sweepTemporaryData(f.store, f.ports);
  expect(report.removed).toBe(0); expect(report.kept["keep-marker"]).toBe(1);
});

test.each(["worktree", "worktree-backup.json", "bundles", ".git"])("%s preservation survives", async name => {
  const f = fixture(); fs.writeFileSync(path.join(f.row.directory, name), "only copy");
  const report = await sweepTemporaryData(f.store, f.ports);
  expect(report.removed).toBe(0); expect(report.kept["preservation-record"]).toBe(1);
  expect(fs.readFileSync(path.join(f.row.directory, name), "utf8")).toBe("only copy");
});

test("an embedded lifecycle journal keeps its containing candidate", async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.row.directory, `.delegatus-sweep-${"b".repeat(64)}.json`), "recovery owner");
  const report = await sweepTemporaryData(f.store, f.ports);
  expect(report.removed).toBe(0); expect(report.kept["lifecycle-control"]).toBe(1);
  expect(fs.existsSync(f.row.directory)).toBeTrue();
});

test.each(["claim", "initial-authority", "references", "dispatch-authority"])("revocation at %s prevents removal", async seam => {
  const f = fixture(); let allowed = true, authorities = 0;
  const report = await sweepTemporaryData(f.store, { ...f.ports,
    claim: async () => { if (seam === "claim") allowed = false; return () => {}; },
    authority: async () => { authorities++; if (seam === "initial-authority" || seam === "dispatch-authority" && authorities === 2) allowed = false;
      return { expiresAt: allowed ? NOW - 1 : null, reason: "open-lane", revision: "one", current: () => allowed }; },
    references: async () => { if (seam === "references") allowed = false; return true; },
  });
  expect(report.removed).toBe(0); expect(fs.existsSync(f.row.directory)).toBeTrue();
  expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
});

test("a keep marker planted during the last protection listing blocks dispatch", async () => {
  const f = fixture(), marker = path.join(f.row.scope, ".delegatus-keep");
  let mountReads = 0, armed = false, planted = false;
  const read = fs.readFileSync, original = fs.opendirSync;
  const readSpy = spyOn(fs, "readFileSync").mockImplementation(((file: unknown, ...args: unknown[]) => {
    const result = (read as (...values: unknown[]) => unknown)(file, ...args);
    if (String(file) === "/proc/self/mountinfo" && ++mountReads === 5) armed = true;
    return result;
  }) as typeof fs.readFileSync);
  const spy = spyOn(fs, "opendirSync").mockImplementation(((directory: fs.PathLike, ...args: unknown[]) => {
    const stream = (original as (...values: unknown[]) => fs.Dir).call(fs, directory, ...args);
    if (armed && !planted && String(directory).includes(".delegatus-trash-")) {
      plantKeepMarker(marker, "late hold"); planted = true;
    }
    return stream;
  }) as typeof fs.opendirSync);
  try {
    const identity = fs.lstatSync(f.row.directory).ino;
    const report = await sweepTemporaryData(f.store, { ...f.ports, mounts: undefined });
    expect(planted).toBeTrue(); expect(report.removed).toBe(0);
    expect(fs.lstatSync(f.row.directory).ino).toBe(identity); expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
  } finally { spy.mockRestore(); readSpy.mockRestore(); }
});

test("last protection reads recheck descendant markers and authority before deletion", async () => {
  const f = fixture(), markerName = ".delegatus-keep";
  let mountReads = 0, armed = false, planted = false, allowed = true;
  const read = fs.readFileSync, original = fs.opendirSync;
  const readSpy = spyOn(fs, "readFileSync").mockImplementation(((file: unknown, ...args: unknown[]) => {
    const result = (read as (...values: unknown[]) => unknown)(file, ...args);
    if (String(file) === "/proc/self/mountinfo" && ++mountReads === 5) armed = true;
    return result;
  }) as typeof fs.readFileSync);
  const spy = spyOn(fs, "opendirSync").mockImplementation(((directory: fs.PathLike, ...args: unknown[]) => {
    const stream = (original as (...values: unknown[]) => fs.Dir).call(fs, directory, ...args);
    if (armed && !planted && String(directory).includes(".delegatus-trash-")) {
      const close = stream.closeSync.bind(stream);
      stream.closeSync = () => {
        close();
        plantKeepMarker(path.join(String(directory), markerName), "late hold");
        allowed = false;
        planted = true;
      };
    }
    return stream;
  }) as typeof fs.opendirSync);
  try {
    const inode = fs.lstatSync(f.row.directory).ino;
    const report = await sweepTemporaryData(f.store, { ...f.ports,
      authority: async () => ({ expiresAt: NOW - 1, reason: "expired", revision: "stable", current: () => allowed }),
      mounts: undefined,
    });
    expect(planted).toBeTrue(); expect(allowed).toBeFalse();
    expect(report).toMatchObject({ removed: 0, errors: 0 });
    expect(fs.lstatSync(f.row.directory).ino).toBe(inode);
    expect(fs.existsSync(path.join(f.row.directory, markerName))).toBeTrue();
    expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
  } finally { spy.mockRestore(); readSpy.mockRestore(); }
});

test.each([true, false])("a keep marker appearing after quarantine restores the candidate (%s)", async directory => {
  const f = fixture(directory); let calls = 0;
  const report = await sweepTemporaryData(f.store, { ...f.ports, references: async (_row, target) => {
    if (++calls === 2) plantKeepMarker(path.join(path.dirname(target), ".delegatus-keep"), "new hold"); return true;
  } });
  expect(report.removed).toBe(0); expect(fs.existsSync(f.row.directory)).toBeTrue();
  expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
});

test.each([true, false])("a keep marker created by the final mount read retains the same candidate (%s)", async directory => {
  const f = fixture(directory), marker = path.join(f.row.scope, ".delegatus-keep");
  const read = fs.readFileSync; let mountReads = 0, planted = false;
  const readSpy = spyOn(fs, "readFileSync").mockImplementation(((file: unknown, ...args: unknown[]) => {
    const result = (read as (...values: unknown[]) => unknown)(file, ...args);
    if (String(file) === "/proc/self/mountinfo" && ++mountReads === 4) { plantKeepMarker(marker, "keep"); planted = true; }
    return result;
  }) as typeof fs.readFileSync);
  try {
    const report = await sweepTemporaryData(f.store, { ...f.ports, mounts: undefined });
    expect(planted).toBeTrue(); expect(report.removed).toBe(0);
    expect(fs.existsSync(f.row.directory)).toBeTrue(); expect(fs.existsSync(marker)).toBeTrue();
  } finally { readSpy.mockRestore(); }
});

test("a replacement identity and a symlink never grant removal", async () => {
  const f = fixture(); fs.renameSync(f.row.directory, f.row.directory + "-old"); fs.symlinkSync(f.row.directory + "-old", f.row.directory);
  const report = await sweepTemporaryData(f.store, f.ports);
  expect(report.removed).toBe(0); expect(fs.readFileSync(path.join(f.row.directory, "screen.png"), "utf8")).toBe("capture");
});

test("a changed protection snapshot after a checkout observation retains the tree", async () => {
  const f = fixture();
  const report = await sweepTemporaryData(f.store, { ...f.ports, references: async () => { fs.writeFileSync(path.join(f.row.directory, "late.txt"), "late"); return true; } });
  expect(report.removed).toBe(0); expect(report.kept["fence-changed"]).toBe(1);
});

test.each([true, false])("revoking authority after quarantine restores the original identity (%s)", async directory => {
  const f = fixture(directory); let allowed = true, calls = 0;
  const report = await sweepTemporaryData(f.store, { ...f.ports,
    authority: async () => ({ expiresAt: NOW - 1, reason: "open-lane", revision: "one", current: () => allowed }),
    references: async () => { if (++calls === 2) allowed = false; return true; },
  });
  expect(report.removed).toBe(0); expect(fs.lstatSync(f.row.directory).ino.toString()).toBe(f.row.identity.split(":")[1]);
  expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
});

test("live references retain evidence and later due work progresses", async () => {
  const f = fixture();
  const second = { ...f.row, directory: path.join(path.dirname(f.row.directory), "second"), owner: "second" };
  fs.mkdirSync(second.directory); const stat = fs.lstatSync(second.directory); second.identity = `${stat.dev}:${stat.ino}`; f.store.register(second);
  const report = await sweepTemporaryData(f.store, { ...f.ports, references: async row => row.owner === "second" });
  expect(report.checked).toBe(2); expect(report.removed).toBe(1); expect(fs.existsSync(f.row.directory)).toBeTrue();
});

test("young rows schedule at expiry and leave admission for later eligible work", async () => {
  const f = fixture(false);
  const expired = path.join(path.dirname(f.row.directory), "zz-expired.png");
  fs.renameSync(f.row.directory, expired); f.store.forget(f.row.directory); f.row.directory = expired; f.store.register(f.row);
  for (let i = 0; i < 40; i++) {
    const directory = path.join(path.dirname(f.row.directory), `young-${i}`); fs.writeFileSync(directory, "evidence");
    const stat = fs.lstatSync(directory); f.store.register({ ...f.row, directory, owner: "young", identity: `${stat.dev}:${stat.ino}` });
  }
  const report = await sweepTemporaryData(f.store, { ...f.ports, authority: async row => ({ expiresAt: row.owner === "young" ? NOW + WEEK : NOW - 1,
    reason: "young", revision: "fixture", current: () => true }) });
  expect(report).toMatchObject({ checked: 41, removed: 1, errors: 0 });
  expect(f.store.get(path.join(path.dirname(f.row.directory), "young-0"))?.checkedAt).toBe(NOW + WEEK);
});

test("a bounded protection walk refuses large trees and expires its budget", () => {
  const f = fixture(); let time = 0;
  expect(() => temporaryDataProtection(f.row, f.row.directory, () => ++time, 2)).toThrow("protection-budget");
});

test("a flat legacy evidence copy exceeding ten thousand captures can retire", async () => {
  const f = fixture();
  for (let i = 0; i < 10001; i++) fs.writeFileSync(path.join(f.row.directory, `capture-${i}.png`), "");
  const report = await sweepTemporaryData(f.store, { ...f.ports, budgetMs: 20000 });
  expect(report).toMatchObject({ removed: 1, errors: 0 }); expect(fs.existsSync(f.row.directory)).toBeFalse();
});

test("adoption clocks and due checkpoints survive reopening the real ledger", async () => {
  const f = fixture(); const name = f.store.filename;
  f.store.record(f.row.directory, NOW + 1, 4096, "young"); f.store.close(); stores.splice(stores.indexOf(f.store), 1);
  const store = new TemporaryDataStore(name); stores.push(store);
  expect(store.get(f.row.directory)?.adoptedAt).toBe(NOW - WEEK - 1);
  expect(await sweepTemporaryData(store, f.ports)).toMatchObject({ checked: 0, removed: 0 });
  expect(await sweepTemporaryData(store, { ...f.ports, now: () => NOW + 1 })).toMatchObject({ checked: 1, removed: 1 });
});

test.each([true, false])("a new process recovers the real quarantine writer's intent (directory=%s)", async directory => {
  const f = fixture(directory);
  const run = async (mode: string, time: number) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "temporaryDataRetention.fixture.ts"), f.store.filename, mode, String(time)], { stdout: "pipe", stderr: "pipe" });
    const [output, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, error).toBe(0); return output;
  };
  expect(await run("crash", NOW)).toBe("quarantined\n");
  expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeTrue(); expect(fs.existsSync(f.row.directory)).toBeFalse();
  expect(JSON.parse(await run("recover", NOW + 60001))).toMatchObject({ removed: 1, errors: 0 });
  expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse(); expect(f.store.get(f.row.directory)).toBeNull();
});

test("quarantine replay restores the same identity when a keep marker appears at final dispatch", async () => {
  const f = fixture(true), run = async (mode: string, time: number) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "temporaryDataRetention.fixture.ts"), f.store.filename, mode, String(time)], { stdout: "pipe", stderr: "pipe" });
    const [output, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, error).toBe(0); return output;
  };
  expect(await run("crash", NOW)).toBe("quarantined\n");
  const before = JSON.parse(fs.readFileSync(attemptTempJournalPath(f.row.directory), "utf8")) as { trash: string };
  const marker = path.join(f.row.scope, ".delegatus-keep"), read = fs.readFileSync;
  let mountReads = 0, planted = false;
  const readSpy = spyOn(fs, "readFileSync").mockImplementation(((file: unknown, ...args: unknown[]) => {
    const result = (read as (...values: unknown[]) => unknown)(file, ...args);
    if (String(file) === "/proc/self/mountinfo" && ++mountReads === 4) { plantKeepMarker(marker, "keep"); planted = true; }
    return result;
  }) as typeof fs.readFileSync);
  try {
    const report = await sweepTemporaryData(f.store, { ...f.ports, now: () => NOW + 60001, mounts: undefined });
    expect(planted).toBeTrue(); expect(report.removed).toBe(0);
    expect(fs.existsSync(f.row.directory)).toBeTrue(); expect(fs.lstatSync(f.row.directory).ino).toBe(Number(f.row.identity.split(":")[1]));
    expect(fs.existsSync(before.trash)).toBeFalse(); expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
  } finally { readSpy.mockRestore(); }
});

test.each([true, false])("a restarted process restores evidence when authority is revoked (directory=%s)", async directory => {
  const f = fixture(directory);
  for (const [mode, time] of [["crash", NOW], ["recover-held", NOW + 60001]] as const) {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "temporaryDataRetention.fixture.ts"), f.store.filename, mode, String(time)], { stdout: "pipe", stderr: "pipe" });
    const [output, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, error).toBe(0);
    if (mode === "recover-held") expect(JSON.parse(output)).toMatchObject({ removed: 0, errors: 0 });
  }
  expect(fs.existsSync(f.row.directory)).toBeTrue(); expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
});

test.each([true, false])("a restart settles the real post-removal journal without a surviving resource (%s)", async directory => {
  const f = fixture(directory);
  for (const [mode, time] of [["crash-after-remove", NOW], ["recover", NOW + 60001]] as const) {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "temporaryDataRetention.fixture.ts"), f.store.filename, mode, String(time)], { stdout: "pipe", stderr: "pipe" });
    const [output, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, error).toBe(0);
    if (mode === "recover") expect(JSON.parse(output)).toMatchObject({ removed: 0, errors: 0 });
  }
  expect(f.store.get(f.row.directory)).toBeNull(); expect(fs.existsSync(attemptTempJournalPath(f.row.directory))).toBeFalse();
});
