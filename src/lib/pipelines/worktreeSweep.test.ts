import { worktreeMapStore } from "@/lib/projects/persistence";
import { AgentRegistry } from "@/lib/agent/registry";
import { emptyLaunchProfile } from "@/lib/accounts/migration/contracts";
import { processIdentityProvenDead } from "@/lib/processIdentity";
import { createHash } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";

import { openHostTempRoots, stageHostNamespace } from "@/lib/state/hostTempViews";

import { globalCache } from "@/lib/scanner/caches";
import { projectForCwd, recordWorktreeResolution } from "@/lib/scanner/describe";
import { inspectTree, scanProcesses, type ProcessScan } from "@/lib/tempSweep";
import { sweepMonotonicNow } from "@/lib/runtime/attemptTempDeadline";
import type { FileEntry, RootKey } from "@/lib/types";

import { readForgeCache, resetForgeCacheForTests, type ForgeCacheFile } from "@/lib/forge/cache";
import { sweepForgeLinks } from "@/lib/forge/sweep";
import type { GithubRunner } from "@/lib/monitor/githubEvidence";
import { withSweepWalk } from "./sweepWalkAdmission";
import { SWEEP_RECYCLE_RSS_BYTES, SWEEP_RSS_CAP_BYTES } from "@/lib/maintenance/limits";
import type { Pipeline } from "@/lib/pipelines/types";
import type { RunState as MergeBatchState } from "../../../scripts/merge-batch";

import {
  FINISHED_WORKTREE_RETENTION_MS,
  CONVERSATION_PROCESS_PROBE_LIMIT,
  WORKTREE_SWEEP_INTERVAL_MS,
  classifyStatus,
  conversationCwdStatus,
  exclusiveBytes,
  allocatedBytes,
  forgeCacheMergedPullRequests,
  ghMergedPullRequests,
  hostTempWorktreeAccess,
  liveOrWaitingConversationCwds,
  parseWorktreeList,
  productionMergedPullRequests,
  productionWorktreeSweepPorts,
  realGit,
  recordWorktreeSweep,
  runWorktreeSweep,
  startWorktreeSweep,
  stopWorktreeSweep,
  sweepMergedWorktrees,
  sweepOwner,
  measureKeptWorktreeAllocation,
  worktreeSweepForeign,
  worktreeSweepInFlight,
  worktreeSweepMode,
  worktreeSweepStatus,
  type MergedPullRequest,
  type SweptPipeline,
  type WorktreeSweepPorts,
  type WorktreeSweepReport,
} from "./worktreeSweep";
import { readWorktreeProvenance, recordWorktreeProvenance, WORKTREE_PROVENANCE_FILE } from "./worktreeProvenance";
import { WorktreeSweepCache } from "./worktreeSweepCache";
import { archiveSettledPipelines, savePipelines, worktreeOwnerReader } from "./store";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { prepareControllerArtifactDirectory } from "./controllerArtifacts";
import { finishedLane } from "../runtime/attemptTempRetention.testSupport";
import { readDeletionPlan } from "@/lib/maintenance/deletionPlan";
import { protectedPathsFile } from "@/lib/maintenance/protectedPaths";

function writeProtectedPaths(value: unknown) {
  fs.mkdirSync(path.dirname(protectedPathsFile()), { recursive: true });
  fs.writeFileSync(protectedPathsFile(), JSON.stringify(value));
}

/* Every repository here is a throwaway under the test's temp root, and the
   state directory is the test's own: nothing reads or removes the operator's
   worktrees or state. The remote URL names GitHub only so the repository has a
   forge name; the forge is the injected `mergedPullRequests` port. */
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-worktree-sweep-test-"));
const REAL_STATE = process.env.LLV_STATE_DIR;
const REPOSITORY = "example/widgets";
const children: ChildProcess[] = [];

afterAll(() => {
  if (REAL_STATE !== undefined) process.env.LLV_STATE_DIR = REAL_STATE;
  else delete process.env.LLV_STATE_DIR;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  stopWorktreeSweep();
});

let caseDir = "";
let caseIndex = 0;
beforeEach(() => {
  caseIndex += 1;
  caseDir = path.join(SANDBOX, `case-${caseIndex}`);
  fs.mkdirSync(caseDir, { recursive: true });
  process.env.LLV_STATE_DIR = path.join(caseDir, "state");
  fs.mkdirSync(process.env.LLV_STATE_DIR, { recursive: true });
  globalCache("project-info-cwd-v2").clear();
  globalCache("worktree-git").clear();
});

function git(args: string[], cwd: string): string {
  const result = spawnSync("git", ["-c", "user.name=Sweep Test", "-c", "user.email=sweep@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function repository(name = "widgets"): string {
  const root = path.join(caseDir, name);
  fs.mkdirSync(root, { recursive: true });
  git(["init", "-q", "-b", "main"], root);
  // The isolated test preload supplies an empty Git template.
  fs.mkdirSync(path.join(root, ".git", "info"), { recursive: true });
  git(["remote", "add", "origin", `https://github.com/${REPOSITORY}.git`], root);
  fs.writeFileSync(path.join(root, ".gitignore"), "node_modules/\n");
  fs.writeFileSync(path.join(root, "README.md"), "widgets\n");
  git(["add", "."], root);
  git(["commit", "-q", "-m", "initial"], root);
  return root;
}

/** A linked worktree on a new branch with one commit of its own. Delegatus
    made it, and recorded so the way a workflow does, unless `handMade`. */
function lane(root: string, dir: string, branch: string, handMade = false): { dir: string; tip: string } {
  git(["worktree", "add", "-q", "-b", branch, dir, "main"], root);
  if (!handMade) expect(recordWorktreeProvenance(dir, { creator: "workflow", id: `wf-${branch}` }, new Date(0))).toBe(true);
  fs.writeFileSync(path.join(dir, `${branch.replace(/\W/g, "-")}.txt`), `${branch}\n`);
  git(["add", "."], dir);
  git(["commit", "-q", "-m", `work on ${branch}`], dir);
  /* Exercise real dependency bulk in every lane, including remote/PR removal. */
  fs.mkdirSync(path.join(dir, "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules/dep/index.js"), "module.exports = 42;\n");
  return { dir, tip: git(["rev-parse", "HEAD"], dir) };
}

function merged(number: number, headRefName: string, headRefOid: string): MergedPullRequest {
  return { number, url: `https://github.com/${REPOSITORY}/pull/${number}`, headRefName, headRefOid };
}

function pipeline(overrides: Partial<SweptPipeline> & Pick<SweptPipeline, "repoDir" | "worktreeDir" | "branch">): SweptPipeline {
  return { id: `pipe-${path.basename(overrides.worktreeDir)}`, state: "completed", delivery: undefined, runs: [], ...overrides };
}

function expectBackup(owner: SweptPipeline) {
  const manifest = JSON.parse(fs.readFileSync(path.join(process.env.LLV_STATE_DIR!, "evidence", owner.id, "worktree-backup.json"), "utf8"));
  expect(git(["rev-parse", `${manifest.ref}^`], owner.repoDir)).toBe(manifest.head);
  expect(git(["rev-parse", `refs/heads/${owner.branch}`], owner.repoDir)).toBe(manifest.head);
  expect(fs.existsSync(owner.worktreeDir)).toBeFalse();
  return manifest as { ref: string; head: string };
}

const NO_PROCESSES: ProcessScan = { ownNamespace: null, processes: [] };

test("retained worktree accounting waits for a root change or its bounded audit", async () => {
  const repoDir = repository();
  const worktreeDir = lane(repoDir, path.join(caseDir, "kept"), "kept").dir;
  const pipelines = [pipeline({ repoDir, worktreeDir, branch: "kept", state: "running" })];
  let previous: WorktreeSweepReport | null = null;
  let at = Date.UTC(2031, 0, 1);
  const read = spyOn(fs.promises, "lstat");
  const visit = async () => {
    read.mockClear();
    const cache = new WorktreeSweepCache(path.join(caseDir, "cache.json"));
    try {
      const report = await sweepMergedWorktrees(ports({ pipelines, now: () => at, previous, cache }));
      previous = JSON.parse(JSON.stringify(report));
      return { ...report, measured: read.mock.calls.some(([file]) => String(file).startsWith(worktreeDir + path.sep)) };
    } finally { cache.close(); }
  };
  try {
    expect(await visit()).toMatchObject({ measured: true, kept: [{ reason: "open-pipeline" }], removed: [] });
    at += WORKTREE_SWEEP_INTERVAL_MS;
    expect(await visit()).toMatchObject({ measured: false, kept: [{ reason: "open-pipeline" }], removed: [] });
    fs.writeFileSync(path.join(worktreeDir, "new-entry"), "new");
    at += WORKTREE_SWEEP_INTERVAL_MS;
    expect((await visit()).measured).toBeTrue();
    at += 4 * WORKTREE_SWEEP_INTERVAL_MS;
    expect((await visit()).measured).toBeTrue();
  } finally { read.mockRestore(); }
});

test("the compact sweep projection reloads a changed owner before dispatch", () => {
  const repo = repository();
  const owner = finishedLane(repo, "2031-01-01T00:00:00Z");
  savePipelines([owner]);
  const read = worktreeOwnerReader(sweepOwner);
  const first = read();
  expect(first[0]?.archiveFacts?.activitySettled).toBeTrue();
  expect(first[0]?.runs).toBeUndefined();
  expect(read()).toBe(first);
  savePipelines([{ ...owner, state: "paused", pausedState: "running", closedAt: null }]);
  expect(read()[0]?.state).toBe("paused");
  expect(first[0]?.state).not.toBe("paused");
});

test("production worktree sweeps read archived ownership without retaining attempt history", async () => {
  const repo = repository();
  const closed = "2031-01-01T00:00:00Z";
  const archived = finishedLane(repo, closed);
  const worktree = lane(repo, archived.worktreeDir, archived.branch);
  savePipelines([archived]);
  expect(await archiveSettledPipelines(Date.parse("2031-02-01T00:00:00Z"))).toBe(1);
  const production = await productionWorktreeSweepPorts("dry-run");
  try {
    const owner = production.pipelines.find(row => row.id === archived.id);
    expect(owner).toMatchObject({ worktreeDir: worktree.dir, state: "completed",
      archiveFacts: { terminalAt: Date.parse(closed), activitySettled: true, heads: new Set([archived.branch]) } });
    expect(owner?.runs).toBeUndefined();
    expect(production.currentPipelines?.()).toEqual([]);
  } finally { await production.close?.(); }
});

function ports(overrides: Partial<WorktreeSweepPorts> & { prs?: MergedPullRequest[] | null }): WorktreeSweepPorts {
  const { prs = [], ...rest } = overrides;
  return {
    mode: "on",
    timeBudgetMs: 60_000,
    // Existing Git fixtures model already quiet trees through the stat port.
    inspect: (dir, settings) => inspectTree(dir, { ...settings, stat: file => {
      const stat = fs.lstatSync(file); stat.mtimeMs = 1; stat.ctimeMs = 1; return stat;
    } }),
    git: async (args, cwd) => {
      if (args[0] === "ls-remote") {
        const target = args.at(-1)!;
        const url = await realGit(["remote", "get-url", target], cwd);
        // The fixture's forge URL supplies only a repository name. Its
        // unavailable remote never needs a real network request.
        if (target === `https://github.com/${REPOSITORY}.git` || url.stdout.trim() === `https://github.com/${REPOSITORY}.git`)
          return { code: 1, stdout: "", stderr: "fixture remote unavailable" };
      }
      const result = await realGit(args, cwd);
      // Remote I/O stays in sandbox bare repositories. The URL seam models
      // a network transport, whose freshly advertised refs are read by Git.
      if (args[0] === "remote" && args[1] === "get-url" && result.code === 0
        && result.stdout.trim().endsWith("remote.git"))
        return { ...result, stdout: `https://github.com/${REPOSITORY}.git\n` };
      return result;
    },
    mergedPullRequests: () => prs,
    pipelines: [],
    conversationCwds: () => [],
    scan: () => NO_PROCESSES,
    recordResolution: (worktree) => recordWorktreeResolution(worktree) !== null,
    ...rest,
  };
}

const branchExists = (root: string, branch: string) =>
  spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: root }).status === 0;

test("a completed squash-merged lane releases its checkout and retains its local branch", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-aaaa"), "pipeline/aaaa");
  /* A squash merge: main never contains the lane's commit. */
  expect(spawnSync("git", ["merge-base", "--is-ancestor", tip, "main"], { cwd: root }).status).toBe(1);

  const report = await sweepMergedWorktrees(ports({
    pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "pipeline/aaaa" })],
    prs: [merged(11, "pipeline/aaaa", tip)],
  }));

  expect(report.removed).toEqual([expect.objectContaining({ path: dir, pr: { number: 11, url: merged(11, "", "").url }, branch: "pipeline/aaaa", pipelineId: "pipe-widgets-pipeline-aaaa" })]);
  expect(report.removed[0]!.bytes).toBeGreaterThan(20_000);
  expect(report.removedBytes).toBe(report.removed[0]!.bytes);
  expect(fs.existsSync(dir)).toBe(false);
  expect(git(["worktree", "list", "--porcelain"], root)).not.toContain(dir);
  expect(branchExists(root, "pipeline/aaaa")).toBe(true);
  expect(fs.existsSync(root)).toBe(true);
  /* The resolution was on disk before the directory went. */
  const map = worktreeMapStore.read(path.join(process.env.LLV_STATE_DIR!, "worktree-map.json")) as Record<string, { repo: string }>;
  expect(map[dir]?.repo).toBe(fs.realpathSync(root));
});

test("a merged lane's checkout that the protected-path list names stays, and an unnamed one goes by its recorded plan", async () => {
  const root = repository();
  const kept = lane(root, path.join(caseDir, "widgets-pipeline-kept"), "pipeline/kept");
  const free = lane(root, path.join(caseDir, "widgets-pipeline-free"), "pipeline/free");
  const named = path.join(kept.dir, "node_modules", "dep");
  writeProtectedPaths({ migrationHold: false, paths: [{ path: named, reason: "named by a migration" }] });
  let atRemoval: ReturnType<typeof readDeletionPlan> | null = null;
  const base = ports({});
  const report = await sweepMergedWorktrees(ports({
    pipelines: [pipeline({ repoDir: root, worktreeDir: kept.dir, branch: "pipeline/kept" }), pipeline({ repoDir: root, worktreeDir: free.dir, branch: "pipeline/free" })],
    prs: [merged(21, "pipeline/kept", kept.tip), merged(22, "pipeline/free", free.tip)],
    git: async (args, cwd) => {
      if (args[0] === "worktree" && args[1] === "remove") atRemoval ??= readDeletionPlan("worktree-sweep");
      return base.git(args, cwd);
    },
  }));
  expect(report.removed.map(row => row.path)).toEqual([free.dir]);
  expect(fs.existsSync(free.dir)).toBe(false);
  expect(fs.readFileSync(path.join(named, "index.js"), "utf8")).toBe("module.exports = 42;\n");
  expect(report.kept).toEqual([expect.objectContaining({ path: kept.dir, reason: "skipped-protected", detail: `skipped-protected: named by a migration (${named})` })]);
  expect(atRemoval).not.toBeNull();
  const line = atRemoval!.find(row => row.run === report.plan?.run)!;
  expect(line.planned).toEqual([free.dir]);
  expect(line.protected).toEqual([{ path: kept.dir, protectedBy: named, reason: "named by a migration" }]);
});

test("a dry-run worktree sweep records the checkouts it would remove", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-dry"), "pipeline/dry");
  writeProtectedPaths({ migrationHold: false });
  const report = await sweepMergedWorktrees(ports({ mode: "dry-run",
    pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "pipeline/dry" })], prs: [merged(23, "pipeline/dry", tip)] }));
  expect(report.removed.map(row => row.path)).toEqual([dir]);
  expect(fs.existsSync(dir)).toBe(true);
  expect(readDeletionPlan("worktree-sweep")).toEqual([expect.objectContaining({ mode: "dry-run", run: report.plan!.run, planned: [dir], protected: [] })]);
});

test("memory pressure after registration Git yields discovery and the retry builds fresh removal proofs", async () => {
  const root = repository(), { dir, tip } = lane(root, path.join(caseDir, "widgets-pressure-yield"), "pressure/yield");
  let pressured = false, gitReads = 0;
  const base = ports({ pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "pressure/yield" })],
    prs: [merged(71, "pressure/yield", tip)] });
  const admittedSweep = () => withSweepWalk(sweepMonotonicNow() + 60_000, () => sweepMergedWorktrees({ ...base, git: async (args, cwd) => {
    gitReads++;
    const result = await base.git(args, cwd);
    pressured = true;
    return result;
  }, pause: () => pressured }), () => false);
  await expect(admittedSweep()).rejects.toMatchObject({ reason: "memory" });
  expect(gitReads).toBe(1);
  expect(fs.existsSync(dir)).toBe(true);
  const resumed = await withSweepWalk(sweepMonotonicNow() + 60_000, () => sweepMergedWorktrees(ports({
    pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "pressure/yield" })], prs: [merged(71, "pressure/yield", tip)] })), () => false);
  expect(resumed.removed).toEqual([expect.objectContaining({ path: dir, pr: expect.objectContaining({ number: 71 }) })]);
  expect(fs.existsSync(dir)).toBe(false);
});

test("memory pressure inside a candidate audit keeps the slice and its cursor; the next slice resumes with fresh proofs", async () => {
  const root = repository(), { dir, tip } = lane(root, path.join(caseDir, "widgets-pressure-inspect"), "pressure/inspect");
  const lanes = [pipeline({ repoDir: root, worktreeDir: dir, branch: "pressure/inspect" })];
  let pressured = false;
  // Discarding the slice restarted it from the same cursor into the same
  // pause; the paused slice is recorded instead, with the candidate queued.
  const paused = await sweepMergedWorktrees(ports({ pipelines: lanes, prs: [merged(72, "pressure/inspect", tip)], pause: () => pressured,
    phase: phase => { if (phase === "candidate") pressured = true; } }));
  expect(fs.existsSync(dir)).toBe(true);
  expect(paused.removed).toEqual([]);
  expect(paused.progress).toMatchObject({ paused: true, complete: false, visited: 0 });
  expect(paused.progress!.pending).toContain(path.resolve(dir));
  expect(paused.progress!.processed?.[path.resolve(dir)]).toBeUndefined();
  const resumed = await sweepMergedWorktrees(ports({ pipelines: lanes, prs: [merged(72, "pressure/inspect", tip)], previous: paused }));
  expect(resumed.removed).toEqual([expect.objectContaining({ path: dir, pr: expect.objectContaining({ number: 72 }) })]);
  expect(fs.existsSync(dir)).toBe(false);
});

type ReadFailure = "open" | "iterate";
/** `opendir` fails for one directory: at the open, or on the read after its
    last entry. The error's message must never reach a report. */
function failDirectoryRead(matches: (file: string) => boolean, failure: ReadFailure, code: string, limit = Infinity, onFailure = () => {}) {
  const open = fs.promises.opendir;
  let failures = 0;
  const fail = () => { failures++; onFailure(); throw Object.assign(new Error("private fixture diagnostic"), { code }); };
  const spy = spyOn(fs.promises, "opendir").mockImplementation(async (file, options) => {
    if (failures >= limit || !matches(String(file))) return open(file, options);
    if (failure === "open") fail();
    const handle = await open(file, options);
    const iterate = handle[Symbol.asyncIterator].bind(handle);
    return Object.assign(handle, { async *[Symbol.asyncIterator]() { yield* iterate(); fail(); } });
  });
  return { restore: () => spy.mockRestore(), failures: () => failures };
}

test.each([
  ["open", "EPERM", "unreadable-tree"], ["iterate", "EACCES", "unreadable-tree"],
  ["open", "EIO", "unreadable-tree"], ["iterate", "EIO", "unreadable-tree"],
  ["open", "ESTALE", "tree-changed"], ["iterate", "ESTALE", "tree-changed"],
  ["stat", "EIO", "unreadable-tree"],
] as const)("a retained %s failure (%s) preserves the tree and reports another project's removal", async (failure, code, cause) => {
  const preview = repository("preview");
  git(["remote", "remove", "origin"], preview);
  const kept = lane(preview, path.join(caseDir, "handmade"), "preview", true);
  const blocked = path.join(kept.dir, "node_modules", "dep"), file = path.join(blocked, "index.js");
  const root = repository();
  const free = lane(root, path.join(caseDir, "finished"), "finished");
  const cache = new WorktreeSweepCache(path.join(caseDir, "cache.json"));
  const missed = failure === "open" ? await allocatedBytes(blocked)
    : failure === "stat" ? fs.lstatSync(file).blocks * 512 : 0;
  const lstat = fs.promises.lstat;
  const statSpy = failure !== "stat" ? null : spyOn(fs.promises, "lstat").mockImplementation((async (target: fs.PathLike) => {
    if (String(target) === file) throw Object.assign(new Error("private fixture diagnostic"), { code });
    return lstat(target);
  }) as typeof lstat);
  const reads = failure === "stat" ? null : failDirectoryRead(target => target === blocked, failure, code);
  try {
    const report = await sweepMergedWorktrees(ports({
      repositories: [preview, root], cache, now: () => Date.UTC(2031, 0, 1),
      pipelines: [pipeline({ repoDir: root, worktreeDir: free.dir, branch: "finished" })],
      prs: [merged(31, "finished", free.tip)],
    }));
    expect(report.errors).toEqual([]);
    expect(report.progress).toMatchObject({ complete: true });
    expect(report.keptCounts).toEqual({ "not-created-by-delegatus": 1 });
    const row = report.kept[0]!;
    expect(row).toMatchObject({ path: kept.dir, partialSize: `${cause} (${code})` });
    expect(row.detail).toStartWith("not created by Delegatus");
    expect(JSON.stringify(report)).not.toContain("private fixture diagnostic");
    expect(row.allocation).toBeUndefined();
    reads?.restore(); statSpy?.mockRestore();
    const full = await allocatedBytes(kept.dir);
    expect(row.bytes).toBe(full - missed);
    expect(report.keptBytes).toEqual({ [row.reason]: row.bytes });
    expect(report.removed).toEqual([expect.objectContaining({ path: free.dir })]);
    expect(report.removedBytes).toBeGreaterThan(0);
    expect(report.removedBytes).toBe(report.removed[0]!.bytes);
    expect(fs.existsSync(free.dir)).toBe(false);
    expect(fs.existsSync(file)).toBe(true);

    const recovered = await sweepMergedWorktrees(ports({ repositories: [preview], cache, previous: report,
      now: () => Date.UTC(2031, 0, 1) + WORKTREE_SWEEP_INTERVAL_MS }));
    expect(recovered.kept[0]?.bytes).toBe(full);
    expect(recovered.kept[0]?.allocation).toBeDefined();
    expect(recovered.kept[0]?.partialSize).toBeUndefined();
  } finally {
    reads?.restore(); statSpy?.mockRestore();
    cache.close();
  }
});

test.each((["trim", "merged", "backup"] as const).flatMap(effect => (["open", "iterate"] as const).map(failure => [effect, failure] as const)))(
  "one failed read while sizing a %s (%s) deletes nothing there and a later project is still cleaned", async (effect, failure) => {
  const first = repository("preview"), root = repository();
  const held = lane(first, path.join(caseDir, "preview-pipeline-held"), "pipeline/held");
  const free = lane(root, path.join(caseDir, "finished"), "finished");
  const now = Date.UTC(2031, 0, 1);
  if (effect === "backup") fs.writeFileSync(path.join(held.dir, "unsaved.txt"), "unsaved work");
  const modules = path.join(held.dir, "node_modules"), blocked = path.join(modules, "dep");
  const contents = () => fs.readdirSync(held.dir, { recursive: true }).map(String).sort();
  const before = contents();
  const reads = failDirectoryRead(file => file === blocked, failure, "EACCES", 1);
  try {
    const report = await sweepMergedWorktrees(ports({ repositories: [first, root], now: () => now,
      pipelines: [pipeline({ id: "held", repoDir: first, worktreeDir: held.dir, branch: "pipeline/held",
        ...(effect === "backup" ? { state: "closed", baseRef: held.tip, closedAt: new Date(now - 2 * FINISHED_WORKTREE_RETENTION_MS).toISOString() } : {}) }),
        pipeline({ repoDir: root, worktreeDir: free.dir, branch: "finished" })],
      prs: [merged(31, "finished", free.tip), ...(effect === "merged" ? [merged(32, "pipeline/held", held.tip)] : [])],
    }));
    expect(reads.failures()).toBe(1);
    expect(report.errors).toEqual([]);
    expect(report.kept).toContainEqual(expect.objectContaining({ path: effect === "trim" ? modules : held.dir,
      pipelineId: "held", reason: "unreadable-tree", detail: "size measurement incomplete (EACCES)" }));
    expect(report.trimmed).toEqual([]);
    expect(report.trimmedBytes).toBe(0);
    expect(contents()).toEqual(before);
    expect(report.removed.map(row => row.path)).toEqual([free.dir]);
    expect(report.removedBytes).toBe(report.removed[0]!.bytes);
    expect(fs.existsSync(free.dir)).toBe(false);
  } finally { reads.restore(); }
});

test("a directory that vanishes while a removal is sized holds the checkout as changed", async () => {
  const root = repository(), { dir, tip } = lane(root, path.join(caseDir, "vanishing"), "vanishing");
  const reads = failDirectoryRead(file => file === path.join(dir, "node_modules", "dep"), "open", "ENOENT", 1);
  try {
    const report = await sweepMergedWorktrees(ports({ pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "vanishing" })],
      prs: [merged(33, "vanishing", tip)] }));
    expect(report.removed).toEqual([]);
    expect(report.kept).toEqual([expect.objectContaining({ path: dir, reason: "changed-during-inspection" })]);
    expect(fs.existsSync(dir)).toBe(true);
  } finally { reads.restore(); }
});

test("a measurement stops on an exception that is no filesystem read failure", async () => {
  const directory = path.join(caseDir, "unrelated"); fs.mkdirSync(directory);
  const codes: string[] = [];
  const reads = failDirectoryRead(file => file === directory, "iterate", "ERR_FIXTURE");
  try {
    await expect(measureKeptWorktreeAllocation(directory, [], new Set(), 4096, () => {}, code => { codes.push(code); }))
      .rejects.toMatchObject({ code: "ERR_FIXTURE" });
    expect(codes).toEqual([]);
  } finally { reads.restore(); }
});

test("a memory pause after a failed read keeps the earlier figure and withdraws its reuse", async () => {
  const root = repository();
  const other = lane(root, path.join(caseDir, "aa-other"), "other").dir, kept = lane(root, path.join(caseDir, "kept"), "kept").dir;
  const modules = path.join(kept, "node_modules");
  fs.mkdirSync(path.join(modules, "sibling")); fs.writeFileSync(path.join(modules, "sibling/index.js"), "sibling");
  const pipelines = [pipeline({ repoDir: root, worktreeDir: other, branch: "other", state: "running" }),
    pipeline({ repoDir: root, worktreeDir: kept, branch: "kept", state: "running" })];
  const cache = new WorktreeSweepCache(path.join(caseDir, "cache.json"));
  let at = Date.UTC(2031, 0, 1), pressured = false, previous: WorktreeSweepReport | null = null;
  const visit = async () => {
    const report = await sweepMergedWorktrees(ports({ pipelines, cache, previous, now: () => at, pause: () => pressured }));
    previous = JSON.parse(JSON.stringify(report)) as WorktreeSweepReport;
    at += WORKTREE_SWEEP_INTERVAL_MS;
    return { report, row: report.kept.find(row => row.path === kept)! };
  };
  try {
    const { row: complete } = await visit();
    expect(complete.allocation).toBeDefined();
    // The other checkout changed, so this slice measures both again.
    fs.writeFileSync(path.join(other, "new-entry"), "new");
    const reads = failDirectoryRead(file => path.dirname(file) === modules, "open", "EIO", 1, () => { pressured = true; });
    let paused;
    try { paused = await visit(); } finally { reads.restore(); }
    expect(reads.failures()).toBe(1);
    expect(paused.report.progress).toMatchObject({ paused: true });
    expect(paused.report.kept.find(row => row.path === other)?.allocation).toBeDefined();
    expect(paused.row).toMatchObject({ bytes: complete.bytes, partialSize: "unreadable-tree (EIO)" });
    expect(paused.row.allocation).toBeUndefined();

    pressured = false;
    const read = spyOn(fs.promises, "opendir");
    try {
      const { row } = await visit();
      expect(read.mock.calls.some(([file]) => String(file).startsWith(modules))).toBe(true);
      expect(row.bytes).toBe(complete.bytes);
      expect(row.partialSize).toBeUndefined();
      expect(row.allocation).toBeDefined();
    } finally { read.mockRestore(); }
  } finally { cache.close(); }
});

test("memory pressure during retained accounting keeps the slice's report and earlier figures", async () => {
  const root = repository(), { dir } = lane(root, path.join(caseDir, "widgets-pressure-accounting"), "pressure/accounting");
  for (let index = 0; index < 2048; index++) fs.writeFileSync(path.join(dir, `kept-${index}.txt`), "retained bytes");
  const lanes = [pipeline({ repoDir: root, worktreeDir: dir, branch: "pressure/accounting", state: "running", closedAt: null })];
  // The slice's own budget poll passes; pressure arrives inside the walk.
  let accounting = false, polls = 0;
  const report = await sweepMergedWorktrees(ports({ pipelines: lanes, prs: [], accountingEntryLimit: 4096,
    pause: () => accounting && polls++ > 0, phase: phase => { if (phase === "accounting") accounting = true; } }));
  expect(polls).toBeGreaterThan(1);
  expect(report.kept).toContainEqual(expect.objectContaining({ path: dir, bytes: 0 }));
  expect(report.progress).toMatchObject({ paused: true });
  expect(fs.existsSync(dir)).toBe(true);
});

test("retained-worktree accounting yields at its traversal checkpoint and can restart cleanly", async () => {
  const directory = path.join(caseDir, "retained-accounting"); fs.mkdirSync(directory);
  for (let index = 0; index < 2048; index++) fs.writeFileSync(path.join(directory, `entry-${index}`), "accounted bytes");
  let checks = 0;
  await expect(measureKeptWorktreeAllocation(directory, [], new Set(), 4096, () => {
    if (++checks === 2) throw Object.assign(new Error("pressure"), { reason: "memory" });
  })).rejects.toMatchObject({ reason: "memory" });
  expect(checks).toBe(2);
  const bytes = await measureKeptWorktreeAllocation(directory, [], new Set(), 4096, () => {});
  expect(bytes).toBeGreaterThan(0);
});

test("removal size accounting checks pressure during the recursive walk", async () => {
  const directory = path.join(caseDir, "removal-accounting-pressure"); fs.mkdirSync(directory);
  for (let index = 0; index < 2048; index++) fs.writeFileSync(path.join(directory, `entry-${index}`), "accounted bytes");
  let checks = 0;
  await expect(exclusiveBytes(directory, [], new Set(), { entries: Number.POSITIVE_INFINITY, check: () => {
    if (++checks === 2) throw Object.assign(new Error("pressure"), { reason: "memory" });
  } })).rejects.toMatchObject({ reason: "memory" });
  expect(checks).toBe(2);
});

test("the lane's PR is found by the delivered number when its head branch differs from the lane branch", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-bbbb"), "pipeline/bbbb");
  const report = await sweepMergedWorktrees(ports({
    pipelines: [pipeline({
      repoDir: root,
      worktreeDir: dir,
      branch: "pipeline/bbbb",
      state: "closed",
      delivery: { target: { branch: "feature/delivered", pr: 21 } } as SweptPipeline["delivery"],
    })],
    prs: [merged(21, "feature/delivered", tip)],
  }));
  expect(report.removed.map((removal) => removal.pr!.number)).toEqual([21]);
  expect(fs.existsSync(dir)).toBe(false);
});

test("a completed lane without a merged PR stays through retention, its clock started by the sweep that saw it settled", async () => {
  const root = repository();
  const { dir } = lane(root, path.join(caseDir, "widgets-pipeline-cccc"), "pipeline/cccc");
  const report = await sweepMergedWorktrees(ports({
    pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "pipeline/cccc" })],
    prs: [],
  }));
  expect(report.removed).toEqual([]);
  expect(report.kept).toEqual([expect.objectContaining({ path: dir, reason: "retention", pipelineId: "pipe-widgets-pipeline-cccc", firstSettledAt: report.at })]);
  expect(report.kept[0]!.detail).toBe(`eligible after ${new Date(Date.parse(report.at) + 3_600_000).toISOString()} when clean with every commit on a remote, otherwise after ${new Date(Date.parse(report.at) + FINISHED_WORKTREE_RETENTION_MS).toISOString()}`);
  expect(fs.existsSync(dir)).toBe(true);
  expect(branchExists(root, "pipeline/cccc")).toBe(true);
});

test("each guard keeps a merged worktree, and the main checkout is never a candidate", async () => {
  const root = repository();
  const mainTip = git(["rev-parse", "HEAD"], root);
  const untracked = lane(root, path.join(caseDir, "g-untracked"), "g/untracked");
  fs.writeFileSync(path.join(untracked.dir, "notes.txt"), "not committed\n");
  const modified = lane(root, path.join(caseDir, "g-modified"), "g/modified");
  fs.appendFileSync(path.join(modified.dir, "README.md"), "edit\n");
  const ahead = lane(root, path.join(caseDir, "g-ahead"), "g/ahead");
  const aheadMergedTip = ahead.tip;
  fs.writeFileSync(path.join(ahead.dir, "later.txt"), "after the merge\n");
  git(["add", "."], ahead.dir);
  git(["commit", "-q", "-m", "after merge"], ahead.dir);
  const unknownHead = lane(root, path.join(caseDir, "g-unknown-head"), "g/unknown-head");
  const busy = lane(root, path.join(caseDir, "g-busy"), "g/busy");
  const busySub = path.join(busy.dir, "src");
  fs.mkdirSync(busySub);
  const talking = lane(root, path.join(caseDir, "g-talking"), "g/talking");
  const open = lane(root, path.join(caseDir, "g-open"), "g/open");
  const locked = lane(root, path.join(caseDir, "g-locked"), "g/locked");
  const hosting = lane(root, path.join(caseDir, "g-hosting"), "g/hosting");
  git(["worktree", "lock", locked.dir], root);

  /* A real process with its working directory inside, found by the real /proc scan. */
  const sleeper = spawn("sleep", ["60"], { cwd: busySub, stdio: "ignore" });
  children.push(sleeper);
  await new Promise((resolve) => setTimeout(resolve, 100));

  const report = await sweepMergedWorktrees(ports({
    pipelines: [
      pipeline({ repoDir: root, worktreeDir: open.dir, branch: "g/open", state: "running" }),
      pipeline({ repoDir: root, worktreeDir: talking.dir, branch: "g/talking" }),
      /* An open lane provisioned from a linked checkout runs its git there. */
      pipeline({ repoDir: hosting.dir, worktreeDir: path.join(caseDir, "g-hosted"), branch: "g/hosted", state: "needs_review" }),
    ],
    conversationCwds: () => [path.join(talking.dir, "packages", "web")],
    scan: () => scanProcesses(),
    prs: [
      merged(1, "main", mainTip),
      merged(2, "g/untracked", untracked.tip),
      merged(3, "g/modified", modified.tip),
      merged(4, "g/ahead", aheadMergedTip),
      merged(5, "g/unknown-head", "f".repeat(40)),
      merged(6, "g/busy", busy.tip),
      merged(7, "g/talking", talking.tip),
      merged(8, "g/open", open.tip),
      merged(9, "g/locked", locked.tip),
      merged(10, "g/hosting", hosting.tip),
    ],
  }));

  const reasons = Object.fromEntries(report.kept.map((kept) => [path.basename(kept.path), kept.reason]));
  expect(reasons).toEqual({
    "g-untracked": "uncommitted",
    "g-modified": "uncommitted",
    "g-ahead": "unmerged-commits",
    "g-unknown-head": "pr-head-unknown",
    "g-busy": "in-use",
    "g-talking": "live-conversation",
    "g-open": "open-pipeline",
    "g-locked": "locked",
    "g-hosting": "open-pipeline",
  });
  expect(report.kept.find((kept) => kept.reason === "in-use")?.detail).toBe(`pid ${sleeper.pid}`);
  expect(report.removed).toEqual([]);
  expect(report.kept.some((kept) => kept.path === root)).toBe(false);
  for (const dir of [root, untracked.dir, modified.dir, ahead.dir, unknownHead.dir, busy.dir, talking.dir, open.dir, locked.dir, hosting.dir]) {
    expect(fs.existsSync(dir)).toBe(true);
  }
  expect(branchExists(root, "main")).toBe(true);
  expect(fs.readFileSync(path.join(untracked.dir, "notes.txt"), "utf8")).toBe("not committed\n");
}, 30_000); // Nine checkouts and real process scans can exceed the default on a busy host.

test("every linked layout of a registered repository is swept, nested checkouts first", async () => {
  const root = repository();
  const claude = lane(root, path.join(root, ".claude", "worktrees", "topic"), "topic");
  const dotted = lane(root, path.join(root, ".worktrees", "fix-1"), "fix-1");
  const plain = lane(root, path.join(root, "worktrees", "fix-2"), "fix-2");
  const outer = lane(root, path.join(caseDir, "sibling-outer"), "outer");
  const inner = lane(root, path.join(outer.dir, ".worktrees", "inner"), "inner");
  fs.writeFileSync(path.join(outer.dir, ".gitignore"), "node_modules/\n.worktrees/\n");
  git(["add", ".gitignore"], outer.dir);
  git(["commit", "-q", "-m", "ignore nested worktrees"], outer.dir);
  const outerTip = git(["rev-parse", "HEAD"], outer.dir);

  const report = await sweepMergedWorktrees(ports({
    /* Registered as an operator-created project, with no pipeline at all. */
    repositories: [root],
    prs: [
      merged(31, "topic", claude.tip),
      merged(32, "fix-1", dotted.tip),
      merged(33, "fix-2", plain.tip),
      merged(34, "outer", outerTip),
      merged(35, "inner", inner.tip),
    ],
  }));

  expect(report.kept).toEqual([]);
  expect(report.removed.map((removal) => removal.path).sort()).toEqual([claude.dir, dotted.dir, plain.dir, outer.dir, inner.dir].sort());
  expect(report.removed.findIndex((removal) => removal.path === inner.dir))
    .toBeLessThan(report.removed.findIndex((removal) => removal.path === outer.dir));
  for (const dir of [claude.dir, dotted.dir, plain.dir, outer.dir, inner.dir]) expect(fs.existsSync(dir)).toBe(false);
  expect(git(["worktree", "list", "--porcelain"], root).split("\n").filter((line) => line.startsWith("worktree ")).length).toBe(1);
});

test("a nested worktree that stays keeps the checkout holding it", async () => {
  const root = repository();
  const outer = lane(root, path.join(caseDir, "holder"), "holder");
  const inner = lane(root, path.join(outer.dir, "worktrees", "held"), "held");
  fs.writeFileSync(path.join(inner.dir, "draft.txt"), "uncommitted\n");
  const report = await sweepMergedWorktrees(ports({
    repositories: [root],
    prs: [merged(41, "holder", outer.tip), merged(42, "held", inner.tip)],
  }));
  expect(Object.fromEntries(report.kept.map((kept) => [kept.path, kept.reason]))).toEqual({
    [inner.dir]: "uncommitted",
    [outer.dir]: "holds-worktree",
  });
  expect(fs.existsSync(outer.dir)).toBe(true);
});

/* A `gh` as old as the Docker image's 2.23: it lists pull requests with the
   fields it knows and fails the whole command on one it does not, the way the
   forge sweep's `closingIssuesReferences` fails there. */
type GhRow = { number: number; headRefName: string; headRefOid: string; state: "MERGED" | "OPEN" | "CLOSED" };
function oldGh(rows: readonly GhRow[], calls: string[][] = []): GithubRunner {
  const known = new Set(["number", "url", "headRefName", "headRefOid", "state", "isDraft", "createdAt", "updatedAt"]);
  return async (args) => {
    calls.push(args);
    const fields = (args[args.indexOf("--json") + 1] ?? "").split(",");
    const unknown = fields.find((field) => !known.has(field));
    if (unknown) throw Object.assign(new Error("Command failed: gh pr list"), { code: 1, stderr: `Unknown JSON field: "${unknown}"` });
    const state = args[args.indexOf("--state") + 1];
    return JSON.stringify(rows
      .filter((row) => state === "all" || row.state.toLowerCase() === state)
      .map((row) => ({
        ...row,
        url: `https://github.com/${REPOSITORY}/pull/${row.number}`,
        isDraft: false,
        createdAt: "2026-09-24T00:00:00Z",
        updatedAt: "2026-09-24T00:00:00Z",
      })));
  };
}

const emptyCache = () => forgeCacheMergedPullRequests(() => ({ schemaVersion: 1, repositories: {} }));

test("under a gh that rejects closingIssuesReferences the forge cache stays empty, and gh still yields merged PRs with head commits", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-gggg"), "pipeline/gggg");
  const rows: GhRow[] = [
    { number: 81, headRefName: "pipeline/gggg", headRefOid: tip, state: "MERGED" },
    { number: 82, headRefName: "feature/open", headRefOid: "b".repeat(40), state: "OPEN" },
  ];
  const forgeFile = path.join(caseDir, "forge-links.json");
  resetForgeCacheForTests();
  const lanePipeline = { id: "pipe-gggg", project: "repo-fixture", state: "completed", branch: "pipeline/gggg", delivery: { target: { remote: `https://github.com/${REPOSITORY}.git`, pr: 81 } } } as unknown as Pipeline;
  const logged: string[] = [];
  await sweepForgeLinks({ now: () => Date.parse("2026-09-25T10:00:00Z"), run: oldGh(rows), loadPipelines: () => [lanePipeline], loadTasks: () => [], file: forgeFile, log: (message) => logged.push(message) });
  expect(readForgeCache(forgeFile).data.repositories[REPOSITORY]).toMatchObject({ completeSince: null, lastError: "command-failed" });
  expect(logged).toEqual([`[forge links] ${REPOSITORY}: command-failed`]);
  const cache = forgeCacheMergedPullRequests(() => readForgeCache(forgeFile).data);
  expect(cache(REPOSITORY)).toBeNull();

  const calls: string[][] = [];
  const source = productionMergedPullRequests({ cache, gh: ghMergedPullRequests(oldGh(rows, calls)) });
  expect(await source(REPOSITORY)).toEqual([merged(81, "pipeline/gggg", tip)]);
  expect(calls).toEqual([["pr", "list", "--repo", REPOSITORY, "--state", "merged", "--limit", "5000", "--json", "number,url,headRefName,headRefOid"]]);

  const report = await sweepMergedWorktrees(ports({
    pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "pipeline/gggg" })],
    mergedPullRequests: source,
  }));
  expect(report.removed).toEqual([expect.objectContaining({ path: dir, pr: { number: 81, url: `https://github.com/${REPOSITORY}/pull/81` } })]);
  expect(fs.existsSync(dir)).toBe(false);
  /* One gh read per repository per sweep, the removal included. */
  expect(calls.length).toBe(1);
  resetForgeCacheForTests();
});

test("a repository registered only as a project has its merged worktree removed through the production merge source", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(root, ".claude", "worktrees", "manual"), "manual");
  const source = productionMergedPullRequests({
    /* No pipeline or linked task names it, so the forge sweep never reads it. */
    cache: emptyCache(),
    gh: ghMergedPullRequests(oldGh([{ number: 91, headRefName: "manual", headRefOid: tip, state: "MERGED" }])),
  });
  const report = await sweepMergedWorktrees(ports({ repositories: [root], mergedPullRequests: source }));
  expect(report.kept).toEqual([]);
  expect(report.removed.map((removal) => [removal.path, removal.pr!.number])).toEqual([[dir, 91]]);
  expect(fs.existsSync(dir)).toBe(false);
  expect(branchExists(root, "manual")).toBe(true);
});

test("the gh merge source fails closed, and a complete forge cache answers without gh", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(root, ".worktrees", "kept"), "kept");
  const failing: GithubRunner = async () => { throw Object.assign(new Error("Command failed: gh"), { code: 1 }); };
  const garbled = (raw: string): GithubRunner => async () => raw;
  for (const gh of [failing, garbled("not json"), garbled("{}"), garbled(JSON.stringify([{ number: 1, url: 7, headRefName: "kept", headRefOid: tip }]))]) {
    const report = await sweepMergedWorktrees(ports({ repositories: [root], mergedPullRequests: productionMergedPullRequests({ cache: emptyCache(), gh: ghMergedPullRequests(gh) }) }));
    expect(report.kept.map((kept) => [kept.path, kept.reason])).toEqual([[dir, "forge-unavailable"]]);
  }
  /* A merged PR gh lists without a head commit proves nothing and matches nothing. */
  const headless = await ghMergedPullRequests(garbled(JSON.stringify([{ number: 2, url: `https://github.com/${REPOSITORY}/pull/2`, headRefName: "kept", headRefOid: "" }])))(REPOSITORY);
  expect(headless).toEqual([]);
  expect(fs.existsSync(dir)).toBe(true);

  let ghCalls = 0;
  const cached = [merged(3, "kept", tip)];
  const source = productionMergedPullRequests({ cache: () => cached, gh: async () => { ghCalls += 1; return null; } });
  expect(await source(REPOSITORY)).toEqual(cached);
  expect(ghCalls).toBe(0);
});

test("a dry run measures what it would remove and touches nothing", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-dddd"), "pipeline/dddd");
  let recorded = 0;
  const report = await sweepMergedWorktrees(ports({
    mode: "dry-run",
    pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "pipeline/dddd" })],
    prs: [merged(51, "pipeline/dddd", tip)],
    recordResolution: () => { recorded += 1; return true; },
  }));
  expect(report.mode).toBe("dry-run");
  expect(report.removed.map((removal) => removal.path)).toEqual([dir]);
  expect(report.removedBytes).toBeGreaterThan(20_000);
  expect(recorded).toBe(0);
  expect(fs.existsSync(dir)).toBe(true);
  expect(branchExists(root, "pipeline/dddd")).toBe(true);
  expect(fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "worktree-map.json"))).toBe(false);
});

test("an unreadable forge keeps every linked worktree, and a failed map write refuses the removal", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-eeee"), "pipeline/eeee");
  const pipelines = [pipeline({ repoDir: root, worktreeDir: dir, branch: "pipeline/eeee" })];
  const unreachable = await sweepMergedWorktrees(ports({ pipelines, prs: null }));
  expect(unreachable.kept.map((kept) => kept.reason)).toEqual(["forge-unavailable"]);
  const unrecorded = await sweepMergedWorktrees(ports({ pipelines, prs: [merged(61, "pipeline/eeee", tip)], recordResolution: () => false }));
  expect(unrecorded.kept.map((kept) => kept.reason)).toEqual(["map-write-failed"]);
  expect(fs.existsSync(dir)).toBe(true);
});

test.each([false, true])("the sweep releases its borrowed root when input throws %s", async throws => {
  let closed = 0;
  const options = { ...ports({}), close: async () => { closed += 1; } };
  if (throws) options.scan = () => { throw new Error("fixture scan failed"); };
  if (throws) await expect(sweepMergedWorktrees(options)).rejects.toThrow("fixture scan failed");
  else expect((await sweepMergedWorktrees(options)).removed).toEqual([]);
  expect(closed).toBe(1);
});

test("the sweep writes its report, and LLV_WORKTREE_SWEEP turns it off", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-ffff"), "pipeline/ffff");
  const made = (mode: WorktreeSweepPorts["mode"]) => Promise.resolve(ports({
    mode,
    pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "pipeline/ffff" })],
    prs: [merged(71, "pipeline/ffff", tip)],
  }));
  expect(await runWorktreeSweep({ LLV_WORKTREE_SWEEP: "0" }, made)).toBeNull();
  expect(fs.existsSync(dir)).toBe(true);
  const report = await runWorktreeSweep({}, made);
  const written = JSON.parse(fs.readFileSync(path.join(process.env.LLV_STATE_DIR!, "worktree-sweep-report.json"), "utf8"));
  expect(written).toEqual(JSON.parse(JSON.stringify(report)));
  expect(written.removed).toEqual([expect.objectContaining({ path: dir, pr: expect.objectContaining({ number: 71 }) })]);
  expect(fs.existsSync(dir)).toBe(false);

  let armed = 0;
  startWorktreeSweep({ env: { LLV_WORKTREE_SWEEP: "off" }, schedule: () => { armed += 1; return setTimeout(() => {}, 0); } });
  expect(armed).toBe(0);
  startWorktreeSweep({ env: {}, schedule: (callback, delay) => { armed += 1; return setTimeout(() => {}, delay); } });
  expect(armed).toBe(1);
});

test("merged pull requests come from the forge cache once it holds a complete read with head commits", () => {
  const oid = "a".repeat(40);
  const entry = (extra: Partial<ForgeCacheFile["repositories"][string]>) => ({
    canonical: null, completeSince: "2026-09-25T00:00:00Z", lastSweepAt: "2026-09-25T00:00:00Z", lastAttemptAt: null, lastError: null, issues: {}, headRefOids: true as const,
    prs: {
      "1": { url: "https://github.com/example/widgets/pull/1", headRefName: "b1", createdAt: "", state: "merged" as const, closes: [], checkedAt: "", headRefOid: oid },
      "2": { url: "https://github.com/example/widgets/pull/2", headRefName: "b2", createdAt: "", state: "open" as const, closes: [], checkedAt: "", headRefOid: oid },
      "3": { url: "https://github.com/example/widgets/pull/3", headRefName: "b3", createdAt: "", state: "merged" as const, closes: [], checkedAt: "" },
    },
    ...extra,
  });
  const read = (repositories: ForgeCacheFile["repositories"]) => forgeCacheMergedPullRequests(() => ({ schemaVersion: 1, repositories }));
  expect(read({ "example/widgets": entry({}) })("Example/Widgets")).toEqual([
    { number: 1, url: "https://github.com/example/widgets/pull/1", headRefName: "b1", headRefOid: oid },
  ]);
  /* Renamed: the record's old name keys the entry, the remote says the new one. */
  expect(read({ "example/old-widgets": entry({ canonical: "example/widgets" }) })("example/widgets")?.map((pr) => pr.number)).toEqual([1]);
  expect(read({})("example/widgets")).toBeNull();
  expect(read({ "example/widgets": entry({ completeSince: null }) })("example/widgets")).toBeNull();
  expect(read({ "example/widgets": entry({ headRefOids: undefined }) })("example/widgets")).toBeNull();
});

test("an ignored nested repository or .env keeps the worktree; rebuildable outputs do not", async () => {
  const root = repository();
  /* Shared by every worktree of the repository, so no lane has a changed .gitignore. */
  fs.appendFileSync(path.join(root, ".git", "info", "exclude"), ".worktrees/\n.env\n*.tsbuildinfo\n.next/\n");
  const nested = lane(root, path.join(caseDir, "ig-nested"), "ig/nested");
  const other = path.join(nested.dir, ".worktrees", "other");
  fs.mkdirSync(other, { recursive: true });
  git(["init", "-q", "-b", "main"], other);
  fs.writeFileSync(path.join(other, "wip.txt"), "uncommitted work of another repository\n");
  const env = lane(root, path.join(caseDir, "ig-env"), "ig/env");
  fs.writeFileSync(path.join(env.dir, ".env"), "LOCAL_SETTING=1\n");
  const clean = lane(root, path.join(caseDir, "ig-clean"), "ig/clean");
  fs.writeFileSync(path.join(clean.dir, "tsconfig.tsbuildinfo"), "{}");
  fs.mkdirSync(path.join(clean.dir, ".next", "cache"), { recursive: true });
  /* The status read that guarded before lists nothing for either. */
  expect(git(["status", "--porcelain=v1", "--untracked-files=all"], nested.dir)).toBe("");
  expect(git(["status", "--porcelain=v1", "--untracked-files=all"], env.dir)).toBe("");

  const report = await sweepMergedWorktrees(ports({
    repositories: [root],
    prs: [merged(91, "ig/nested", nested.tip), merged(92, "ig/env", env.tip), merged(93, "ig/clean", clean.tip)],
  }));
  expect(report.kept).toEqual([
    expect.objectContaining({ path: nested.dir, reason: "ignored-files", detail: ".worktrees/" }),
    expect.objectContaining({ path: env.dir, reason: "ignored-files", detail: ".env" }),
  ]);
  expect(report.removed.map((removal) => removal.path)).toEqual([clean.dir]);
  expect(fs.readFileSync(path.join(other, "wip.txt"), "utf8")).toContain("uncommitted");
  expect(fs.existsSync(path.join(env.dir, ".env"))).toBe(true);
  expect(fs.existsSync(clean.dir)).toBe(false);
});

test("the ignored-path classifier recognizes baseline outputs and keeps artifacts and unknown classes", () => {
  const raw = [
    "!! node_modules", "!! packages/web/node_modules/", "!! .next/", "!! tsconfig.tsbuildinfo",
    /* A cache with its own `*` .gitignore is listed file by file. */
    "!! .ruff_cache/.gitignore", "!! apps/api/.pytest_cache/v/", "!! apps/api/src/pkg.egg-info/",
    "!! .env.local", "!! .claude/settings.local.json", "!! .artifacts/", "!! notes/build.md.bak",
    "R  new.ts", "old.ts", "?? notes.txt", "",
  ].join("\0");
  expect(classifyStatus(raw)).toEqual({ changed: ["new.ts", "notes.txt"], ignored: [".env.local", ".claude/settings.local.json", ".artifacts/", "notes/build.md.bak"] });
  expect(classifyStatus(raw, true).ignored).toHaveLength(11);
});

test("the guards are read again after the measurement, right before each removal", async () => {
  const root = repository();
  const busy = lane(root, path.join(caseDir, "late-busy"), "late/busy");
  const hosting = lane(root, path.join(caseDir, "late-hosting"), "late/hosting");
  const talking = lane(root, path.join(caseDir, "late-talking"), "late/talking");
  const quiet = lane(root, path.join(caseDir, "late-quiet"), "late/quiet");
  const measured = new Set<string>();
  const measurementOrder: string[] = [];
  const scans: number[] = [];
  const report = await sweepMergedWorktrees(ports({
    repositories: [root],
    prs: [merged(101, "late/busy", busy.tip), merged(102, "late/hosting", hosting.tip), merged(103, "late/talking", talking.tip), merged(104, "late/quiet", quiet.tip)],
    measure: async (directory) => {
      measured.add(directory);
      measurementOrder.push(directory);
      return 1;
    },
    /* Each appears only after its own checkout was measured: a shell started
       there, a pipeline created with it as its repository, an agent spawned in it. */
    scan: () => {
      scans.push(measured.size);
      return measured.has(busy.dir)
        ? { ownNamespace: null, processes: [{ pid: 4242, paths: [path.join(busy.dir, "src")] }] } as unknown as ProcessScan
        : NO_PROCESSES;
    },
    currentPipelines: () => measured.has(hosting.dir)
      ? [pipeline({ repoDir: hosting.dir, worktreeDir: path.join(caseDir, "late-hosted"), branch: "late/hosted", state: "provisioning" })]
      : [],
    conversationCwds: () => measured.has(talking.dir) ? [talking.dir] : [],
  }));
  expect(Object.fromEntries(report.kept.map((kept) => [path.basename(kept.path), [kept.reason, kept.detail]]))).toEqual({
    "late-busy": ["in-use", "pid 4242"],
    "late-hosting": ["open-pipeline", undefined],
    "late-talking": ["live-conversation", undefined],
  });
  expect(report.removed.map((removal) => removal.path)).toEqual([quiet.dir]);
  for (const dir of [busy.dir, hosting.dir, talking.dir]) expect(fs.existsSync(dir)).toBe(true);
  /* One read up front, one per removal attempt after its measurement, and
     one more for the removal that went ahead, after its final status read. */
  expect(measurementOrder).toHaveLength(4);
  expect(scans).toEqual([0, ...measurementOrder.flatMap((directory, index) =>
    directory === quiet.dir ? [index + 1, index + 1] : [index + 1])]);
});

test("a completed or closed pipeline whose teardown or delivery has not settled still holds its checkout", async () => {
  const root = repository();
  const tearing = lane(root, path.join(caseDir, "unsettled-teardown"), "unsettled/teardown");
  const delivering = lane(root, path.join(caseDir, "unsettled-delivery"), "unsettled/delivery");
  const report = await sweepMergedWorktrees(ports({
    pipelines: [
      pipeline({ repoDir: root, worktreeDir: tearing.dir, branch: "unsettled/teardown", state: "closed", closeTeardown: { id: "t", phase: "running", waitingForActivation: false, acknowledgeHosts: true, flow: null } }),
      pipeline({ repoDir: root, worktreeDir: delivering.dir, branch: "unsettled/delivery", delivery: { target: {}, operation: { state: "running" } } as unknown as SweptPipeline["delivery"] }),
    ],
    prs: [merged(111, "unsettled/teardown", tearing.tip), merged(112, "unsettled/delivery", delivering.tip)],
  }));
  expect(report.kept.map((kept) => [path.basename(kept.path), kept.reason]).sort()).toEqual([
    ["unsettled-delivery", "open-pipeline"],
    ["unsettled-teardown", "open-pipeline"],
  ]);
  expect(report.removed).toEqual([]);
});

test("a pipeline state the sweep does not know holds its checkout", async () => {
  const root = repository();
  const future = lane(root, path.join(caseDir, "future-state"), "future/state");
  const report = await sweepMergedWorktrees(ports({
    pipelines: [pipeline({ repoDir: root, worktreeDir: future.dir, branch: "future/state", state: "archiving" as unknown as SweptPipeline["state"] })],
    prs: [merged(113, "future/state", future.tip)],
  }));
  expect(report.kept.map((kept) => [path.basename(kept.path), kept.reason])).toEqual([["future-state", "open-pipeline"]]);
  expect(report.removed).toEqual([]);
  expect(fs.existsSync(future.dir)).toBe(true);
});

test("a git status that fails keeps the worktree as uncommitted", async () => {
  const root = repository();
  const unreadable = lane(root, path.join(caseDir, "status-fails"), "status/fails");
  const report = await sweepMergedWorktrees(ports({
    pipelines: [pipeline({ repoDir: root, worktreeDir: unreadable.dir, branch: "status/fails" })],
    git: (args, cwd) => args[0] === "status"
      ? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: index file corrupt" })
      : realGit(args, cwd),
    prs: [merged(114, "status/fails", unreadable.tip)],
  }));
  expect(report.kept).toEqual([expect.objectContaining({ path: unreadable.dir, reason: "uncommitted", detail: "git status failed: fatal: index file corrupt" })]);
  expect(report.removed).toEqual([]);
  expect(fs.existsSync(unreadable.dir)).toBe(true);
  expect(branchExists(root, "status/fails")).toBe(true);
});

test("a commit made on a detached HEAD after the listing keeps the worktree as unmerged-commits", async () => {
  const root = repository();
  const detached = lane(root, path.join(caseDir, "late-commit"), "late/commit");
  git(["checkout", "-q", "--detach"], detached.dir);
  git(["branch", "-D", "late/commit"], root);
  let late = "";
  const report = await sweepMergedWorktrees(ports({
    /* The delivered PR number alone makes the detached checkout a candidate. */
    pipelines: [pipeline({
      repoDir: root,
      worktreeDir: detached.dir,
      branch: "late/commit",
      delivery: { target: { branch: "late/commit", pr: 115 } } as SweptPipeline["delivery"],
    })],
    /* The owner commits while the sweep works: after the listing, before the
       status read, and the committing process is gone before the removal. */
    git: (args, cwd) => {
      if (args[0] === "status" && cwd === detached.dir && !late) {
        fs.writeFileSync(path.join(detached.dir, "late.txt"), "late\n");
        git(["add", "late.txt"], detached.dir);
        git(["commit", "-q", "-m", "late"], detached.dir);
        late = git(["rev-parse", "HEAD"], detached.dir);
      }
      return realGit(args, cwd);
    },
    prs: [merged(115, "late/commit", detached.tip)],
  }));
  expect(late).not.toBe("");
  expect(report.kept).toEqual([expect.objectContaining({ path: detached.dir, reason: "unmerged-commits", detail: "#115" })]);
  expect(report.removed).toEqual([]);
  expect(fs.existsSync(detached.dir)).toBe(true);
  expect(git(["rev-parse", "HEAD"], detached.dir)).toBe(late);
});

test("a commit made after the measurement is proven again right before the removal", async () => {
  const root = repository();
  const moving = lane(root, path.join(caseDir, "moving"), "moving");
  const report = await sweepMergedWorktrees(ports({
    repositories: [root],
    prs: [merged(116, "moving", moving.tip)],
    measure: async (directory) => {
      fs.writeFileSync(path.join(directory, "later.txt"), "later\n");
      git(["add", "later.txt"], directory);
      git(["commit", "-q", "-m", "later"], directory);
      return 1;
    },
  }));
  expect(report.kept).toEqual([expect.objectContaining({ path: moving.dir, reason: "unmerged-commits" })]);
  expect(report.removed).toEqual([]);
  expect(fs.existsSync(moving.dir)).toBe(true);
  expect(branchExists(root, "moving")).toBe(true);
});

test.each(["on", "dry-run"] as const)("a nested worktree created during measurement keeps its parent in %s mode", async mode => {
  const root = repository();
  const outer = lane(root, path.join(caseDir, "outer"), "topic/outer");
  const inner = path.join(outer.dir, "node_modules/local-checkout");
  let innerTip = "";
  const report = await sweepMergedWorktrees(ports({ mode, repositories: [root], prs: [merged(116, "topic/outer", outer.tip)],
    measure: async () => {
      const nested = lane(root, inner, "topic/unique-inner");
      innerTip = nested.tip;
      return 123;
    } }));
  expect(report.removed).toHaveLength(0);
  expect(report.kept).toEqual([expect.objectContaining({ path: outer.dir, reason: "holds-worktree", detail: inner })]);
  expect(fs.readFileSync(path.join(inner, "topic-unique-inner.txt"), "utf8")).toBe("topic/unique-inner\n");
  expect(git(["rev-parse", "HEAD"], inner)).toBe(innerTip);
  expect(branchExists(root, "topic/unique-inner")).toBe(true);
});

test("a nested worktree created during the final status command keeps its parent", async () => {
  const root = repository();
  const outer = lane(root, path.join(caseDir, "outer"), "topic/outer");
  const inner = path.join(outer.dir, "node_modules/local-checkout");
  let statuses = 0;
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(116, "topic/outer", outer.tip)],
    git: async (args, cwd) => {
      const result = await realGit(args, cwd);
      if (cwd === outer.dir && args[0] === "status" && ++statuses === 2) lane(root, inner, "topic/unique-inner");
      return result;
    } }));
  expect(report.removed).toHaveLength(0);
  expect(report.kept[0]!.reason).toBe("holds-worktree");
  expect(fs.readFileSync(path.join(inner, "topic-unique-inner.txt"), "utf8")).toBe("topic/unique-inner\n");
});

test.each(["locked", "unreadable"])("worktree registration becoming %s during measurement refuses removal", async change => {
  const root = repository();
  const outer = lane(root, path.join(caseDir, "outer"), "topic/outer");
  let measured = false;
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(116, "topic/outer", outer.tip)],
    measure: async () => { measured = true; if (change === "locked") git(["worktree", "lock", outer.dir], root); return 123; },
    git: async (args, cwd) => change === "unreadable" && measured && args[0] === "worktree" && args[1] === "list"
      ? { code: 1, stdout: "", stderr: "fixture listing failure" } : realGit(args, cwd) }));
  expect(report.removed).toHaveLength(0);
  expect(report.kept[0]!.reason).toBe(change === "locked" ? "locked" : "uncommitted");
  expect(fs.existsSync(outer.dir)).toBe(true);
  expect(branchExists(root, "topic/outer")).toBe(true);
});

test("a project registered at a merged, clean linked worktree keeps its root", async () => {
  const root = repository();
  const project = lane(root, path.join(caseDir, "project-at-linked"), "project/linked");
  const inner = lane(root, path.join(caseDir, "project-holds-inner"), "project/inner");
  const other = lane(root, path.join(caseDir, "project-sibling"), "project/sibling");
  fs.mkdirSync(path.join(inner.dir, "packages", "web"), { recursive: true });
  const report = await sweepMergedWorktrees(ports({
    repositories: [project.dir, path.join(inner.dir, "packages", "web")],
    prs: [merged(117, "project/linked", project.tip), merged(118, "project/inner", inner.tip), merged(119, "project/sibling", other.tip)],
  }));
  expect(report.repositories).toEqual([root]);
  expect(report.kept).toEqual([]);
  expect(report.removed.map((removal) => removal.path)).toEqual([other.dir]);
  expect(fs.existsSync(project.dir)).toBe(true);
  expect(fs.existsSync(inner.dir)).toBe(true);
  expect(branchExists(root, "project/linked")).toBe(true);
});

test("the mode knob reads on, off and dry-run", () => {
  expect(worktreeSweepMode({})).toBe("on");
  expect(worktreeSweepMode({ LLV_WORKTREE_SWEEP: "1" })).toBe("on");
  expect(worktreeSweepMode({ LLV_WORKTREE_SWEEP: "0" })).toBeNull();
  expect(worktreeSweepMode({ LLV_WORKTREE_SWEEP: "off" })).toBeNull();
  expect(worktreeSweepMode({ LLV_WORKTREE_SWEEP: "dry-run" })).toBe("dry-run");
});

test("live or waiting conversations: hosted, freshly starting, or holding a queued message", () => {
  const now = Date.parse("2026-09-25T12:00:00Z");
  const cwds = liveOrWaitingConversationCwds({
    entries: {
      a: { cwd: "/w/live", status: "live" },
      b: { cwd: "/w/idle", status: "idle" },
      c: { cwd: "/w/starting", status: "starting", pendingAction: "spawn", updatedAt: "2026-09-25T11:00:00Z" },
      d: { cwd: "/w/stale-start", status: "starting", pendingAction: "spawn", updatedAt: "2026-07-14T05:54:16Z" },
      e: { cwd: "/w/dead", status: "dead" },
      f: { cwd: "/w/unhosted", status: "unhosted" },
    },
    conversations: {
      q: { generations: [{ launchProfile: { cwd: "/w/old" } }, { launchProfile: { cwd: "/w/queued" } }] },
      r: { generations: [{ launchProfile: { cwd: "/w/delivered" } }] },
      s: { generations: [{ launchProfile: { cwd: "/w/assigned" } }] },
      /* Written and never confirmed: the message may still be on its way. */
      u: { generations: [{ launchProfile: { cwd: "/w/uncertain" } }] },
    },
    heldDeliveries: {
      h1: { conversationId: "q", state: "held" },
      h2: { conversationId: "r", state: "delivered" },
      h3: { conversationId: "s", state: "assigned" },
      h4: { conversationId: "u", state: "delivery-uncertain" },
    },
  }, now);
  expect(cwds.sort()).toEqual(["/w/assigned", "/w/idle", "/w/live", "/w/queued", "/w/starting", "/w/uncertain"]);
});

function finishedRegistryConversation(dir: string) {
  const filename = path.join(process.env.LLV_STATE_DIR!, "agent-registry.json");
  const registry = new AgentRegistry(filename, () => false, undefined, { sqliteMode: "sqlite" });
  const sessionId = createHash("sha256").update("finished-sweep-conversation").digest("hex").slice(0, 32)
    .replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5");
  const key = { engine: "codex" as const, sessionId };
  const artifactPath = path.join(caseDir, `${key.sessionId}.jsonl`);
  const processIdentity = { pid: 61001, startIdentity: "finished-host", bootEpoch: "fixture-boot" };
  registry.upsert({ key, artifactPath, cwd: dir, accountId: null, status: "idle", host: null,
    claimEpoch: 1, claimOwner: null, pendingAction: null,
    structuredHost: { kind: "codex-app-server", endpoint: "stdio:finished", process: processIdentity,
      writerClaimEpoch: 1, eventCursor: 1, protocolVersion: null, activeTurnRef: null,
      pendingAttention: [], activeFlags: [] } });
  registry.reconcileConversations([{ engine: "codex", path: artifactPath, accountId: null,
    launchProfile: emptyLaunchProfile({ cwd: dir }),
    turn: { state: "terminal", source: "lifecycle", terminalAt: "2026-10-01T00:00:00Z" },
    observedAt: "2026-10-01T00:00:00Z" }]);
  expect(registry.captureStructuredTerminationSurvivors(key, processIdentity,
    [{ pid: 61002, startIdentity: "finished-child", bootEpoch: "fixture-boot" }])).not.toBeNull();
  return { registry, filename, key, processIdentity, artifactPath };
}

test("a settled registry conversation with dead captured hosts releases its linked checkout", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "finished-lane"), "pipeline/finished");
  const { filename, key } = finishedRegistryConversation(dir);
  // Reopen the actual SQLite layout: capture evidence outlives the host.
  const reopened = new AgentRegistry(filename, () => false, undefined, { sqliteMode: "sqlite" });
  expect(reopened.readOnlySnapshot().entries[`codex:${key.sessionId}`]?.status).toBe("idle");
  const report = await sweepMergedWorktrees(ports({
    pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "pipeline/finished" })],
    prs: [merged(71, "pipeline/finished", tip)],
    conversationCwds: () => liveOrWaitingConversationCwds(reopened.worktreeProtectionSnapshot(),
      Date.parse("2026-10-21T00:00:00Z"), () => true),
  }));
  expect(report.kept.filter(row => row.reason === "live-conversation")).toEqual([]);
  expect(report.removed.map(row => row.path)).toEqual([dir]);
  expect(fs.existsSync(dir)).toBe(false);
});

test("a failed migration's parked message releases its dead conversation's linked checkout", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "parked-lane"), "pipeline/parked");
  const { registry, filename, artifactPath } = finishedRegistryConversation(dir);
  const conversation = registry.conversationForPath(artifactPath)!;
  const migration = { intentId: "parked-switch", targetId: "target", revision: 1,
    error: null, updatedAt: "2026-10-01T00:00:00Z" };
  registry.setConversationMigration(conversation.id, { ...migration, phase: "preparing" });
  const delivery = registry.holdDelivery(conversation.id, "Continue when the switch completes", "parked-message");
  expect(delivery).toMatchObject({ state: "held", generationId: null, attempts: 0, waitReason: "switching-accounts" });
  registry.setConversationMigration(conversation.id, { ...migration, phase: "failed-recoverable", error: "successor failed" });
  const reopened = new AgentRegistry(filename, () => false, undefined, { sqliteMode: "sqlite" });
  const report = await sweepMergedWorktrees(ports({
    pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "pipeline/parked", state: "closed" })],
    prs: [merged(72, "pipeline/parked", tip)],
    conversationCwds: () => liveOrWaitingConversationCwds(reopened.worktreeProtectionSnapshot(),
      Date.parse("2026-10-21T00:00:00Z"), () => true),
  }));
  expect(report.kept.filter(row => row.reason === "live-conversation")).toEqual([]);
  expect(report.removed.map(row => row.path)).toEqual([dir]);
  expect(reopened.readOnlySnapshot().heldDeliveries[delivery.id]?.state).toBe("held");
});

for (const owner of ["structured", "survivor", "claimant"] as const)
  test.each(["alive", "unverified"] as const)(`a ${owner} owner that is %s protects a settled registry conversation`, (verdict) => {
    const { registry, filename, key } = finishedRegistryConversation(caseDir);
    const entry = registry.readOnlySnapshot().entries[`codex:${key.sessionId}`]!;
    const identity = (pid: number) => ({ pid, startIdentity: `owner-${pid}`, bootEpoch: "fixture-boot" });
    registry.upsert({ ...entry, status: "dead", claimOwner: `structured-host:${JSON.stringify(identity(61005))}` });
    const livePid = { structured: 61001, survivor: 61002, claimant: 61005 }[owner];
    const reopened = new AgentRegistry(filename, () => false, undefined, { sqliteMode: "sqlite" });
    const cwds = liveOrWaitingConversationCwds(reopened.worktreeProtectionSnapshot(), Date.parse("2026-10-21T00:00:00Z"),
      current => processIdentityProvenDead(current, {
        pidAlive: pid => pid === livePid,
        processIdentity: () => verdict === "unverified" ? null : (livePid === 61001 ? "finished-host"
          : livePid === 61002 ? "finished-child" : `owner-${livePid}`),
        bootEpoch: () => "fixture-boot",
      }));
    expect(cwds).toEqual([caseDir]);
  });

test.each(["busy", "unknown", "pending", "active-turn", "missing-owner", "unreadable-claim"] as const)(
  "%s evidence keeps the captured conversation's checkout", (kind) => {
    const { registry, key } = finishedRegistryConversation(caseDir);
    const file = structuredClone(registry.readOnlySnapshot());
    const entry = file.entries[`codex:${key.sessionId}`]!;
    const conversation = Object.values(file.conversations)[0]!;
    if (kind === "busy" || kind === "unknown") conversation.turn.state = kind;
    if (kind === "pending") entry.pendingAction = "resume";
    if (kind === "active-turn") entry.structuredHost!.activeTurnRef = "current-turn";
    if (kind === "missing-owner") { entry.structuredHost!.process = null; entry.structuredTerminationSurvivors = []; }
    if (kind === "unreadable-claim") entry.claimOwner = "unreadable-owner";
    expect(liveOrWaitingConversationCwds(file, Date.parse("2026-10-21T00:00:00Z"), () => true)).toEqual([caseDir]);
  });

test.each(["held", "assigned", "delivery-uncertain"] as const)("a runnable %s message keeps its checkout", (state) => {
  const { registry, artifactPath } = finishedRegistryConversation(caseDir);
  const conversation = registry.conversationForPath(artifactPath)!;
  registry.setConversationMigration(conversation.id, { intentId: "switch", phase: "preparing",
    targetId: "target", revision: 1, error: null, updatedAt: "2026-10-01T00:00:00Z" });
  const delivery = registry.holdDelivery(conversation.id, "Continue", "queued-message");
  const file = structuredClone(registry.readOnlySnapshot());
  file.heldDeliveries[delivery.id]!.state = state;
  file.conversations[conversation.id]!.migration!.phase = state === "held" ? "committed" : "failed-recoverable";
  expect(liveOrWaitingConversationCwds(file, Date.parse("2026-10-21T00:00:00Z"), () => true)).toEqual([caseDir]);
});

test.each(["requested", "waiting-turn", "preparing", "successor-starting", "verifying"] as const)(
  "a %s migration keeps its checkout before its successor publishes a host", (phase) => {
    const { registry, artifactPath } = finishedRegistryConversation(caseDir);
    const conversation = registry.conversationForPath(artifactPath)!;
    registry.setConversationMigration(conversation.id, { intentId: "active-switch", phase,
      targetId: "target", revision: 1, error: null, updatedAt: "2026-10-01T00:00:00Z" });
    expect(liveOrWaitingConversationCwds(registry.worktreeProtectionSnapshot(),
      Date.parse("2026-10-21T00:00:00Z"), () => true)).toEqual([caseDir]);
  });

test("bounded owner proof rotates across passes and releases settled dead rows beyond the budget", () => {
  const { registry } = finishedRegistryConversation(caseDir);
  const snapshot = registry.readOnlySnapshot();
  const template = Object.values(snapshot.entries)[0]!;
  const conversation = Object.values(snapshot.conversations)[0]!;
  const entries: typeof snapshot.entries = {};
  const conversations: typeof snapshot.conversations = {};
  for (let index = 0; index <= CONVERSATION_PROCESS_PROBE_LIMIT; index++) {
    const generationId = `settled-generation-${String(index).padStart(5, "0")}`;
    const key = `${conversation.engine}:${generationId}`;
    entries[key] = { ...template, key: key as unknown as typeof template.key, cwd: path.join(caseDir, String(index)), status: "dead",
      structuredHost: { ...template.structuredHost!, process: { pid: 70000 + index,
        startIdentity: `proof-${index}`, bootEpoch: "fixture-boot" } },
      structuredTerminationSurvivors: [] };
    conversations[`settled-conversation-${index}`] = {
      ...conversation,
      id: `settled-conversation-${index}` as typeof conversation.id,
      generations: conversation.generations.map((generation, generationIndex) =>
        generationIndex === conversation.generations.length - 1 ? { ...generation, id: generationId } : generation),
    };
  }
  const settled = { entries, conversations };
  const calls: number[] = [];
  for (let pass = 0; pass < 2; pass++) {
    let probes = 0;
    const at = pass * WORKTREE_SWEEP_INTERVAL_MS;
    const cwds = liveOrWaitingConversationCwds(settled, at, () => { probes++; return true; });
    calls.push(probes);
    expect(probes).toBeLessThanOrEqual(CONVERSATION_PROCESS_PROBE_LIMIT);
    if (pass === 0) expect(cwds.length).toBeGreaterThan(0);
  }
  expect(calls).toEqual([CONVERSATION_PROCESS_PROBE_LIMIT, 1]);
});

test("dead conversations sharing a checkout stay on one proof page", () => {
  const { registry } = finishedRegistryConversation(caseDir);
  const snapshot = registry.readOnlySnapshot();
  const template = Object.values(snapshot.entries)[0]!;
  const conversation = Object.values(snapshot.conversations)[0]!;
  const sharedCwd = path.join(caseDir, "0-shared-checkout");
  const entries: typeof snapshot.entries = {};
  const conversations: typeof snapshot.conversations = {};
  for (let index = 0; index <= CONVERSATION_PROCESS_PROBE_LIMIT; index++) {
    const generationId = `shared-generation-${String(index).padStart(5, "0")}`;
    const key = `${conversation.engine}:${generationId}`;
    entries[key] = { ...template, key: key as unknown as typeof template.key,
      cwd: index === 0 || index === CONVERSATION_PROCESS_PROBE_LIMIT ? sharedCwd : path.join(caseDir, `row-${String(index).padStart(5, "0")}`),
      status: "dead", structuredHost: { ...template.structuredHost!, process: { pid: 71000 + index,
        startIdentity: `shared-${index}`, bootEpoch: "fixture-boot" } }, structuredTerminationSurvivors: [] };
    conversations[`shared-conversation-${index}`] = {
      ...conversation,
      id: `shared-conversation-${index}` as typeof conversation.id,
      generations: conversation.generations.map((generation, generationIndex) => generationIndex === conversation.generations.length - 1
        ? { ...generation, id: generationId } : generation),
    };
  }
  let probes = 0;
  const status = conversationCwdStatus({ entries, conversations }, 0, () => { probes++; return true; });
  expect(probes).toBe(CONVERSATION_PROCESS_PROBE_LIMIT);
  expect(status.held).not.toContain(sharedCwd);
  expect(status.deferred).not.toContain(sharedCwd);
});

test("dead owners in separate checkout subdirectories converge across proof pages", () => {
  const { registry } = finishedRegistryConversation(caseDir);
  const snapshot = registry.readOnlySnapshot();
  const template = Object.values(snapshot.entries)[0]!;
  const conversation = Object.values(snapshot.conversations)[0]!;
  const entries: typeof snapshot.entries = {};
  const conversations: typeof snapshot.conversations = {};
  for (let index = 0; index <= CONVERSATION_PROCESS_PROBE_LIMIT; index++) {
    const generationId = `subdir-generation-${String(index).padStart(5, "0")}`;
    const key = `${conversation.engine}:${generationId}`;
    entries[key] = { ...template, key: key as unknown as typeof template.key,
      cwd: path.join(caseDir, index === 0 ? "src" : "tests", `row-${index}`), status: "dead",
      structuredHost: { ...template.structuredHost!, process: { pid: 72000 + index,
        startIdentity: `subdir-${index}`, bootEpoch: "fixture-boot" } }, structuredTerminationSurvivors: [] };
    conversations[`subdir-conversation-${index}`] = { ...conversation,
      id: `subdir-conversation-${index}` as typeof conversation.id,
      generations: conversation.generations.map((generation, generationIndex) => generationIndex === conversation.generations.length - 1
        ? { ...generation, id: generationId } : generation) };
  }
  const state = { entries, conversations };
  for (let pass = 0; pass < 2; pass++) {
    const at = pass * WORKTREE_SWEEP_INTERVAL_MS;
    let probes = 0;
    const result = conversationCwdStatus(state, at, () => { probes++; return true; });
    expect(probes).toBeLessThanOrEqual(CONVERSATION_PROCESS_PROBE_LIMIT);
    expect(result.held.length + result.deferred.length).toBeLessThanOrEqual(CONVERSATION_PROCESS_PROBE_LIMIT + 1);
  }
  let result = conversationCwdStatus(state, 2 * WORKTREE_SWEEP_INTERVAL_MS, () => true);
  for (let pass = 3; pass < 20 && (result.held.length || result.deferred.length); pass++)
    result = conversationCwdStatus(state, pass * WORKTREE_SWEEP_INTERVAL_MS, () => true);
  expect(result.held).toEqual([]);
  expect(result.deferred).toEqual([]);
});

test("unreadable claim remains held without letting readable peers exceed the proof budget", () => {
  const { registry } = finishedRegistryConversation(caseDir);
  const snapshot = registry.readOnlySnapshot();
  const template = Object.values(snapshot.entries)[0]!;
  const conversation = Object.values(snapshot.conversations)[0]!;
  const entries: typeof snapshot.entries = {};
  const conversations: typeof snapshot.conversations = {};
  for (let index = 0; index <= CONVERSATION_PROCESS_PROBE_LIMIT; index++) {
    const generationId = `unreadable-generation-${String(index).padStart(5, "0")}`;
    const key = `${conversation.engine}:${generationId}`;
    entries[key] = { ...template, key: key as unknown as typeof template.key, cwd: caseDir, status: "dead",
      structuredHost: { ...template.structuredHost!, process: { pid: 73000 + index,
        startIdentity: `unreadable-${index}`, bootEpoch: "fixture-boot" } },
      structuredTerminationSurvivors: [], ...(index === CONVERSATION_PROCESS_PROBE_LIMIT ? { claimOwner: "malformed" } : {}) };
    conversations[`unreadable-conversation-${index}`] = { ...conversation,
      id: `unreadable-conversation-${index}` as typeof conversation.id,
      generations: conversation.generations.map((generation, generationIndex) => generationIndex === conversation.generations.length - 1
        ? { ...generation, id: generationId } : generation) };
  }
  let probes = 0;
  const result = conversationCwdStatus({ entries, conversations }, 0, () => { probes++; return true; });
  expect(probes).toBeLessThanOrEqual(CONVERSATION_PROCESS_PROBE_LIMIT);
  expect(result.held).toContain(caseDir);
});

test("a live owner shared by many settled entries is probed once per pass and keeps every checkout", () => {
  const { registry } = finishedRegistryConversation(caseDir);
  const snapshot = registry.readOnlySnapshot();
  const template = Object.values(snapshot.entries)[0]!;
  const conversation = Object.values(snapshot.conversations)[0]!;
  const entries: typeof snapshot.entries = {};
  const conversations: typeof snapshot.conversations = {};
  const shared = { pid: 75999, startIdentity: "shared-live", bootEpoch: "fixture-boot" };
  for (let index = 0; index <= CONVERSATION_PROCESS_PROBE_LIMIT; index++) {
    const generationId = `claimed-generation-${String(index).padStart(5, "0")}`;
    const key = `${conversation.engine}:${generationId}`;
    entries[key] = { ...template, key: key as unknown as typeof template.key,
      cwd: path.join(caseDir, `claimed-${String(index).padStart(5, "0")}`), status: "idle",
      claimOwner: `structured-host:${JSON.stringify(shared)}`,
      structuredHost: { ...template.structuredHost!, process: { pid: 75000 + index,
        startIdentity: `claimed-${index}`, bootEpoch: "fixture-boot" } }, structuredTerminationSurvivors: [] };
    conversations[`claimed-conversation-${index}`] = { ...conversation,
      id: `claimed-conversation-${index}` as typeof conversation.id,
      turn: { ...conversation.turn, state: "idle" },
      generations: conversation.generations.map((generation, generationIndex) => generationIndex === conversation.generations.length - 1
        ? { ...generation, id: generationId } : generation) };
  }
  const cwds = Object.values(entries).map(entry => entry.cwd).sort();
  for (let pass = 0; pass < 4; pass++) {
    const probed: string[] = [];
    const result = conversationCwdStatus({ entries, conversations }, pass * WORKTREE_SWEEP_INTERVAL_MS, identity => {
      probed.push(JSON.stringify(identity));
      return identity.startIdentity !== shared.startIdentity;
    });
    expect(probed.length).toBeLessThanOrEqual(CONVERSATION_PROCESS_PROBE_LIMIT);
    expect(new Set(probed).size).toBe(probed.length);
    expect([...result.held, ...result.deferred].sort()).toEqual(cwds);
  }
});

test("proof-page deferrals preserve a finished lane's retention clock until proofs converge, and fresh activity restarts it", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "zz-proof-target"), "pipeline/proof-target");
  const { registry } = finishedRegistryConversation(dir);
  const snapshot = registry.readOnlySnapshot();
  const template = Object.values(snapshot.entries)[0]!;
  const conversation = Object.values(snapshot.conversations)[0]!;
  const entries: typeof snapshot.entries = {};
  const conversations: typeof snapshot.conversations = {};
  const generation = (id: string, generationId: string) => ({ ...conversation, id: id as typeof conversation.id,
    generations: conversation.generations.map((item, index) => index === conversation.generations.length - 1
      ? { ...item, id: generationId } : item) });
  for (let index = 0; index <= CONVERSATION_PROCESS_PROBE_LIMIT; index++) {
    const generationId = `retention-generation-${String(index).padStart(5, "0")}`;
    const key = `${conversation.engine}:${generationId}`;
    entries[key] = { ...template, key: key as unknown as typeof template.key,
      cwd: index === CONVERSATION_PROCESS_PROBE_LIMIT ? dir : path.join(caseDir, `aa-proof-${String(index).padStart(5, "0")}`),
      status: "dead", structuredHost: { ...template.structuredHost!, process: { pid: 74000 + index,
        startIdentity: `retention-${index}`, bootEpoch: "fixture-boot" } }, structuredTerminationSurvivors: [] };
    conversations[`retention-conversation-${index}`] = generation(`retention-conversation-${index}`, generationId);
  }
  /* Owner pages hold sorted proof keys; start on the hour that selects the
     page without the target, so the first pass must defer it. */
  const proofKey = (identity: object) => createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  const targetIdentity = { pid: 74000 + CONVERSATION_PROCESS_PROBE_LIMIT,
    startIdentity: `retention-${CONVERSATION_PROCESS_PROBE_LIMIT}`, bootEpoch: "fixture-boot" };
  const keys = Object.values(entries).map(entry => proofKey(entry.structuredHost!.process!)).sort();
  const targetPage = Math.floor(keys.indexOf(proofKey(targetIdentity)) / CONVERSATION_PROCESS_PROBE_LIMIT);
  const closedAt = "2026-10-01T00:00:00.000Z";
  const hourOf = (hour: number) => Date.parse(closedAt) + hour * WORKTREE_SWEEP_INTERVAL_MS;
  const start = Math.floor(hourOf(0) / WORKTREE_SWEEP_INTERVAL_MS) % 2 === targetPage ? 1 : 0;
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch: "pipeline/proof-target", state: "closed",
    baseRef: tip, closedAt });
  const freshKey = `${conversation.engine}:fresh-generation`;
  const freshPid = 79000;
  let freshAlive = true;
  let previous: Awaited<ReturnType<typeof sweepMergedWorktrees>> | undefined;
  const reports: Awaited<ReturnType<typeof sweepMergedWorktrees>>[] = [];
  const probes: number[] = [];
  const sweep = async (hour: number) => {
    const at = hourOf(hour);
    let count = 0;
    const report = await sweepMergedWorktrees(ports({ pipelines: [owner], prs: [], previous, now: () => at,
      conversationCwds: () => conversationCwdStatus({ entries, conversations }, at, identity => {
        count++;
        return identity.pid !== freshPid || !freshAlive;
      }) }));
    probes.push(count);
    reports.push(report);
    previous = report;
    return report;
  };
  const reads = failDirectoryRead(file => file === path.join(dir, "node_modules", "dep"), "open", "EACCES");
  try { await sweep(start); } finally { reads.restore(); }
  expect(previous?.kept).toContainEqual(expect.objectContaining({ path: dir, partialSize: "unreadable-tree (EACCES)" }));
  /* A slice that leaves the lane unvisited replays its row; the deferred proof
     must still not count as activity there. */
  const continued = await sweepMergedWorktrees(ports({ pipelines: [owner], prs: [], previous, now: () => hourOf(start) + 1,
    conversationCwds: () => ({ held: [], deferred: [dir] }) }));
  expect(continued.progress?.visited).toBe(0);
  const replayed = continued.kept.find(row => row.path === dir);
  expect(replayed).toMatchObject({ reason: "live-conversation", firstSettledAt: closedAt, partialSize: "unreadable-tree (EACCES)",
    observedAt: reports[0]!.kept.find(row => row.path === dir)!.observedAt });
  previous = continued;
  for (const hour of [start + 1, start + 2]) await sweep(hour);
  expect(reports[0]!.kept).toContainEqual(expect.objectContaining({ path: dir, reason: "live-conversation",
    firstSettledAt: closedAt, detail: "owner proof deferred by per-pass budget" }));
  // Earlier dead proofs persist, so the next pass probes only what is left.
  expect(reports[1]!.kept).toContainEqual(expect.objectContaining({ path: dir, reason: "retention", firstSettledAt: closedAt }));
  expect(reports[2]!.kept).toContainEqual(expect.objectContaining({ path: dir, reason: "retention", firstSettledAt: closedAt }));
  expect(probes.every(count => count <= CONVERSATION_PROCESS_PROBE_LIMIT)).toBe(true);
  expect(probes[0]! + probes[1]!).toBe(CONVERSATION_PROCESS_PROBE_LIMIT + 1);
  expect(probes[2]).toBe(0);

  /* A new conversation starts in the checkout: its unknown owner is probed,
     found alive, and the activity drops the retention clock. */
  entries[freshKey] = { ...template, key: freshKey as unknown as typeof template.key, cwd: path.join(dir, "src"), status: "dead",
    structuredHost: { ...template.structuredHost!, process: { pid: freshPid, startIdentity: "fresh", bootEpoch: "fixture-boot" } },
    structuredTerminationSurvivors: [] };
  conversations["fresh-conversation"] = generation("fresh-conversation", "fresh-generation");
  const busy = await sweep(start + 3);
  const busyRow = busy.kept.find(row => row.path === dir);
  expect(busyRow).toEqual(expect.objectContaining({ reason: "live-conversation" }));
  expect(busyRow?.detail).toBeUndefined();
  expect(busyRow?.firstSettledAt).toBeUndefined();
  freshAlive = false;
  const restarted = await sweep(start + 4);
  expect(restarted.kept).toContainEqual(expect.objectContaining({ path: dir, reason: "retention", firstSettledAt: restarted.at }));
  expect(probes.slice(3)).toEqual([1, 1]);
  // The original clock would have released it by hour 98; the restarted one keeps it.
  expect((await sweep(98)).kept).toContainEqual(expect.objectContaining({ path: dir, reason: "retention", firstSettledAt: restarted.at }));
  expect(fs.existsSync(dir)).toBe(true);
  remoteRepository(root); git(["push", "-q", "origin", "pipeline/proof-target"], root);
  expect((await sweep(start + 4 + 97)).removed.map(row => row.path)).toContain(dir);
  expect(fs.existsSync(dir)).toBe(false);
});

test.each(["process", "conversation", "delivery"] as const)("a late %s still prevents removal after captured hosts were proven dead", async (kind) => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "late-holder"), "pipeline/late-holder");
  const { registry, key, processIdentity, artifactPath } = finishedRegistryConversation(dir);
  const conversation = registry.conversationForPath(artifactPath)!;
  const migration = { intentId: "retry-switch", targetId: "target", revision: 1,
    error: null, updatedAt: "2026-10-01T00:00:00Z" };
  if (kind === "delivery") {
    registry.setConversationMigration(conversation.id, { ...migration, phase: "preparing" });
    registry.holdDelivery(conversation.id, "Continue after retry", "retry-message");
    registry.setConversationMigration(conversation.id, { ...migration, phase: "failed-recoverable" });
  }
  let measured = false;
  const report = await sweepMergedWorktrees(ports({
    pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "pipeline/late-holder" })],
    prs: [merged(73, "pipeline/late-holder", tip)],
    conversationCwds: () => liveOrWaitingConversationCwds(registry.worktreeProtectionSnapshot(),
      Date.parse("2026-10-21T00:00:00Z"), identity => identity.pid !== 61008),
    scan: () => measured && kind === "process"
      ? { ownNamespace: null, processes: [{ pid: 61007, paths: [dir], namespace: null, stamped: false }] } : NO_PROCESSES,
    measure: async () => {
      measured = true;
      if (kind === "conversation") registry.captureStructuredTerminationSurvivors(key, processIdentity,
        [{ pid: 61008, startIdentity: "late-holder", bootEpoch: "fixture-boot" }]);
      if (kind === "delivery") registry.setConversationMigration(conversation.id, { ...migration, phase: "preparing" });
      return 1;
    },
  }));
  expect(measured).toBe(true);
  expect(report.removed).toEqual([]);
  expect(report.kept).toContainEqual(expect.objectContaining({ path: dir,
    reason: kind === "process" ? "in-use" : "live-conversation" }));
  expect(fs.existsSync(dir)).toBe(true);
});

test("the porcelain listing parses branches, detached heads, locks and prunable entries", () => {
  const raw = [
    "worktree /r", "HEAD aaa", "branch refs/heads/main", "",
    "worktree /r-lane", "HEAD bbb", "detached", "locked reason", "",
    "worktree /gone", "HEAD ccc", "branch refs/heads/x", "prunable gitdir file points to non-existent location", "",
  ].join("\0");
  expect(parseWorktreeList(raw)).toEqual([
    { path: "/r", head: "aaa", branch: "main", locked: false, prunable: false, bare: false },
    { path: "/r-lane", head: "bbb", branch: null, locked: true, prunable: false, bare: false },
    { path: "/gone", head: "ccc", branch: "x", locked: false, prunable: true, bare: false },
  ]);
});

test("the Viewer's listing keeps a removed lane's conversations under the parent repository", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-gggg"), "pipeline/gggg");
  const parentProject = projectForCwd(root)!;
  const roots: Record<RootKey, string> = {
    "codex-sessions": path.join(caseDir, "codex-sessions"),
    "claude-projects": path.join(caseDir, "claude-projects"),
    "claude-tasks": path.join(caseDir, "claude-tasks"),
    "openclaw-sessions": path.join(caseDir, "openclaw"),
    "copilot-sessions": path.join(caseDir, "copilot-sessions"),
    "antigravity-sessions": path.join(caseDir, "antigravity-sessions"),
  };
  for (const directory of Object.values(roots)) fs.mkdirSync(directory, { recursive: true });
  /* A stage conversation that ran in the lane, and one in a subdirectory of it. */
  const stage = path.join(roots["claude-projects"], dir.replace(/[^a-zA-Z0-9]/g, "-"), "stage-session.jsonl");
  const nested = path.join(roots["codex-sessions"], "nested-session.jsonl");
  fs.mkdirSync(path.dirname(stage), { recursive: true });
  fs.writeFileSync(stage, JSON.stringify({ type: "user", cwd: dir, message: { content: "Build the lane" } }) + "\n");
  fs.writeFileSync(nested, JSON.stringify({ type: "session_meta", payload: { cwd: path.join(dir, "src", "lib") } }) + "\n");

  const report = await sweepMergedWorktrees(ports({
    pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "pipeline/gggg" })],
    prs: [merged(81, "pipeline/gggg", tip)],
  }));
  expect(report.removed.map((removal) => removal.path)).toEqual([dir]);
  expect(fs.existsSync(dir)).toBe(false);

  /* A fresh process: only what is on disk can place them now. */
  const listed = await listInFreshProcess(roots);
  const byPath = new Map(listed.files.map((entry) => [entry.path, entry]));
  expect(byPath.get(stage)?.project).toBe(parentProject);
  expect(byPath.get(nested)?.project).toBe(parentProject);
  const catalog = listed.projectCatalog.filter((entry) => entry.conversations > 0).map((entry) => entry.project);
  expect(catalog).toEqual([parentProject]);
});

async function listInFreshProcess(roots: Record<RootKey, string>): Promise<{ files: FileEntry[]; projectCatalog: Array<{ project: string; conversations: number }> }> {
  const modulePath = path.join(import.meta.dir, "..", "scanner", "discover.ts");
  const child = Bun.spawn({
    cmd: [process.execPath, "-e", `
      const { discoverFilesWithProjectCatalog } = await import(${JSON.stringify(modulePath)});
      const result = await discoverFilesWithProjectCatalog(${JSON.stringify(roots)}, undefined, { persist: false });
      process.stdout.write(JSON.stringify({ files: result.files, projectCatalog: result.projectCatalog }));
    `],
    env: { ...process.env, LLV_STATE_DIR: process.env.LLV_STATE_DIR! },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (exitCode !== 0) throw new Error(`fresh listing process failed (${exitCode}): ${error}`);
  return JSON.parse(output);
}

function cacheLane() {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".artifacts/\n");
  const { dir } = lane(root, path.join(caseDir, "widgets-pipeline-cache"), "pipeline/cache");
  fs.rmSync(path.join(dir, "node_modules"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".artifacts/cache/bundle"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".artifacts/cache/bundle/cache.fixture.js"), "cache");
  fs.writeFileSync(path.join(dir, ".env"), "private fixture");
  fs.writeFileSync(path.join(dir, "untracked"), "keep");
  const owner = pipeline({ id: "cache", state: "closed", repoDir: root, worktreeDir: dir, branch: "pipeline/cache" });
  return { root, dir, owner };
}
test("a settled lane trims only its proved fixture bundle without a merged PR", async () => {
  const { dir, owner } = cacheLane();
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner] }));
  expect(report.trimmed).toEqual([{ path: path.join(dir, ".artifacts/cache/bundle"), bytes: expect.any(Number), pipelineId: "cache" }]);
  expect(report.trimmedBytes).toBeGreaterThan(0);
  expect(fs.existsSync(path.join(dir, ".artifacts/cache/bundle"))).toBe(false);
  for (const name of [".env", "untracked", ".git"]) expect(fs.existsSync(path.join(dir, name))).toBe(true);
  expect(report.kept).toContainEqual(expect.objectContaining({ path: dir, reason: "retention" }));
});

test.each(["on", "dry-run"] as const)("a retained settled lane trims its nonempty Next build in %s mode", async mode => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".next/\n");
  const { dir } = lane(root, path.join(caseDir, "widgets-pipeline-next"), "pipeline/next");
  fs.rmSync(path.join(dir, "node_modules"), { recursive: true });
  const next = path.join(dir, ".next");
  fs.mkdirSync(next);
  fs.writeFileSync(path.join(next, "BUILD_ID"), "generated build");
  const owner = pipeline({ id: "next", repoDir: root, worktreeDir: dir, branch: "pipeline/next" });
  const report = await sweepMergedWorktrees(ports({ mode, pipelines: [owner] }));
  expect(report.kept[0]!.reason).toBe("retention");
  expect(report.trimmed).toEqual([{ path: next, bytes: expect.any(Number), pipelineId: "next" }]);
  expect(report.trimmedBytes).toBeGreaterThan(0);
  expect(fs.existsSync(next)).toBe(mode === "dry-run");
  expect(fs.existsSync(path.join(dir, ".git"))).toBe(true);
});

test.each(["tracked", "unignored", "nested-repository", "nested-artifacts", "late-repository", "late-worktree", "late-process", "late-aliased-conversation", "late-symlink"])("build trim preserves %s contents", async guard => {
  const root = repository();
  if (guard !== "tracked" && guard !== "unignored") fs.appendFileSync(path.join(root, ".git/info/exclude"), "dist/\n");
  const { dir } = lane(root, path.join(caseDir, "widgets-pipeline-build"), "pipeline/build");
  fs.rmSync(path.join(dir, "node_modules"), { recursive: true });
  const output = path.join(dir, "dist");
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(output, "index.js"), "generated output");
  const owner = pipeline({ id: "build", repoDir: root, worktreeDir: dir, branch: "pipeline/build" });
  if (guard === "tracked") { git(["add", "dist"], dir); git(["commit", "-q", "-m", "tracked output"], dir); }
  if (guard === "nested-repository") git(["init", "-q", path.join(output, "source")], root);
  if (guard === "nested-artifacts") {
    fs.mkdirSync(path.join(output, ".artifacts"));
    fs.writeFileSync(path.join(output, ".artifacts/capture.png"), "retained capture");
  }
  const outside = path.join(caseDir, "external-output");
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "keep"), "keep target");
  // A conversation that names the checkout through a link is outside the read
  // of this checkout's own directory; only a read of all of them shows it.
  const alias = path.join(caseDir, "checkout-alias");
  fs.symlinkSync(dir, alias);
  let checks = 0, busy = false, talking = false;
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner],
    conversationCwds: within => talking && !within ? [alias] : [],
    scan: () => busy ? { ...NO_PROCESSES, processes: [{ pid: 123, paths: [dir] }] } as ProcessScan : NO_PROCESSES,
    git: async (args, cwd) => {
      const result = await realGit(args, cwd);
      if (args[0] === "ls-files" && args.at(-1) === "dist" && ++checks === 2) {
        if (guard === "late-repository") git(["init", "-q", path.join(output, "source")], root);
        if (guard === "late-worktree") lane(root, path.join(output, "checkout"), "topic/private-build");
        if (guard === "late-process") busy = true;
        if (guard === "late-aliased-conversation") talking = true;
        if (guard === "late-symlink") {
          fs.renameSync(output, path.join(dir, "previous-dist"));
          fs.symlinkSync(outside, output);
        }
      }
      return result;
    } }));
  expect(report.removed).toEqual([]);
  expect(report.trimmed).toEqual([]);
  expect(fs.existsSync(output)).toBe(true);
  expect(fs.readFileSync(path.join(outside, "keep"), "utf8")).toBe("keep target");
  if (guard.startsWith("late-")) expect(checks).toBe(2);
});

test.each(["nested-worktree", "lock", "prunable", "unreadable"])("cache trim refreshes Git guards after measurement: %s", async (guard) => {
  const { root, dir, owner } = cacheLane();
  const next = path.join(dir, ".artifacts/cache/bundle");
  const privateFile = path.join(next, "checkout", "private-work");
  let measured = false;
  const report = await sweepMergedWorktrees(ports({
    pipelines: [owner],
    measure: async () => {
      if (guard === "nested-worktree") {
        git(["worktree", "add", "-q", "-b", "private", path.dirname(privateFile), "main"], root);
        fs.writeFileSync(privateFile, "keep private work");
      }
      if (guard === "lock") git(["worktree", "lock", dir], root);
      measured = true;
      return 100;
    },
    git: async (args, cwd) => {
      if (measured && args[0] === "worktree" && args[1] === "list") {
        if (guard === "unreadable") return { code: 1, stdout: "", stderr: "metadata unavailable" };
        if (guard === "prunable") return { code: 0, stdout: `worktree ${root}\0HEAD abc\0\0worktree ${dir}\0HEAD abc\0prunable metadata missing\0\0`, stderr: "" };
      }
      return realGit(args, cwd);
    },
  }));
  expect(measured).toBe(true);
  expect(report.trimmed).toEqual([]);
  expect(fs.readFileSync(path.join(next, "cache.fixture.js"), "utf8")).toBe("cache");
  if (guard === "nested-worktree") {
    expect(fs.readFileSync(privateFile, "utf8")).toBe("keep private work");
    expect(fs.existsSync(path.join(path.dirname(privateFile), ".git"))).toBe(true);
  }
});
test.each(["open", "shared-open", "process", "conversation", "main", "unowned", "wrong-name", "registered", "locked", "late-process"])("fixture-bundle guard: %s", async (guard) => {
  const { root, dir, owner } = cacheLane();
  let scans = 0;
  const processScan = { ...NO_PROCESSES, processes: [{ pid: 123, paths: [path.join(dir, "nested")] }] } as ProcessScan;
  const options = ports({ pipelines: [owner] });
  if (guard === "open") owner.state = "running";
  if (guard === "shared-open") options.pipelines = [owner, { ...owner, id: "other", state: "running" }];
  if (guard === "process") options.scan = () => processScan;
  if (guard === "late-process") options.scan = () => ++scans > 1 ? processScan : NO_PROCESSES;
  if (guard === "conversation") options.conversationCwds = () => [path.join(dir, "nested")];
  if (guard === "main") owner.worktreeDir = root;
  if (guard === "unowned") { options.pipelines = []; options.repositories = [root]; }
  if (guard === "wrong-name") owner.id = "different";
  if (guard === "registered") options.repositories = [root, dir];
  if (guard === "locked") git(["worktree", "lock", dir], root);
  const report = await sweepMergedWorktrees(options);
  expect(report.trimmed).toEqual([]);
  expect(fs.existsSync(path.join(dir, ".artifacts/cache/bundle/cache.fixture.js"))).toBe(true);
});
test("fixture bundle symlink is skipped; nested symlinks never lose their target", async () => {
  const { dir, owner } = cacheLane();
  const outside = path.join(caseDir, "outside");
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "keep"), "keep");
  fs.rmSync(path.join(dir, ".artifacts/cache/bundle"), { recursive: true });
  fs.symlinkSync(outside, path.join(dir, ".artifacts/cache/bundle"));
  expect((await sweepMergedWorktrees(ports({ pipelines: [owner] }))).trimmed).toEqual([]);
  expect(fs.readFileSync(path.join(outside, "keep"), "utf8")).toBe("keep");
  fs.unlinkSync(path.join(dir, ".artifacts/cache/bundle")); fs.mkdirSync(path.join(dir, ".artifacts/cache/bundle"));
  fs.symlinkSync(outside, path.join(dir, ".artifacts/cache/bundle/link"));
  expect((await sweepMergedWorktrees(ports({ pipelines: [owner] }))).trimmed).toHaveLength(0);
  expect(fs.readFileSync(path.join(outside, "keep"), "utf8")).toBe("keep");
});
test("dry-run reports fixture bundle bytes and keeps the files", async () => {
  const { dir, owner } = cacheLane();
  const report = await sweepMergedWorktrees(ports({ mode: "dry-run", pipelines: [owner] }));
  expect(report.trimmed).toHaveLength(1);
  expect(fs.existsSync(path.join(dir, ".artifacts/cache/bundle/cache.fixture.js"))).toBe(true);
});

test("an archived settled owner still trims when the live list no longer contains it", async () => {
  const { dir, owner } = cacheLane();
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], currentPipelines: () => [] }));
  expect(report.trimmed).toHaveLength(1);
  expect(fs.existsSync(path.join(dir, ".artifacts/cache/bundle"))).toBe(false);
});
test("a settled lane created from a linked checkout trims its own cache", async () => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".artifacts/\n");
  const source = lane(root, path.join(caseDir, "widgets-linked"), "source/linked").dir;
  const dir = lane(root, `${source}-pipeline-cache`, "pipeline/cache").dir;
  fs.rmSync(path.join(dir, "node_modules"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".artifacts/cache/bundle"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".artifacts/cache/bundle/cache.fixture.js"), "cache");
  const owner = pipeline({ id: "cache", state: "closed", repoDir: source, worktreeDir: dir, branch: "pipeline/cache" });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner] }));
  expect(report.trimmed).toHaveLength(1);
  expect(fs.existsSync(path.join(dir, ".artifacts/cache/bundle"))).toBe(false);
  expect(fs.existsSync(source)).toBe(true);
});

const RETAIN_NOW = Date.parse("2026-10-06T12:00:00Z");
const OLD_TERMINAL = new Date(RETAIN_NOW - FINISHED_WORKTREE_RETENTION_MS - 1).toISOString();
test.each(["conversation", "process", "pipeline"])("a %s holding a symlink cwd preserves its physical checkout and branch", async guard => {
  const root = repository(); remoteRepository(root);
  const dir = path.join(caseDir, "alias-checkout");
  const branch = "topic/alias-guard";
  git(["worktree", "add", "-q", "-b", branch, dir, "main"], root);
  const alias = path.join(caseDir, "checkout-alias");
  fs.symlinkSync(dir, alias, "dir");
  const cwd = path.join(alias, "pending-directory");
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch, baseRef: git(["rev-parse", "HEAD"], dir), closedAt: OLD_TERMINAL });
  const queued = () => liveOrWaitingConversationCwds({ heldDeliveries: { delivery: { state: "held", conversationId: "queued" } },
    conversations: { queued: { generations: [{ launchProfile: { cwd } }] } } });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner, ...(guard === "pipeline"
    ? [pipeline({ id: "open-alias", repoDir: root, worktreeDir: alias, branch, state: "running" })] : [])],
    conversationCwds: guard === "conversation" ? queued : () => [],
    scan: () => guard === "process" ? { ownNamespace: null, processes: [{ pid: 456789, namespace: null, stamped: true, paths: [cwd] }] } : NO_PROCESSES,
    now: () => RETAIN_NOW }));
  expect(report.removed).toEqual([]);
  expect(report.kept[0]!.reason).toBe(guard === "conversation" ? "live-conversation" : guard === "process" ? "in-use" : "open-pipeline");
  expect(fs.existsSync(path.join(dir, "README.md"))).toBeTrue();
  expect(branchExists(root, branch)).toBeTrue();
});

test("a conversation acquiring a symlink cwd during measurement preserves the checkout", async () => {
  const root = repository(); remoteRepository(root);
  const dir = path.join(caseDir, "late-alias");
  git(["worktree", "add", "-q", "-b", "topic/late-alias", dir, "main"], root);
  const alias = path.join(caseDir, "cwd-alias");
  fs.symlinkSync(dir, alias, "dir");
  let conversations: string[] = [];
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch: "topic/late-alias", baseRef: git(["rev-parse", "HEAD"], dir), closedAt: OLD_TERMINAL });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], conversationCwds: () => conversations,
    now: () => RETAIN_NOW, measure: async () => { conversations = [alias]; return 1; } }));
  expect(report.removed).toEqual([]);
  expect(report.kept[0]!.reason).toBe("live-conversation");
  expect(fs.existsSync(dir)).toBeTrue();
});

test("a finished owner recorded through a symlink releases its physical checkout after retention", async () => {
  const root = repository(); remoteRepository(root);
  const dir = path.join(caseDir, "finished-alias");
  git(["worktree", "add", "-q", "-b", "topic/finished-alias", dir, "main"], root);
  const alias = path.join(caseDir, "owner-alias");
  fs.symlinkSync(dir, alias, "dir");
  const owner = pipeline({ repoDir: root, worktreeDir: alias, branch: "topic/finished-alias", baseRef: git(["rev-parse", "HEAD"], dir), closedAt: OLD_TERMINAL });
  const parentProject = projectForCwd(root);
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => RETAIN_NOW }));
  expect(report.removed).toHaveLength(1);
  expect(report.removed[0]!.pipelineId).toBe(owner.id);
  expect(fs.existsSync(dir)).toBeFalse();
  globalCache("project-info-cwd-v2").clear();
  globalCache("worktree-git").clear();
  expect(projectForCwd(alias)).toBe(parentProject);
});

test("a project registered through a symlink retains its physical root checkout", async () => {
  const root = repository(); remoteRepository(root);
  const dir = path.join(caseDir, "project-alias");
  git(["worktree", "add", "-q", "-b", "topic/project-alias", dir, "main"], root);
  const alias = path.join(caseDir, "project-root-alias");
  fs.symlinkSync(dir, alias, "dir");
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch: "topic/project-alias", baseRef: git(["rev-parse", "HEAD"], dir), closedAt: OLD_TERMINAL });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], repositories: [root, alias], now: () => RETAIN_NOW }));
  expect(report.removed).toEqual([]);
  expect(fs.existsSync(dir)).toBeTrue();
});

function remoteRepository(root: string): string {
  const remote = path.join(caseDir, "remote.git");
  fs.mkdirSync(remote);
  git(["init", "--bare", "-q"], remote);
  git(["remote", "set-url", "origin", remote], root);
  git(["push", "-q", "origin", "main"], root);
  return remote;
}

test.each(["replacement", "graft"].flatMap(override => ["remote", "merged"].map(proof => [override, proof])))("a %s history override cannot prove an unpublished tip preserved by %s", async (override, proof) => {
  const root = repository(); remoteRepository(root);
  const advertised = git(["rev-parse", "HEAD"], root);
  const { dir, tip } = lane(root, path.join(caseDir, "literal-history"), "pipeline/literal-history");
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch: "pipeline/literal-history", closedAt: OLD_TERMINAL });
  if (override === "replacement") git(["replace", "--graft", advertised, tip], root);
  else fs.writeFileSync(path.join(root, ".git/info/grafts"), `${advertised} ${tip}\n`);
  // The altered graph invents ancestry which the advertised object lacks.
  expect(git(["merge-base", "--is-ancestor", tip, advertised], root)).toBe("");
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], prs: proof === "merged" ? [merged(176, owner.branch, advertised)] : [], now: () => RETAIN_NOW }));
  expect(report.removed[0]!.preservation).toBe("backup");
  expect(expectBackup(owner).head).toBe(tip);
  expect(git(["rev-parse", `refs/heads/${owner.branch}`], root)).toBe(tip);
});

test.each(["completed", "closed"] as const)("a retained %s lane without a PR frees its remotely preserved base", async state => {
  const root = repository(); remoteRepository(root);
  const dir = path.join(caseDir, "widgets-pipeline-base");
  git(["worktree", "add", "-q", "-b", "pipeline/base", dir, "main"], root);
  const baseRef = git(["rev-parse", "HEAD"], dir);
  const owner = pipeline({ id: "base", repoDir: root, worktreeDir: dir, branch: "pipeline/base", state, baseRef, closedAt: OLD_TERMINAL });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => RETAIN_NOW }));
  expect(report.removed).toEqual([expect.objectContaining({ path: dir, pr: null, preservation: "remote-ref" })]);
  expect(fs.existsSync(dir)).toBe(false);
  expect(fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "worktree-map.json"))).toBe(true);
});

test("retention, local-only commits and stale remote-tracking refs preserve finished work", async () => {
  const root = repository(); remoteRepository(root);
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-local"), "pipeline/local");
  git(["update-ref", "refs/remotes/origin/stale", tip], root);
  const owner = pipeline({ id: "local", repoDir: root, worktreeDir: dir, branch: "pipeline/local", closedAt: new Date(RETAIN_NOW).toISOString() });
  const young = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => RETAIN_NOW }));
  expect(young.kept[0]!.reason).toBe("retention");
  owner.closedAt = OLD_TERMINAL;
  const retained = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => RETAIN_NOW }));
  expect(retained.removed[0]!.preservation).toBe("backup");
  expect(expectBackup(owner).head).toBe(tip);
  git(["push", "-q", "origin", "pipeline/local"], root);
  /* Checkout storage is released while the local branch stays available. */
  expect(branchExists(root, "pipeline/local")).toBe(true);
});

test.each(["merge-batch", "review-export", "attribution"])("with the foreign opt-in, an unrecorded %s checkout under a temp root follows the same retention and remote proof", async role => {
  const root = repository(); remoteRepository(root);
  const temp = path.join(caseDir, "tmp");
  const dir = path.join(temp, `llv-${role}-fixture/checkout`);
  git(["worktree", "add", "--detach", dir, "main"], root);
  const first = await sweepMergedWorktrees(ports({ foreign: true, repositories: [root], tempRoots: [temp], now: () => RETAIN_NOW }));
  expect(first.removed).toHaveLength(0);
  expect(first.kept).toEqual([expect.objectContaining({ path: dir, reason: "retention", firstSettledAt: first.at })]);
  const options = ports({ foreign: true, repositories: [root], tempRoots: [temp], previous: first, now: () => RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS });
  const dry = await sweepMergedWorktrees({ ...options, mode: "dry-run" });
  expect(dry.removed).toHaveLength(1);
  expect(fs.existsSync(dir)).toBe(true);
  expect(fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "worktree-map.json"))).toBe(false);
  const removed = await sweepMergedWorktrees(options);
  expect(removed.removed[0]!.preservation).toBe("remote-ref");
  expect(fs.existsSync(dir)).toBe(false);
});

function mergerBatch(prefix = "merge-batch") {
  const root = repository();
  const run = path.join(caseDir, "tmp/llv-merger-run");
  const branch = `${prefix}/11111111-1111-1111-1111-111111111111`;
  const { dir, tip } = lane(root, path.join(run, "merge-batch-fixture/checkout"), branch);
  const file = path.join(run, "merge-batch.json");
  const base = git(["rev-parse", "main"], root);
  const row = (number: number) => ({ number, reviewed: tip, head: tip, reviewBase: base,
    view: { number, title: "Reviewed change", body: "", state: "OPEN", isDraft: false, baseRefName: "main",
      headRefOid: tip, headRefName: "topic/reviewed", closingIssuesReferences: [], headRepository: { name: "widgets" } },
    patch: "", commit: tip, paths: [], detail: "" });
  // Bind the fixture to the production writer's full current contract.
  const state: MergeBatchState = { version: 3, repo: root, work: dir, branch, base, tip, landed: true,
    gated: null, batch: { number: 77, url: merged(77, branch, tip).url }, published: tip, refreshes: 0, gates: [], attributionLog: [],
    rows: [{ ...row(77), status: "merged", detail: "closed" }, { ...row(78), status: "deferred" }] };
  const save = () => fs.writeFileSync(file, JSON.stringify(state));
  const options = ports({ repositories: [root], prs: [merged(77, branch, tip)], now: () => RETAIN_NOW });
  return { root, run, branch, dir, tip, file, state, save, options };
}

test("a merged batch keeps its checkout and branch for four days, including 25 minutes after landing", async () => {
  const batch = mergerBatch();
  const first = await sweepMergedWorktrees(batch.options);
  const young = await sweepMergedWorktrees({ ...batch.options, previous: first, now: () => RETAIN_NOW + 25 * 60_000 });
  expect(young.kept).toEqual([expect.objectContaining({ path: batch.dir, reason: "retention" })]);
  expect(young.removed).toHaveLength(0);
  expect(fs.existsSync(batch.dir)).toBe(true);
  expect(branchExists(batch.root, batch.branch)).toBe(true);
  const before = await sweepMergedWorktrees({ ...batch.options, previous: young,
    now: () => RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS - 1 });
  expect(before.kept[0]!.reason).toBe("retention");
  const after = await sweepMergedWorktrees({ ...batch.options, previous: before,
    now: () => RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS });
  expect(after.removed[0]!.preservation).toBe("merged-pr");
  expect(fs.existsSync(batch.dir)).toBe(false);
  expect(branchExists(batch.root, batch.branch)).toBe(true);
});

test.each(["merge-batch", "batch"])("landed %s state protects deferred resolve work without a process in its checkout", async prefix => {
  const batch = mergerBatch(prefix);
  const old = await sweepMergedWorktrees({ ...batch.options, now: () => RETAIN_NOW - FINISHED_WORKTREE_RETENTION_MS });
  batch.save();
  const active = await sweepMergedWorktrees({ ...batch.options, previous: old });
  expect(active.removed).toHaveLength(0);
  expect(active.kept).toEqual([expect.objectContaining({ path: batch.dir, reason: "in-use", detail: "merge batch still owns checkout" })]);
  expect(active.kept[0]!.firstSettledAt).toBeUndefined();
  expect(fs.existsSync(batch.dir)).toBe(true);
  expect(branchExists(batch.root, batch.branch)).toBe(true);
  batch.state.rows[1]!.status = "needs-review";
  batch.save();
  const settled = await sweepMergedWorktrees({ ...batch.options, previous: active });
  expect(settled.kept[0]!.reason).toBe("retention");
  const removed = await sweepMergedWorktrees({ ...batch.options, previous: settled,
    now: () => RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS });
  expect(removed.removed).toHaveLength(1);
});

test.each(["state-file", "deleted-state-file", "unlinked-state-file", "run-directory", "run-log", "deleted-run-log"])("a process holding a merger's %s keeps a settled batch while running elsewhere", async held => {
  const batch = mergerBatch();
  batch.state.rows[1]!.status = "needs-review";
  batch.save();
  const old = await sweepMergedWorktrees({ ...batch.options, now: () => RETAIN_NOW - FINISHED_WORKTREE_RETENTION_MS });
  if (held === "unlinked-state-file") fs.unlinkSync(batch.file);
  const report = await sweepMergedWorktrees({ ...batch.options, previous: old,
    scan: () => ({ ownNamespace: null, processes: [{ pid: 7654321, namespace: null, stamped: true,
      paths: [batch.root, held === "run-directory" ? batch.run : held.endsWith("run-log") ? path.join(batch.run, "logs/resolve.log") + (held === "deleted-run-log" ? " (deleted)" : "") : batch.file + (held.endsWith("state-file") && held !== "state-file" ? " (deleted)" : "")] }] }) });
  expect(report.kept).toEqual([expect.objectContaining({ path: batch.dir, reason: "in-use", detail: `pid 7654321 holds merge batch ${held === "run-directory" || held.endsWith("run-log") ? "run" : "state"}` })]);
  expect(fs.existsSync(batch.dir)).toBe(true);
  expect(branchExists(batch.root, batch.branch)).toBe(true);
});

test.skipIf(process.platform !== "linux")("a real open descriptor to an unlinked merger state preserves its checkout and branch", async () => {
  const batch = mergerBatch();
  batch.state.rows[1]!.status = "needs-review";
  batch.save();
  const old = await sweepMergedWorktrees({ ...batch.options, now: () => RETAIN_NOW - FINISHED_WORKTREE_RETENTION_MS });
  const fd = fs.openSync(batch.file, "r");
  try {
    fs.unlinkSync(batch.file);
    const report = await sweepMergedWorktrees({ ...batch.options, previous: old, scan: () => scanProcesses() });
    expect(report.removed).toHaveLength(0);
    expect(report.kept[0]!.reason).toBe("in-use");
    expect(report.kept[0]!.detail).toBe(`pid ${process.pid} holds merge batch state`);
    expect(fs.existsSync(batch.dir)).toBe(true);
    expect(branchExists(batch.root, batch.branch)).toBe(true);
  } finally { fs.closeSync(fd); }
});

for (const unlinked of [false, true]) test.skipIf(process.platform !== "linux")(`a real merger log descriptor retains its batch when unlinked=${unlinked}`, async () => {
  const batch = mergerBatch();
  batch.state.rows[1]!.status = "needs-review";
  batch.save();
  const old = await sweepMergedWorktrees({ ...batch.options, now: () => RETAIN_NOW - FINISHED_WORKTREE_RETENTION_MS });
  const log = path.join(batch.run, "logs/resolve.log");
  fs.mkdirSync(path.dirname(log));
  fs.writeFileSync(log, "active resolution");
  const fd = fs.openSync(log, "r");
  let held = old;
  try {
    if (unlinked) fs.unlinkSync(log);
    const report = await sweepMergedWorktrees({ ...batch.options, previous: old, scan: () => scanProcesses() });
    held = report;
    expect(report.removed).toEqual([]);
    expect(report.kept).toEqual([expect.objectContaining({ path: batch.dir, reason: "in-use", detail: `pid ${process.pid} holds merge batch run` })]);
    expect(fs.existsSync(batch.dir)).toBe(true);
    expect(branchExists(batch.root, batch.branch)).toBe(true);
  } finally { fs.closeSync(fd); }
  const resumed = await sweepMergedWorktrees({ ...batch.options, previous: held, scan: () => scanProcesses() });
  expect(resumed.kept[0]?.reason).toBe("retention");
  expect(branchExists(batch.root, batch.branch)).toBe(true);
  const finished = await sweepMergedWorktrees({ ...batch.options, previous: resumed,
    now: () => RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS, scan: () => scanProcesses() });
  expect(finished.removed).toHaveLength(1);
  expect(branchExists(batch.root, batch.branch)).toBe(true);
}, 15_000);

test.skipIf(process.platform === "win32")("an aliased merger log path holds the physical run", async () => {
  const batch = mergerBatch();
  batch.state.rows[1]!.status = "needs-review";
  batch.save();
  const old = await sweepMergedWorktrees({ ...batch.options, now: () => RETAIN_NOW - FINISHED_WORKTREE_RETENTION_MS });
  const alias = path.join(caseDir, "run-alias");
  fs.symlinkSync(batch.run, alias);
  const report = await sweepMergedWorktrees({ ...batch.options, previous: old,
    scan: () => ({ ownNamespace: null, processes: [{ pid: 7654321, namespace: null, stamped: true, paths: [path.join(alias, "logs/resolve.log")] }] }) });
  expect(report.kept[0]?.reason).toBe("in-use");
  expect(fs.existsSync(batch.dir)).toBe(true);
  expect(branchExists(batch.root, batch.branch)).toBe(true);
});

test("a merger log holder acquired during measurement prevents removal", async () => {
  const batch = mergerBatch();
  batch.state.rows[1]!.status = "needs-review";
  batch.save();
  const old = await sweepMergedWorktrees({ ...batch.options, now: () => RETAIN_NOW - FINISHED_WORKTREE_RETENTION_MS });
  let active = false;
  const report = await sweepMergedWorktrees({ ...batch.options, previous: old,
    measure: async () => { active = true; return 123; },
    scan: () => ({ ownNamespace: null, processes: active ? [{ pid: 7654321, namespace: null, stamped: true, paths: [path.join(batch.run, "logs/resolve.log")] }] : [] }) });
  expect(report.kept[0]?.reason).toBe("in-use");
  expect(fs.existsSync(batch.dir)).toBe(true);
  expect(branchExists(batch.root, batch.branch)).toBe(true);
});

test.each(["measurement", "final-status"])("merger ownership acquired during %s is rechecked before removal", async phase => {
  const batch = mergerBatch();
  batch.state.rows[1]!.status = "needs-review";
  batch.save();
  const old = await sweepMergedWorktrees({ ...batch.options, now: () => RETAIN_NOW - FINISHED_WORKTREE_RETENTION_MS });
  const acquire = () => { batch.state.rows[1]!.status = "deferred"; batch.save(); };
  let statuses = 0;
  const report = await sweepMergedWorktrees({ ...batch.options, previous: old,
    measure: async () => { if (phase === "measurement") acquire(); return 123; },
    git: async (args, cwd) => {
      const result = await batch.options.git(args, cwd);
      if (cwd === batch.dir && args[0] === "status" && ++statuses === 2 && phase === "final-status") acquire();
      return result;
    } });
  expect(report.removed).toHaveLength(0);
  expect(report.kept[0]!.reason).toBe("in-use");
  expect(fs.existsSync(batch.dir)).toBe(true);
  expect(branchExists(batch.root, batch.branch)).toBe(true);
});

test.each(["closing-originals", "resolution", "locked", "malformed"])("a batch's %s ownership keeps its merged checkout", async phase => {
  const batch = mergerBatch();
  const old = await sweepMergedWorktrees({ ...batch.options, now: () => RETAIN_NOW - FINISHED_WORKTREE_RETENTION_MS });
  batch.state.rows[1]!.status = "needs-review";
  if (phase === "closing-originals") batch.state.rows[0]!.detail = "";
  const state = phase === "resolution" ? { ...batch.state, resolving: { number: 78, work: path.join(batch.run, "merge-resolution-fixture/checkout") } } : batch.state;
  fs.writeFileSync(batch.file, phase === "malformed" ? "{" : JSON.stringify(state));
  if (phase === "locked") fs.mkdirSync(batch.file + ".lock");
  const report = await sweepMergedWorktrees({ ...batch.options, previous: old });
  expect(report.kept[0]!.reason).toBe("in-use");
  expect(report.removed).toHaveLength(0);
  expect(fs.existsSync(batch.dir)).toBe(true);
  expect(branchExists(batch.root, batch.branch)).toBe(true);
});

test.skipIf(process.platform === "win32")("a merger state written through a symlink keeps the physical batch checkout", async () => {
  const batch = mergerBatch();
  const alias = path.join(caseDir, "run-alias");
  fs.symlinkSync(batch.run, alias);
  batch.state.work = path.join(alias, "merge-batch-fixture/checkout");
  batch.save();
  const report = await sweepMergedWorktrees(batch.options);
  expect(report.kept[0]!.reason).toBe("in-use");
  expect(fs.existsSync(batch.dir)).toBe(true);
  expect(branchExists(batch.root, batch.branch)).toBe(true);
});

test("a settled merger state with its captured test corpus releases the batch after retention", async () => {
  const batch = mergerBatch();
  batch.state.rows[1]!.status = "needs-review";
  fs.writeFileSync(batch.file, JSON.stringify({ ...batch.state, testCorpus: { "fixture.test.ts": "x".repeat(2 * 1024 * 1024) } }));
  const first = await sweepMergedWorktrees(batch.options);
  expect(first.kept[0]!.reason).toBe("retention");
  const after = await sweepMergedWorktrees({ ...batch.options, previous: first, now: () => RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS });
  expect(after.removed).toHaveLength(1);
});

test("artifact source, reports and media stay while root dependencies are trimmed", async () => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".artifacts/\n");
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-artifacts"), "pipeline/artifacts");
  const artifacts = path.join(dir, ".artifacts");
  fs.mkdirSync(path.join(artifacts, "probe/node_modules/pkg"), { recursive: true });
  fs.writeFileSync(path.join(artifacts, "probe/node_modules/pkg/index.js"), "generated");
  fs.writeFileSync(path.join(artifacts, "probe/node_modules/unique.log"), "unique evidence");
  fs.mkdirSync(path.join(artifacts, "probe/.next"));
  fs.writeFileSync(path.join(artifacts, "probe/.next/unique.log"), "unique evidence");
  for (const name of ["report.md", "patch.ts", "capture.png"]) fs.writeFileSync(path.join(artifacts, name), "retained fixture");
  const owner = pipeline({ id: "artifacts", repoDir: root, worktreeDir: dir, branch: "pipeline/artifacts" });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], prs: [merged(121, owner.branch, tip)] }));
  expect(report.kept[0]!.reason).toBe("ignored-files");
  expect(report.trimmed.map(row => row.path)).toEqual([path.join(dir, "node_modules")]);
  expect(fs.readFileSync(path.join(artifacts, "probe/node_modules/unique.log"), "utf8")).toBe("unique evidence");
  expect(fs.readFileSync(path.join(artifacts, "probe/.next/unique.log"), "utf8")).toBe("unique evidence");
  expect(fs.existsSync(path.join(dir, "node_modules"))).toBe(false);
  for (const name of ["report.md", "patch.ts", "capture.png"]) expect(fs.existsSync(path.join(artifacts, name))).toBe(true);
});

test("an ignored container of Python bytecode is proven rebuildable from its actual contents", async () => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), "scripts/__pycache__/\n");
  fs.mkdirSync(path.join(root, "scripts"));
  fs.writeFileSync(path.join(root, "scripts/module.py"), "result = 42\n");
  git(["add", "scripts/module.py"], root);
  git(["commit", "-q", "-m", "preserved bytecode input"], root);
  const { dir, tip } = lane(root, path.join(caseDir, "bytecode"), "topic/bytecode");
  fs.mkdirSync(path.join(dir, "scripts/__pycache__"));
  fs.writeFileSync(path.join(dir, "scripts/__pycache__/module.cpython-312.pyc"), "bytecode");
  expect((await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(122, "topic/bytecode", tip)] }))).removed).toHaveLength(1);
});

test("a newly written ignored artifact during measurement refuses removal", async () => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".artifacts/\n");
  const { dir, tip } = lane(root, path.join(caseDir, "late-artifact"), "topic/late-artifact");
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(123, "topic/late-artifact", tip)], measure: async () => {
    fs.mkdirSync(path.join(dir, ".artifacts")); fs.writeFileSync(path.join(dir, ".artifacts/report.md"), "keep"); return 100;
  } }));
  expect(report.kept[0]!.reason).toBe("ignored-files");
  expect(fs.existsSync(dir)).toBe(true);
});

test("past retention, an unavailable remote requires a local backup", async () => {
  const root = repository();
  git(["remote", "set-url", "origin", path.join(caseDir, "no-such-remote.git")], root);
  const { dir } = lane(root, path.join(caseDir, "widgets-pipeline-offline"), "pipeline/offline");
  const owner = pipeline({ id: "offline", repoDir: root, worktreeDir: dir, branch: "pipeline/offline", closedAt: OLD_TERMINAL });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => RETAIN_NOW }));
  expect(report.removed[0]!.preservation).toBe("backup");
  expectBackup(owner);
  expect(branchExists(root, "pipeline/offline")).toBe(true);
});

test("a retained lane whose base is local keeps its backup and branch", async () => {
  const root = repository();
  git(["commit", "-q", "--allow-empty", "-m", "local base"], root);
  const dir = path.join(caseDir, "widgets-pipeline-localbase");
  git(["worktree", "add", "-q", "-b", "pipeline/localbase", dir, "main"], root);
  const baseRef = git(["rev-parse", "HEAD"], dir);
  git(["remote", "set-url", "origin", path.join(caseDir, "no-such-remote.git")], root);
  const owner = pipeline({ id: "localbase", repoDir: root, worktreeDir: dir, branch: "pipeline/localbase", baseRef, closedAt: OLD_TERMINAL });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => RETAIN_NOW }));
  expect(report.removed[0]!.preservation).toBe("backup");
  expectBackup(owner);
  expect(branchExists(root, "pipeline/localbase")).toBe(true);
});

test("a local branch advanced after checkout removal keeps its unpublished commit", async () => {
  const root = repository(); remoteRepository(root);
  const { dir, tip } = lane(root, path.join(caseDir, "advance-ref"), "topic/advance-ref");
  git(["push", "-q", "origin", "topic/advance-ref"], root);
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch: "topic/advance-ref", closedAt: OLD_TERMINAL });
  const ordinary = ports({ pipelines: [owner], now: () => RETAIN_NOW });
  const report = await sweepMergedWorktrees(ordinary);
  const advanced = git(["commit-tree", git(["rev-parse", `${tip}^{tree}`], root), "-p", tip, "-m", "local-only follow-up"], root);
  git(["update-ref", "refs/heads/topic/advance-ref", advanced, tip], root);
  expect(report.removed).toHaveLength(1);
  expect(advanced).not.toBe("");
  expect(git(["rev-parse", "refs/heads/topic/advance-ref"], root)).toBe(advanced);
  expect(git(["rev-list", "--count", `${tip}..topic/advance-ref`], root)).toBe("1");
  expect(report.errors).toEqual([]);
});

test("a symbolic lane ref and its checked-out main target survive cleanup", async () => {
  const root = repository(); remoteRepository(root);
  const { dir } = lane(root, path.join(caseDir, "symbolic-ref"), "topic/symbolic-ref");
  git(["merge", "--ff-only", "topic/symbolic-ref"], root);
  const main = git(["rev-parse", "refs/heads/main"], root);
  git(["push", "-q", "origin", "main", "topic/symbolic-ref"], root);
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch: "topic/symbolic-ref", closedAt: OLD_TERMINAL });
  git(["symbolic-ref", "refs/heads/topic/symbolic-ref", "refs/heads/main"], root);
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => RETAIN_NOW }));
  expect(report.removed).toHaveLength(1);
  expect(git(["rev-parse", "refs/heads/main"], root)).toBe(main);
  expect(git(["symbolic-ref", "--short", "HEAD"], root)).toBe("main");
  expect(git(["symbolic-ref", "refs/heads/topic/symbolic-ref"], root)).toBe("refs/heads/main");
});

test.each(["attached", "detached"].flatMap(attachment => ["final-status", "final-head", "last-files"].map(phase => [attachment, phase])))("an %s commit attempted during %s keeps its checkout and source", async (attachment, phase) => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "final-status-commit"), "topic/final-status-commit");
  if (attachment === "detached") git(["checkout", "--detach", "-q"], dir);
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch: "topic/final-status-commit" });
  const ordinary = ports({ pipelines: [owner], prs: [merged(170, owner.branch, tip)] });
  let statuses = 0;
  let attempted = false;
  const report = await sweepMergedWorktrees({ ...ordinary, git: async (args, cwd) => {
    const result = await ordinary.git(args, cwd);
    const inject = phase === "final-status" ? args[0] === "status" && ++statuses === 2
      : phase === "final-head" ? args.join(" ") === "rev-parse --verify HEAD"
      : args.join(" ") === "ls-files --cached -v -z";
    if (inject && !attempted) {
      attempted = true;
      fs.writeFileSync(path.join(dir, "unique.txt"), "private detached work");
      git(["add", "unique.txt"], dir);
      const commit = spawnSync("git", ["-c", "user.name=Sweep Test", "-c", "user.email=sweep@example.invalid", "commit", "-q", "-m", "private detached work"], { cwd: dir, encoding: "utf8" });
      expect(commit.status).not.toBe(0);
      expect(commit.stderr).toContain("cannot lock ref 'HEAD'");
    }
    return result;
  } });
  expect(report.removed).toEqual([]);
  expect(attempted).toBe(true);
  expect(report.kept[0]!.reason).toBe(phase === "last-files" ? "ignored-files" : "uncommitted");
  expect(git(["rev-parse", "HEAD"], dir)).toBe(tip);
  expect(fs.readFileSync(path.join(dir, "unique.txt"), "utf8")).toBe("private detached work");
  // Releasing the sweep's locks lets retained work be committed normally.
  git(["commit", "-q", "-m", "retained detached work"], dir);
  expect(git(["rev-parse", "HEAD"], dir)).not.toBe(tip);
});

test.each(["final-head", "last-files"])("new ignored evidence during %s survives the final inventory", async phase => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".artifacts/\nsrc/private/\n");
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src/public.ts"), "export {};\n");
  git(["add", "src/public.ts"], root);
  git(["commit", "-q", "-m", "tracked directory"], root);
  const { dir, tip } = lane(root, path.join(caseDir, "late-evidence"), "topic/late-evidence");
  const ordinary = ports({ repositories: [root], prs: [merged(171, "topic/late-evidence", tip)] });
  const captures = [path.join(dir, ".artifacts/unique.log"), path.join(dir, "src/private/trace.zip")];
  let wrote = false;
  const report = await sweepMergedWorktrees({ ...ordinary, git: async (args, cwd) => {
    const result = await ordinary.git(args, cwd);
    if (cwd === dir && args.join(" ") === (phase === "final-head" ? "rev-parse --verify HEAD" : "ls-files --cached -v -z")) {
      for (const capture of captures) {
        fs.mkdirSync(path.dirname(capture), { recursive: true });
        fs.writeFileSync(capture, "unique evidence");
      }
      wrote = true;
    }
    return result;
  } });
  expect(wrote).toBe(true);
  expect(report.removed).toEqual([]);
  expect(report.kept[0]!.reason).toBe("ignored-files");
  for (const capture of captures) expect(fs.readFileSync(capture, "utf8")).toBe("unique evidence");
});

test.each([".artifacts/only.pyc", "scripts/only.pyc", "only.pyc"])("sourceless bytecode %s stays", async relative => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".artifacts/\nscripts/\n*.pyc\n");
  const { dir, tip } = lane(root, path.join(caseDir, "bytecode-evidence"), "topic/bytecode-evidence");
  const artifact = path.join(dir, relative);
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(artifact, "unique bytecode without retained source");
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(172, "topic/bytecode-evidence", tip)] }));
  expect(report.removed).toEqual([]);
  expect(report.kept[0]!.reason).toBe("ignored-files");
  expect(fs.readFileSync(artifact, "utf8")).toBe("unique bytecode without retained source");
});

test("kept nested checkouts contribute their allocated bytes once", async () => {
  const root = repository();
  const outer = lane(root, path.join(caseDir, "outer-report"), "topic/outer-report");
  const inner = lane(root, path.join(outer.dir, "node_modules/inner"), "topic/inner-report");
  fs.writeFileSync(path.join(inner.dir, "unique.log"), Buffer.alloc(256 * 1024, 1));
  const physical = await exclusiveBytes(outer.dir);
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(173, "topic/outer-report", outer.tip)] }));
  expect(report.removed).toEqual([]);
  expect(report.kept).toHaveLength(2);
  expect(report.kept.reduce((sum, row) => sum + (row.bytes ?? 0), 0)).toBe(physical);
  expect(Object.values(report.keptBytes).reduce((sum, bytes) => sum + (bytes ?? 0), 0)).toBe(physical);
  expect(fs.existsSync(inner.dir)).toBe(true);
});

test.each([false, true])("nested evidence contributes bytes to its own decision hold with hard links=%s", async hardlinked => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".artifacts/\n");
  const outer = lane(root, path.join(caseDir, "outer-evidence-report"), "topic/outer-evidence-report");
  const inner = lane(root, path.join(outer.dir, "node_modules/inner"), "topic/inner-evidence-report");
  const capture = path.join(inner.dir, ".artifacts/capture.png");
  fs.mkdirSync(path.dirname(capture));
  fs.writeFileSync(capture, Buffer.alloc(256 * 1024, 1));
  if (hardlinked) fs.linkSync(capture, path.join(outer.dir, "node_modules/shared-capture.png"));
  const physical = await exclusiveBytes(outer.dir) + (hardlinked ? fs.statSync(capture).blocks * 512 : 0);
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(174, "topic/outer-evidence-report", outer.tip), merged(175, "topic/inner-evidence-report", inner.tip)] }));
  const held = report.kept.find(row => row.path === inner.dir)!;
  expect(held.reason).toBe("ignored-files");
  expect(held.bytes).toBeGreaterThanOrEqual(fs.statSync(capture).blocks * 512);
  expect(worktreeSweepStatus(report)?.waitsForDecisionBytes).toBe(held.bytes);
  expect(report.kept.reduce((sum, row) => sum + (row.bytes ?? 0), 0)).toBe(physical);
});

test("a branch attached to a new checkout after removal is retained", async () => {
  const root = repository(); remoteRepository(root);
  const { dir } = lane(root, path.join(caseDir, "reattach-ref"), "topic/reattach-ref");
  git(["push", "-q", "origin", "topic/reattach-ref"], root);
  const other = path.join(caseDir, "new-owner");
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch: "topic/reattach-ref", closedAt: OLD_TERMINAL });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => RETAIN_NOW }));
  git(["worktree", "add", "-q", other, "topic/reattach-ref"], root);
  expect(report.removed).toHaveLength(1);
  expect(branchExists(root, "topic/reattach-ref")).toBe(true);
  expect(git(["symbolic-ref", "--short", "HEAD"], other)).toBe("topic/reattach-ref");
});

test("a new checkout acquiring the lane branch at deletion retains its ref and source", async () => {
  const root = repository(); remoteRepository(root);
  const branch = "topic/late-branch-owner";
  const { dir, tip } = lane(root, path.join(caseDir, "old-branch-owner"), branch);
  git(["push", "-q", "origin", branch], root);
  const other = path.join(caseDir, "late-branch-owner");
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch, closedAt: OLD_TERMINAL });
  const ordinary = ports({ pipelines: [owner], now: () => RETAIN_NOW });
  let acquired = false;
  const report = await sweepMergedWorktrees({ ...ordinary, git: async (args, cwd) => {
    if (args[0] === "update-ref" && args.includes("-d")) {
      git(["worktree", "add", "-q", other, branch], root);
      acquired = true;
    }
    return ordinary.git(args, cwd);
  } });
  if (!acquired) git(["worktree", "add", "-q", other, branch], root);
  expect(report.removed).toHaveLength(1);
  expect(branchExists(root, branch)).toBe(true);
  expect(git(["rev-parse", "HEAD"], other)).toBe(tip);
  expect(fs.readFileSync(path.join(other, `${branch.replace(/\W/g, "-")}.txt`), "utf8")).toBe(`${branch}\n`);
});

test("a checkout made by hand outside a temp root is never retained, however old", async () => {
  const root = repository(); remoteRepository(root);
  const dir = path.join(caseDir, "hand-made");
  git(["worktree", "add", "-q", "--detach", dir, "main"], root);
  const first = await sweepMergedWorktrees(ports({ foreign: true, repositories: [root], now: () => RETAIN_NOW }));
  const later = await sweepMergedWorktrees(ports({ foreign: true, repositories: [root], previous: first, now: () => RETAIN_NOW + 10 * FINISHED_WORKTREE_RETENTION_MS }));
  expect(later.removed).toEqual([]);
  expect(later.kept).toEqual([expect.objectContaining({ path: dir, reason: "no-merged-pr" })]);
  expect(later.kept[0]!.firstSettledAt).toBeUndefined();
  expect(fs.existsSync(dir)).toBe(true);
});

test("activity restarts the retention clock of a role's temp checkout", async () => {
  const root = repository(); remoteRepository(root);
  const temp = path.join(caseDir, "tmp");
  const dir = path.join(temp, "llv-merge-batch/checkout");
  git(["worktree", "add", "-q", "--detach", dir, "main"], root);
  expect(recordWorktreeProvenance(dir, { creator: "merge-batch", id: "batch" })).toBe(true);
  const first = await sweepMergedWorktrees(ports({ repositories: [root], tempRoots: [temp], now: () => RETAIN_NOW }));
  const busy = await sweepMergedWorktrees(ports({ repositories: [root], tempRoots: [temp], previous: first, conversationCwds: () => [dir], now: () => RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS }));
  expect(busy.kept).toEqual([{ path: dir, reason: "live-conversation", bytes: expect.any(Number),
    repository: root, observedAt: busy.at, pipelineId: undefined }]);
  const quiet = await sweepMergedWorktrees(ports({ repositories: [root], tempRoots: [temp], previous: busy, now: () => RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS + 1 }));
  expect(quiet.kept).toEqual([expect.objectContaining({ path: dir, reason: "retention" })]);
  expect(fs.existsSync(dir)).toBe(true);
});

test("self-update's release checkouts are left to self-update", async () => {
  const root = repository(); remoteRepository(root);
  const temp = path.join(caseDir, "tmp");
  const release = path.join(temp, "delegatus/self-update/install-a/releases", git(["rev-parse", "HEAD"], root).slice(0, 12));
  git(["worktree", "add", "-q", "--detach", release, "main"], root);
  const first = await sweepMergedWorktrees(ports({ repositories: [root], tempRoots: [temp], now: () => RETAIN_NOW }));
  const later = await sweepMergedWorktrees(ports({ repositories: [root], tempRoots: [temp], previous: first, now: () => RETAIN_NOW + 10 * FINISHED_WORKTREE_RETENTION_MS }));
  expect(later.removed).toEqual([]);
  expect(later.kept).toEqual([expect.objectContaining({ path: release, reason: "self-update-release" })]);
  expect(fs.existsSync(release)).toBe(true);
});

test.each(["node_modules", ".next", ".turbo", ".cache", ".parcel-cache", ".svelte-kit", "out", "dist", "build", "coverage",
  "test-results", "playwright-report", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".hypothesis",
  ".venv", "venv", ".tox", ".nox", "pkg.egg-info"].flatMap(name => ["merged", "remote"].map(state => [name, state] as const)))("nonempty ignored %s releases a finished %s lane", async (name, state) => {
  const root = repository(); remoteRepository(root);
  fs.appendFileSync(path.join(root, ".git/info/exclude"), `${name}/\n.artifacts/\n`);
  const branch = "topic/generated-output";
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-generated"), branch);
  git(["push", "-q", "origin", branch], root);
  const output = path.join(dir, name, "generated");
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, "output.js"), "generated output");
  // Caches that ignore their own entries appear file-by-file in Git status.
  fs.writeFileSync(path.join(dir, name, ".gitignore"), "*\n");
  const report = await sweepMergedWorktrees(ports({ pipelines: [pipeline({ id: "generated", repoDir: root, worktreeDir: dir, branch, closedAt: OLD_TERMINAL })], now: () => RETAIN_NOW,
    prs: state === "merged" ? [merged(135, branch, tip)] : [] }));
  expect(report.removed.map(row => row.path)).toEqual([dir]);
  expect(report.kept).toEqual([]);
  expect(fs.existsSync(dir)).toBe(false);
  expect(report.trimmed).toEqual([]);
  expect(branchExists(root, branch)).toBe(true);
});

test.each(["node_modules", "shared-output"])("an ignored %s symlink releases its checkout and keeps its target", async name => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), `${name}\n`);
  const { dir, tip } = lane(root, path.join(caseDir, "dependency-source"), "topic/dependency-source");
  if (name === "node_modules") fs.rmSync(path.join(dir, name), { recursive: true });
  const outside = path.join(caseDir, "shared-dependencies");
  fs.mkdirSync(outside);
  const source = path.join(outside, "index.js");
  fs.writeFileSync(source, "shared dependency");
  fs.symlinkSync(outside, path.join(dir, name));
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(136, "topic/dependency-source", tip)] }));
  expect(report.removed.map(row => row.path)).toEqual([dir]);
  expect(fs.existsSync(dir)).toBe(false);
  expect(fs.readFileSync(source, "utf8")).toBe("shared dependency");
});

for (const name of [".venv-lane", ".venv", ".cache/.venv", ".next/.venv", "node_modules/.venv"]) test(`an artifact virtual environment ${name} preserves logs and source`, async () => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".artifacts/\n");
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-venv"), "topic/venv");
  const venv = path.join(dir, ".artifacts", name);
  fs.mkdirSync(path.join(venv, "lib"), { recursive: true });
  fs.writeFileSync(path.join(venv, "pyvenv.cfg"), "home = /usr/bin\n");
  /* Python's own venv writes a `*` .gitignore, so git lists each entry. */
  fs.writeFileSync(path.join(venv, ".gitignore"), "*\n");
  fs.writeFileSync(path.join(venv, "lib/site.py"), "installed");
  fs.writeFileSync(path.join(venv, "unique-run.log"), "unique log");
  fs.mkdirSync(path.join(venv, "out"));
  fs.writeFileSync(path.join(venv, "out/desktop.png"), "unique capture");
  const report = await sweepMergedWorktrees(ports({ repositories: [root], pipelines: [pipeline({ id: "venv", repoDir: root, worktreeDir: dir, branch: "topic/venv" })], prs: [merged(131, "topic/venv", tip)] }));
  expect(report.removed).toEqual([]);
  expect(report.kept).toEqual([expect.objectContaining({ path: dir, reason: "ignored-files" })]);
  expect(fs.readFileSync(path.join(venv, "unique-run.log"), "utf8")).toBe("unique log");
  expect(fs.readFileSync(path.join(venv, "lib/site.py"), "utf8")).toBe("installed");
  expect(fs.readFileSync(path.join(venv, "out/desktop.png"), "utf8")).toBe("unique capture");
});

test.each([".cache", ".next", "node_modules"])("%s preserves a collapsed nested evidence container", async name => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), `${name}/\n`);
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-evidence"), "topic/evidence");
  const evidence = path.join(dir, name, ".artifacts");
  fs.mkdirSync(evidence, { recursive: true });
  fs.writeFileSync(path.join(evidence, "capture.png"), "unique capture");
  const report = await sweepMergedWorktrees(ports({ repositories: [root], pipelines: [pipeline({ id: "evidence", repoDir: root, worktreeDir: dir, branch: "topic/evidence" })], prs: [merged(132, "topic/evidence", tip)] }));
  expect(report.removed).toEqual([]);
  expect(report.kept[0]?.reason).toBe("ignored-files");
  expect(fs.readFileSync(path.join(evidence, "capture.png"), "utf8")).toBe("unique capture");
});

test.each([".venv", "environment"])("a fixture bundle preserves %s contents added during trim measurement", async name => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".next/\n.artifacts/\n");
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-late-env"), "topic/late-env");
  fs.mkdirSync(path.join(dir, ".artifacts"));
  fs.writeFileSync(path.join(dir, ".artifacts/capture.png"), "unique capture");
  const cache = path.join(dir, ".artifacts/board/bundle");
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, "case.fixture.js"), "generated");
  const log = path.join(cache, name, "unique.log");
  const report = await sweepMergedWorktrees(ports({ repositories: [root], pipelines: [pipeline({ id: "late-env", repoDir: root, worktreeDir: dir, branch: "topic/late-env" })], prs: [merged(133, "topic/late-env", tip)],
    measure: async directory => {
      if (directory === cache) {
        fs.mkdirSync(path.dirname(log), { recursive: true });
        fs.writeFileSync(path.join(path.dirname(log), "pyvenv.cfg"), "home = /usr/bin\n");
        fs.writeFileSync(log, "unique log");
      }
      return 123;
    } }));
  expect(report.trimmed.some(row => row.path === cache)).toBe(false);
  expect(fs.readFileSync(log, "utf8")).toBe("unique log");
});

test("a fixture bundle is trimmed only when it holds nothing but bundled fixtures", async () => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".artifacts/\n");
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-bundles"), "pipeline/bundles");
  const generated = path.join(dir, ".artifacts/board/bundle");
  const handwritten = path.join(dir, ".artifacts/notes/bundle");
  fs.mkdirSync(generated, { recursive: true });
  fs.mkdirSync(handwritten, { recursive: true });
  fs.writeFileSync(path.join(generated, "issue1695Evidence.fixture.js"), "bundled");
  fs.writeFileSync(path.join(dir, ".artifacts/board/desktop.png"), "capture");
  fs.writeFileSync(path.join(handwritten, "plan.md"), "keep");
  const owner = pipeline({ id: "bundles", repoDir: root, worktreeDir: dir, branch: "pipeline/bundles" });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], prs: [merged(132, owner.branch, tip)] }));
  expect(report.kept[0]!.reason).toBe("ignored-files");
  expect(report.trimmed.map((row) => row.path)).toContain(generated);
  expect(fs.existsSync(generated)).toBe(false);
  expect(fs.readFileSync(path.join(handwritten, "plan.md"), "utf8")).toBe("keep");
  expect(fs.existsSync(path.join(dir, ".artifacts/board/desktop.png"))).toBe(true);
});

test.each(["measurement", "last-tracked-check"])("a fixture bundle gaining a unique log during %s is kept intact", async phase => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".artifacts/\n");
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-bundles"), "pipeline/bundles");
  const bundle = path.join(dir, ".artifacts/board/bundle");
  fs.mkdirSync(bundle, { recursive: true });
  fs.writeFileSync(path.join(bundle, "issue1695Evidence.fixture.js"), "bundled");
  const owner = pipeline({ id: "bundles", repoDir: root, worktreeDir: dir, branch: "pipeline/bundles" });
  let checks = 0;
  const addLog = () => fs.writeFileSync(path.join(bundle, "unique.log"), "keep this evidence");
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], prs: [merged(132, owner.branch, tip)],
    measure: async target => { if (target === bundle && phase === "measurement") addLog(); return 123; },
    git: async (args, cwd) => {
      const result = await realGit(args, cwd);
      if (args[0] === "ls-files" && args.at(-1) === ".artifacts/board/bundle" && ++checks === 2 && phase === "last-tracked-check") addLog();
      return result;
    } }));
  expect(report.trimmed.map(row => row.path)).not.toContain(bundle);
  expect(fs.readFileSync(path.join(bundle, "unique.log"), "utf8")).toBe("keep this evidence");
  expect(fs.readFileSync(path.join(bundle, "issue1695Evidence.fixture.js"), "utf8")).toBe("bundled");
});

test.each(["checkout-link", "artifact-link", "checkout-directory", "cache-directory"])("cache trimming preserves redirected %s destinations", async change => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".next/\n.artifacts/\n");
  const { dir, tip } = lane(root, `${root}-pipeline-redirect`, "pipeline/redirect");
  const artifact = change === "artifact-link";
  const relative = ".artifacts/board/bundle";
  const candidate = path.join(dir, relative);
  fs.mkdirSync(candidate, { recursive: true });
  fs.writeFileSync(path.join(candidate, "case.fixture.js"), "generated");
  fs.mkdirSync(path.join(dir, ".artifacts"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".artifacts/capture.png"), "retain checkout");
  const external = path.join(caseDir, "external");
  const evidence = path.join(external, artifact ? "bundle/external.fixture.js" : ".artifacts/board/bundle/external.fixture.js");
  fs.mkdirSync(path.dirname(evidence), { recursive: true });
  fs.writeFileSync(evidence, "external evidence");
  const owner = pipeline({ id: "redirect", repoDir: root, worktreeDir: dir, branch: "pipeline/redirect" });
  let checks = 0;
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], prs: [merged(132, owner.branch, tip)],
    git: async (args, cwd) => {
      const result = await realGit(args, cwd);
      if (args[0] === "ls-files" && args.at(-1) === relative && ++checks === 2) {
        const destination = artifact ? path.join(dir, ".artifacts/board") : change === "cache-directory" ? candidate : dir;
        fs.renameSync(destination, path.join(caseDir, "moved"));
        if (change.endsWith("link")) fs.symlinkSync(external, destination, "dir");
        else {
          const replacement = change === "cache-directory" ? destination : path.join(destination, relative);
          fs.mkdirSync(replacement, { recursive: true });
          fs.renameSync(evidence, path.join(replacement, "external.fixture.js"));
        }
      }
      return result;
    } }));
  expect(checks).toBe(2);
  expect(report.trimmed.map(row => row.path)).not.toContain(candidate);
  const retained = change.endsWith("link") ? evidence : path.join(candidate, "external.fixture.js");
  expect(fs.readFileSync(retained, "utf8")).toBe("external evidence");
});

test("artifact trimming stops at a foreign repository before its dependency trees", async () => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".artifacts/\n");
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-foreign"), "pipeline/foreign");
  const foreign = path.join(dir, ".artifacts/source");
  fs.mkdirSync(foreign, { recursive: true });
  git(["init", "-q"], foreign);
  fs.mkdirSync(path.join(foreign, "node_modules"), { recursive: true });
  fs.writeFileSync(path.join(foreign, "node_modules/unique.log"), "foreign evidence");
  const owner = pipeline({ id: "foreign", repoDir: root, worktreeDir: dir, branch: "pipeline/foreign" });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], prs: [merged(133, owner.branch, tip)] }));
  expect(report.trimmed.map(row => row.path)).not.toContain(path.join(foreign, "node_modules"));
  expect(fs.readFileSync(path.join(foreign, "node_modules/unique.log"), "utf8")).toBe("foreign evidence");
});

test.each(["initial", "measurement", "bare"])("a foreign repository in ignored dependencies stays after %s inspection", async phase => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "foreign-dependencies"), "topic/foreign-dependencies");
  const foreign = path.join(dir, "node_modules/private-source");
  let localTip = "";
  const create = () => {
    fs.mkdirSync(foreign, { recursive: true });
    if (phase === "bare") {
      git(["init", "-q", "--bare"], foreign);
      localTip = git(["commit-tree", git(["mktree"], foreign), "-m", "private work"], foreign);
      git(["update-ref", "refs/heads/private", localTip], foreign);
    } else {
      git(["init", "-q", "-b", "main"], foreign);
      fs.writeFileSync(path.join(foreign, "unique.txt"), "private source\n");
      git(["add", "."], foreign); git(["commit", "-q", "-m", "private work"], foreign);
      localTip = git(["rev-parse", "HEAD"], foreign);
    }
  };
  if (phase !== "measurement") create();
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(135, "topic/foreign-dependencies", tip)],
    measure: async () => { if (phase === "measurement") create(); return 123; } }));
  expect(report.removed).toHaveLength(0);
  expect(report.kept[0]!.reason).toBe("ignored-files");
  expect(fs.existsSync(foreign)).toBe(true);
  expect(git(["rev-parse", phase === "bare" ? "refs/heads/private" : "HEAD"], foreign)).toBe(localTip);
  if (phase !== "bare") expect(fs.readFileSync(path.join(foreign, "unique.txt"), "utf8")).toBe("private source\n");
});

test.each(["nested-worktree", "foreign-repository", "locked", "process"])("cache trim rechecks %s after its last tracked-file command", async change => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-late-cache"), "pipeline/late-cache");
  const cache = path.join(dir, ".artifacts/board/bundle");
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".next/\n.artifacts/\n");
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, "case.fixture.js"), "keep while guarded");
  fs.mkdirSync(path.join(dir, ".artifacts"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".artifacts/unique.log"), "retain checkout");
  const owner = pipeline({ id: "late-cache", repoDir: root, worktreeDir: dir, branch: "pipeline/late-cache" });
  let checks = 0;
  let busy = false;
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], prs: [merged(134, owner.branch, tip)],
    scan: () => busy ? { ownNamespace: null, processes: [{ pid: 7654321, namespace: null, stamped: true, paths: [dir] }] } : NO_PROCESSES,
    git: async (args, cwd) => {
      const result = await realGit(args, cwd);
      if (args[0] === "ls-files" && args.at(-1) === ".artifacts/board/bundle" && ++checks === 2) {
        if (change === "nested-worktree") lane(root, path.join(cache, "local-checkout"), "topic/unique-cache-inner");
        else if (change === "foreign-repository") git(["init", "-q", path.join(cache, "private-source")], root);
        else if (change === "locked") git(["worktree", "lock", dir], root);
        else busy = true;
      }
      return result;
    } }));
  expect(checks).toBe(2);
  expect(report.trimmed.map(row => row.path)).not.toContain(cache);
  expect(fs.readFileSync(path.join(cache, "case.fixture.js"), "utf8")).toBe("keep while guarded");
});


test.each(["test-results", "out", "build", "coverage", "playwright-report", "node_modules", ".next"])("an artifact container containing only %s evidence keeps its files", async name => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".artifacts/\n");
  const { dir, tip } = lane(root, path.join(caseDir, "evidence"), "topic/evidence");
  const capture = path.join(dir, ".artifacts/run", name, "capture.png");
  fs.mkdirSync(path.dirname(capture), { recursive: true });
  fs.writeFileSync(capture, "retained capture");
  const trace = path.join(path.dirname(capture), "trace.zip");
  fs.writeFileSync(trace, "retained trace");
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(141, "topic/evidence", tip)] }));
  expect(report.removed).toEqual([]);
  expect(report.kept).toEqual([expect.objectContaining({ path: dir, reason: "ignored-files" })]);
  expect(fs.readFileSync(capture, "utf8")).toBe("retained capture");
  expect(fs.readFileSync(trace, "utf8")).toBe("retained trace");
});

test.each(["node_modules", ".next", ".cache", "test-results", "playwright-report", "out", "build", "dist", "coverage"].flatMap(name =>
  ["merged", "retained", "local-only"].map(state => [name, state] as const)))("ignored %s bulk retires after evidence backup in a %s finished lane", async (name, state) => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), `${name}/\n.artifacts/\n`);
  remoteRepository(root);
  const branch = "topic/evidence-output";
  const { dir, tip } = lane(root, path.join(caseDir, "widgets-pipeline-evidence-output"), branch);
  if (state !== "local-only") git(["push", "-q", "origin", branch], root);
  const evidence = path.join(dir, name, "run");
  fs.mkdirSync(evidence, { recursive: true });
  fs.writeFileSync(path.join(evidence, "output.js"), "generated output");
  const capture = path.join(dir, ".artifacts/capture.png");
  fs.mkdirSync(path.dirname(capture));
  fs.writeFileSync(capture, "retained capture");
  const owner = pipeline({ id: "evidence-output", repoDir: root, worktreeDir: dir, branch, closedAt: OLD_TERMINAL });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => RETAIN_NOW,
    prs: state === "merged" ? [merged(142, branch, tip)] : [] }));
  expect(report.removed).toEqual([expect.objectContaining({ path: dir, preservation: "backup" })]);
  expectBackup(owner);
  expect(fs.readFileSync(path.join(process.env.LLV_STATE_DIR!, "evidence/evidence-output/worktree/.artifacts/capture.png"), "utf8")).toBe("retained capture");
  expect(branchExists(root, branch)).toBeTrue();
  expect(report.removedBytes).toBeGreaterThan(0);
});

test("a local-path remote does not prove preservation elsewhere", async () => {
  const root = repository(); remoteRepository(root);
  const { dir } = lane(root, path.join(caseDir, "local-remote"), "topic/local-remote");
  git(["push", "-q", "origin", "topic/local-remote"], root);
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch: "topic/local-remote", closedAt: OLD_TERMINAL });
  const report = await sweepMergedWorktrees(ports({ git: realGit, pipelines: [owner], now: () => RETAIN_NOW }));
  expect(report.removed[0]!.preservation).toBe("backup");
  expectBackup(owner);
});

test("a remote branch deleted during measurement is no longer a preservation proof", async () => {
  const root = repository(); remoteRepository(root);
  const { dir } = lane(root, path.join(caseDir, "remote-deleted"), "topic/remote-deleted");
  git(["push", "-q", "origin", "topic/remote-deleted"], root);
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch: "topic/remote-deleted", closedAt: OLD_TERMINAL });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => RETAIN_NOW,
    measure: async () => { git(["push", "-q", "origin", "--delete", "topic/remote-deleted"], root); return 10; },
  }));
  expect(report.removed).toEqual([]);
  expect(report.kept[0]!.reason).toBe("local-only-commits");
  expect(fs.existsSync(dir)).toBe(true);
});

test("a handmade checkout inside a temp root never gains role ownership", async () => {
  const root = repository(); remoteRepository(root);
  const temp = path.join(caseDir, "tmp");
  const dir = path.join(temp, "personal-checkout");
  git(["worktree", "add", "-q", "--detach", dir, "main"], root);
  const first = await sweepMergedWorktrees(ports({ foreign: true, repositories: [root], tempRoots: [temp], now: () => RETAIN_NOW }));
  const later = await sweepMergedWorktrees(ports({ foreign: true, repositories: [root], tempRoots: [temp], previous: first, now: () => RETAIN_NOW + 10 * FINISHED_WORKTREE_RETENTION_MS }));
  expect(later.kept[0]!.reason).toBe("no-merged-pr");
  expect(later.kept[0]!.firstSettledAt).toBeUndefined();
  expect(fs.existsSync(dir)).toBe(true);
});

/** The creation record in a checkout's Git registration. */
const provenanceFile = (dir: string) => path.join(git(["rev-parse", "--absolute-git-dir"], dir), WORKTREE_PROVENANCE_FILE);
const BATCH_BRANCH = "merge-batch/22222222-2222-2222-2222-222222222222";

/** Clean, merged, hand-made checkouts in every layout a Delegatus checkout
    can have, including names and paths that look like Delegatus made them. */
function handMadeCheckouts(root: string, temp: string) {
  const layouts: [string, string][] = [
    [path.join(caseDir, "widgets-pipeline-handmade"), "pipeline/handmade"],
    [path.join(root, ".worktrees", "handmade"), "handmade/nested"],
    [path.join(root, ".claude", "worktrees", "handmade"), "handmade/claude"],
    [path.join(temp, "llv-review-export-handmade/checkout"), "handmade/role"],
    [path.join(temp, "llv-merger-handmade/merge-batch-fixture/checkout"), BATCH_BRANCH],
  ];
  const lanes = layouts.map(([dir, branch], index) => ({ ...lane(root, dir, branch, true), branch, number: 300 + index }));
  return { lanes, prs: lanes.map(made => merged(made.number, made.branch, made.tip)) };
}

test("a hand-made worktree whose branch has a merged PR survives every sweep while the foreign opt-in is off", async () => {
  const root = repository();
  const temp = path.join(caseDir, "tmp");
  const { lanes, prs } = handMadeCheckouts(root, temp);
  const tracked = lanes.map(made => git(["ls-files", "-s"], made.dir));
  let previous: WorktreeSweepReport | null = null;
  for (const at of [RETAIN_NOW, RETAIN_NOW + 2 * 3_600_000, RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS, RETAIN_NOW + 10 * FINISHED_WORKTREE_RETENTION_MS]) {
    for (const mode of ["dry-run", "on"] as const) {
      const report: WorktreeSweepReport = await sweepMergedWorktrees(ports({ mode, repositories: [root], tempRoots: [temp], prs, previous, now: () => at }));
      expect(report.removed).toEqual([]);
      expect(report.trimmed).toEqual([]);
      expect(report.kept.map(kept => [kept.path, kept.reason]).sort()).toEqual(lanes.map(made => [made.dir, "not-created-by-delegatus"]).sort());
      for (const kept of report.kept) expect(kept.detail).toStartWith("not created by Delegatus");
      expect(report.keptCounts).toEqual({ "not-created-by-delegatus": lanes.length });
      previous = report;
    }
  }
  lanes.forEach((made, index) => {
    expect(fs.existsSync(path.join(made.dir, "node_modules/dep/index.js"))).toBe(true);
    expect(git(["ls-files", "-s"], made.dir)).toBe(tracked[index]!);
  });
  expect(fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "worktree-map.json"))).toBe(false);
});

test("the foreign opt-in lets the same guards and proofs remove hand-made worktrees", async () => {
  const root = repository();
  const temp = path.join(caseDir, "tmp");
  const { lanes, prs } = handMadeCheckouts(root, temp);
  const dirty = lane(root, path.join(caseDir, "handmade-dirty"), "handmade/dirty", true);
  fs.writeFileSync(path.join(dirty.dir, "notes.txt"), "not committed\n");
  const report = await sweepMergedWorktrees(ports({ foreign: true, repositories: [root], tempRoots: [temp],
    prs: [...prs, merged(399, "handmade/dirty", dirty.tip)], now: () => RETAIN_NOW }));
  const batch = lanes.find(made => made.branch === BATCH_BRANCH)!;
  expect(report.removed.map(removal => removal.path).sort()).toEqual(lanes.filter(made => made !== batch).map(made => made.dir).sort());
  /* What held them before this setting existed holds them now. */
  expect(Object.fromEntries(report.kept.map(kept => [kept.path, kept.reason]))).toEqual({ [batch.dir]: "retention", [dirty.dir]: "uncommitted" });
  expect(fs.readFileSync(path.join(dirty.dir, "notes.txt"), "utf8")).toBe("not committed\n");
});

test("a Delegatus-created worktree is still retired: by its creation record, or by its pipeline from before records existed", async () => {
  const root = repository();
  const recorded = lane(root, path.join(caseDir, "recorded"), "wf/recorded");
  /* A pipeline lane provisioned before creation records existed. */
  const legacy = lane(root, path.join(caseDir, "widgets-pipeline-legacy"), "pipeline/legacy");
  fs.rmSync(provenanceFile(legacy.dir));
  expect(readWorktreeProvenance(legacy.dir)).toBeNull();
  const report = await sweepMergedWorktrees(ports({ repositories: [root],
    pipelines: [pipeline({ repoDir: root, worktreeDir: legacy.dir, branch: "pipeline/legacy" })],
    prs: [merged(401, "wf/recorded", recorded.tip), merged(402, "pipeline/legacy", legacy.tip)] }));
  expect(report.kept).toEqual([]);
  expect(report.removed.map(removal => removal.path).sort()).toEqual([recorded.dir, legacy.dir].sort());
  for (const dir of [recorded.dir, legacy.dir]) expect(fs.existsSync(dir)).toBe(false);
});

test("a merge batch checkout from before creation records is retired only while its state names it", async () => {
  const batch = mergerBatch();
  fs.rmSync(provenanceFile(batch.dir));
  const orphaned = await sweepMergedWorktrees(batch.options);
  expect(orphaned.kept).toEqual([expect.objectContaining({ path: batch.dir, reason: "not-created-by-delegatus" })]);
  batch.state.rows[1]!.status = "needs-review";
  batch.save();
  const first = await sweepMergedWorktrees(batch.options);
  expect(first.kept).toEqual([expect.objectContaining({ path: batch.dir, reason: "retention" })]);
  const after = await sweepMergedWorktrees({ ...batch.options, previous: first, now: () => RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS });
  expect(after.removed.map(removal => removal.path)).toEqual([batch.dir]);
});

test("a creation record proves only the registration it was written for", async () => {
  const root = repository();
  const made = lane(root, path.join(caseDir, "made"), "wf/made");
  const handMade = lane(root, path.join(caseDir, "copied-record"), "handmade/copied", true);
  fs.copyFileSync(provenanceFile(made.dir), provenanceFile(handMade.dir));
  expect(readWorktreeProvenance(handMade.dir)).toBeNull();
  /* A record of another repository's registration proves nothing here. */
  const other = path.join(caseDir, "other");
  fs.mkdirSync(other);
  git(["init", "-q", "-b", "main"], other);
  expect(readWorktreeProvenance(made.dir, { commonDir: path.join(other, ".git") })).toBeNull();
  expect(readWorktreeProvenance(made.dir, { commonDir: path.join(root, ".git") })).toMatchObject({ creator: "workflow", id: "wf-wf/made" });
  /* A moved checkout no longer matches what Git wrote at creation. */
  const moved = lane(root, path.join(caseDir, "before-move"), "wf/moved");
  const target = path.join(caseDir, "after-move");
  git(["worktree", "move", moved.dir, target], root);
  expect(readWorktreeProvenance(target)).toBeNull();
  /* A malformed record is no record. */
  const malformed = lane(root, path.join(caseDir, "malformed"), "wf/malformed");
  fs.writeFileSync(provenanceFile(malformed.dir), "{");
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(501, "handmade/copied", handMade.tip),
    merged(502, "wf/moved", moved.tip), merged(503, "wf/malformed", malformed.tip)] }));
  expect(Object.fromEntries(report.kept.map(kept => [kept.path, kept.reason]))).toEqual({ [made.dir]: "no-merged-pr",
    [handMade.dir]: "not-created-by-delegatus", [target]: "not-created-by-delegatus", [malformed.dir]: "not-created-by-delegatus" });
  expect(report.removed).toEqual([]);
});

test("the creation record is written once, and a retry keeps the first one", () => {
  const root = repository();
  const dir = path.join(caseDir, "once");
  git(["worktree", "add", "-q", "-b", "wf/once", dir, "main"], root);
  expect(recordWorktreeProvenance(dir, { creator: "pipeline", id: "first" }, new Date(0))).toBe(true);
  expect(recordWorktreeProvenance(dir, { creator: "pipeline", id: "second" }, new Date(1))).toBe(true);
  expect(readWorktreeProvenance(dir)).toEqual({ version: 1, creator: "pipeline", id: "first", gitdir: path.join(fs.realpathSync(dir), ".git"), createdAt: new Date(0).toISOString() });
  expect(fs.readdirSync(path.dirname(provenanceFile(dir))).filter(name => name.endsWith(".tmp"))).toEqual([]);
  /* Neither the main checkout nor a missing path takes a record. */
  expect(recordWorktreeProvenance(root, { creator: "pipeline", id: "main" })).toBe(false);
  expect(recordWorktreeProvenance(path.join(caseDir, "absent"), { creator: "pipeline", id: "absent" })).toBe(false);
});

test("the foreign opt-in reads on only when set to on", () => {
  expect(worktreeSweepForeign({})).toBe(false);
  for (const value of ["", "0", "off", "false", "no", "yes please"]) expect(worktreeSweepForeign({ LLV_WORKTREE_SWEEP_FOREIGN: value })).toBe(false);
  for (const value of ["1", "on", "true", " ON "]) expect(worktreeSweepForeign({ LLV_WORKTREE_SWEEP_FOREIGN: value })).toBe(true);
});

for (const idle of [false, true]) test.skipIf(process.platform !== "linux")(`host temp role checkouts with idle host ${idle} use namespace Git and preserve local work`, async () => {
  const root = repository(); remoteRepository(root);
  const proc = path.join(caseDir, "proc/42");
  const namespace = "mnt:[fixture-host]";
  fs.mkdirSync(path.join(proc, "ns"), { recursive: true });
  fs.symlinkSync(namespace, path.join(proc, "ns/mnt"));
  const canonicalRoot = "/host-temp";
  const canonical = path.join(canonicalRoot, "llv-host-role/checkout");
  const actual = path.join(proc, "root", canonical);
  git(["worktree", "add", "-q", "--detach", actual, "main"], root);
  // Read back through the namespace view: the record proves who made it.
  expect(recordWorktreeProvenance(actual, { creator: "merge-batch", id: "host-role" })).toBe(true);
  const patches: { mockRestore(): void }[] = [];
  {
    const readlink = fs.readlinkSync;
    patches.push(spyOn(fs, "readlinkSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) =>
      String(file) === "/proc/1/ns/mnt" ? namespace : Reflect.apply(readlink, fs, [file, ...args])) as typeof readlink));
  }
  if (idle) {
    const map = (file: fs.PathLike) => typeof file === "string" && (file === "/proc/1/root" || file.startsWith("/proc/1/root/"))
      ? path.join(proc, "root") + file.slice("/proc/1/root".length) : file;
    for (const method of ["statSync", "lstatSync", "realpathSync", "readdirSync", "readFileSync", "existsSync"] as const) {
      const original = fs[method];
      patches.push(spyOn(fs, method).mockImplementation(((file: fs.PathLike, ...args: unknown[]) =>
        Reflect.apply(original, fs, [map(file), ...args])) as typeof original));
    }
    for (const method of ["readdir", "opendir", "lstat"] as const) {
      const original = fs.promises[method];
      patches.push(spyOn(fs.promises, method).mockImplementation(((file: fs.PathLike, ...args: unknown[]) =>
        Reflect.apply(original, fs.promises, [map(file), ...args])) as typeof original));
    }
  }
  const view = await openHostTempRoots(idle ? [{ path: canonicalRoot, via: "" }]
    : [{ path: canonicalRoot, via: path.join(proc, "root"), anchor: { pid: 42, namespace } }], { LLV_DOCKER_NSENTER_SHIMS: "1" });
  try {
    const calls: string[][] = [];
    const access = hostTempWorktreeAccess(view.roots, async (command, args, cwd) => {
      if (command === "git") {
        const answer = await realGit(args, cwd);
        return args[0] === "worktree" && args[1] === "list" ? { ...answer, stdout: answer.stdout.replaceAll(actual, canonical) } : answer;
      }
      expect(command).toBe("nsenter");
      expect(args.slice(0, 5)).toEqual(["-t", idle ? "1" : "42", "-m", "-p", "--"]);
      const sh = args.indexOf("sh");
      const hostCwd = args[sh + 1]!;
      const gitArgs = args.slice(sh + 2);
      calls.push(gitArgs);
      // Stand in for entering the fixture namespace; use real sandbox Git.
      return realGit(gitArgs.map(value => value === canonical ? actual : value), hostCwd === canonical ? actual : hostCwd);
    }, { LLV_DOCKER_NSENTER_SHIMS: "1" });
    const ordinary = ports({ repositories: [root], tempRoots: [canonicalRoot], now: () => RETAIN_NOW });
    const hostPorts: WorktreeSweepPorts = { ...ordinary, ...access,
      git: async (args, cwd) => {
        if (cwd === canonical || args[0] === "worktree" && args[1] === "remove") return access.git(args, cwd);
        const answer = args[0] === "worktree" && args[1] === "list" ? await access.git(args, cwd) : await ordinary.git(args, cwd);
        if (args[0] === "worktree" && args[1] === "list") return { ...answer, stdout: answer.stdout.replaceAll(actual, canonical) };
        return answer;
      },
      recordResolution: cwd => recordWorktreeResolution(cwd, access.accessiblePath(cwd)) !== null,
    };
    const first = await sweepMergedWorktrees(hostPorts);
    expect(first.kept[0]!.reason).toBe("retention");
    const settled = { ...hostPorts, previous: first, now: () => RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS };
    git(["commit", "--allow-empty", "-q", "-m", "private role work"], actual);
    const local = await sweepMergedWorktrees(settled);
    expect(local.kept[0]!.reason).toBe("local-only-commits");
    expect(fs.existsSync(actual)).toBe(true);
    git(["push", "-q", "origin", "HEAD:refs/heads/role-work"], actual);
    const removed = await sweepMergedWorktrees(settled);
    expect(removed.removed).toEqual([expect.objectContaining({ path: canonical, preservation: "remote-ref" })]);
    expect(calls.some(args => args[0] === "worktree" && args[1] === "remove" && !args.includes("--force"))).toBe(true);
    expect(calls.some(args => args[0] === "worktree" && args[1] === "list")).toBe(true);
    expect(fs.existsSync(actual)).toBe(false);
    const map = worktreeMapStore.read(path.join(process.env.LLV_STATE_DIR!, "worktree-map.json"));
    expect(map[canonical].repo).toBe(root);
    expect(map[canonical].worktree).toBe("checkout");
  } finally { await view.close(); for (const patch of patches.reverse()) patch.mockRestore(); }
});

test.skipIf(process.platform !== "linux")("a recycled host namespace anchor cannot redirect Git or filesystem access", async () => {
  const proc = path.join(caseDir, "proc/42");
  fs.mkdirSync(path.join(proc, "ns"), { recursive: true });
  fs.symlinkSync("mnt:[replacement]", path.join(proc, "ns/mnt"));
  let called = false;
  const readlink = fs.readlinkSync;
  const patch = spyOn(fs, "readlinkSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) =>
    String(file) === "/proc/1/ns/mnt" ? "mnt:[original]" : Reflect.apply(readlink, fs, [file, ...args])) as typeof readlink);
  const access = hostTempWorktreeAccess([{ path: "/tmp", via: path.join(proc, "root"), anchor: { pid: 42, namespace: "mnt:[original]" } }], async () => {
    called = true; return { code: 0, stdout: "", stderr: "" };
  }, { LLV_DOCKER_NSENTER_SHIMS: "1" });
  try {
  expect(access.accessiblePath("/tmp/llv-role/checkout")).toBe("/proc/0/root/tmp/llv-role/checkout");
  expect((await access.git(["worktree", "remove", "/tmp/llv-role/checkout"], caseDir)).code).toBe(1);
  expect(called).toBe(false);
  } finally { patch.mockRestore(); }
});

test("Git reporting an ignored evidence descendant directly still preserves its capture", async () => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".artifacts/run/test-results/\n");
  const { dir, tip } = lane(root, path.join(caseDir, "direct-evidence"), "topic/direct-evidence");
  const capture = path.join(dir, ".artifacts/run/test-results/failure.png");
  fs.mkdirSync(path.dirname(capture), { recursive: true });
  fs.writeFileSync(capture, "retained failure");
  const status = git(["status", "--porcelain=v1", "--ignored=matching"], dir);
  expect(status).toContain("!! .artifacts/run/test-results/");
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(151, "topic/direct-evidence", tip)] }));
  expect(report.kept[0]!.reason).toBe("ignored-files");
  expect(fs.readFileSync(capture, "utf8")).toBe("retained failure");
});

test.each(["role", "pipeline"])("activity while a %s checkout is young restarts its retention clock", async kind => {
  const root = repository(); remoteRepository(root);
  const temp = path.join(caseDir, "tmp");
  const dir = kind === "role" ? path.join(temp, "llv-review-export/checkout") : path.join(caseDir, "widgets-pipeline-retained");
  git(["worktree", "add", "-q", "--detach", dir, "main"], root);
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch: "", closedAt: new Date(RETAIN_NOW).toISOString() });
  const options = ports({ foreign: kind === "role", repositories: [root], pipelines: kind === "pipeline" ? [owner] : [], tempRoots: [temp], now: () => RETAIN_NOW });
  const first = await sweepMergedWorktrees(options);
  const busy = await sweepMergedWorktrees({ ...options, previous: first, conversationCwds: () => [dir], now: () => RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS - 60_000 });
  expect(busy.kept[0]!.reason).toBe("live-conversation");
  expect(busy.kept[0]!.firstSettledAt).toBeUndefined();
  const quietAt = RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS;
  const quiet = await sweepMergedWorktrees({ ...options, previous: busy, now: () => quietAt });
  expect(quiet.removed).toEqual([]);
  expect(quiet.kept[0]!.reason).toBe("retention");
  expect(quiet.kept[0]!.firstSettledAt).toBe(new Date(quietAt).toISOString());
  expect((await sweepMergedWorktrees({ ...options, previous: quiet, now: () => quietAt + FINISHED_WORKTREE_RETENTION_MS })).removed).toHaveLength(1);
});

test.each(["scripts/", ".artifacts/__pycache__/"])("bytecode directory %s containing a unique log stays", async ignored => {
  const root = repository();
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ignored + "\n");
  const { dir, tip } = lane(root, path.join(caseDir, "bytecode-log"), "topic/bytecode-log");
  const base = ignored === "scripts/" ? "scripts/__pycache__" : ".artifacts/__pycache__";
  const log = path.join(dir, base, "run.log");
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, "unique evidence");
  fs.writeFileSync(path.join(path.dirname(log), "module.pyc"), "regenerable bytecode");
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(161, "topic/bytecode-log", tip)] }));
  expect(report.removed).toEqual([]);
  expect(report.kept[0]!.reason).toBe("ignored-files");
  expect(fs.readFileSync(log, "utf8")).toBe("unique evidence");
});

test.each(["intact", "missing-marker", "hardlinked"])("worktree and temp reports partition role allocations with %s metadata", async marker => {
  const { runTempSweep, tempSweepStatus } = await import("@/lib/tempSweep");
  const root = repository(); remoteRepository(root);
  const temp = path.join(caseDir, "temp");
  const role = path.join(temp, "llv-review-export");
  const { dir } = lane(root, path.join(role, "checkout"), "topic/private-export");
  fs.writeFileSync(path.join(role, "role-output.txt"), marker === "hardlinked" ? Buffer.alloc(1024 * 1024, 1) : "retained role output");
  if (marker === "hardlinked") fs.linkSync(path.join(role, "role-output.txt"), path.join(dir, "node_modules/dep/shared-output.log"));
  const first = await sweepMergedWorktrees(ports({ repositories: [root], tempRoots: [temp], now: () => RETAIN_NOW }));
  let report = await sweepMergedWorktrees(ports({ repositories: [root], tempRoots: [temp], previous: first,
    now: () => RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS }));
  expect(report.kept[0]!.reason).toBe("local-only-commits");
  if (marker === "missing-marker") {
    fs.unlinkSync(path.join(dir, ".git"));
    report = await sweepMergedWorktrees(ports({ repositories: [root], tempRoots: [temp], previous: report,
      now: () => RETAIN_NOW + 2 * FINISHED_WORKTREE_RETENTION_MS }));
  }
  recordWorktreeSweep(report);
  const temporary = (await runTempSweep({ NODE_ENV: "test", LLV_TEMP_SWEEP_MAX_AGE_HOURS: "24" }, { roots: [{ path: temp, via: "" }],
    scan: NO_PROCESSES, now: () => Date.now() + 10 * FINISHED_WORKTREE_RETENTION_MS }))!;
  expect(temporary.removed).toEqual([]);
  expect(temporary.held).toHaveLength(1);
  const reported = Object.values(report.keptBytes).reduce((sum, bytes) => sum + (bytes ?? 0), 0)
    + Object.values(tempSweepStatus(temporary)!.heldBytes).reduce((sum, bytes) => sum + bytes, 0);
  const sharedBytes = marker === "hardlinked" ? fs.statSync(path.join(role, "role-output.txt")).blocks * 512 : 0;
  expect(reported).toBeLessThanOrEqual(await exclusiveBytes(role) + sharedBytes);
  if (marker === "hardlinked") expect(report.kept[0]!.bytes).toBeGreaterThanOrEqual(sharedBytes);
  if (marker === "hardlinked") expect(temporary.held![0]!.bytes).toBeLessThan(sharedBytes);
  else expect(temporary.held![0]!.bytes).toBeGreaterThanOrEqual(fs.statSync(path.join(role, "role-output.txt")).blocks * 512);
  expect(fs.existsSync(dir)).toBeTrue();
  expect(fs.readFileSync(path.join(role, "role-output.txt"))).toEqual(marker === "hardlinked" ? Buffer.alloc(1024 * 1024, 1) : Buffer.from("retained role output"));
});

test("a lane that settles again during measurement receives fresh retention", async () => {
  const root = repository(); remoteRepository(root);
  const { dir } = lane(root, path.join(caseDir, "resettled"), "topic/resettled");
  git(["push", "-q", "origin", "topic/resettled"], root);
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch: "topic/resettled", closedAt: OLD_TERMINAL });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => RETAIN_NOW,
    measure: async () => { owner.closedAt = new Date(RETAIN_NOW).toISOString(); return 10; },
  }));
  expect(report.removed).toEqual([]);
  expect(report.kept[0]!.reason).toBe("retention");
  expect(fs.existsSync(dir)).toBe(true);
});

/* Operator decision 2026-10-21: a clean finished lane whose every commit a
   remote advertises is freed one hour after it settles; anything else keeps
   the four days. The clock is frozen; file times come from the stat port. */
const HOUR = 3_600_000;
const SETTLED = Date.parse("2026-10-10T08:00:00Z");
const writtenAt = (at: () => number): NonNullable<WorktreeSweepPorts["inspect"]> => (dir, settings) =>
  inspectTree(dir, { ...settings, stat: file => {
    const stat = fs.lstatSync(file); stat.mtimeMs = at(); stat.ctimeMs = at(); return stat;
  } });

function pushedLane(name: string, push = true) {
  const root = repository(); remoteRepository(root);
  const branch = `pipeline/${name}`;
  const { dir, tip } = lane(root, path.join(caseDir, `widgets-pipeline-${name}`), branch);
  if (push) git(["push", "-q", "origin", branch], root);
  const owner = pipeline({ repoDir: root, worktreeDir: dir, branch, state: "closed", closedAt: new Date(SETTLED).toISOString() });
  return { root, branch, dir, tip, owner };
}

test("a clean finished lane whose commits are all on the remote is freed one hour after it settles, not before", async () => {
  const { root, branch, dir, owner } = pushedLane("pushed");
  const options = (at: number, previous?: WorktreeSweepReport) => ports({ pipelines: [owner], previous, now: () => at,
    inspect: writtenAt(() => SETTLED - 10 * 60_000) });
  const young = await sweepMergedWorktrees(options(SETTLED + HOUR - 1));
  expect(young.removed).toEqual([]);
  expect(young.kept).toEqual([expect.objectContaining({ path: dir, reason: "retention", firstSettledAt: owner.closedAt,
    detail: `eligible after ${new Date(SETTLED + HOUR).toISOString()} when clean with every commit on a remote, otherwise after ${new Date(SETTLED + FINISHED_WORKTREE_RETENTION_MS).toISOString()}` })]);
  expect(fs.existsSync(dir)).toBe(true);
  const due = await sweepMergedWorktrees(options(SETTLED + HOUR, young));
  expect(due.removed).toEqual([expect.objectContaining({ path: dir, pr: null, preservation: "remote-ref", branch, pipelineId: owner.id })]);
  expect(fs.existsSync(dir)).toBe(false);
  expect(git(["worktree", "list", "--porcelain"], root)).not.toContain(dir);
  // The branch and its commit stay; only the checkout went.
  expect(branchExists(root, branch)).toBe(true);
  const map = worktreeMapStore.read(path.join(process.env.LLV_STATE_DIR!, "worktree-map.json")) as Record<string, { repo: string }>;
  expect(map[dir]?.repo).toBe(fs.realpathSync(root));
});

test("a late delivery release starts a pushed lane's hour when the previous report does not list it", async () => {
  const { root, branch, dir, owner } = pushedLane("late-release");
  const releasedAt = SETTLED + 3 * HOUR - 5 * 60_000;
  owner.delivery = {
    target: { repository: REPOSITORY, remote: "origin", branch },
    disposition: "owner", publish: "enabled", ownerId: owner.id, epoch: 1, active: false,
    journal: [{ at: new Date(releasedAt).toISOString(), kind: "release", ownerId: owner.id, epoch: 1,
      conversationId: null, reason: "fixture delivery settled" }],
  };
  const options = (at: number) => ports({ pipelines: [owner], previous: null, now: () => at,
    inspect: writtenAt(() => SETTLED - 10 * 60_000) });

  const beforeReleaseGrace = await sweepMergedWorktrees(options(releasedAt + HOUR - 1));
  expect(beforeReleaseGrace.removed).toEqual([]);
  expect(beforeReleaseGrace.kept).toEqual([expect.objectContaining({ path: dir, reason: "retention",
    firstSettledAt: new Date(releasedAt).toISOString() })]);
  expect(fs.existsSync(dir)).toBe(true);

  const due = await sweepMergedWorktrees(options(releasedAt + HOUR));
  expect(due.removed).toEqual([expect.objectContaining({ path: dir, pr: null, preservation: "remote-ref", branch, pipelineId: owner.id })]);
  expect(fs.existsSync(dir)).toBe(false);
  expect(branchExists(root, branch)).toBe(true);
});

test("a clean finished lane with an unpushed commit keeps the four-day retention", async () => {
  const { root, branch, dir, tip, owner } = pushedLane("unpushed", false);
  let previous: WorktreeSweepReport | undefined;
  for (const at of [SETTLED + HOUR, SETTLED + 3 * 24 * HOUR, SETTLED + FINISHED_WORKTREE_RETENTION_MS - 1]) {
    previous = await sweepMergedWorktrees(ports({ pipelines: [owner], previous, now: () => at }));
    expect(previous.removed).toEqual([]);
    expect(previous.kept).toEqual([expect.objectContaining({ path: dir, reason: "retention", firstSettledAt: owner.closedAt,
      detail: `eligible after ${new Date(SETTLED + FINISHED_WORKTREE_RETENTION_MS).toISOString()}; a commit of HEAD is in no ref a remote advertises` })]);
  }
  const retained = await sweepMergedWorktrees(ports({ pipelines: [owner], previous, now: () => SETTLED + FINISHED_WORKTREE_RETENTION_MS }));
  expect(retained.removed[0]!.preservation).toBe("backup");
  expectBackup(owner);
  expect(git(["rev-parse", `refs/heads/${branch}`], root)).toBe(tip);
});

test.each(["modified", "untracked"])("a pushed finished lane with %s files is kept past the hour", async change => {
  const { dir, owner } = pushedLane(`dirty-${change}`);
  if (change === "modified") fs.appendFileSync(path.join(dir, "README.md"), "local edit\n");
  else fs.writeFileSync(path.join(dir, "notes.txt"), "not committed\n");
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => SETTLED + 2 * HOUR }));
  expect(report.removed).toEqual([]);
  expect(report.kept).toEqual([expect.objectContaining({ path: dir, reason: "uncommitted" })]);
  expect(fs.existsSync(dir)).toBe(true);
});

test("past its hour a pushed lane still yields to a live process and to an open owner", async () => {
  const { root, branch, dir, owner } = pushedLane("guarded");
  const sleeper = spawn("sleep", ["60"], { cwd: dir, stdio: "ignore" });
  children.push(sleeper);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const held = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => SETTLED + 2 * HOUR, scan: () => scanProcesses() }));
  expect(held.kept).toEqual([expect.objectContaining({ path: dir, reason: "in-use", detail: `pid ${sleeper.pid}` })]);
  sleeper.kill("SIGKILL");
  await new Promise((resolve) => sleeper.once("exit", resolve));
  const reopened = pipeline({ id: "guarded-rerun", repoDir: root, worktreeDir: dir, branch, state: "running" });
  const open = await sweepMergedWorktrees(ports({ pipelines: [owner, reopened], now: () => SETTLED + 2 * HOUR }));
  expect(open.kept).toEqual([expect.objectContaining({ path: dir, reason: "open-pipeline" })]);
  expect(fs.existsSync(dir)).toBe(true);
});

test("a pushed finished lane whose remote cannot be read is kept: unknown is protective", async () => {
  const { root, dir, owner } = pushedLane("unreadable-remote");
  git(["remote", "set-url", "origin", path.join(caseDir, "no-such-remote.git")], root);
  let previous: WorktreeSweepReport | undefined;
  for (const at of [SETTLED + HOUR, SETTLED + 2 * HOUR]) {
    previous = await sweepMergedWorktrees(ports({ pipelines: [owner], previous, now: () => at }));
    expect(previous.removed).toEqual([]);
    expect(previous.kept).toEqual([expect.objectContaining({ path: dir, reason: "retention", firstSettledAt: owner.closedAt,
      detail: `eligible after ${new Date(SETTLED + FINISHED_WORKTREE_RETENTION_MS).toISOString()}; no remote of the repository answered` })]);
  }
  expect(fs.existsSync(dir)).toBe(true);
});

test("fresh activity in a pushed finished lane restarts its hour", async () => {
  const { dir, owner } = pushedLane("active");
  let written = SETTLED - 10 * 60_000;
  let talking: string[] = [];
  let previous: WorktreeSweepReport | undefined;
  const sweep = async (at: number) => (previous = await sweepMergedWorktrees(ports({ pipelines: [owner], previous, now: () => at,
    conversationCwds: () => talking, inspect: writtenAt(() => written) })));
  // A conversation resumes there before the hour is up.
  talking = [dir];
  expect((await sweep(SETTLED + 50 * 60_000)).kept[0]).toEqual(expect.objectContaining({ reason: "live-conversation" }));
  expect(previous!.kept[0]!.firstSettledAt).toBeUndefined();
  talking = [];
  const restarted = SETTLED + 70 * 60_000;
  expect((await sweep(restarted)).kept[0]).toEqual(expect.objectContaining({ reason: "retention", firstSettledAt: new Date(restarted).toISOString() }));
  // A write inside the checkout within the hour is activity too.
  written = restarted + 30 * 60_000;
  expect((await sweep(restarted + HOUR)).kept[0]).toEqual(expect.objectContaining({ reason: "recent-writes" }));
  expect(previous!.kept[0]!.firstSettledAt).toBeUndefined();
  const quiet = restarted + 2 * HOUR;
  expect((await sweep(quiet)).kept[0]).toEqual(expect.objectContaining({ reason: "retention", firstSettledAt: new Date(quiet).toISOString() }));
  expect(fs.existsSync(dir)).toBe(true);
  expect((await sweep(quiet + HOUR)).removed).toEqual([expect.objectContaining({ path: dir, preservation: "remote-ref" })]);
  expect(fs.existsSync(dir)).toBe(false);
});

test("a pushed lane that settles again during measurement gets a fresh hour", async () => {
  const { dir, owner } = pushedLane("resettled-hour");
  const at = SETTLED + 2 * HOUR;
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => at,
    measure: async () => { owner.closedAt = new Date(at).toISOString(); return 10; } }));
  expect(report.removed).toEqual([]);
  expect(report.kept[0]).toEqual(expect.objectContaining({ reason: "retention", firstSettledAt: new Date(at).toISOString(),
    detail: `eligible after ${new Date(at + HOUR).toISOString()} when clean with every commit on a remote, otherwise after ${new Date(at + FINISHED_WORKTREE_RETENTION_MS).toISOString()}` }));
  expect(fs.existsSync(dir)).toBe(true);
});

test("a merged lane whose branch the remote still advertises leaves after its quiet hour", async () => {
  const { branch, dir, tip, owner } = pushedLane("merged-pushed");
  const options = (at: number) => ports({ pipelines: [owner], prs: [merged(15, branch, tip)], now: () => at, inspect: writtenAt(() => SETTLED + HOUR) });
  expect((await sweepMergedWorktrees(options(SETTLED + 2 * HOUR - 1))).kept).toEqual([expect.objectContaining({ path: dir, reason: "recent-writes" })]);
  const report = await sweepMergedWorktrees(options(SETTLED + 2 * HOUR));
  expect(report.removed).toEqual([expect.objectContaining({ path: dir, pr: { number: 15, url: merged(15, "", "").url }, preservation: "merged-pr" })]);
  expect(fs.existsSync(dir)).toBe(false);
});

test("the hour applies only to pipeline lanes a remote advertises: role checkouts and a merged lane whose branch is gone keep their old waits", async () => {
  const { root, branch, dir, tip, owner } = pushedLane("merged-recent");
  git(["push", "-q", "origin", "--delete", branch], root);
  // The squash-merged lane's commit is on no advertised ref now, so a write
  // two hours ago still meets the merged path's one-day quiet floor.
  const merged14 = await sweepMergedWorktrees(ports({ pipelines: [owner], prs: [merged(14, branch, tip)],
    now: () => SETTLED + 3 * HOUR, inspect: writtenAt(() => SETTLED + HOUR) }));
  expect(merged14.kept).toEqual([expect.objectContaining({ path: dir, reason: "recent-writes" })]);
  expect(fs.existsSync(dir)).toBe(true);
  const temp = path.join(caseDir, "tmp");
  const role = path.join(temp, "llv-review-export-fixture/checkout");
  git(["worktree", "add", "--detach", role, "main"], root);
  const first = await sweepMergedWorktrees(ports({ foreign: true, repositories: [root], tempRoots: [temp], now: () => SETTLED }));
  const later = await sweepMergedWorktrees(ports({ foreign: true, repositories: [root], tempRoots: [temp], previous: first, now: () => SETTLED + 2 * HOUR }));
  expect(later.kept).toContainEqual(expect.objectContaining({ path: role, reason: "retention",
    detail: `eligible after ${new Date(SETTLED + FINISHED_WORKTREE_RETENTION_MS).toISOString()}` }));
  expect(fs.existsSync(role)).toBe(true);
});

test("one pass reads each repository's remote once to screen its pushed lanes", async () => {
  const root = repository(); remoteRepository(root);
  const owners = ["a", "b", "c", "d"].map(name => {
    const branch = `pipeline/screen-${name}`;
    const { dir } = lane(root, path.join(caseDir, `screen-${name}`), branch);
    return pipeline({ repoDir: root, worktreeDir: dir, branch, state: "completed", closedAt: new Date(SETTLED).toISOString() });
  });
  const base = ports({});
  let lsRemote = 0;
  const report = await sweepMergedWorktrees(ports({ pipelines: owners, now: () => SETTLED + 2 * HOUR,
    git: async (args, cwd) => { if (args[0] === "ls-remote") lsRemote++; return base.git(args, cwd); } }));
  expect(report.kept.map(kept => kept.reason)).toEqual(["retention", "retention", "retention", "retention"]);
  expect(lsRemote).toBe(1);
});


test.skipIf(process.platform === "win32")("allocated hard links count once while removal estimates exclude shared files", async () => {
  const first = path.join(caseDir, "allocation-first");
  const second = path.join(caseDir, "allocation-second");
  fs.mkdirSync(first); fs.mkdirSync(second);
  const file = path.join(first, "shared.bin");
  fs.writeFileSync(file, Buffer.alloc(1024 * 1024, 1));
  fs.linkSync(file, path.join(first, "second-link.bin"));
  fs.linkSync(file, path.join(second, "third-link.bin"));
  const bytes = fs.statSync(file).blocks * 512;
  const seen = new Set<string>();
  expect(await allocatedBytes(first, [], seen)).toBe(bytes);
  expect(await allocatedBytes(second, [], seen)).toBe(0);
  expect(await exclusiveBytes(first)).toBe(0);
});


test.each(["skip-worktree", "assume-unchanged"])("hidden tracked edits under %s retain the finished checkout until restored", async flag => {
  const root = repository(); remoteRepository(root);
  const branch = "topic/hidden-edits";
  const { dir } = lane(root, path.join(caseDir, "hidden-edits"), branch);
  git(["push", "-q", "origin", branch], root);
  const file = path.join(dir, "README.md");
  const original = fs.readFileSync(file, "utf8");
  git(["update-index", `--${flag}`, "README.md"], dir);
  fs.writeFileSync(file, "unique hidden tracked edits");
  expect(git(["status", "--porcelain=v1"], dir)).toBe("");
  const options = ports({ pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch, closedAt: OLD_TERMINAL })], now: () => RETAIN_NOW });
  const held = await sweepMergedWorktrees(options);
  expect(held.removed).toEqual([]);
  expect(held.kept[0]!.reason).toBe("uncommitted");
  expect(fs.readFileSync(file, "utf8")).toBe("unique hidden tracked edits");
  expect(branchExists(root, branch)).toBe(true);
  fs.writeFileSync(file, original);
  git(["update-index", `--no-${flag}`, "README.md"], dir);
  expect((await sweepMergedWorktrees(options)).removed).toHaveLength(1);
  expect(branchExists(root, branch)).toBe(true);
});

test.each(["none", "skip-worktree", "assume-unchanged"].flatMap(flag =>
  ["final-status", "final-head", "last-files"].map(phase => [flag, phase] as const)))("tracked edits with %s during %s preserve the checkout and branch", async (flag, phase) => {
  const root = repository();
  const branch = "topic/late-tracked-edit";
  const { dir, tip } = lane(root, path.join(caseDir, "late-tracked-edit"), branch);
  const file = path.join(dir, "README.md");
  let statuses = 0;
  let changed = false;
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(181, branch, tip)],
    git: async (args, cwd) => {
      const result = await realGit(args, cwd);
      if (args[0] === "status") statuses += 1;
      const target = phase === "final-status" ? args[0] === "status" && statuses === 2
        : phase === "final-head" ? args.join(" ") === "rev-parse --verify HEAD" && statuses === 2
        : args[0] === "ls-files" && args.includes("--cached");
      if (cwd === dir && target && !changed) {
        changed = true;
        if (flag !== "none") git(["update-index", `--${flag}`, "README.md"], dir);
        fs.writeFileSync(file, "unique late tracked edits");
      }
      return result;
    } }));
  expect(changed).toBe(true);
  expect(report.removed).toEqual([]);
  expect(report.kept[0]!.reason).toBe("uncommitted");
  expect(fs.readFileSync(file, "utf8")).toBe("unique late tracked edits");
  expect(branchExists(root, branch)).toBe(true);
});


test.each(["initial", "final"])("unreadable %s tracked inventory preserves the checkout", async phase => {
  const root = repository();
  const branch = "topic/unreadable-inventory";
  const { dir, tip } = lane(root, path.join(caseDir, "unreadable-inventory"), branch);
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(182, branch, tip)],
    git: async (args, cwd) => {
      if (cwd === dir && args[0] === "ls-files" && (phase === "initial" ? !args.includes("--cached") : args.includes("--cached")))
        return { code: 1, stdout: "", stderr: "inventory unavailable" };
      return realGit(args, cwd);
    } }));
  expect(report.removed).toEqual([]);
  expect(report.kept[0]!.reason).toBe("uncommitted");
  expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("widgets\n");
  expect(branchExists(root, branch)).toBe(true);
});

test("same-size hidden tracked edits with restored mtime survive the last Git read", async () => {
  const root = repository();
  const branch = "topic/restored-mtime";
  const { dir, tip } = lane(root, path.join(caseDir, "restored-mtime"), branch);
  const file = path.join(dir, "README.md");
  const original = fs.statSync(file);
  let changed = false;
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(183, branch, tip)],
    git: async (args, cwd) => {
      const result = await realGit(args, cwd);
      if (cwd === dir && args[0] === "ls-files" && args.includes("--cached")) {
        changed = true;
        git(["update-index", "--skip-worktree", "README.md"], dir);
        fs.writeFileSync(file, "changed\n");
        fs.utimesSync(file, original.atime, original.mtime);
      }
      return result;
    } }));
  expect(changed).toBe(true);
  expect(report.removed).toEqual([]);
  expect(report.kept[0]!.reason).toBe("uncommitted");
  expect(fs.readFileSync(file, "utf8")).toBe("changed\n");
  expect(branchExists(root, branch)).toBe(true);
});


test.each(["native", "unrelated-docker-view", "docker-local-copy"])("a private agent mount view leaves %s cleanup on ordinary Git", async kind => {
  const root = repository(); remoteRepository(root);
  const mergedLane = lane(root, path.join(caseDir, "tmp/merged"), "topic/native-merged");
  const retained = path.join(caseDir, "tmp/retained");
  git(["worktree", "add", "-q", "--detach", retained, "main"], root);
  const owners = [pipeline({ repoDir: root, worktreeDir: mergedLane.dir, branch: "topic/native-merged" }),
    pipeline({ repoDir: root, worktreeDir: retained, branch: "", baseRef: git(["rev-parse", "main"], root), closedAt: OLD_TERMINAL })];
  const commands: string[] = [];
  const ordinary = ports({ pipelines: owners, prs: [merged(250, "topic/native-merged", mergedLane.tip)], now: () => RETAIN_NOW });
  const access = hostTempWorktreeAccess([{ path: path.join(caseDir, "tmp"), via: "/proc/42/root", anchor: { pid: 42, namespace: kind === "docker-local-copy" ? stageHostNamespace() ?? "mnt:[unavailable]" : "mnt:[private-agent]" } }],
    async (command, args, cwd) => { commands.push(command); return ordinary.git(args, cwd); },
    { LLV_DOCKER_NSENTER_SHIMS: kind === "native" ? "0" : "1" });
  const report = await sweepMergedWorktrees({ ...ordinary, ...access });
  expect(commands.length).toBeGreaterThan(0);
  expect(commands.every(command => command === "git")).toBe(true);
  expect(report.errors).toEqual([]);
  expect(report.removed.map(row => row.path).sort()).toEqual([mergedLane.dir, retained].sort());
  expect(report.kept).toEqual([]);
});

/** Kill a real sweeper at lock-publication or final-listing boundaries. All
    state and Git processes here belong to this test's sandbox. */
async function killedSweeper(root: string, dir: string, tip: string, phase: string): Promise<void> {
  const script = `
    import fs from "node:fs";
    import { realGit, sweepMergedWorktrees } from ${JSON.stringify(path.join(process.cwd(), "src/lib/pipelines/worktreeSweep.ts"))};
    const [root, dir, tip, phase] = process.argv.slice(1);
    const die = () => { fs.writeSync(1, "crash-boundary\\n"); process.kill(process.pid, "SIGKILL"); };
    let links = 0;
    const link = fs.linkSync;
    fs.linkSync = (...args) => {
      links++;
      if (phase === "prepared-head" && links === 1 || phase === "prepared-branch" && links === 2) die();
      return link(...args);
    };
    let listings = 0;
    await sweepMergedWorktrees({ mode: "on", now: () => Date.now() + 2 * 86400000, git: async (args, cwd) => {
      if (args[0] === "worktree" && args[1] === "list" && ++listings === 2) die();
      return realGit(args, cwd);
    }, ...(phase === "held-host" ? { accessiblePath: file => "/proc/self/root" + file } : {}),
    pipelines: [{ id: "crash-lane", repoDir: root, worktreeDir: dir, branch: "topic/crash", state: "completed", runs: [] }],
      mergedPullRequests: () => [{ number: 251, url: "https://github.com/example/widgets/pull/251", headRefName: "topic/crash", headRefOid: tip }],
      conversationCwds: () => [], scan: () => ({ ownNamespace: null, processes: [] }), recordResolution: () => true });
  `;
  const child = spawn(process.execPath, ["-e", script, root, dir, tip, phase], { cwd: process.cwd(), env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let output = "";
  let errors = "";
  child.stdout!.on("data", data => { output += String(data); });
  child.stderr!.on("data", data => { errors += String(data); });
  const signal = await new Promise<string | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (_code, signal) => resolve(signal));
  });
  children.splice(children.indexOf(child), 1);
  expect(errors).toBe("");
  expect(output).toContain("crash-boundary");
  expect(signal).toBe("SIGKILL");
}

test.skipIf(process.platform === "win32").each(["prepared-head", "prepared-branch", "held"])("a sweeper killed at %s recovers its locks before the next sweep", async phase => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "crash-lane"), "topic/crash");
  await killedSweeper(root, dir, tip, phase);
  const headLock = git(["rev-parse", "--git-path", "HEAD.lock"], dir);
  const branchLock = path.join(root, ".git/refs/heads/topic/crash.lock");
  expect(fs.existsSync(headLock)).toBe(phase !== "prepared-head");
  expect(fs.existsSync(branchLock)).toBe(phase === "held");
  const ordinary = ports({ pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "topic/crash" })], prs: [merged(251, "topic/crash", tip)] });
  // Keep the checkout for one recovery pass to prove commits work again.
  const recovered = await sweepMergedWorktrees({ ...ordinary, conversationCwds: () => [dir] });
  expect(recovered.errors).toEqual([]);
  expect(recovered.kept[0]!.reason).toBe("live-conversation");
  expect(fs.existsSync(headLock)).toBe(false);
  expect(fs.existsSync(branchLock)).toBe(false);
  git(["commit", "--allow-empty", "-q", "-m", "commit after recovery"], dir);
  const newTip = git(["rev-parse", "HEAD"], dir);
  const removed = await sweepMergedWorktrees({ ...ordinary, mergedPullRequests: () => [merged(251, "topic/crash", newTip)] });
  expect(removed.errors).toEqual([]);
  expect(removed.removed.map(row => row.path)).toEqual([dir]);
  expect(fs.readdirSync(path.join(process.env.LLV_STATE_DIR!, "worktree-sweep-locks"))).toEqual([]);
});

test.skipIf(process.platform === "win32")("recovery preserves a foreign HEAD lock that replaced the recorded inode", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "crash-lane"), "topic/crash");
  await killedSweeper(root, dir, tip, "held");
  const lock = git(["rev-parse", "--git-path", "HEAD.lock"], dir);
  fs.writeFileSync(lock + ".replacement", "foreign lock");
  fs.renameSync(lock + ".replacement", lock);
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(251, "topic/crash", tip)] }));
  expect(report.errors).toEqual([]);
  expect(report.removed).toEqual([]);
  expect(report.kept[0]!.reason).toBe("locked");
  expect(fs.readFileSync(lock, "utf8")).toBe("foreign lock");
});

test("another sweep preserves locks held by a living sweeper", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "live-lock-lane"), "topic/live-lock");
  const ordinary = ports({ repositories: [root], prs: [merged(252, "topic/live-lock", tip)] });
  let listings = 0;
  const report = await sweepMergedWorktrees({ ...ordinary, git: async (args, cwd) => {
    if (args[0] === "worktree" && args[1] === "list" && ++listings === 2) {
      const concurrent = await sweepMergedWorktrees(ordinary);
      expect(concurrent.errors).toEqual([]);
      expect(concurrent.kept[0]!.reason).toBe("locked");
      expect(fs.existsSync(git(["rev-parse", "--git-path", "HEAD.lock"], dir))).toBe(true);
    }
    return ordinary.git(args, cwd);
  } });
  expect(report.errors).toEqual([]);
  expect(report.removed.map(row => row.path)).toEqual([dir]);
});


test.skipIf(process.platform !== "linux")("an unavailable host view retains orphan lock records until a validated view returns", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "crash-host-lane"), "topic/crash");
  await killedSweeper(root, dir, tip, "held-host");
  const ordinary = ports({ repositories: [root], prs: [merged(251, "topic/crash", tip)] });
  const records = path.join(process.env.LLV_STATE_DIR!, "worktree-sweep-locks");
  const journals = fs.readdirSync(records);
  expect(journals).toHaveLength(1);
  const headLock = git(["rev-parse", "--git-path", "HEAD.lock"], dir);
  const unavailable = await sweepMergedWorktrees({ ...ordinary, accessiblePath: file => "/proc/0/root" + file });
  expect(unavailable.errors).toContain("HEAD lock recovery: a record could not be released");
  expect(unavailable.removed).toEqual([]);
  expect(fs.readdirSync(records)).toEqual(journals);
  expect(fs.existsSync(headLock)).toBe(true);
  const recovered = await sweepMergedWorktrees(ordinary);
  expect(recovered.errors).toEqual([]);
  expect(recovered.removed.map(row => row.path)).toEqual([dir]);
  expect(fs.existsSync(headLock)).toBe(false);
  expect(fs.readdirSync(records)).toEqual([]);
});


test.skipIf(process.platform === "win32")("an incomplete recovery owner cannot authorize releasing HEAD locks", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "unverified-owner"), "topic/crash");
  await killedSweeper(root, dir, tip, "held");
  const records = path.join(process.env.LLV_STATE_DIR!, "worktree-sweep-locks");
  const journal = path.join(records, fs.readdirSync(records)[0]!);
  const record = JSON.parse(fs.readFileSync(journal, "utf8"));
  record.owner = { pid: process.pid }; // Missing start evidence is not proof of death.
  fs.writeFileSync(journal, JSON.stringify(record));
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(251, "topic/crash", tip)] }));
  expect(report.errors).toContain("HEAD lock recovery: a record could not be released");
  expect(report.removed).toEqual([]);
  expect(report.kept[0]!.reason).toBe("locked");
  expect(fs.existsSync(git(["rev-parse", "--git-path", "HEAD.lock"], dir))).toBe(true);
  expect(fs.existsSync(journal)).toBe(true);
});


test.each(["checkout", "git-file", "bare", "damaged-bare"].flatMap(kind => ["initial", "measurement", "last-files"].map(phase => [kind, phase])))("a %s artifact parent created during %s keeps its fixture edits", async (kind, phase) => {
  const { root, dir, owner } = cacheLane();
  const foreign = path.join(dir, ".artifacts/cache");
  const next = path.join(foreign, "bundle");
  const relative = path.relative(dir, next);
  const fixture = path.join(next, "cache.fixture.js");
  let created = false;
  const create = () => {
    if (created) return;
    created = true;
    if (kind === "damaged-bare") {
      fs.mkdirSync(path.join(foreign, "objects"));
      fs.writeFileSync(path.join(foreign, "config"), "damaged repository metadata");
    } else if (kind === "bare") {
      git(["init", "-q", "--bare"], foreign);
      git(["hash-object", "-w", fixture], foreign);
    } else {
      git(["init", "-q", ...(kind === "git-file" ? ["--separate-git-dir", path.join(caseDir, "foreign-metadata")] : [])], foreign);
      git(["add", "bundle/cache.fixture.js"], foreign);
      git(["commit", "-q", "-m", "independent fixture source"], foreign);
    }
    fs.writeFileSync(fixture, "unique uncommitted fixture edit");
  };
  if (phase === "initial") create();
  let reads = 0;
  const ordinary = ports({ pipelines: [owner] });
  const report = await sweepMergedWorktrees({ ...ordinary,
    measure: async directory => { if (phase === "measurement" && directory === next) create(); return 123; },
    git: async (args, cwd) => {
      const answer = await ordinary.git(args, cwd);
      if (phase === "last-files" && args[0] === "ls-files" && args.at(-1) === relative && ++reads === 2) create();
      return answer;
    },
  });
  expect(created).toBe(true);
  expect(report.errors).toEqual([]);
  expect(report.removed).toEqual([]);
  expect(report.trimmed).toEqual([]);
  expect(fs.readFileSync(fixture, "utf8")).toBe("unique uncommitted fixture edit");
  expect(fs.existsSync(path.join(foreign, kind === "bare" || kind === "damaged-bare" ? "objects" : ".git"))).toBe(true);
});


test.each([
  ["merge-batch", 1], ["merge-batch", 3],
  ["batch", 1], ["batch", 3],
] as const)("a settled %s state version %i releases after retention", async (prefix, version) => {
  const batch = mergerBatch(prefix);
  batch.state.rows[1]!.status = "needs-review";
  fs.writeFileSync(batch.file, JSON.stringify({ ...batch.state, version }));
  if (version === 3) {
    const { MergeBatch } = await import("../../../scripts/merge-batch");
    expect(new MergeBatch(batch.root, batch.file).read()).toEqual(batch.state);
  }
  const first = await sweepMergedWorktrees(batch.options);
  expect(first.kept[0]!.reason).toBe("retention");
  const after = await sweepMergedWorktrees({ ...batch.options, previous: first, now: () => RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS });
  expect(after.errors).toEqual([]);
  expect(after.removed.map(row => row.path)).toEqual([batch.dir]);
  expect(branchExists(batch.root, batch.branch)).toBe(true);
});

for (const version of [0, 2, 4]) test(`an unsupported merger state version ${version} keeps its checkout`, async () => {
  const batch = mergerBatch();
  const first = await sweepMergedWorktrees(batch.options);
  batch.state.rows[1]!.status = "needs-review";
  fs.writeFileSync(batch.file, JSON.stringify({ ...batch.state, version }));
  const report = await sweepMergedWorktrees({ ...batch.options, previous: first, now: () => RETAIN_NOW + FINISHED_WORKTREE_RETENTION_MS });
  expect(report.removed).toEqual([]);
  expect(report.kept[0]!.reason).toBe("in-use");
  expect(fs.existsSync(batch.dir)).toBe(true);
});

for (const proof of ["published-base", "remote-ref"]) for (const timestamp of ["closedAt", "completedAt"]) test.each(["final-list", "final-status", "last-files"])(`late ${timestamp} during %s restarts retention with ${proof} preservation`, async phase => {
  const root = repository();
  const dir = path.join(caseDir, "widgets-pipeline-late-settle");
  const branch = "topic/late-settle";
  if (proof === "published-base") { remoteRepository(root); git(["worktree", "add", "-q", "-b", branch, dir, "main"], root); }
  else {
    lane(root, dir, branch);
    remoteRepository(root); git(["push", "-q", "origin", branch], root);
  }
  const attempt = { n: 1, state: "passed", completedAt: OLD_TERMINAL } as Pipeline["runs"][number]["attempts"][number];
  const owner = pipeline({ id: "late-settle", repoDir: root, worktreeDir: dir, branch,
    ...(proof === "published-base" ? { baseRef: git(["rev-parse", "HEAD"], dir) } : {}),
    ...(timestamp === "closedAt" ? { closedAt: OLD_TERMINAL } : { runs: [{ attempts: [attempt] } as Pipeline["runs"][number]] }),
  });
  const ordinary = ports({ pipelines: [owner], now: () => RETAIN_NOW });
  let listings = 0, statuses = 0, changed = false;
  const report = await sweepMergedWorktrees({ ...ordinary, git: async (args, cwd) => {
    const answer = await ordinary.git(args, cwd);
    const boundary = phase === "final-list" ? args[0] === "worktree" && args[1] === "list" && ++listings === 2
      : phase === "final-status" ? args[0] === "status" && ++statuses === 2
      : args.join(" ") === "ls-files --cached -v -z";
    if (boundary && !changed) {
      changed = true;
      if (timestamp === "closedAt") owner.closedAt = new Date(RETAIN_NOW).toISOString();
      else attempt.completedAt = new Date(RETAIN_NOW).toISOString();
    }
    return answer;
  } });
  expect(changed).toBe(true);
  expect(report.errors).toEqual([]);
  expect(report.removed).toEqual([]);
  expect(report.kept[0]!.reason).toBe("retention");
  expect(report.kept[0]!.firstSettledAt).toBe(new Date(RETAIN_NOW).toISOString());
  expect(fs.existsSync(dir)).toBe(true);
  git(["commit", "--allow-empty", "-q", "-m", "locks released on retention hold"], dir);
});


test("a merged checkout with a recent deep write waits for the quiet floor", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "quiet-floor"), "topic/quiet-floor");
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(301, "topic/quiet-floor", tip)], inspect: (directory, options) => inspectTree(directory, { ...options, stat: file => {
    const stat = fs.lstatSync(file);
    if (!file.endsWith("index.js")) { stat.mtimeMs = 1; stat.ctimeMs = 1; }
    return stat;
  } }) }));
  expect(report.kept).toContainEqual(expect.objectContaining({ path: dir, reason: "recent-writes" }));
  expect(fs.existsSync(dir)).toBeTrue();
});

test("a mount point under a merged checkout keeps it as mount-boundary", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "mount-floor"), "topic/mount-floor");
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(302, "topic/mount-floor", tip)], mountPoints: target => [path.join(target, "node_modules")] }));
  expect(report.kept).toContainEqual(expect.objectContaining({ path: dir, reason: "mount-boundary" }));
  expect(fs.existsSync(path.join(dir, "node_modules"))).toBeTrue();
});

test("an inspection that reports a socket keeps a merged checkout as in use", async () => {
  const root = repository();
  const { dir, tip } = lane(root, path.join(caseDir, "socket-held"), "topic/socket-held");
  const report = await sweepMergedWorktrees(ports({ repositories: [root], prs: [merged(305, "topic/socket-held", tip)],
    inspect: () => ({ newestMs: 0, entries: 1, hold: "socket" }) }));
  expect(report.kept).toContainEqual(expect.objectContaining({ path: dir, reason: "in-use" }));
  expect(fs.existsSync(dir)).toBeTrue();
});


test.each(["fresh", "mount"])("a build cache with %s activity is not trimmed", async kind => {
  const root = repository(); const dir = path.join(path.dirname(root), `${path.basename(root)}-pipeline-trim-quiet`);
  lane(root, dir, "topic/trim-quiet");
  const owner = pipeline({ id: "trim-quiet", repoDir: root, worktreeDir: dir, branch: "topic/trim-quiet" });
  fs.appendFileSync(path.join(dir, ".gitignore"), ".next/\n");
  const cache = path.join(dir, ".next"); fs.mkdirSync(cache); fs.writeFileSync(path.join(cache, "output"), "fresh");
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner],
    ...(kind === "fresh" ? { inspect: inspectTree } : { mountPoints: (target: string) => [path.join(target, "mount")] }) }));
  expect(report.trimmed).toEqual([]); expect(fs.existsSync(path.join(cache, "output"))).toBeTrue();
  expect(report.kept).toContainEqual(expect.objectContaining({ path: cache, reason: kind === "fresh" ? "recent-writes" : "mount-boundary" }));
});

test.each(["deletions", "untracked", "new-head", "holder", "late-file"])("an interrupted removal resumes only for pure deletions: %s", async kind => {
  const root = repository(); const { dir, tip } = lane(root, path.join(caseDir, "interrupted"), "topic/interrupted");
  const options = ports({ repositories: [root], prs: [merged(303, "topic/interrupted", tip)] });
  const intents = path.join(process.env.LLV_STATE_DIR!, "worktree-sweep-removals"); fs.mkdirSync(intents, { recursive: true });
  fs.writeFileSync(path.join(intents, createHash("sha256").update(dir).digest("hex") + ".json"), JSON.stringify({ path: dir, root, head: tip, preservation: "merged-pr", at: new Date().toISOString() }));
  fs.unlinkSync(path.join(dir, "README.md"));
  if (kind === "untracked") fs.writeFileSync(path.join(dir, "unique.txt"), "keep");
  if (kind === "new-head") { git(["checkout", "--", "README.md"], dir); git(["commit", "--allow-empty", "-qm", "new tip"], dir); }
  if (kind === "holder") options.conversationCwds = () => [dir];
  if (kind === "late-file") {
    const run = options.git;
    options.git = async (args, cwd) => {
      if (args[0] === "checkout-index") fs.writeFileSync(path.join(dir, "README.md"), "unique writer bytes\n");
      return run(args, cwd);
    };
  }
  const report = await sweepMergedWorktrees(options);
  expect(fs.existsSync(dir)).toBe(kind !== "deletions");
  expect(report.removed).toHaveLength(kind === "deletions" ? 1 : 0);
  if (kind === "late-file") expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toBe("unique writer bytes\n");
});

test("an untracked file written at the resumed Git removal boundary survives", async () => {
  const root = repository(); const { dir, tip } = lane(root, path.join(caseDir, "interrupted-late-write"), "topic/interrupted-late-write");
  const options = ports({ repositories: [root], prs: [merged(304, "topic/interrupted-late-write", tip)] });
  const intents = path.join(process.env.LLV_STATE_DIR!, "worktree-sweep-removals"); fs.mkdirSync(intents, { recursive: true });
  fs.writeFileSync(path.join(intents, createHash("sha256").update(dir).digest("hex") + ".json"), JSON.stringify({ path: dir, root, head: tip, preservation: "merged-pr", at: new Date().toISOString() }));
  fs.unlinkSync(path.join(dir, "README.md"));
  const git = options.git;
  options.git = async (args, cwd) => {
    if (args[0] === "worktree" && args[1] === "remove") fs.writeFileSync(path.join(dir, "late-unique.txt"), "keep");
    return git(args, cwd);
  };
  const report = await sweepMergedWorktrees(options);
  expect(report.removed).toEqual([]);
  expect(fs.existsSync(dir)).toBeTrue();
  expect(fs.readFileSync(path.join(dir, "late-unique.txt"), "utf8")).toBe("keep");
});

test("an interrupted trim leaves a trash name the next sweep finishes", async () => {
  const root = repository(); const dir = path.join(path.dirname(root), `${path.basename(root)}-pipeline-trim-crash`);
  lane(root, dir, "topic/trim-crash");
  const owner = pipeline({ id: "trim-crash", repoDir: root, worktreeDir: dir, branch: "topic/trim-crash" });
  fs.appendFileSync(path.join(dir, ".gitignore"), ".next/\n");
  const cache = path.join(dir, ".next"); fs.mkdirSync(cache); fs.writeFileSync(path.join(cache, "output"), "disposable");
  const options = ports({ pipelines: [owner] });
  const refused = await sweepMergedWorktrees({ ...options, removeTree: async () => { throw new Error("before dispatch"); } });
  expect(refused.errors.length).toBeGreaterThan(0);
  expect(fs.readFileSync(path.join(cache, "output"), "utf8")).toBe("disposable");
  expect(fs.readdirSync(dir).some(name => name.startsWith(".delegatus-trash-"))).toBeFalse();
  const interrupted = await sweepMergedWorktrees({ ...options, removeTree: async (_directory, started) => {
    started();
    throw new Error("interrupted");
  } });
  expect(interrupted.errors.length).toBeGreaterThan(0); expect(fs.existsSync(cache)).toBeFalse();
  expect(fs.readdirSync(dir).some(name => name.startsWith(".delegatus-trash-"))).toBeTrue();
  const mounted = await sweepMergedWorktrees({ ...options, mountPoints: target => target === dir ? [path.join(dir, ".next")] : [] });
  expect(mounted.errors).toEqual([]);
  expect(fs.readdirSync(dir).some(name => name.startsWith(".delegatus-trash-"))).toBeTrue();
  const resumed = await sweepMergedWorktrees(options);
  expect(resumed.errors).toEqual([]);
  expect(fs.readdirSync(dir).some(name => name.startsWith(".delegatus-trash-"))).toBeFalse();
});

test("stale worktree cache trim tolerates only the quarantine root's real rename ctime", async () => {
  const root = repository(); const dir = path.join(path.dirname(root), `${path.basename(root)}-pipeline-trim-ctime`);
  lane(root, dir, "topic/trim-ctime");
  const owner = pipeline({ id: "trim-ctime", state: "closed", repoDir: root, worktreeDir: dir, branch: "topic/trim-ctime",
    closedAt: new Date(Date.now() - FINISHED_WORKTREE_RETENTION_MS - 2 * 24 * 60 * 60 * 1000).toISOString() });
  fs.appendFileSync(path.join(dir, ".gitignore"), ".next/\n");
  const cache = path.join(dir, ".next"); fs.mkdirSync(cache); fs.writeFileSync(path.join(cache, "output"), "stale cache");
  const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  for (const target of [cache, path.join(cache, "output")]) fs.utimesSync(target, old, old);
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], now: Date.now,
    inspect: (target, settings) => inspectTree(target, { ...settings, stat: file => {
      const stat = fs.lstatSync(file);
      if (file !== target || !path.basename(target).startsWith(".delegatus-trash-")) stat.ctimeMs = stat.mtimeMs;
      return stat;
    } }) }));
  expect(report.trimmed).toContainEqual(expect.objectContaining({ path: cache }));
  expect(fs.existsSync(cache)).toBeFalse();
});


test("a sweep slice bounds unchanged settled-lane scans and resumes after report reload", async () => {
  const root = repository();
  const dirs = Array.from({ length: 12 }, (_, n) => path.join(caseDir, `widgets-pipeline-${String(n).padStart(2, "0")}`));
  for (const dir of dirs) fs.mkdirSync(dir);
  const listing = [`worktree ${root}\0HEAD ${"a".repeat(40)}\0branch refs/heads/main\0\0`,
    ...dirs.map(dir => `worktree ${dir}\0HEAD ${"a".repeat(40)}\0branch refs/heads/lane\0\0`)].join("");
  let scans = 0;
  const visited = new Set<string>();
  const base = ports({ pipelines: dirs.map((dir, n) => pipeline({ id: String(n).padStart(2, "0"), repoDir: root, worktreeDir: dir, branch: "lane" })),
    now: () => Date.parse("2026-10-22T00:00:00Z"), maxCandidates: 3,
    scan: () => { scans++; return NO_PROCESSES; },
    phase: (phase, directory) => { if (phase === "candidate" && directory) visited.add(directory); },
  });
  const git = base.git;
  base.git = async (args, cwd) => args[0] === "worktree" && args[1] === "list"
    ? { code: 0, stdout: listing, stderr: "" } : git(args, cwd);
  for (let n = 0; n < 4; n++) {
    scans = 0;
    const report = await sweepMergedWorktrees(base);
    expect(scans).toBe(1);
    expect(report.progress?.visited).toBe(3);
    // The next owner receives only the serialized report, with no in-memory cursor.
    base.previous = JSON.parse(JSON.stringify(report));
  }
  expect([...visited].sort()).toEqual(dirs.sort());
  // Unchanged kept peers wait until their hourly interval. A changed owner
  // is the only lane eligible during an immediate continuation.
  visited.clear();
  for (let n = 0; n < 12; n++) {
    base.pipelines[0]!.state = n % 2 ? "closed" : "running";
    base.previous = JSON.parse(JSON.stringify(await sweepMergedWorktrees(base)));
  }
  expect([...visited]).toEqual([dirs[0]!]);
});

test("pipeline base equality needs a backup before reclaiming an unpublished tip", async () => {
  const root = repository();
  const target = lane(root, path.join(caseDir, "private-base"), "private-base");
  const owner = pipeline({ repoDir: root, worktreeDir: target.dir, branch: "private-base", baseRef: target.tip,
    closedAt: "2026-10-01T00:00:00Z" });
  const report = await sweepMergedWorktrees(ports({ pipelines: [owner], now: () => Date.parse("2026-10-22T00:00:00Z") }));
  expect(report.removed[0]!.preservation).toBe("backup");
  expect(expectBackup(owner).head).toBe(target.tip);
});


test("a restarted sweep helper continues the persisted discovery queue", () => {
  const visited = new Set<string>();
  for (let n = 0; n < 4; n++) {
    const child = spawnSync(process.execPath, [path.join(process.cwd(), "src/lib/pipelines/worktreeSweep.fixture.ts"), "--slice"], {
      cwd: process.cwd(), env: { ...process.env, SWEEP_TEST_ROOT: caseDir }, encoding: "utf8", timeout: 20_000,
    });
    expect(child.status).toBe(0);
    const response = JSON.parse(child.stdout);
    expect(response.visited).toHaveLength(2);
    for (const dir of response.visited) { expect(visited.has(dir)).toBe(false); visited.add(dir); }
  }
  expect(visited.size).toBe(8);
});

test("dry-run removals are visited once per full pass across multiple slices", async () => {
  const root = repository();
  const lanes = Array.from({ length: 4 }, (_, n) => lane(root, path.join(caseDir, `dry-${n}`), `dry-${n}`));
  const input = ports({ mode: "dry-run", maxCandidates: 2,
    pipelines: lanes.map((entry, n) => pipeline({ repoDir: root, worktreeDir: entry.dir, branch: `dry-${n}` })),
    prs: lanes.map((entry, n) => merged(100 + n, `dry-${n}`, entry.tip)),
  });
  const visited = new Set<string>();
  for (let slice = 0; slice < 2; slice++) {
    input.previous = JSON.parse(JSON.stringify(await sweepMergedWorktrees(input)));
    for (const row of input.previous!.removed) { expect(visited.has(row.path)).toBeFalse(); visited.add(row.path); }
  }
  expect(input.previous!.progress!.complete).toBeTrue();
  expect(visited.size).toBe(4);
  for (const entry of lanes) expect(fs.existsSync(entry.dir)).toBeTrue();
});

test("unchanged kept worktrees are not rechecked when the pass crosses their hourly due time", async () => {
  const { owners, git } = closedLaneRepositories(1, 500, "2026-10-22T00:00:00Z");
  let at = Date.parse("2026-10-22T00:30:00Z");
  const visits = new Map<string, number>();
  const input = ports({ mode: "dry-run", pipelines: owners, git, maxCandidates: 4, now: () => at,
    phase: (phase, directory) => {
      if (phase !== "candidate" || !directory) return;
      visits.set(directory, (visits.get(directory) ?? 0) + 1);
      at += WORKTREE_SWEEP_INTERVAL_MS;
    } });
  let slices = 0;
  do {
    input.previous = JSON.parse(JSON.stringify(await sweepMergedWorktrees(input)));
    slices++;
  } while (!input.previous!.progress!.complete && slices < 200);

  expect(input.previous!.progress!.complete).toBe(true);
  expect(slices).toBe(125);
  expect(visits.size).toBe(500);
  expect([...visits.values()].every(count => count === 1)).toBe(true);
}, 30_000);

test("a changed fingerprint requeues an already processed worktree in the active pass", async () => {
  const { owners, git } = closedLaneRepositories(1, 2, "2026-10-22T00:00:00Z");
  const changed = owners[0]!.worktreeDir!;
  let changedTip = false;
  let changedVisits = 0;
  const listing: WorktreeSweepPorts["git"] = async (args, cwd) => {
    const result = await git(args, cwd);
    if (args[0] !== "worktree" || !changedTip) return result;
    return { ...result, stdout: result.stdout.replace(`worktree ${changed}\0HEAD ${"a".repeat(40)}`,
      `worktree ${changed}\0HEAD ${"b".repeat(40)}`) };
  };
  const input = ports({ mode: "dry-run", pipelines: owners, git: listing, maxCandidates: 1,
    phase: (phase, directory) => {
      if (phase !== "candidate" || directory !== changed) return;
      changedVisits++;
      changedTip = true;
    } });
  for (let slice = 0; slice < 4 && !input.previous?.progress?.complete; slice++)
    input.previous = JSON.parse(JSON.stringify(await sweepMergedWorktrees(input)));

  expect(input.previous!.progress!.complete).toBe(true);
  expect(changedVisits).toBe(2);
});

test("allocation inventory has one shared identity cap across directory walks", async () => {
  const roots = Array.from({ length: 50 }, (_, index) => path.join(caseDir, `allocation-${index}`));
  for (const [rootIndex, root] of roots.entries()) {
    fs.mkdirSync(root);
    for (let file = 0; file < 12; file++) fs.writeFileSync(path.join(root, `${rootIndex}-${file}`), `inode ${rootIndex}-${file}`);
  }
  const shared = new Set<string>();
  const cap = 20;
  const measurements: number[] = [];
  for (const root of roots) measurements.push(await allocatedBytes(root, [], shared, cap));

  expect(measurements[0]).toBeGreaterThan(0);
  expect(measurements.every(bytes => bytes >= 0)).toBe(true);
  expect(shared.size).toBe(cap);
  expect(await allocatedBytes(roots[49]!, [], shared, cap)).toBe(0);
  expect(shared.size).toBe(cap);
});

test("a slice's elapsed-work budget defers candidates without spending their retention", async () => {
  const root = repository();
  const first = lane(root, path.join(caseDir, "budget-a"), "budget-a");
  const second = lane(root, path.join(caseDir, "budget-b"), "budget-b");
  let clock = 0;
  const report = await sweepMergedWorktrees(ports({ repositories: [root], maxCandidates: 8, minCandidates: 1, timeBudgetMs: 10,
    monotonicNow: () => clock, phase: phase => { if (phase === "candidate") clock += 10; } }));
  expect(report.progress?.visited).toBe(1);
  expect(report.progress?.complete).toBe(false);
  expect(report.kept.filter(row => row.reason === "deferred")).toHaveLength(1);
  expect(fs.existsSync(first.dir) && fs.existsSync(second.dir)).toBe(true);
});

test("drilldown metadata identifies deferred owners and preserves decision observation time across slices", async () => {
  const root = repository();
  const a = lane(root, path.join(caseDir, "observe-a"), "observe-a");
  const b = lane(root, path.join(caseDir, "observe-b"), "observe-b");
  const pipelines = [a, b].map((entry, index) => pipeline({ id: `observe-${index}`, task: `Preserve export ${index}`,
    repoDir: root, worktreeDir: entry.dir, branch: index === 0 ? "observe-a" : "observe-b", state: "running" }));
  const firstAt = Date.parse("2026-10-23T10:00:00.000Z");
  const first = await sweepMergedWorktrees(ports({ pipelines, maxCandidates: 1, now: () => firstAt }));
  const observed = first.kept.find(row => row.observedAt);
  expect(observed).toBeDefined();
  expect(first.kept.every(row => row.repository === root && row.pipelineId?.startsWith("observe-"))).toBe(true);
  expect(first.kept.find(row => row.reason === "deferred")?.observedAt).toBeUndefined();
  const later = await sweepMergedWorktrees(ports({ pipelines, previous: first, maxCandidates: 1, now: () => firstAt + 60_000 }));
  expect(later.kept.find(row => row.path === observed!.path)?.observedAt).toBe(first.at);
  recordWorktreeSweep(later, pipelines);
  const { readWorktreePage } = await import("./worktreeDrilldown");
  expect(readWorktreePage(null).rows.map(row => row.task).sort()).toEqual(["Preserve export 0", "Preserve export 1"]);
});


test.each([false, true])("sweep continuation uses the persisted completion flag %s", async complete => {
  const callbacks: Array<() => void> = [], delays: number[] = [];
  startWorktreeSweep({ env: {}, firstDelayMs: 100, intervalMs: 60_000,
    schedule: (callback, delay) => { callbacks.push(callback); delays.push(delay); return { unref() {} } as ReturnType<typeof setTimeout>; },
    sweep: async () => ({ progress: { complete, visited: 1 } }),
  });
  callbacks[0]!();
  await new Promise(resolve => setImmediate(resolve));
  expect(delays).toEqual([100, complete ? 60_000 : 5000]);
});


test("a missing continuation reply retries once without restarting a tight loop", async () => {
  const callbacks: Array<() => void> = [], delays: number[] = [];
  let calls = 0;
  startWorktreeSweep({ env: {}, previous: null, firstDelayMs: 100, intervalMs: 60_000,
    schedule: (callback, delay) => { callbacks.push(callback); delays.push(delay); return { unref() {} } as ReturnType<typeof setTimeout>; },
    sweep: async () => ++calls === 1 ? { progress: { complete: false, visited: 4 } } : null,
  });
  for (let i = 0; i < 3; i++) { callbacks[i]!(); await new Promise(resolve => setImmediate(resolve)); }
  expect(delays).toEqual([100, 5000, 30_000, 60_000]);
});

test("a failed slice is asked again within a minute, from the first pass on", async () => {
  const callbacks: Array<() => void> = [], delays: number[] = [];
  startWorktreeSweep({ env: {}, previous: null, firstDelayMs: 100, intervalMs: 3_600_000,
    schedule: (callback, delay) => { callbacks.push(callback); delays.push(delay); return { unref() {} } as ReturnType<typeof setTimeout>; },
    sweep: async () => { throw new Error("worktree sweep exceeded its 768 MiB memory cap"); },
  });
  for (let i = 0; i < 3; i++) { callbacks[i]!(); await new Promise(resolve => setImmediate(resolve)); }
  expect(delays).toEqual([100, 30_000, 30_000, 30_000]);
});

test("repository rotation and independent cursors prevent unchanged repositories starving peers", async () => {
  const roots = [path.join(caseDir, "repo-a"), path.join(caseDir, "repo-b")];
  for (const root of roots) fs.mkdirSync(root);
  const owners = roots.flatMap((root, r) => Array.from({ length: 4 }, (_, n) => {
    const id = `${r}-${n}`, dir = `${root}-pipeline-${id}`;
    fs.mkdirSync(dir);
    return pipeline({ id, repoDir: root, worktreeDir: dir, branch: "lane" });
  }));
  const visited = new Set<string>();
  const input = ports({ pipelines: owners, maxCandidates: 2,
    git: async (args, cwd) => ({ code: 0, stderr: "", stdout: args[0] === "rev-parse" ? path.join(cwd, ".git")
      : args[0] === "worktree" ? [cwd, ...owners.filter(owner => owner.repoDir === cwd).map(owner => owner.worktreeDir)]
        .map(dir => `worktree ${dir}\0HEAD ${"a".repeat(40)}\0branch refs/heads/lane\0\0`).join("") : "" }),
    phase: (phase, dir) => { if (phase === "candidate" && dir) { expect(visited.has(dir)).toBe(false); visited.add(dir); } },
  });
  for (let cycle = 0; cycle < 2; cycle++) {
    input.now = () => Date.parse("2026-10-22T00:00:00Z") + cycle * WORKTREE_SWEEP_INTERVAL_MS;
    visited.clear();
    for (let n = 0; n < 4; n++) input.previous = JSON.parse(JSON.stringify(await sweepMergedWorktrees(input)));
    expect(visited.size).toBe(8);
  }
});

/** Repositories of closed lanes behind a fake Git, as the operator machine
    shapes them: every lane registered, nothing on disk but its directory. */
function closedLaneRepositories(repositories: number, lanes: number, closedAt: string) {
  const roots = Array.from({ length: repositories }, (_, r) => path.join(caseDir, `shape-${r}`));
  for (const root of roots) fs.mkdirSync(root);
  const owners = roots.flatMap((root, r) => Array.from({ length: lanes }, (_, n) => {
    const id = `${r}-${String(n).padStart(2, "0")}`, dir = `${root}-pipeline-${id}`;
    fs.mkdirSync(dir);
    return pipeline({ id, repoDir: root, worktreeDir: dir, branch: `lane-${id}`, state: "closed", closedAt });
  }));
  const git: WorktreeSweepPorts["git"] = async (args, cwd) => ({ code: 0, stderr: "", stdout: args[0] === "rev-parse" ? path.join(cwd, ".git")
    : args[0] === "remote" && args[1] === "get-url" ? `https://github.com/${REPOSITORY}.git\n`
    : args[0] === "worktree" ? [cwd, ...owners.filter(owner => owner.repoDir === cwd).map(owner => owner.worktreeDir)]
      .map(dir => `worktree ${dir}\0HEAD ${"a".repeat(40)}\0branch refs/heads/lane\0\0`).join("") : "" });
  return { roots, owners, git };
}

test("a slice whose discovery outlasts its budget still visits a candidate and drains the queue", async () => {
  const { owners, git } = closedLaneRepositories(2, 8, "2026-10-22T00:00:00Z");
  // The forge read alone spends more than the whole selection budget.
  let clock = 0, forgeReads = 0;
  const visited = new Set<string>();
  const input = ports({ mode: "dry-run", pipelines: owners, git, timeBudgetMs: 1000, monotonicNow: () => clock,
    now: () => Date.parse("2026-10-22T00:30:00Z"),
    mergedPullRequests: () => { forgeReads++; clock += 1100; return []; },
    // Three candidates spend the budget, so the slice ends inside the first repository.
    phase: (phase, dir) => { if (phase === "candidate" && dir) { clock += 400; visited.add(dir); } },
  });
  let pending = Infinity;
  for (let slice = 0; slice < 16; slice++) {
    forgeReads = 0;
    const report = await sweepMergedWorktrees(input);
    expect(report.progress!.visited).toBeGreaterThanOrEqual(1);
    // Once spent, the next repository's forge read waits for its own turn.
    expect(forgeReads).toBe(1);
    expect(report.progress!.pending.length).toBeLessThan(pending);
    pending = report.progress!.pending.length;
    input.previous = JSON.parse(JSON.stringify(report));
    if (report.progress!.complete) break;
  }
  expect(input.previous!.progress!.complete).toBe(true);
  expect(visited.size).toBe(16);
});

test("a zero-progress slice waits the normal interval instead of re-arming at five seconds", async () => {
  const callbacks: Array<() => void> = [], delays: number[] = [];
  startWorktreeSweep({ env: {}, firstDelayMs: 100, intervalMs: 60_000,
    schedule: (callback, delay) => { callbacks.push(callback); delays.push(delay); return { unref() {} } as ReturnType<typeof setTimeout>; },
    sweep: async () => ({ progress: { complete: false, visited: 0, pending: ["a"] } }),
  });
  callbacks[0]!();
  await new Promise(resolve => setImmediate(resolve));
  expect(delays).toEqual([100, 60_000]);
});

test("every lane whose retention ended is visited in the first sweep after its deadline", async () => {
  const { owners, git } = closedLaneRepositories(1, 64, "2026-10-22T00:00:00Z");
  let at = Date.parse("2026-10-22T00:30:00Z");
  const visited = new Set<string>();
  const input = ports({ mode: "dry-run", pipelines: owners, git, now: () => at,
    phase: (phase, dir) => { if (phase === "candidate" && dir) visited.add(dir); } });
  /** One hourly sweep: its first slice plus every continuation. */
  const sweep = async () => {
    visited.clear();
    let slices = 0;
    do {
      input.previous = JSON.parse(JSON.stringify(await sweepMergedWorktrees(input)));
      slices++;
    } while (!input.previous!.progress!.complete && slices < 16);
    return { slices, report: input.previous! };
  };
  const drained = await sweep();
  expect(drained.slices).toBe(4);
  expect(drained.report.kept.filter(row => row.reason === "retention")).toHaveLength(64);
  // Each retention row records when it can change: the end of the lane's hour.
  expect(new Set(Object.values(drained.report.progress!.due!))).toEqual(new Set([Date.parse("2026-10-22T01:00:00Z")]));

  // Before the deadline unchanged verdicts need no repeated checks.
  at = Date.parse("2026-10-22T00:50:00Z");
  expect((await sweep()).slices).toBe(1);
  expect(visited.size).toBe(0);

  at = Date.parse("2026-10-27T00:00:00Z");
  const expired = await sweep();
  expect(visited.size).toBe(64);
  expect(expired.slices).toBeLessThanOrEqual(4);
  expect(expired.report.kept.filter(row => row.reason === "retention" && row.detail?.startsWith("eligible after 2026-10-22"))).toEqual([]);
});

test("a recent write is revisited when it ages past the quiet floor", async () => {
  // Two slices drain 32 lanes without the fair cursor wrapping onto the busy one.
  const { roots, owners, git } = closedLaneRepositories(1, 32, "2026-10-01T00:00:00Z");
  const busy = owners[0]!.worktreeDir;
  let at = Date.parse("2026-10-22T00:00:00Z");
  const written = at - 60_000;
  const visited = new Set<string>();
  const input = ports({ mode: "dry-run", pipelines: owners, git, now: () => at,
    inspect: (dir, settings) => inspectTree(dir, { ...settings, stat: file => {
      const stat = fs.lstatSync(file); stat.mtimeMs = stat.ctimeMs = dir === busy ? written : 1; return stat;
    } }),
    phase: (phase, dir) => { if (phase === "candidate" && dir) visited.add(dir); } });
  while (!input.previous?.progress?.complete) input.previous = JSON.parse(JSON.stringify(await sweepMergedWorktrees(input)));
  expect(input.previous!.kept).toContainEqual(expect.objectContaining({ path: busy, reason: "recent-writes" }));
  expect(input.previous!.progress!.due![busy]).toBe(written + 24 * 3_600_000);
  // The fair cursor sits on it, so only its deadline can bring it back soon.
  input.maxCandidates = 2;
  const slice = async (time: number) => {
    at = time;
    visited.clear();
    input.previous!.progress!.cursors![roots[0]!] = busy;
    input.previous = JSON.parse(JSON.stringify(await sweepMergedWorktrees(input)));
    return visited.has(busy);
  };
  expect(await slice(written + 24 * 3_600_000 - 1)).toBe(false);
  expect(await slice(written + 24 * 3_600_000)).toBe(true);
});

test("lanes kept while the forge is down are all revisited by the first hourly sweep after it answers", async () => {
  const { owners, git } = closedLaneRepositories(1, 32, "2026-10-22T00:00:00Z");
  let at = Date.parse("2026-10-22T00:30:00Z");
  let forge: MergedPullRequest[] | null = null;
  const visited = new Set<string>();
  const input = ports({ mode: "dry-run", pipelines: owners, git, now: () => at, mergedPullRequests: () => forge,
    phase: (phase, dir) => { if (phase === "candidate" && dir) visited.add(dir); } });
  const sweep = async () => {
    visited.clear();
    let slices = 0;
    do {
      input.previous = JSON.parse(JSON.stringify(await sweepMergedWorktrees(input)));
      slices++;
    } while (!input.previous!.progress!.complete && slices < 16);
    return input.previous!;
  };
  const down = await sweep();
  expect(down.keptCounts).toEqual({ "forge-unavailable": 32 });
  // The earlier of the next hourly sweep and the end of the lanes' hour.
  const due = down.progress!.due!;
  expect(Object.keys(due)).toHaveLength(32);
  expect(new Set(Object.values(due))).toEqual(new Set([Date.parse("2026-10-22T01:00:00Z")]));

  forge = [];
  at = Date.parse("2026-10-22T02:00:00Z");
  const recovered = await sweep();
  expect(visited.size).toBe(32);
  expect(recovered.keptCounts["forge-unavailable"]).toBeUndefined();
  expect(recovered.keptCounts).toEqual({ retention: 32 });
});

test("a lane past its hour kept while the forge is down is rechecked at the next hourly sweep", async () => {
  const { owners, git } = closedLaneRepositories(1, 4, "2026-10-21T00:00:00Z");
  const at = Date.parse("2026-10-22T00:30:00Z");
  const report = await sweepMergedWorktrees(ports({ mode: "dry-run", pipelines: owners, git, now: () => at, mergedPullRequests: () => null }));
  expect(report.keptCounts).toEqual({ "forge-unavailable": 4 });
  // The four-day retention ends later than the next hourly sweep.
  expect(new Set(Object.values(report.progress!.due!))).toEqual(new Set([at + 3_600_000]));
});

for (const failure of ["git status failed", "unreadable-tree"] as const) test(`a lane kept for a transient failure (${failure}) is revisited by the next hourly sweep`, async () => {
  const { roots, owners, git } = closedLaneRepositories(1, 32, "2026-10-01T00:00:00Z");
  const failing = owners[0]!.worktreeDir;
  let at = Date.parse("2026-10-22T00:00:00Z");
  const visited = new Set<string>();
  const input = ports({ mode: "dry-run", pipelines: owners, now: () => at,
    git: async (args, cwd) => failure === "git status failed" && args[0] === "status" && cwd === failing
      ? { code: 128, stdout: "", stderr: "fatal: index file corrupt" } : git(args, cwd),
    inspect: (dir, settings) => {
      if (failure === "unreadable-tree" && dir === failing) throw new Error("EACCES");
      return inspectTree(dir, { ...settings, stat: file => { const stat = fs.lstatSync(file); stat.mtimeMs = stat.ctimeMs = 1; return stat; } });
    },
    phase: (phase, dir) => { if (phase === "candidate" && dir) visited.add(dir); } });
  while (!input.previous?.progress?.complete) input.previous = JSON.parse(JSON.stringify(await sweepMergedWorktrees(input)));
  expect(input.previous!.kept).toContainEqual(failure === "unreadable-tree"
    ? expect.objectContaining({ path: failing, reason: "unreadable-tree" })
    : expect.objectContaining({ path: failing, reason: "uncommitted", detail: expect.stringContaining("git status failed") }));
  expect(input.previous!.progress!.due![failing]).toBe(at + 3_600_000);
  // The fair cursor sits on it, so only its due time can bring it back soon.
  input.maxCandidates = 2;
  const slice = async (time: number) => {
    at = time;
    visited.clear();
    input.previous!.progress!.cursors![roots[0]!] = failing;
    input.previous = JSON.parse(JSON.stringify(await sweepMergedWorktrees(input)));
    return visited.has(failing);
  };
  const due = input.previous!.progress!.due![failing]!;
  expect(await slice(due - 1)).toBe(false);
  expect(await slice(due)).toBe(true);
});


async function staleBackupFixture() {
  const { buildPipeline } = await import("./store");
  const root = repository(), branch = "pipeline/backup", dir = path.join(caseDir, "backup");
  const checkout = lane(root, dir, branch);
  const owner = buildPipeline({ id: "backup-lane", task: "Retain evidence", project: "fixture", repoDir: root,
    stages: [], srcPath: null, srcConversationId: null, now: "2026-10-20T12:00:00Z" });
  owner.worktreeDir = dir; owner.branch = branch; owner.state = "completed"; owner.closedAt = "2026-10-20T12:00:00Z";
  const options = ports({ pipelines: [owner], now: () => Date.parse("2026-10-25T12:00:00Z") });
  return { root, branch, dir, checkout, owner, options };
}

test.each([".cache"].flatMap(directory => ["collapsed", "explicit"].map(status => [directory, status] as const)))("finished lane preserves captures inside %s with %s Git inventory", async (directory, status) => {
  const f = await staleBackupFixture(), relative = `${directory}/prototype.png`;
  fs.appendFileSync(path.join(f.root, ".git/info/exclude"), `\n${status === "explicit" ? relative : directory + "/"}\n`);
  fs.mkdirSync(path.join(f.dir, directory));
  fs.writeFileSync(path.join(f.dir, relative), "prototype capture bytes");
  if (status === "collapsed") fs.writeFileSync(path.join(f.dir, directory, "output.js"), "rebuildable");
  const report = await sweepMergedWorktrees(f.options);
  expect(report.errors).toEqual([]);
  expect(report.removed.map(row => row.path)).toContain(f.dir);
  expect(fs.existsSync(f.dir)).toBeFalse();
  expect(fs.readFileSync(path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree", relative), "utf8")).toBe("prototype capture bytes");
  expect(git(["rev-parse", `refs/heads/${f.branch}`], f.root)).toBe(f.checkout.tip);
});

/** A finished lane with one capture in a runner output directory and one in
    a plain ignored directory. */
async function runnerOutputFixture(directory: string) {
  const f = await staleBackupFixture(), capture = `${directory}/case-one/failure.png`;
  fs.appendFileSync(path.join(f.root, ".git/info/exclude"), `\n${directory}/\ncaptures/\n`);
  fs.mkdirSync(path.join(f.dir, directory, "case-one"), { recursive: true }); fs.mkdirSync(path.join(f.dir, "captures"));
  fs.writeFileSync(path.join(f.dir, capture), "runner capture");
  fs.writeFileSync(path.join(f.dir, directory, "case-one/trace.zip"), "trace");
  fs.writeFileSync(path.join(f.dir, "captures/frame.png"), "kept frame");
  const saved = (relative: string) => path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree", relative);
  return { ...f, capture, saved };
}

test.each(["test-results", "playwright-report"])("a finished lane's unlinked captures inside %s are left out of the backup", async directory => {
  const f = await runnerOutputFixture(directory);
  const report = await sweepMergedWorktrees(f.options);
  expect(report.errors).toEqual([]);
  expect(report.removed.map(row => row.path)).toContain(f.dir);
  expect(fs.existsSync(f.dir)).toBeFalse();
  expect(fs.existsSync(f.saved(f.capture))).toBeFalse();
  // Other ignored evidence of the same lane is saved as before.
  expect(fs.readFileSync(f.saved("captures/frame.png"), "utf8")).toBe("kept frame");
  const manifest = JSON.parse(fs.readFileSync(path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree-backup.json"), "utf8"));
  expect(manifest.files.map((file: { path: string }) => file.path)).toEqual(["captures/frame.png"]);
});

test.each(["recorded-check", "lane-record"])("a capture inside test-results that a %s links is saved", async link => {
  const f = await runnerOutputFixture("test-results");
  fs.writeFileSync(path.join(f.dir, "test-results/case-one/other.png"), "unlinked sibling");
  fs.mkdirSync(path.join(f.dir, "test-results/case-two")); fs.writeFileSync(path.join(f.dir, "test-results/case-two/other.png"), "unlinked capture");
  // A recorded check names the directory it ran in; a lane record writes the path.
  if (link === "recorded-check") f.options.recordedRoots = () => [path.join(f.dir, "test-results/case-one")];
  else f.owner.task = "Retain evidence; the failure is in test-results/case-one/failure.png";
  const report = await sweepMergedWorktrees(f.options);
  expect(report.errors).toEqual([]);
  expect(report.removed.map(row => row.path)).toContain(f.dir);
  expect(fs.readFileSync(f.saved(f.capture), "utf8")).toBe("runner capture");
  expect(fs.existsSync(f.saved("test-results/case-two/other.png"))).toBeFalse();
  expect(fs.existsSync(f.saved("test-results/case-one/other.png"))).toBe(link === "recorded-check");
});

test("a board task that names the lane and a directory of captures links the files under it", async () => {
  const f = await runnerOutputFixture("test-results");
  fs.mkdirSync(path.join(f.dir, "test-results/case-two")); fs.writeFileSync(path.join(f.dir, "test-results/case-two/other.png"), "unlinked capture");
  let asked: readonly string[] = [];
  f.options.linkRecords = needles => {
    asked = needles;
    return [JSON.stringify({ id: "task-1", text: "Lane backup-lane failed", note: "screenshots are in `test-results/case-one/`" })];
  };
  const report = await sweepMergedWorktrees(f.options);
  expect(report.removed.map(row => row.path)).toContain(f.dir);
  expect(asked).toContain("backup-lane"); expect(asked).toContain(f.dir);
  expect(fs.readFileSync(f.saved(f.capture), "utf8")).toBe("runner capture");
  expect(fs.existsSync(f.saved("test-results/case-two/other.png"))).toBeFalse();
});

test("records that cannot be read leave every capture linked", async () => {
  const f = await runnerOutputFixture("test-results");
  f.options.linkRecords = () => { throw new Error("state is unreadable"); };
  const report = await sweepMergedWorktrees(f.options);
  expect(report.removed.map(row => row.path)).toContain(f.dir);
  expect(fs.readFileSync(f.saved(f.capture), "utf8")).toBe("runner capture");
});

test("a link to the HTML report's entry page saves the captures of that report", async () => {
  const f = await runnerOutputFixture("playwright-report");
  f.owner.task = "Report: playwright-report/index.html";
  const report = await sweepMergedWorktrees(f.options);
  expect(report.removed.map(row => row.path)).toContain(f.dir);
  expect(fs.readFileSync(f.saved(f.capture), "utf8")).toBe("runner capture");
});

test("the backup manifest lists the captures it left out, with their sizes", async () => {
  const f = await runnerOutputFixture("test-results");
  fs.mkdirSync(path.join(f.dir, "test-results/case-two")); fs.writeFileSync(path.join(f.dir, "test-results/case-two/video.webm"), "12345");
  expect((await sweepMergedWorktrees(f.options)).removed.map(row => row.path)).toContain(f.dir);
  const manifest = JSON.parse(fs.readFileSync(path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree-backup.json"), "utf8"));
  expect(manifest.skipped).toEqual({ files: 2, bytes: "runner capture".length + 5, paths: [
    { path: "test-results/case-one/failure.png", bytes: "runner capture".length },
    { path: "test-results/case-two/video.webm", bytes: 5 },
  ] });
});

test("a symlink to a capture inside test-results still stops the backup", async () => {
  const f = await runnerOutputFixture("test-results");
  fs.symlinkSync(path.join(f.dir, "captures/frame.png"), path.join(f.dir, "test-results/case-one/latest.png"));
  expect((await sweepMergedWorktrees(f.options)).removed).toEqual([]);
  expect(fs.readFileSync(path.join(f.dir, f.capture), "utf8")).toBe("runner capture");
});

test("a capture that arrives in test-results while the backup is verified defers the removal", async () => {
  const f = await runnerOutputFixture("test-results");
  const run = f.options.git, read = fs.createReadStream;
  let armed = false, added = false;
  f.options.git = async (args, cwd) => {
    if (args[0] === "status" && fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree-backup.json"))) armed = true;
    return run(args, cwd);
  };
  const stream = spyOn(fs, "createReadStream").mockImplementation((file, options) => {
    if (armed && !added && String(file) === f.saved("captures/frame.png")) {
      added = true; fs.writeFileSync(path.join(f.dir, "test-results/case-one/late.png"), "late capture");
    }
    return read(file, options);
  });
  try {
    expect((await sweepMergedWorktrees(f.options)).removed).toEqual([]);
    expect(added).toBeTrue();
    expect(fs.readFileSync(path.join(f.dir, "test-results/case-one/late.png"), "utf8")).toBe("late capture");
  } finally { stream.mockRestore(); }
});

test.each(["refused", "corrupt"])("a %s capture copy retains the checkout and can retry", async failure => {
  const f = await staleBackupFixture();
  fs.appendFileSync(path.join(f.root, ".git/info/exclude"), "\ncaptures/\n");
  fs.mkdirSync(path.join(f.dir, "captures"));
  const source = path.join(f.dir, "captures/prototype.bmp");
  fs.writeFileSync(source, "capture bytes");
  const copy = fs.promises.copyFile;
  let copied = false;
  const refused = spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, mode) => {
    if (String(from) === source) {
      copied = true;
      if (failure === "refused") throw new Error("fixture copy refused");
      await copy(from, to, mode); fs.writeFileSync(to, "corrupt"); return;
    }
    return copy(from, to, mode);
  });
  try {
    expect((await sweepMergedWorktrees(f.options)).removed).toEqual([]);
    expect(copied).toBeTrue();
    expect(fs.readFileSync(source, "utf8")).toBe("capture bytes");
  } finally { refused.mockRestore(); }
  expect((await sweepMergedWorktrees(f.options)).removed.map(row => row.path)).toContain(f.dir);
  const manifest = JSON.parse(fs.readFileSync(path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree-backup.json"), "utf8"));
  const saved = manifest.files.find((file: { path: string }) => file.path === "captures/prototype.bmp");
  expect(fs.readFileSync(path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree", saved.savedPath), "utf8")).toBe("capture bytes");
});

test("a new capture inside a collapsed ignored directory after backup retains the checkout", async () => {
  const f = await staleBackupFixture();
  fs.appendFileSync(path.join(f.root, ".git/info/exclude"), "\ntest-results/\n");
  fs.mkdirSync(path.join(f.dir, "test-results"));
  fs.writeFileSync(path.join(f.dir, "test-results/prototype.png"), "first capture");
  const run = f.options.git;
  let added = false;
  f.options.git = async (args, cwd) => {
    if (!added && args[0] === "status" && fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree-backup.json"))) {
      added = true; fs.writeFileSync(path.join(f.dir, "test-results/late.bmp"), "late capture");
    }
    return run(args, cwd);
  };
  const report = await sweepMergedWorktrees(f.options);
  expect(added).toBeTrue();
  expect(report.removed).toEqual([]);
  expect(fs.readFileSync(path.join(f.dir, "test-results/late.bmp"), "utf8")).toBe("late capture");
});

test("a capture arriving during asynchronous backup verification retains the checkout", async () => {
  const f = await staleBackupFixture();
  fs.appendFileSync(path.join(f.root, ".git/info/exclude"), "\ncaptures/\n");
  fs.mkdirSync(path.join(f.dir, "captures"));
  fs.writeFileSync(path.join(f.dir, "captures/prototype.png"), "first capture");
  const run = f.options.git, read = fs.createReadStream;
  let armed = false, added = false;
  f.options.git = async (args, cwd) => {
    if (args[0] === "status" && fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree-backup.json"))) armed = true;
    return run(args, cwd);
  };
  const stream = spyOn(fs, "createReadStream").mockImplementation((file, options) => {
    if (armed && !added && String(file) === path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree/captures/prototype.png")) {
      added = true; fs.writeFileSync(path.join(f.dir, "captures/late.bmp"), "late capture");
    }
    return read(file, options);
  });
  try {
    expect((await sweepMergedWorktrees(f.options)).removed).toEqual([]);
    expect(added).toBeTrue();
    expect(fs.readFileSync(path.join(f.dir, "captures/late.bmp"), "utf8")).toBe("late capture");
  } finally { stream.mockRestore(); }
});

test.each(["stale-guard", "dirty", "evidence"])("a finished lane held by %s is backed up then reclaimed", async kind => {
  const f = await staleBackupFixture();
  if (kind === "stale-guard") f.owner.closeTeardown = { id: "teardown", phase: "running", waitingForActivation: false, acknowledgeHosts: true, flow: null };
  if (kind === "dirty") {
    fs.writeFileSync(path.join(f.dir, "README.md"), "modified"); fs.writeFileSync(path.join(f.dir, "draft.txt"), "untracked");
  }
  if (kind === "evidence") {
    fs.appendFileSync(path.join(f.root, ".git/info/exclude"), "\n.artifacts/\n");
    fs.mkdirSync(path.join(f.dir, ".artifacts")); fs.writeFileSync(path.join(f.dir, ".artifacts/frame.png"), "frame");
  }
  const report = await sweepMergedWorktrees(f.options);
  expect(report.removed.map(row => row.path)).toContain(f.dir);
  expect(git(["rev-parse", `refs/heads/${f.branch}`], f.root)).toBe(f.checkout.tip);
  const manifest = JSON.parse(fs.readFileSync(path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree-backup.json"), "utf8"));
  expect(git(["rev-parse", `${manifest.ref}^`], f.root)).toBe(f.checkout.tip);
  if (kind === "dirty") {
    expect(git(["show", `${manifest.ref}:README.md`], f.root)).toBe("modified");
    expect(git(["show", `${manifest.ref}:draft.txt`], f.root)).toBe("untracked");
  }
  if (kind === "evidence") expect(fs.readFileSync(path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree/.artifacts/frame.png"), "utf8")).toBe("frame");
});

/* The legacy writer archived a lane whose close was still requested, and the
   store still imports that file. Its compact row must be judged as the full one. */
test("an archived owner with an unsettled close still requires a verified backup, as its full row does", async () => {
  const root = repository();
  const owner = { ...finishedLane(root, "2026-10-20T12:00:00Z"), activationCloseRequested: true };
  const { dir, tip } = lane(root, owner.worktreeDir, owner.branch!);
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR!, "pipelines-archive.json"), JSON.stringify({ schemaVersion: 5, pipelines: [owner] }));
  const production = await productionWorktreeSweepPorts("dry-run");
  await production.close?.();
  const compact = production.pipelines.find(row => row.id === owner.id)!;
  expect(compact.archiveFacts).toMatchObject({ activitySettled: false });
  expect(compact.activationCloseRequested).toBeUndefined();
  const sweep = (row: SweptPipeline, mode: "on" | "dry-run") => sweepMergedWorktrees(ports({ mode, pipelines: [row],
    currentPipelines: () => [], prs: [merged(81, owner.branch!, tip)], now: () => Date.parse("2026-10-25T12:00:00Z") }));
  // Settled, the same checkout leaves on its merge proof alone.
  expect((await sweep({ ...owner, activationCloseRequested: false }, "dry-run")).removed.map(row => row.path)).toEqual([dir]);
  // The evidence directory is a file, so no backup can be written.
  fs.mkdirSync(path.join(process.env.LLV_STATE_DIR!, "evidence"), { recursive: true });
  fs.writeFileSync(path.join(process.env.LLV_STATE_DIR!, "evidence", owner.id), "occupied");
  for (const mode of ["dry-run", "on"] as const) {
    const full = await sweep(owner, mode), archived = await sweep(compact, mode);
    expect(archived.removed).toEqual([]);
    expect(full.removed).toEqual([]);
    expect(archived.kept.map(row => [row.path, row.reason, row.detail])).toEqual(full.kept.map(row => [row.path, row.reason, row.detail]));
    expect(archived.kept.filter(row => row.path === dir)).toHaveLength(1);
    if (mode === "dry-run") expect(archived.kept.find(row => row.path === dir)).toMatchObject({ reason: "retention", detail: "requires verified backup before removal" });
  }
  expect(fs.existsSync(path.join(dir, "README.md"))).toBeTrue();
});

test.each(["process", "conversation", "running", "young", "unknown-ignored"])("backup reclamation retains a %s blocker", async blocker => {
  const f = await staleBackupFixture();
  fs.writeFileSync(path.join(f.dir, "draft.txt"), "must stay");
  if (blocker === "process") f.options.scan = () => ({ ownNamespace: null, processes: [{ pid: 123, namespace: null, stamped: false, paths: [f.dir] }] });
  if (blocker === "conversation") f.options.conversationCwds = () => [f.dir];
  if (blocker === "running") f.owner.state = "running";
  if (blocker === "young") f.owner.closedAt = "2026-10-24T12:00:00Z";
  if (blocker === "unknown-ignored") {
    fs.appendFileSync(path.join(f.root, ".git/info/exclude"), "\ndata.db\n"); fs.writeFileSync(path.join(f.dir, "data.db"), "keep");
  }
  expect((await sweepMergedWorktrees(f.options)).removed).toEqual([]);
  expect(fs.readFileSync(path.join(f.dir, "draft.txt"), "utf8")).toBe("must stay");
});

test("a process that appears after the backup's last verification keeps the checkout", async () => {
  const f = await staleBackupFixture(); fs.writeFileSync(path.join(f.dir, "draft.txt"), "must stay");
  const run = f.options.git, read = fs.readFileSync;
  let armed = false, appeared = false;
  f.options.git = async (args, cwd) => {
    // The sweep's own status read after the manifest precedes its `verify`.
    if (args[0] === "status" && fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree-backup.json"))) armed = true;
    return run(args, cwd);
  };
  f.options.scan = () => ({ ownNamespace: null, processes: appeared ? [{ pid: 123, namespace: null, stamped: false, paths: [f.dir] }] : [] });
  // `verify` reads the checkout's index after its own last guard. A process
  // that starts there is seen only by the sweep's guard before removal.
  const index = spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
    if (armed && path.basename(String(file)) === "index") appeared = true;
    return (read as (file: fs.PathOrFileDescriptor, options?: unknown) => unknown)(file, options);
  }) as typeof fs.readFileSync);
  try {
    const report = await sweepMergedWorktrees(f.options);
    expect(appeared).toBeTrue();
    expect(report.removed).toEqual([]);
    expect(fs.readFileSync(path.join(f.dir, "draft.txt"), "utf8")).toBe("must stay");
  } finally { index.mockRestore(); }
});

test("a backup ref changed before final dispatch retains the checkout", async () => {
  const f = await staleBackupFixture(); fs.writeFileSync(path.join(f.dir, "draft.txt"), "preserved");
  const run = f.options.git;
  f.options.git = async (args, cwd) => {
    const result = await run(args, cwd);
    const manifest = path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree-backup.json");
    if (args[0] === "status" && fs.existsSync(manifest)) {
      const { ref } = JSON.parse(fs.readFileSync(manifest, "utf8")); git(["update-ref", ref, "main"], f.root);
    }
    return result;
  };
  expect((await sweepMergedWorktrees(f.options)).removed).toEqual([]);
  expect(fs.readFileSync(path.join(f.dir, "draft.txt"), "utf8")).toBe("preserved");
});

test("reclaiming a lane preserves distinct staged and working versions", async () => {
  const f = await staleBackupFixture();
  fs.writeFileSync(path.join(f.dir, "README.md"), "staged version\n"); git(["add", "README.md"], f.dir);
  const stagedBlob = git(["rev-parse", ":README.md"], f.dir);
  fs.writeFileSync(path.join(f.dir, "README.md"), "working version\n");
  expect((await sweepMergedWorktrees(f.options)).removed.map(row => row.path)).toContain(f.dir);
  const manifest = JSON.parse(fs.readFileSync(path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree-backup.json"), "utf8"));
  expect(git(["rev-list", "--objects", "--all"], f.root).split("\n").some(line => line.startsWith(stagedBlob + " "))).toBeTrue();
  git(["gc", "--prune=now"], f.root);
  expect(git(["show", `${manifest.ref}^2:README.md`], f.root)).toBe("staged version");
  expect(git(["show", `${manifest.ref}:README.md`], f.root)).toBe("working version");
  expect(git(["rev-parse", `refs/heads/${f.branch}`], f.root)).toBe(f.checkout.tip);
});

test("an index edit after backup retains the checkout", async () => {
  const f = await staleBackupFixture();
  fs.writeFileSync(path.join(f.dir, "README.md"), "first staged\n"); git(["add", "README.md"], f.dir);
  fs.writeFileSync(path.join(f.dir, "README.md"), "working\n");
  const run = f.options.git; let changed = false;
  f.options.git = async (args, cwd) => {
    const result = await run(args, cwd);
    if (!changed && args[0] === "status" && fs.existsSync(path.join(process.env.LLV_STATE_DIR!, "evidence/backup-lane/worktree-backup.json"))) {
      changed = true;
      fs.writeFileSync(path.join(f.dir, "README.md"), "second staged\n"); git(["add", "README.md"], f.dir);
      fs.writeFileSync(path.join(f.dir, "README.md"), "working\n");
    }
    return result;
  };
  expect((await sweepMergedWorktrees(f.options)).removed).toEqual([]);
  expect(changed).toBeTrue();
  expect(git(["show", ":README.md"], f.dir)).toBe("second staged");
  expect(fs.readFileSync(path.join(f.dir, "README.md"), "utf8")).toBe("working\n");
});

test("an unmerged index retains its checkout and conflict stages", async () => {
  const f = await staleBackupFixture();
  const blob = git(["rev-parse", "HEAD:README.md"], f.dir);
  const conflict = spawnSync("git", ["update-index", "--index-info"], { cwd: f.dir, encoding: "utf8",
    input: `0 ${"0".repeat(40)}\tREADME.md\n100644 ${blob} 1\tREADME.md\n100644 ${blob} 2\tREADME.md\n` });
  expect(conflict.status).toBe(0);
  const before = git(["ls-files", "--stage"], f.dir);
  expect((await sweepMergedWorktrees(f.options)).removed).toEqual([]);
  expect(git(["ls-files", "--stage"], f.dir)).toBe(before);
  expect(git(["rev-parse", `refs/heads/${f.branch}`], f.root)).toBe(f.checkout.tip);
});

test("an installation-sized backlog of merged lanes drains over successive slices in a child process under the helper's memory cap", async () => {
  // 120 merged lanes and 60 open ones, each with dependency bulk, swept the
  // way the helper sweeps them: its own process, sixteen candidates a slice,
  // each slice resuming from the cursor the last one recorded.
  const root = repository(), removable: SweptPipeline[] = [], open: SweptPipeline[] = [], prs: MergedPullRequest[] = [];
  for (let index = 0; index < 180; index++) {
    const branch = `installation/lane-${index}`, { dir, tip } = lane(root, path.join(caseDir, `widgets-lane-${index}`), branch);
    for (let file = 0; file < 100; file++) fs.writeFileSync(path.join(dir, "node_modules/dep", `part-${file}.js`), `module.exports = ${file};\n`);
    if (index < 120) {
      removable.push(pipeline({ repoDir: root, worktreeDir: dir, branch }));
      prs.push(merged(1000 + index, branch, tip));
    } else open.push(pipeline({ repoDir: root, worktreeDir: dir, branch, state: "running", closedAt: null }));
  }
  // The helper replaces itself after a reply once its RSS passes the recycle
  // mark, and the next process resumes from the recorded report; this does
  // the same, so the peak is what one helper process reaches: its own VmHWM,
  // since getrusage keeps a forked parent's peak across exec.
  const script = path.join(caseDir, "slices.ts"), input = path.join(caseDir, "input.json"), saved = path.join(caseDir, "previous.json");
  fs.writeFileSync(input, JSON.stringify({ pipelines: [...removable, ...open], prs, repository: REPOSITORY }));
  fs.writeFileSync(script, `import fs from "node:fs";
    import { inspectTree } from ${JSON.stringify(path.join(import.meta.dir, "../tempSweep.ts"))};
    import { realGit, sweepMergedWorktrees } from ${JSON.stringify(path.join(import.meta.dir, "worktreeSweep.ts"))};
    const [input, saved, recycleAt] = process.argv.slice(2);
    const { pipelines, prs, repository } = JSON.parse(fs.readFileSync(input, "utf8"));
    const remote = "https://github.com/" + repository + ".git";
    let previous = fs.existsSync(saved) ? JSON.parse(fs.readFileSync(saved, "utf8")) : undefined, slices = 0, removed = 0, done = false;
    const rss = [];
    while (!done) {
      const report = await sweepMergedWorktrees({ mode: "on", timeBudgetMs: 60_000, pipelines, previous, mergedPullRequests: () => prs,
        conversationCwds: () => [], scan: () => ({ ownNamespace: null, processes: [] }), recordResolution: () => true,
        inspect: (dir, settings) => inspectTree(dir, { ...settings, stat: file => { const stat = fs.lstatSync(file); stat.mtimeMs = 1; stat.ctimeMs = 1; return stat; } }),
        git: async (args, cwd) => {
          if (args[0] === "ls-remote" && (args.at(-1) === remote || (await realGit(["remote", "get-url", args.at(-1)], cwd)).stdout.trim() === remote))
            return { code: 1, stdout: "", stderr: "fixture remote unavailable" };
          return realGit(args, cwd);
        } });
      slices++; removed += report.removed.length;
      previous = JSON.parse(JSON.stringify(report));
      fs.writeFileSync(saved, JSON.stringify(previous));
      done = report.progress?.complete !== false && report.removed.length === 0;
      rss.push(Math.round(process.memoryUsage.rss() / 1048576));
      if (process.memoryUsage.rss() >= Number(recycleAt)) break;
    }
    console.log(JSON.stringify({ slices, removed, done, rss, peakRss: Number(/^VmHWM:\\s+(\\d+) kB/m.exec(fs.readFileSync("/proc/self/status", "utf8"))?.[1] ?? process.resourceUsage().maxRSS) * 1024 }));`);
  const helpers: { slices: number; removed: number; done: boolean; rss: number[]; peakRss: number }[] = [];
  for (let helper = 0; helper < 30 && !helpers.at(-1)?.done; helper++) {
    const child = Bun.spawn([process.execPath, script, input, saved, String(SWEEP_RECYCLE_RSS_BYTES)], { stdout: "pipe", stderr: "pipe", env: { ...process.env } });
    const [out, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, error).toBe(0);
    helpers.push(JSON.parse(out.trim().split("\n").at(-1)!));
  }
  const result = { helpers: helpers.length, slices: helpers.reduce((sum, row) => sum + row.slices, 0),
    removed: helpers.reduce((sum, row) => sum + row.removed, 0), peakRss: Math.max(...helpers.map(row => row.peakRss)) };
  console.log(`worktree sweep, installation-sized: ${JSON.stringify(result)} ${JSON.stringify(helpers.map(row => row.rss))}`);
  expect(helpers.at(-1)!.done).toBeTrue();
  expect(result.removed).toBe(120);
  expect(result.slices).toBeGreaterThanOrEqual(Math.ceil(120 / 16));
  expect(removable.every(owner => !fs.existsSync(owner.worktreeDir))).toBeTrue();
  expect(open.every(owner => fs.existsSync(owner.worktreeDir))).toBeTrue();
  expect(result.peakRss).toBeLessThan(SWEEP_RSS_CAP_BYTES);
}, 300_000);

test("one pass removes every finished checkout and keeps each live, paused, dirty, unpublished, open and protected one", async () => {
  const root = repository(), names = ["done-a", "done-b", "live", "paused", "dirty", "unpublished", "open-file", "protected", "conversation"] as const;
  const lanes = Object.fromEntries(names.map(name => [name, lane(root, path.join(caseDir, name), `pipeline/${name}`)])) as Record<typeof names[number], ReturnType<typeof lane>>;
  fs.writeFileSync(path.join(lanes.dirty.dir, "README.md"), "unique edit\n");
  writeProtectedPaths({ migrationHold: false, paths: [{ path: lanes.protected.dir, reason: "named by a migration" }] });
  const pipelines = names.map(name => pipeline({ id: name, repoDir: root, worktreeDir: lanes[name].dir, branch: `pipeline/${name}`,
    ...(name === "paused" ? { state: "paused" as const } : {}) }));
  const scan: ProcessScan = { ownNamespace: null, processes: [
    { pid: 2_000_000_001, namespace: null, stamped: true, paths: [lanes.live.dir] },
    { pid: 2_000_000_002, namespace: null, stamped: true, paths: [path.join(lanes["open-file"].dir, "node_modules/dep/index.js")] }] };
  const report = await sweepMergedWorktrees(ports({ pipelines, scan: () => scan, conversationCwds: () => [path.join(lanes.conversation.dir, "src")],
    prs: names.filter(name => name !== "unpublished").map((name, index) => merged(index + 1, `pipeline/${name}`, lanes[name].tip)) }));
  expect(report.errors).toEqual([]);
  expect(report.removed.map(row => path.basename(row.path)).sort()).toEqual(["done-a", "done-b"]);
  expect(Object.fromEntries(report.kept.map(row => [path.basename(row.path), row.reason]))).toEqual({ live: "in-use", paused: "open-pipeline", dirty: "uncommitted",
    unpublished: "retention", "open-file": "in-use", protected: "skipped-protected", conversation: "live-conversation" });
  for (const name of names) expect(fs.existsSync(lanes[name].dir)).toBe(!name.startsWith("done"));
  expect(fs.readFileSync(path.join(lanes.dirty.dir, "README.md"), "utf8")).toBe("unique edit\n");
});

test.each([["a moved controller snapshot", () => new StateSnapshotChangedError(), 0], ["a failed Git read", () => new Error("git status was interrupted"), 1]] as const)(
  "%s costs one checkout its turn and not the pass", async (_, failure, errors) => {
    const root = repository(), dirs = ["a", "b", "c"].map(name => lane(root, path.join(caseDir, `row-${name}`), `row/${name}`));
    const base = ports({});
    let failed = false;
    const input = ports({ pipelines: dirs.map(({ dir }, index) => pipeline({ repoDir: root, worktreeDir: dir, branch: `row/${"abc"[index]}` })),
      prs: dirs.map(({ tip }, index) => merged(index + 1, `row/${"abc"[index]}`, tip)),
      git: async (args, cwd) => {
        if (!failed && args[0] === "status" && cwd === dirs[1]!.dir) { failed = true; throw failure(); }
        return base.git(args, cwd);
      } });
    const first = await sweepMergedWorktrees(input);
    expect(first.removed.map(row => row.path).sort()).toEqual([dirs[0]!.dir, dirs[2]!.dir]);
    expect(first.progress?.complete).toBe(true);
    expect(first.errors).toHaveLength(errors);
    expect(first.kept).toEqual([expect.objectContaining({ path: dirs[1]!.dir, reason: "changed-during-inspection" })]);
    // The row is proven afresh by the next pass.
    input.previous = JSON.parse(JSON.stringify(first));
    input.now = () => Date.now() + WORKTREE_SWEEP_INTERVAL_MS;
    expect((await sweepMergedWorktrees(input)).removed.map(row => row.path)).toEqual([dirs[1]!.dir]);
  });

test("a checkout whose inspection ended the helper sits out that pass, across a restart, and gets its turn in the next one", async () => {
  const root = repository(), dirs = ["heavy", "light"].map(name => lane(root, path.join(caseDir, name), `note/${name}`));
  const pipelines = dirs.map(({ dir }) => pipeline({ repoDir: root, worktreeDir: dir, branch: `note/${path.basename(dir)}` }));
  const prs = dirs.map(({ dir, tip }, index) => merged(index + 1, `note/${path.basename(dir)}`, tip));
  // The note a killed helper leaves behind is a file; nothing in this process remembers it.
  worktreeSweepInFlight().note(dirs[0]!.dir);
  const first = await sweepMergedWorktrees(ports({ pipelines, prs, inFlight: worktreeSweepInFlight() }));
  expect(first.removed.map(row => row.path)).toEqual([dirs[1]!.dir]);
  expect(first.kept).toEqual([expect.objectContaining({ path: dirs[0]!.dir, reason: "deferred" })]);
  expect(first.progress?.complete).toBe(true);
  expect(worktreeSweepInFlight().read()).toBeNull();
  const next = await sweepMergedWorktrees(ports({ pipelines, prs, inFlight: worktreeSweepInFlight(), previous: JSON.parse(JSON.stringify(first)),
    now: () => Date.now() + WORKTREE_SWEEP_INTERVAL_MS }));
  expect(next.removed.map(row => row.path)).toEqual([dirs[0]!.dir]);
});

test("a pass of many slices resolves each project directory's repository once", async () => {
  const root = repository(), nested = path.join(root, "packages");
  fs.mkdirSync(nested);
  const dirs = ["a", "b", "c", "d"].map(name => lane(root, path.join(caseDir, `slice-${name}`), `slice/${name}`));
  let resolutions = 0;
  const base = ports({});
  const input = ports({ repositories: [root, nested], maxCandidates: 1, minCandidates: 1,
    pipelines: dirs.map(({ dir }) => pipeline({ repoDir: root, worktreeDir: dir, branch: `slice/${path.basename(dir).slice(-1)}` })),
    git: async (args, cwd) => { if (args.includes("--git-common-dir") && [root, nested].includes(cwd)) resolutions++; return base.git(args, cwd); } });
  let slices = 0;
  do { input.previous = JSON.parse(JSON.stringify(await sweepMergedWorktrees(input))); slices++; } while (!input.previous!.progress!.complete && slices < 10);
  expect(slices).toBe(4);
  const once = resolutions;
  input.previous = null;
  await sweepMergedWorktrees({ ...input, maxCandidates: 8 });
  expect(once).toBe(resolutions - once);
});

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
test.each(["delegatus", "beside", "foreign-input", "edited", "capture"] as const)("stage inputs Delegatus wrote leave with a finished checkout; %s", async kind => {
  const root = repository(), { dir, tip } = lane(root, path.join(caseDir, "inputs"), "stage/inputs");
  const inputs = await prepareControllerArtifactDirectory(dir);
  fs.writeFileSync(path.join(inputs, `stage-input-${sha256("handoff")}.md`), "handoff");
  const extra = { delegatus: null, beside: path.join(dir, ".artifacts/report.md"), "foreign-input": path.join(inputs, "notes.md"),
    edited: path.join(inputs, `stage-input-${sha256("handoff")}.md`), capture: path.join(inputs, "..", "capture.png") }[kind];
  if (extra) fs.writeFileSync(extra, "unique");
  if (kind === "beside") fs.appendFileSync(path.join(root, ".git/info/exclude"), ".artifacts/\n");
  const report = await sweepMergedWorktrees(ports({ pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "stage/inputs" })], prs: [merged(1, "stage/inputs", tip)] }));
  expect(report.errors).toEqual([]);
  expect(report.removed.map(row => row.path)).toEqual(extra ? [] : [dir]);
  if (extra) expect(fs.readFileSync(extra, "utf8")).toBe("unique");
});

test.each([["node_modules/dep/icon.png", true], ["node_modules/@scope/dep/docs/guide.pdf", true], ["node_modules/capture.png", false], ["node_modules/loose/capture.png", false],
  [".venv/lib/python3.12/site-packages/pkg/logo.png", true], [".venv/capture.png", false]] as const)("a picture at %s belongs to an installed package: %s", async (file, shipped) => {
  const root = repository(), { dir, tip } = lane(root, path.join(caseDir, "media"), "media");
  fs.appendFileSync(path.join(root, ".git/info/exclude"), ".venv/\n");
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "picture");
  for (const name of ["dep", "@scope/dep"]) if (fs.existsSync(path.join(dir, "node_modules", name))) fs.writeFileSync(path.join(dir, "node_modules", name, "package.json"), "{}");
  const report = await sweepMergedWorktrees(ports({ pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "media" })], prs: [merged(1, "media", tip)] }));
  expect(report.removed.map(row => row.path)).toEqual(shipped ? [dir] : []);
  if (!shipped) expect(report.kept).toEqual([expect.objectContaining({ path: dir, reason: "ignored-files" })]);
});

test("a capture in a checkout that itself lies under node_modules is evidence", async () => {
  const root = repository(), parent = path.join(caseDir, "node_modules/host");
  fs.mkdirSync(parent, { recursive: true });
  fs.writeFileSync(path.join(parent, "package.json"), "{}");
  const { dir, tip } = lane(root, path.join(parent, "checkout"), "under/modules");
  fs.appendFileSync(path.join(root, ".git/info/exclude"), "dist/\n");
  const capture = path.join(dir, "dist/capture.png");
  fs.mkdirSync(path.dirname(capture), { recursive: true });
  fs.writeFileSync(capture, "unique");
  const report = await sweepMergedWorktrees(ports({ pipelines: [pipeline({ repoDir: root, worktreeDir: dir, branch: "under/modules" })], prs: [merged(1, "under/modules", tip)] }));
  expect(report.removed).toEqual([]);
  expect(report.kept).toEqual([expect.objectContaining({ path: dir, reason: "ignored-files" })]);
  expect(fs.readFileSync(capture, "utf8")).toBe("unique");
});

/** A finished lane under its own id, which its checkout and branch carry. */
const finishedLaneNamed = (repo: string, id: string, closed: string): ReturnType<typeof finishedLane> =>
  JSON.parse(JSON.stringify(finishedLane(repo, closed)).replaceAll("retention-lane", id));

test("the lane projection decodes only the lanes written since its last read, and survives a write made while it reads", () => {
  const repo = repository();
  const owners = [1, 2, 3].map(index => finishedLaneNamed(repo, `aaaa000${index}`, "2031-01-01T00:00:00Z"));
  savePipelines(owners);
  let decoded: string[] = [], during: (() => void) | undefined;
  const read = worktreeOwnerReader(row => { decoded.push(row.id); during?.(); return { id: row.id, state: row.state }; });
  const paused = { ...owners[1]!, state: "paused" as const, pausedState: "running" as const, closedAt: null };
  during = () => { during = undefined; savePipelines([owners[0]!, paused, owners[2]!]); };
  expect(read().map(row => row.id)).toEqual(owners.map(owner => owner.id));
  expect(new Set(decoded).size).toBe(3);
  decoded = [];
  // The write above shows at the next read, which decodes that lane alone.
  expect(read().map(row => row.state)).toEqual(["completed", "paused", "completed"]);
  expect(decoded.filter(id => id !== owners[1]!.id)).toEqual([]);
  decoded = [];
  savePipelines([owners[0]!, paused]);
  expect(read().map(row => row.id)).toEqual([owners[0]!.id, paused.id]);
  expect(decoded).toEqual([]);
});

test("a fresh helper takes archived lanes' facts from disk, adds the lanes archived since, and rereads the archive when the file is unusable", async () => {
  const repo = repository(), closed = "2031-01-01T00:00:00Z", archiveAt = Date.parse("2031-02-01T00:00:00Z");
  const first = finishedLaneNamed(repo, "aaaa0011", closed), second = finishedLaneNamed(repo, "aaaa0012", closed);
  savePipelines([first]);
  expect(await archiveSettledPipelines(archiveAt)).toBe(1);
  const helper = async () => {
    const child = Bun.spawn([process.execPath, "-e", `
      import { productionWorktreeSweepPorts } from ${JSON.stringify(path.join(import.meta.dir, "worktreeSweep.ts"))};
      const ports = await productionWorktreeSweepPorts("dry-run");
      console.log(JSON.stringify(ports.pipelines.map(row => [row.id, row.task, [...row.archiveFacts.heads]])));
      await ports.close?.();
    `], { env: { ...process.env, LLV_STATE_OWNER: "tool" }, stdout: "pipe", stderr: "pipe" });
    const [out, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(await child.exited, error).toBe(0);
    return (JSON.parse(out.trim().split("\n").at(-1)!) as [string, string, string[]][]).sort();
  };
  expect(await helper()).toEqual([[first.id, first.task, [first.branch]]]);
  const file = path.join(process.env.LLV_STATE_DIR!, "worktree-sweep-archive.json");
  // A marked fact shows that the second helper reads the file and not the archive.
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(JSON.stringify(first.task), JSON.stringify("saved fact")));
  savePipelines([second]);
  expect(await archiveSettledPipelines(archiveAt)).toBe(1);
  expect(await helper()).toEqual([[first.id, "saved fact", [first.branch]], [second.id, second.task, [second.branch]]]);
  fs.writeFileSync(file, "{ torn");
  expect(await helper()).toEqual([[first.id, first.task, [first.branch]], [second.id, second.task, [second.branch]]]);
}, 60_000);
