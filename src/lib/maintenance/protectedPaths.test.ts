import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { inspectTree, sweepStaleTempDirs, type TempSweepOptions } from "@/lib/tempSweep";
import { TemporaryDataStore, type TemporaryDataCandidate } from "@/lib/runtime/temporaryDataStore";
import { sweepTemporaryData, TEMPORARY_DATA_RETENTION_MS as WEEK, type TemporaryDataPorts } from "@/lib/runtime/temporaryDataRetention";
import { AttemptTempStore, sweepAttemptTemps } from "@/lib/runtime/attemptTempRetention";
import { attemptReferencesClear } from "@/lib/runtime/attemptTempFilesystem";
import { retainStorage } from "./storageRetention";
import { DELETION_PLAN_ROTATE_BYTES, DeletionPlan, deletionPlanFile, readDeletionPlan, type DeletionPass } from "./deletionPlan";
import { MIGRATION_HOLD_REASON, missingFileHolds, protectedPathHold, protectedPathsFile, readProtectedPaths } from "./protectedPaths";

/* Every path here lives under this test's own temp root: its own state
   directory and its own HOME. Nothing reads or removes the operator's state. */
const DAY = 86_400_000;
const NOW = Date.UTC(2035, 0, 15);
const saved = { state: process.env.LLV_STATE_DIR, home: process.env.HOME };
let root = "", home = "";

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "llv-protected-paths-")));
  home = path.join(root, "home");
  fs.mkdirSync(home);
  process.env.LLV_STATE_DIR = path.join(root, "state");
  process.env.HOME = home;
  fs.mkdirSync(statePath(), { recursive: true });
});

afterEach(() => {
  if (saved.state === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = saved.state;
  if (saved.home === undefined) delete process.env.HOME; else process.env.HOME = saved.home;
  fs.rmSync(root, { recursive: true, force: true });
});

/** A fresh inode each time, so an edit is never mistaken for the last read. */
function writeList(value: unknown) {
  const file = protectedPathsFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + ".next", typeof value === "string" ? value : JSON.stringify(value));
  fs.renameSync(file + ".next", file);
}

function tree(directory: string, ageMs = 0) {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "data"), "payload");
  if (ageMs) {
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(path.join(directory, "data"), when, when);
    fs.utimesSync(directory, when, when);
  }
  return directory;
}

/** Fixture trees are dated by mtime; a utimes call cannot move a ctime back. */
const quietInspect: TempSweepOptions["inspect"] = (directory, settings) => inspectTree(directory, { ...settings, stat: file => {
  const stat = fs.lstatSync(file); stat.ctimeMs = stat.mtimeMs; return stat;
} });
const planned = (pass: DeletionPass) => readDeletionPlan(pass).flatMap(line => line.planned);
const protectedRows = (pass: DeletionPass) => readDeletionPlan(pass).flatMap(line => line.protected);

test("a test's sandbox state without a list holds nothing; any other process holds the migration defaults", () => {
  expect(fs.existsSync(protectedPathsFile())).toBeFalse();
  expect(missingFileHolds()).toBeFalse();
  expect(readProtectedPaths()).toMatchObject({ migrationHold: false, entries: [], unreadable: null });
  expect(protectedPathHold(statePath("evidence", "lane"))).toBeNull();
  expect(missingFileHolds({ ...process.env, NODE_ENV: "production" })).toBeTrue();
  const env = process.env as Record<string, string | undefined>;
  const environment = env.NODE_ENV;
  env.NODE_ENV = "production";
  try {
    expect(readProtectedPaths().migrationHold).toBeTrue();
    expect(protectedPathHold(statePath("evidence", "lane"))).toEqual({ path: statePath("evidence"), reason: MIGRATION_HOLD_REASON, source: "migration-hold" });
  } finally { env.NODE_ENV = environment; }
});

test("the migration hold protects state evidence, the handoff folder and private projects at, under and above them", () => {
  writeList({ migrationHold: true });
  const held = [statePath("evidence"), statePath("evidence", "agents", "d848", "prod"), path.join(home, "handoff"),
    path.join(home, "handoff", "old-work-restore", "evidence"), path.join(home, "Projects", "private", "repo"),
    path.join(home, "Projects"), statePath()];
  for (const candidate of held) expect(protectedPathHold(candidate)).toMatchObject({ reason: MIGRATION_HOLD_REASON, source: "migration-hold" });
  expect(protectedPathHold(path.join(home, "handoff", "x"))?.path).toBe(path.join(home, "handoff"));
  for (const candidate of [statePath("scratch", "llv-stage-x"), path.join(home, "Projects", "private-notes"), path.join(home, "handoffs"),
    path.join(root, "tmp", "llv-old")]) expect(protectedPathHold(candidate)).toBeNull();
});

test("clearing the hold returns evidence to retention while named evidence and what contains it stay", () => {
  const named = statePath("evidence", "agents", "d848", "prod-2033524c");
  writeList({ migrationHold: false, paths: [
    { path: named, reason: "server-set switch evidence" },
    { path: "~/keep/report", reason: "named by another project" },
    { path: "$HOME/also", reason: "named by Legatus" },
  ] });
  expect(readProtectedPaths().migrationHold).toBeFalse();
  for (const candidate of [statePath("evidence", "lane-1"), path.join(home, "handoff"), path.join(home, "Projects", "private"),
    statePath("evidence", "agents", "d848-other")]) expect(protectedPathHold(candidate)).toBeNull();
  for (const candidate of [named, path.join(named, "frame.png"), statePath("evidence", "agents", "d848")]) {
    expect(protectedPathHold(candidate)).toEqual({ path: named, reason: "server-set switch evidence", source: "named" });
  }
  expect(protectedPathHold(path.join(home, "keep", "report", "a"))).toMatchObject({ path: path.join(home, "keep", "report"), reason: "named by another project" });
  expect(protectedPathHold(path.join(home, "also"))).toMatchObject({ reason: "named by Legatus" });
});

test("a path that reaches a protected directory through a link is held by its physical path", () => {
  const target = tree(path.join(root, "kept", "evidence"));
  const link = path.join(root, "alias");
  fs.symlinkSync(path.join(root, "kept"), link);
  writeList({ migrationHold: false, paths: [{ path: target, reason: "named" }] });
  expect(protectedPathHold(path.join(link, "evidence", "data"))).toMatchObject({ path: target });
  expect(protectedPathHold(link)).toMatchObject({ path: target });
  expect(protectedPathHold(path.join(root, "kept-other"))).toBeNull();
});

test.each([
  ["invalid JSON", "{"],
  ["a relative path", JSON.stringify({ paths: [{ path: "relative/dir", reason: "named" }] })],
  ["an entry without a reason", JSON.stringify({ paths: [{ path: "/srv/data" }] })],
  ["a flag that is not a boolean", JSON.stringify({ migrationHold: "no" })],
  ["a list that is not a list", JSON.stringify({ paths: "/srv/data" })],
])("a list with %s holds every candidate of every pass, naming why", (_label, text) => {
  writeList(text);
  const hold = protectedPathHold(path.join(root, "tmp", "llv-anything"));
  expect(hold).toMatchObject({ path: protectedPathsFile(), source: "unreadable" });
  expect(hold!.reason).toStartWith("protected-path list unreadable (");
});

test("an edit to the list applies to the next read without a restart", () => {
  const candidate = tree(path.join(root, "tmp", "llv-named"));
  writeList({ migrationHold: false });
  expect(protectedPathHold(candidate)).toBeNull();
  writeList({ migrationHold: false, paths: [{ path: candidate, reason: "added by the seat" }] });
  expect(protectedPathHold(candidate)).toMatchObject({ reason: "added by the seat" });
  writeList({ migrationHold: false });
  expect(protectedPathHold(candidate)).toBeNull();
});

test("a plan records its candidates and protected skips before it returns, and refuses what it does not name", () => {
  const named = path.join(root, "tmp", "kept");
  writeList({ migrationHold: false, paths: [{ path: named, reason: "named by a migration" }] });
  const plan = new DeletionPlan("temp-sweep", { mode: "dry-run", now: () => NOW });
  const [first, second, protectedOne, outside] = ["llv-a", "llv-b", "kept/inner", "llv-c"].map(name => path.join(root, "tmp", name));
  const result = plan.admit([first!, second!, protectedOne!, first!]);
  expect(result.admitted).toEqual([first!, second!]);
  expect([...result.held.keys()]).toEqual([protectedOne!]);
  expect(readDeletionPlan("temp-sweep")).toEqual([{ at: new Date(NOW).toISOString(), pass: "temp-sweep", run: plan.run, mode: "dry-run",
    planned: [first!, second!], protected: [{ path: protectedOne!, protectedBy: named, reason: "named by a migration" }] }]);
  expect(plan.allows(first!)).toBeTrue();
  expect(plan.allows(path.join(first!, "nested"))).toBeTrue();
  expect(plan.allows(outside!)).toBeFalse();
  expect(plan.allows(protectedOne!)).toBeFalse();
  // A repeated admission adds no line; a later protection refuses at once.
  plan.admit([first!]);
  expect(readDeletionPlan("temp-sweep")).toHaveLength(1);
  writeList({ migrationHold: false, paths: [{ path: first!, reason: "added during the pass" }] });
  expect(plan.allows(first!)).toBeFalse();
  expect(plan.allows(second!)).toBeTrue();
});

test("a plan ledger past its bound moves aside, and a plan that cannot be written admits nothing", () => {
  const file = deletionPlanFile("worktree-sweep");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(DELETION_PLAN_ROTATE_BYTES, 0x20));
  const plan = new DeletionPlan("worktree-sweep", { mode: "on" });
  plan.admit([path.join(root, "wt")]);
  expect(fs.statSync(file + ".1").size).toBe(DELETION_PLAN_ROTATE_BYTES);
  expect(readDeletionPlan("worktree-sweep").map(line => line.planned)).toEqual([[path.join(root, "wt")]]);
  const blocked = deletionPlanFile("release-retention");
  fs.mkdirSync(blocked, { recursive: true });
  const refused = new DeletionPlan("release-retention", { mode: "on" });
  expect(() => refused.admit([path.join(root, "release")])).toThrow();
  expect(refused.allows(path.join(root, "release"))).toBeFalse();
});

test("the temp sweep keeps a protected candidate and records its plan before the first removal", async () => {
  const temp = path.join(root, "tmp");
  const kept = tree(path.join(temp, "llv-migrated-old"), 3 * DAY);
  const free = tree(path.join(temp, "llv-free-old"), 3 * DAY);
  fs.mkdirSync(path.join(kept, "prod-evidence"));
  fs.utimesSync(path.join(kept, "prod-evidence"), new Date(Date.now() - 3 * DAY), new Date(Date.now() - 3 * DAY));
  fs.utimesSync(kept, new Date(Date.now() - 3 * DAY), new Date(Date.now() - 3 * DAY));
  writeList({ migrationHold: false, paths: [{ path: path.join(kept, "prod-evidence"), reason: "named by a migration" }] });
  let atRemoval: ReturnType<typeof readDeletionPlan> | null = null;
  const report = await sweepStaleTempDirs({ maxAgeMs: DAY, roots: [{ path: temp, via: "" }], scan: { ownNamespace: null, processes: [] }, inspect: quietInspect,
    remove: async (directory, started) => { atRemoval ??= readDeletionPlan("temp-sweep"); started(); fs.rmSync(directory, { recursive: true, force: true }); } });
  expect(report.errors).toEqual([]);
  expect(report.removed.map(row => row.path)).toEqual([free]);
  expect(fs.existsSync(free)).toBeFalse();
  expect(fs.readFileSync(path.join(kept, "data"), "utf8")).toBe("payload");
  expect(report.kept.protected).toBe(1);
  expect(report.held).toEqual([expect.objectContaining({ path: kept, reason: "skipped-protected",
    detail: `skipped-protected: named by a migration (${path.join(kept, "prod-evidence")})` })]);
  expect(atRemoval).not.toBeNull();
  const line = atRemoval!.find(row => row.run === report.plan?.run)!;
  expect(line).toMatchObject({ pass: "temp-sweep", mode: "on", planned: [free] });
  expect(line.protected).toEqual([{ path: kept, protectedBy: path.join(kept, "prod-evidence"), reason: "named by a migration" }]);
});

test("a dry-run temp sweep records the list it would delete", async () => {
  const temp = path.join(root, "tmp");
  const old = tree(path.join(temp, "llv-dry-old"), 3 * DAY);
  writeList({ migrationHold: false });
  const report = await sweepStaleTempDirs({ maxAgeMs: DAY, mode: "dry-run", roots: [{ path: temp, via: "" }], scan: { ownNamespace: null, processes: [] },
    inspect: quietInspect });
  expect(report.removed.map(row => row.path)).toEqual([old]);
  expect(fs.existsSync(old)).toBeTrue();
  expect(readDeletionPlan("temp-sweep")).toEqual([expect.objectContaining({ mode: "dry-run", run: report.plan!.run, planned: [old], protected: [] })]);
});

function evidence() {
  const store = new TemporaryDataStore(path.join(root, "retention.sqlite"));
  const register = (directory: string, kind: TemporaryDataCandidate["kind"]) => {
    tree(directory);
    const stat = fs.lstatSync(directory);
    store.register({ directory, scope: statePath("evidence"), kind, owner: path.basename(directory), identity: `${stat.dev}:${stat.ino}`,
      adoptedAt: NOW - WEEK - 1, checkedAt: 0, bytes: 0, reason: "fixture" });
    return directory;
  };
  const lane = register(statePath("evidence", "lane-0001"), "lane-evidence");
  const agent = register(statePath("evidence", "agents", "d848"), "agent-evidence");
  const named = path.join(agent, "prod-2033524c");
  tree(named);
  const ports: TemporaryDataPorts = { now: () => NOW, mounts: () => [], claim: async () => () => {}, references: async () => true,
    authority: async () => ({ expiresAt: NOW - 1, reason: "young", revision: "one", current: () => true }) };
  return { store, lane, agent, named, ports };
}

test("evidence retention holds every evidence directory while the migration hold is on, in a Cleaner pass too", async () => {
  writeList({ migrationHold: true });
  const f = evidence();
  try {
    const journal: string[] = [];
    const report = await sweepTemporaryData(f.store, { ...f.ports, mode: "on",
      cleaner: { id: "0".repeat(36), allowed: () => true, journal: phase => journal.push(phase), processClear: () => true } });
    expect(report).toMatchObject({ checked: 2, removed: 0, errors: 0 });
    const reason = `skipped-protected: ${MIGRATION_HOLD_REASON} (${statePath("evidence")})`;
    expect(report.kept).toEqual({ [reason]: 2 });
    expect(report.keptRows.map(row => [row.path, row.reason]).sort()).toEqual([[f.agent, reason], [f.lane, reason]]);
    expect(journal).toEqual([]);
    for (const directory of [f.lane, f.agent, f.named]) expect(fs.existsSync(directory)).toBeTrue();
    expect(protectedRows("evidence-retention").map(row => row.path).sort()).toEqual([f.agent, f.lane]);
    expect(planned("evidence-retention")).toEqual([]);
  } finally { f.store.close(); }
});

test("with the hold off, evidence ages out by its plan while evidence a migration names stays", async () => {
  writeList({ migrationHold: false, paths: [{ path: statePath("evidence", "agents", "d848", "prod-2033524c"), reason: "server-set switch evidence" }] });
  const f = evidence();
  const rm = fs.promises.rm;
  let atRemoval: ReturnType<typeof readDeletionPlan> | null = null;
  const spy = spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
    atRemoval ??= readDeletionPlan("evidence-retention");
    return rm(target, options);
  });
  try {
    const report = await sweepTemporaryData(f.store, { ...f.ports, mode: "on" });
    expect(report).toMatchObject({ checked: 2, removed: 1, errors: 0 });
    expect(report.kept).toEqual({ [`skipped-protected: server-set switch evidence (${f.named})`]: 1 });
    expect(fs.existsSync(f.lane)).toBeFalse();
    expect(fs.readFileSync(path.join(f.named, "data"), "utf8")).toBe("payload");
    expect(atRemoval).not.toBeNull();
    expect(atRemoval!.map(line => [line.run, line.planned, line.protected])).toEqual([[report.plan.run, [f.lane],
      [{ path: f.agent, protectedBy: f.named, reason: "server-set switch evidence" }]]]);
  } finally { spy.mockRestore(); f.store.close(); }
});

test("the attempt-scratch sweep and the Cleaner's scratch class keep a protected root and plan the rest", async () => {
  const scratch = path.join(root, "scratch");
  fs.mkdirSync(scratch);
  const store = new AttemptTempStore(path.join(root, "owners.sqlite"));
  const make = (name: string) => {
    const directory = tree(path.join(scratch, `llv-stage-${name}`));
    store.register({ directory, pipelineId: "lane", launchId: name, retainUntilClose: false, createdAt: NOW - 2 * DAY });
    return directory;
  };
  const kept = make("kept"), free = make("free");
  writeList({ migrationHold: false, paths: [{ path: kept, reason: "named by another project" }] });
  const retired: { directory: string; plan: string[] }[] = [];
  try {
    const report = await sweepAttemptTemps(store, { now: () => NOW, state: async () => "expired", scan: () => ({ ownNamespace: null, processes: [] }),
      references: (original, current, scan) => attemptReferencesClear(original, current, scan, async () => true),
      beforeRootRetirement: directory => { retired.push({ directory, plan: planned("attempt-temp") }); } });
    expect(report.outcomes.find(row => row.directory === kept)).toMatchObject({ disposition: "held", reasonCode: "skipped_protected",
      reason: `skipped-protected: named by another project (${kept})` });
    expect(fs.readFileSync(path.join(kept, "data"), "utf8")).toBe("payload");
    // Whether the unprotected root clears its removal proofs depends on the
    // host (the attempt-temp suites own that); this case owns the list. A root
    // that reaches retirement does so only after the plan named it, and the
    // protected root never reaches retirement.
    expect(report.outcomes.find(row => row.directory === free)?.reasonCode).not.toBeOneOf(["skipped_protected", "not_planned"]);
    expect(retired.map(row => row.directory)).not.toContain(kept);
    for (const row of retired) expect(row.plan).toContain(row.directory);
    expect(report.removed).toBeLessThanOrEqual(retired.length);
    if (report.removed) expect(fs.existsSync(free)).toBeFalse();
    const lines = readDeletionPlan("attempt-temp").filter(line => line.run === report.plan.run);
    expect(lines.flatMap(line => line.planned)).toEqual([free]);
    expect(lines.flatMap(line => line.protected)).toEqual([{ path: kept, protectedBy: kept, reason: "named by another project" }]);
  } finally { store.close(); }
});

test("storage retention keeps a protected legacy evidence entry and records its plan before moving any entry", async () => {
  const legacy = path.join(root, "legacy-evidence");
  const kept = tree(path.join(legacy, "lane-kept")), free = tree(path.join(legacy, "lane-free"));
  writeList({ migrationHold: false, paths: [{ path: path.join(kept, "report"), reason: "named by another project" }] });
  const rename = fs.renameSync;
  let atMove: ReturnType<typeof readDeletionPlan> | null = null;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(from).startsWith(legacy + path.sep)) atMove ??= readDeletionPlan("storage-retention");
    return rename(from, to);
  });
  try {
    // A clock a month ahead ages the fixture past its fourteen days.
    const later = Date.now() + 30 * DAY;
    const report = await retainStorage({ mode: "on", now: () => later, file: path.join(root, "storage-retention.json"),
      roots: { backups: path.join(root, "backups"), legacyEvidence: [legacy], bunCache: null, npmCache: null },
      scan: () => ({ ownNamespace: null, processes: [] }), scanComplete: () => true });
    expect(report.classes["legacy-evidence"]).toMatchObject({ remove: 1, kept: 1 });
    expect(fs.existsSync(free)).toBeFalse();
    expect(fs.readFileSync(path.join(kept, "data"), "utf8")).toBe("payload");
    expect(report.items).toContainEqual(expect.objectContaining({ path: kept, action: "keep",
      reason: `skipped-protected: named by another project (${path.join(kept, "report")})` }));
    expect(atMove).not.toBeNull();
    expect(atMove!.map(line => [line.run, line.planned, line.protected])).toEqual([[report.plan!.run, [free],
      [{ path: kept, protectedBy: path.join(kept, "report"), reason: "named by another project" }]]]);
  } finally { spy.mockRestore(); }
});
