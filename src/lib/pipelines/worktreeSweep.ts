import { registerDiskPressureSweep } from "@/lib/state/diskPressureSweeps";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { yieldToRuntime } from "@/lib/cooperative";
import { statePath } from "@/lib/configDir";
import { structuredClaimIdentity, type AgentRegistryEntry } from "@/lib/agent/registry";
import type { ForgeCacheFile } from "@/lib/forge/cache";
import { isMergeBatchRunBranch } from "@/lib/forge/mergeBatchTitle";
import { githubRepositoryOfRemote } from "@/lib/forge/workLinks";
import { githubRunner, type GithubRunner } from "@/lib/monitor/githubEvidence";
import { fsyncPath, writeJsonDurably } from "@/lib/state/durableJson";
import { projectedOwners, StateSnapshotChangedError, type OwnerProjection } from "@/lib/state/sqliteStateStore";
import { captureProcessIdentity, processIdentityProvenDead, type ProcessIdentity } from "@/lib/processIdentity";
import { hostCommandArgs, openHostTempRoots, stageHostNamespace } from "@/lib/state/hostTempViews";
import { DeletionPlan } from "@/lib/maintenance/deletionPlan";
import { skippedProtectedReason } from "@/lib/maintenance/protectedPaths";
import { inspectTree, mountPointsUnder, removeTreeViaTrash, finishTreeTrash, isOwnedTempName, ownTempRoots, resolvePhysicalPath, scanProcesses, discoverSweepRoots, type ProcessScan, type TempSweepRoot } from "@/lib/tempSweep";
import type { ExecResult } from "@/lib/workflows/provision";

import type { WorktreeSweepDiscovery, SweepInventory } from "./worktreeSweepDiscovery";
import type { WorktreeSweepCache } from "./worktreeSweepCache";

import { pipelineActivitySettled, type Pipeline } from "./types";
import { latestTerminalTime } from "./laneFinish";
import { pipelineLiteralGitEnv } from "./git";
import { readWorktreeProvenance } from "./worktreeProvenance";
import { backupWorktree } from "./worktreeBackup";
import { CONTROLLER_ARTIFACT_DIRECTORY } from "./controllerArtifacts";
import { runnerOutputLinked, runnerOutputMentions, runnerOutputPath, type RunnerOutputMentions } from "./runnerOutputLinks";
import { isPreservedMedia } from "@/lib/artifact/evidenceFormats";
import { recordWorktreeDrilldown } from "./worktreeDrilldown";
import { SweepWalkDeferred } from "./sweepWalkAdmission";

/**
 * Removes the worktrees whose work is merged (#2202), and finished ones whose
 * work is kept elsewhere.
 *
 * Every pipeline gets its own `git worktree add` checkout and nothing removed
 * them: on 2026-09-25 the workstation held about 470 of them, 250 GB, and
 * `/home` was at 98%. This sweep removes a linked worktree of a registered
 * repository once the pull request
 * that branch delivered is merged. The pull request's state is read from the
 * forge cache the forge sweep keeps (#2059), or from `gh` when that cache holds
 * no complete read of the repository, never from ancestry against the base
 * branch: a squash merge leaves the branch's commits outside the base for ever.
 * Local branch refs stay: another checkout can acquire a ref while cleanup is
 * yielding, and retaining that ref does not retain the checkout's disk bulk.
 *
 * Registered repositories are the ones a pipeline ran in and the ones the
 * operator created a project from; git lists their linked worktrees, whatever
 * the layout (`.worktrees/<name>`, `worktrees/<name>`,
 * `.claude/worktrees/<name>`, a sibling `git worktree add ../<name>`). The main
 * checkout is never a candidate. By default only a checkout Delegatus itself
 * created is one (security audit of 1.15.0, finding 3): a pipeline whose
 * record names it as its `worktreeDir` (archived ones included), merge-batch
 * state that names it as its batch or resolution checkout, or the creation
 * record a pipeline, a workflow or the merge batch writes into its Git
 * registration when it adds it (`worktreeProvenance.ts`). Nothing is inferred
 * from a name, an age or a path layout. Every other checkout is kept as
 * `not-created-by-delegatus`, until the operator opts in with
 * `LLV_WORKTREE_SWEEP_FOREIGN=1`; the rules below then apply to it as well.
 *
 * Each of these keeps a worktree, and the report names which one did:
 *
 * - `open-pipeline` — a pipeline that is not completed or closed, or whose
 *   close teardown or delivery has not settled, owns it, runs inside it, or
 *   runs its git in it.
 * - `not-created-by-delegatus` — no record shows Delegatus created it, and
 *   `LLV_WORKTREE_SWEEP_FOREIGN` is not on.
 * - `no-merged-pr` — no merged pull request has its branch as head (or is the
 *   one its pipeline delivered), and no pipeline or owned role layout makes it a
 *   finished lane: a checkout the operator made by hand stays.
 * - `retention` — a finished lane, or a role's temp checkout, that has not yet
 *   been settled for `FINISHED_WORKTREE_RETENTION_MS`, or a finished pipeline
 *   lane not yet settled for `PUSHED_WORKTREE_RETENTION_MS` whose every commit
 *   a remote advertises.
 * - `local-only-commits` — past retention, without a merged PR containing its
 *   HEAD, and some commit of it is in no ref a remote advertises right now. Work that exists only here stays.
 * - `self-update-release` — a release checkout self-update owns and prunes
 *   itself, keeping the serving and rollback releases.
 * - `in-use` — an unfinished merge-batch state still owns it, or a live
 *   process holds that state, even while running outside the checkout; or
 *   a live process has its working directory, an open file, or its
 *   `TMPDIR`/`LLV_STATE_DIR`/`XDG_CONFIG_HOME` inside it (the `/proc` scan the
 *   temp sweep uses).
 * - `live-conversation` — a registry conversation that is hosted, starting, or
 *   holding a deliverable queued message runs there. A settled entry whose
 *   recorded owners are all proven dead holds nothing; a message parked after
 *   a failed migration waits for an explicit retry.
 * - `uncommitted` — tracked changes or untracked files; `git worktree remove`
 *   is forced only when resuming a recorded deletion at the same HEAD.
 * - `ignored-files` — ignored source, evidence and unknown output classes.
 *   The established dependency, build and cache classes are disposable,
 *   with the pictures and documents their packages ship, and so are the
 *   stage inputs Delegatus wrote under `.artifacts` itself. Nested Git
 *   metadata and anything else in `.artifacts` still hold their containers.
 *   `git worktree remove` deletes ignored files without asking,
 *   so every removal refreshes this inventory.
 * - `unmerged-commits` — its HEAD is not contained in the merged PR's head
 *   commit, so something was committed after the merge or never pushed. Past
 *   retention the remote proof below applies instead.
 * - `pr-head-unknown` — the merged PR's head commit is not in the local
 *   object store, so containment cannot be proven.
 * - `holds-worktree` — another linked worktree that stays is nested in it.
 * - `locked`, `missing` — git marks it locked, or its directory is not
 *   reachable from here.
 * - `forge-unavailable` — neither the forge cache nor `gh` answered with the
 *   repository's merged pull requests and their head commits.
 * - `map-write-failed`, `remove-failed` — the removal itself could not be
 *   made safe or did not happen.
 *
 * The process, pipeline and conversation guards are read once to skip what is
 * plainly busy, and read again immediately before each removal, after the
 * measurement: a sweep can run for minutes, and git refuses a removal only
 * when files changed, never when the directory is in use.
 *
 * A finished lane without a merged PR is freed too: a checkout whose
 * pipelines are all completed or closed with settled teardown and delivery, or
 * a recognized role checkout (the merger's declared batches, or owned temp
 * review exports and attribution runs), once it has been settled for the
 * retention period. Merger state and its live holders must release it first;
 * the four days also apply when its batch PR has merged. A pipeline lane whose
 * every commit a remote advertises waits one hour instead (operator decision,
 * 2026-10-21), and so does its quiet floor; one advertised-ref read per
 * repository and pass screens these lanes, and the proof before removal reads
 * the remote again. Every commit of HEAD must be reachable
 * from a ref one of the repository's remotes advertises at that moment
 * (`git ls-remote`; a remote-tracking ref can outlive the branch it tracked).
 * Every other guard above applies unchanged, and ordinary removal never forces Git.
 *
 * Before a removal the checkout's worktree→project resolution is written to
 * `state/worktree-map.json`, so the conversations that ran there keep grouping
 * under the parent repository after the directory is gone (AGENTS.md,
 * "Worktree → project grouping").
 *
 * In the Docker install the Viewer container bind-mounts `$HOME` at the same
 * path and shares the host's pid namespace, so a worktree under `$HOME` has
 * the same path here as on the host, the image's own git removes it, and the
 * `/proc` scan sees every host process. A worktree outside `$HOME` is not
 * reachable from the container and is reported `missing`; it is never pruned.
 * Role checkouts under validated host temp views are an exception: the same
 * guards and proofs run through that namespace's filesystem view and Git.
 * A stamped agent, PID 1 on an idle nsenter host, or a borrowed reader with
 * restored credentials supplies the view; the reader is released after the sweep.
 * Their canonical paths are recorded before removal as on a native install.
 */

export type WorktreeSweepMode = "on" | "dry-run";

/** `LLV_WORKTREE_SWEEP`: unset or `1`/`on` sweeps, `0`/`off`/`false` turns the
    sweep off, `dry-run` reports what it would remove and removes nothing. */
export function worktreeSweepMode(env: Readonly<Record<string, string | undefined>> = process.env): WorktreeSweepMode | null {
  const raw = env.LLV_WORKTREE_SWEEP?.trim().toLowerCase();
  if (raw === undefined || raw === "" || raw === "1" || raw === "on" || raw === "true") return "on";
  if (raw === "0" || raw === "off" || raw === "false") return null;
  if (raw === "dry-run" || raw === "dryrun") return "dry-run";
  console.warn(`[worktree sweep] LLV_WORKTREE_SWEEP=${raw} is not on, off or dry-run; running as dry-run`);
  return "dry-run";
}

const HOUR_MS = 3_600_000;
/** How long a finished lane, or a role's temp checkout nobody owns, stays
    settled before the sweep may free it without a merged PR. Merge-batch
    checkouts retain this period even after their batch PR merges. */
export const FINISHED_WORKTREE_RETENTION_MS = 4 * 24 * HOUR_MS;
/** How long a finished pipeline lane whose every commit a remote advertises
    stays settled, with no write inside it, before the sweep may free it. */
export const PUSHED_WORKTREE_RETENTION_MS = HOUR_MS;
/** Writes this recent hold a checkout no shorter retention applies to. */
const QUIET_FLOOR_MS = 24 * HOUR_MS;
/** `LLV_WORKTREE_SWEEP_FOREIGN`: `1`/`on`/`true` lets the sweep remove linked
    worktrees no record shows Delegatus created, under the same guards and
    proofs. Anything else, unset included, keeps them. */
export function worktreeSweepForeign(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const raw = env.LLV_WORKTREE_SWEEP_FOREIGN?.trim().toLowerCase();
  return raw === "1" || raw === "on" || raw === "true";
}

export const WORKTREE_SWEEP_INTERVAL_MS = HOUR_MS;
/** Boot is busy enough; the first sweep waits for it to settle. */
const FIRST_SWEEP_DELAY_MS = 10 * 60_000;
/** Worktrees one sweep may remove; the rest wait for the next one. */
const MAX_REMOVALS_PER_SWEEP = 200;
/** Entries one size measurement visits before it reports a lower bound. */
const MEASURE_ENTRY_LIMIT = 400_000;
/** One shared allocation walk cannot retain more identities across roots. */
export const ALLOCATED_INODE_LIMIT = 400_000;
/** A spawn or resume that has not settled in this long is not coming. */
const PENDING_CONVERSATION_MS = 24 * HOUR_MS;

export type WorktreeKeptReason =
  | "open-pipeline"
  | "not-created-by-delegatus"
  | "no-merged-pr"
  | "in-use"
  | "live-conversation"
  | "uncommitted"
  | "ignored-files"
  | "unmerged-commits"
  | "pr-head-unknown"
  | "holds-worktree"
  | "locked"
  | "missing"
  | "forge-unavailable"
  | "map-write-failed"
  | "remove-failed"
  | "deferred"
  | "retention"
  | "local-only-commits"
  | "self-update-release"
  /** The protected-path list holds the checkout or something inside it. */
  | "skipped-protected"
  | "recent-writes" | "mount-boundary" | "entry-limit" | "unreadable-tree" | "changed-during-inspection" | "interrupted-removal";

/** Kept rows whose verdict can change with no registration change and no
    other deadline: live holders, an unanswered forge, and failed reads or
    removals. Each is rechecked by the next hourly sweep. */
const RETRIED_REASONS: ReadonlySet<WorktreeKeptReason> = new Set<WorktreeKeptReason>(["in-use", "live-conversation",
  "skipped-protected", "forge-unavailable", "unreadable-tree", "changed-during-inspection", "map-write-failed", "remove-failed"]);
/** A retry with no deadline earlier than the next hourly sweep. */
const NEXT_SWEEP = Number.POSITIVE_INFINITY;
const HEAD_UNREADABLE = "HEAD unreadable";
const NOT_CREATED_DETAIL = "not created by Delegatus: no pipeline, merge batch or creation record names it; LLV_WORKTREE_SWEEP_FOREIGN=1 lets the sweep consider it";

export type MergedPullRequest = { number: number; url: string; headRefName: string; headRefOid: string };

export type WorktreeRemoval = {
  path: string;
  /** Bytes only this checkout held: files with one link, so a hard-linked
      `node_modules` counts only what removing it actually frees. */
  bytes: number;
  pr: { number: number; url: string } | null;
  preservation?: "merged-pr" | "remote-ref" | "base" | "backup";
  branch: string | null;
  pipelineId?: string;
};

export type WorktreeKept = { path: string; reason: WorktreeKeptReason; detail?: string; pipelineId?: string; bytes?: number; firstSettledAt?: string;
  /** Advisory display metadata, preserved when a later slice defers this row. */
  repository?: string; observedAt?: string; allocation?: { at: number; stamp: string };
  /** Why `bytes` is a lower bound. Kept apart from `detail`, which later
      slices compare to decide whether activity was proved. */
  partialSize?: string };

export type WorktreeSweepReport = {
  at: string;
  /** Advisory discovery state only; never authorizes an effect. */
  progress?: { cursor: string;
    /** Each project directory's repository, resolved once for the pass. The
        listing of each repository is read again by every slice. */
    roots?: Record<string, string | null>;
    repositoryCursor?: string; cursors?: Record<string, string>; pending: string[]; fingerprints: Record<string, string>;
    /** Fingerprints already inspected in this pass. Time-based due checks apply
        only after the next pass starts; changed registrations still re-enter. */
    processed?: Record<string, string>;
    /** Epoch ms at which a kept path's verdict can change with time alone
        (retention ends, recent writes age past the floor, a live holder is
        rechecked); a later slice enqueues it then. */
    due?: Record<string, number>; visited: number; complete: boolean; paused?: true;
    pass?: { startedAt: string; slices: number; visited: number; discoveryMs: number; freedBytes: number;
      removedCount?: number; errorCount?: number } };
  timings?: { fullPassDurationMs: number; discoveryMs: number; sliceDiscoveryMs: number; checksMs: number; accountingMs: number;
    worktreesPerSlice: number; slices: number; completedAt?: string; freedBytes: number };
  mode: WorktreeSweepMode;
  /** The deletion plan this slice recorded before deleting: its ledger and run. */
  plan?: { pass: string; run: string };
  repositories: string[];
  /** In a dry run, what the sweep would have removed. */
  removed: WorktreeRemoval[];
  removedBytes: number;
  trimmed: { path: string; bytes: number; pipelineId: string }[];
  trimmedBytes: number;
  kept: WorktreeKept[];
  keptCounts: Partial<Record<WorktreeKeptReason, number>>;
  keptBytes: Partial<Record<WorktreeKeptReason, number>>;
  errors: string[];
};

export type GitRun = (args: string[], cwd: string) => Promise<ExecResult>;

export type SweptPipeline = Pick<Pipeline, "id" | "state" | "repoDir" | "worktreeDir" | "branch" | "delivery"> &
  Partial<Pick<Pipeline, "task" | "closeTeardown" | "closeReport" | "activationCloseRequested" | "baseRef" | "closedAt">> & {
    runs?: Pipeline["runs"];
    archiveFacts?: { activitySettled: boolean; terminalAt: number; heads: Set<string>; numbers: Set<number> };
  };

export type WorktreeSweepPorts = {
  mode: WorktreeSweepMode;
  /** Also consider worktrees no record shows Delegatus created
      (`LLV_WORKTREE_SWEEP_FOREIGN`). Off by default. */
  foreign?: boolean;
  /** Advisory inventories owned by the off-thread production worker. */
  cache?: WorktreeSweepCache;
  discovery?: WorktreeSweepDiscovery;
  inspect?: typeof inspectTree;
  mountPoints?: (directory: string) => string[];
  removeTree?: (directory: string, mutationStarted: () => void) => Promise<void>;
  /** Release a borrowed host filesystem view after the sweep, even on failure. */
  close?: () => Promise<void>;
  git: GitRun;
  /** Every merged pull request of a GitHub repository (`owner/name`), or null
      when the forge could not be read completely. */
  mergedPullRequests: (repository: string) => MergedPullRequest[] | null | Promise<MergedPullRequest[] | null>;
  /** Every pipeline, archived ones included, to match lanes with their PRs. */
  pipelines: readonly SweptPipeline[];
  /** The pipelines as they are now, read again before each removal; an open
      one is never archived. Defaults to `pipelines`. */
  currentPipelines?: () => readonly SweptPipeline[];
  /** Repository roots registered some other way (operator-created projects). */
  repositories?: readonly string[];
  /** Working directories held by live conversations, plus owner proofs
      deferred by this pass's budget; read again before each removal. `within`
      asks only about conversations at or below those directories. */
  conversationCwds: (within?: readonly string[]) => readonly string[] | ConversationCwdStatus;
  scan: () => ProcessScan;
  /** Directories that recorded checks name as roots. A file under one of
      them is linked evidence wherever it lies. */
  recordedRoots?: () => readonly string[];
  /** The stored text of every board task, bridge report, done item and lane
      record that contains one of these lane ids or checkout paths. */
  linkRecords?: (needles: readonly string[]) => readonly string[];
  /** Writes the checkout's resolution to the worktree map; false refuses the removal. */
  recordResolution: (worktree: string) => boolean;
  measure?: (directory: string) => Promise<number>;
  /** Filesystem view of a host temp checkout from a container. Git and the
      worktree map still receive the canonical path in that namespace. */
  accessiblePath?: (directory: string) => string;
  now?: () => number;
  maxRemovals?: number;
  maxCandidates?: number;
  minCandidates?: number;
  timeBudgetMs?: number;
  /** Accounting may run this long after the checks have used the slice. */
  accountingBudgetMs?: number;
  /** Where a slice notes the checkout it is inspecting, so a pass resumed after
      its helper was ended does not start on the same checkout again. */
  inFlight?: { read: () => string | null; note: (directory: string | null) => void };
  monotonicNow?: () => number;
  accountingEntryLimit?: number;
  pause?: () => boolean;
  phase?: (phase: "discovery" | "candidate" | "accounting", directory?: string) => void;
  /** The previous report, whose `firstSettledAt` carries a retention clock
      started by observation across sweeps. */
  previous?: WorktreeSweepReport | null;
  /** Temp roots: an unowned linked checkout inside an owned temp name
      follows the finished-lane retention rule. Handmade checkouts stay. */
  tempRoots?: readonly string[];
};

const BUSY_REASONS: ReadonlySet<WorktreeKeptReason> = new Set(["open-pipeline", "live-conversation", "in-use", "locked", "uncommitted", "recent-writes"]);

/* Fails closed: a state added later holds its checkout until it is listed here. */
const SETTLED_STATES: ReadonlySet<Pipeline["state"]> = new Set(["completed", "closed"]);

/** Whether a lane's teardown, close request and delivery have settled. An
    archived owner is a compact row without those fields, so it answers from the
    fact recorded off its full row; every reader asks here. */
const ownerActivitySettled = (pipeline: SweptPipeline): boolean =>
  pipeline.archiveFacts?.activitySettled ?? pipelineActivitySettled(pipeline);

/** Open, or completed and closed with a teardown or delivery still in flight. */
function pipelineHoldsCheckout(pipeline: SweptPipeline): boolean {
  return !SETTLED_STATES.has(pipeline.state) || !ownerActivitySettled(pipeline);
}

const sweepTerminalTime = (pipelines: readonly SweptPipeline[]) => pipelines.reduce((latest, row) =>
  Math.max(latest, row.archiveFacts?.terminalAt ?? latestTerminalTime([row])), 0);

/** The baseline's dependency, build and cache classes. Evidence in
    `.artifacts` and nested repositories remains protected inside them. */
const REBUILDABLE_DIRECTORIES: ReadonlySet<string> = new Set([
  "node_modules", ".next", ".turbo", ".cache", ".parcel-cache", ".svelte-kit", "out", "dist", "build", "coverage",
  "test-results", "playwright-report", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".hypothesis",
  ".venv", "venv", ".tox", ".nox",
]);
const REBUILDABLE_FILES: ReadonlySet<string> = new Set(["next-env.d.ts", ".DS_Store"]);
function rebuildableDirectory(name: string): boolean {
  return REBUILDABLE_DIRECTORIES.has(name) || name.endsWith(".egg-info");
}

function rebuildable(ignored: string): boolean {
  const segments = ignored.replace(/\/+$/, "").split("/");
  const name = segments.at(-1) ?? "";
  if (segments.includes(".artifacts")) return false;
  if (segments.some(rebuildableDirectory)) return true;
  return REBUILDABLE_FILES.has(name) || name.endsWith(".tsbuildinfo") || name.endsWith(".pyc");
}

/** Conventional Python cache entries need their source input. Sourceless
    exports and symlinked inputs remain for inspection. */
export function bytecodeInput(file: string): boolean {
  const directory = path.dirname(file);
  const name = path.basename(file);
  const cached = name.match(/^(.+)\.cpython-\d+(?:\.opt-\d+)?\.pyc$/);
  const source = path.basename(directory) === "__pycache__" && cached
    ? path.join(path.dirname(directory), `${cached[1]}.py`) : file.slice(0, -1);
  try { return fs.lstatSync(source).isFile(); }
  catch { return false; }
}

/** A picture or document a package ships: below a Python environment's
    `site-packages`, or inside a `node_modules` package that has its own
    `package.json`. One written beside the packages stays evidence. Only the
    path below `base`, the tree being judged, counts: a checkout that itself
    lies under a `node_modules` holds its own evidence. */
function shippedByPackage(base: string, file: string): boolean {
  const parts = path.relative(base, file).split(path.sep);
  const site = Math.max(parts.lastIndexOf("site-packages"), parts.lastIndexOf("dist-packages"));
  const modules = parts.lastIndexOf("node_modules");
  if (site > modules) return parts.length > site + 2;
  if (modules < 0) return false;
  const end = modules + (parts[modules + 1]?.startsWith("@") ? 3 : 2);
  if (parts.length <= end) return false;
  try { return fs.lstatSync(path.join(base, ...parts.slice(0, end), "package.json")).isFile(); }
  catch { return false; }
}

const STAGE_INPUT_FILE = /^(?:[a-z]+(?:-[a-z]+)*-[0-9a-f]{64}\.md|\.[0-9a-f-]{36}\.tmp)$/;
/** Whether every file below a stage-input directory is one Delegatus wrote
    there from the lane's own record: its ignore rule, and the texts it hands
    to an agent, named by label and the digest of their contents. A text
    somebody edited since, like anything else, keeps the directory. */
function controllerStageInputs(directory: string): boolean {
  const ignoreRule = (file: string) => {
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.size < 4096
      && fs.readFileSync(file, "utf8").split(/\r?\n/).every(line => ["", "*"].includes(line.trim()) || line.startsWith("#"));
  };
  const written = (entry: fs.Dirent, parent: string) => entry.name === ".gitignore" ? ignoreRule(path.join(parent, entry.name))
    : entry.isFile() && STAGE_INPUT_FILE.test(entry.name) && (entry.name.endsWith(".tmp")
      || entry.name.endsWith(`-${createHash("sha256").update(fs.readFileSync(path.join(parent, entry.name))).digest("hex")}.md`));
  try {
    if (!fs.lstatSync(directory).isDirectory()) return false;
    return fs.readdirSync(directory, { withFileTypes: true }).every(entry => {
      if (entry.name !== "private") return written(entry, directory);
      const inputs = path.join(directory, entry.name);
      return entry.isDirectory() && fs.readdirSync(inputs, { withFileTypes: true }).every(input => written(input, inputs));
    });
  } catch { return false; }
}

/** An ignored path that is, lies in, or holds nothing but Delegatus's own
    stage inputs. Every other file under `.artifacts` stays evidence. */
function ignoredStageInput(worktree: string, ignored: string): boolean {
  const parts = ignored.replace(/\/+$/, "").split("/");
  const at = parts.indexOf(".artifacts");
  if (at < 0) return false;
  const artifacts = path.join(worktree, ...parts.slice(0, at + 1));
  const [, inputs] = CONTROLLER_ARTIFACT_DIRECTORY.split("/");
  try {
    if (!fs.lstatSync(artifacts).isDirectory()) return false;
    if (parts.length === at + 1 && !fs.readdirSync(artifacts).every(name => name === inputs)) return false;
  } catch { return false; }
  return (parts.length === at + 1 || parts[at + 1] === inputs) && controllerStageInputs(path.join(artifacts, inputs!));
}

/** Inspect collapsed ignored containers without following links. Established
    outputs still keep nested evidence and Git metadata, including bare repos.
    Unknown containers require source-backed bytecode for every file. */
function onlyRebuildableContents(directory: string, generated = false, media = false, base = path.dirname(directory)): boolean {
  const pending = [directory];
  let visited = 0;
  try {
    while (pending.length) {
      const current = pending.pop()!;
      if (!fs.lstatSync(current).isDirectory()) return false;
      const entries = fs.readdirSync(current, { withFileTypes: true });
      const names = new Set(entries.map(entry => entry.name));
      if (names.has("objects") && ["HEAD", "refs", "config"].some(name => names.has(name))) return false;
      for (const entry of entries) {
        if (++visited > MEASURE_ENTRY_LIMIT) return false;
        const child = path.join(current, entry.name);
        if (entry.name === ".git" || entry.name === ".artifacts"
          || !media && isPreservedMedia(entry.name) && !(generated && shippedByPackage(base, child))) return false;
        if (entry.isSymbolicLink()) { if (generated) continue; return false; }
        if (entry.isDirectory()) pending.push(child);
        else if (!entry.isFile() || !generated && (!entry.name.endsWith(".pyc") || !bytecodeInput(child))) return false;
      }
    }
    return true;
  } catch { return false; }
}

/** Removing an ignored symlink only unlinks it. Established output classes
    keep protected nested trees; unknown directories need a contents proof. */
function disposableIgnored(worktree: string, ignored: string): boolean {
  if (ignored.split("/").includes(".artifacts")) return ignoredStageInput(worktree, ignored);
  const target = path.join(worktree, ignored);
  if (isPreservedMedia(ignored) && !shippedByPackage(worktree, target)) return false;
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return true;
    if (stat.isDirectory()) return onlyRebuildableContents(target, ignored.split("/").some(rebuildableDirectory), false, worktree);
    return stat.isFile() && rebuildable(ignored)
      && (ignored.split("/").some(rebuildableDirectory) || !ignored.endsWith(".pyc") || bytecodeInput(target));
  } catch { return false; }
}

/** Release cleanup uses the same bounded proof before dropping generated output. */
export function disposableIgnoredPath(worktree: string, ignored: string): boolean {
  return disposableIgnored(worktree, ignored);
}

/** What a release build writes at the top of a self-update release checkout:
    the installed dependencies and the Next build. Packages ship images and
    SVGs, which the evidence rule would otherwise preserve, so no release
    checkout could ever be retired. Git metadata or an `.artifacts` tree
    inside still holds it. */
const RELEASE_BUILD_OUTPUTS: ReadonlySet<string> = new Set(["node_modules", ".next"]);
export function releaseBuildOutput(release: string, ignored: string): boolean {
  const name = ignored.replace(/\/+$/, "");
  if (!RELEASE_BUILD_OUTPUTS.has(name)) return false;
  try {
    const stat = fs.lstatSync(path.join(release, name));
    return stat.isSymbolicLink() || stat.isDirectory() && onlyRebuildableContents(path.join(release, name), true, true);
  } catch { return false; }
}

/** Recheck a quarantined generated directory after rename and during replay. */
export function disposableGeneratedTree(directory: string, generated: boolean): boolean {
  try { return fs.lstatSync(directory).isDirectory() && onlyRebuildableContents(directory, generated); }
  catch { return false; }
}

export function keptIgnored(worktree: string, ignored: readonly string[]): string[] {
  return ignored.filter(entry => !disposableIgnored(worktree, entry));
}

/** The browser bundle a rendered-evidence driver writes beside its captures
    (`serveEvidenceFixture` → `<out>/bundle/<fixture>.js`), which the driver
    rebuilds on every run: flat, and nothing but `*.fixture.js`. */
function fixtureBundle(directory: string): boolean {
  try {
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    return entries.length > 0 && entries.every((entry) => entry.isFile() && entry.name.endsWith(".fixture.js"));
  } catch {
    return false;
  }
}

/** A trim candidate can acquire a foreign repository in any enclosing
    artifact directory while a Git or size read yields. The lane's own root
    is the boundary; every directory beneath it must still be free of Git
    metadata, including bare or damaged repository markers. */
function hasEnclosingRepository(worktree: string, target: string, accessible: (directory: string) => string): boolean {
  for (let current = target; current !== worktree; current = path.dirname(current)) {
    if (!inside(current, worktree)) return true;
    try {
      const names = new Set(fs.readdirSync(accessible(current)));
      if (names.has(".git") || names.has("objects") && ["HEAD", "refs", "config"].some(name => names.has(name))) return true;
    } catch { return true; }
  }
  return false;
}

/** Self-update's release checkouts (`<cache>/self-update/<install>/releases/<sha12>`):
    `pruneReleaseWorktrees` removes them itself and keeps the release that
    serves and the one a rollback needs. */
function selfUpdateRelease(worktree: string): boolean {
  const releases = path.dirname(worktree);
  return path.basename(releases) === "releases" && /^[0-9a-f]{12}$/.test(path.basename(worktree))
    && path.basename(path.dirname(path.dirname(releases))) === "self-update";
}

/** `git status --porcelain=v1 -z --ignored=matching`: the changed and
    untracked paths, and the ignored ones a removal would lose. An ignored
    directory is listed once, not descended into. */
export function classifyStatus(raw: string, includeRebuildable = false): { changed: string[]; ignored: string[] } {
  const changed: string[] = [];
  const ignored: string[] = [];
  const fields = raw.split("\0");
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!;
    if (field.length < 4) continue;
    const code = field.slice(0, 2);
    const file = field.slice(3);
    if (code === "!!") {
      if (includeRebuildable || !rebuildable(file)) ignored.push(file);
      continue;
    }
    changed.push(file);
    /* A rename or copy carries its source path in the next field. */
    if (code.includes("R") || code.includes("C")) index += 1;
  }
  return { changed, ignored };
}

function inside(candidate: string, directory: string): boolean {
  return candidate === directory || candidate.startsWith(directory + path.sep);
}

export type ListedWorktree = { path: string; head: string | null; branch: string | null; locked: boolean; prunable: boolean; bare: boolean };

/** `git worktree list --porcelain -z`: records separated by an empty field. */
export function parseWorktreeList(raw: string): ListedWorktree[] {
  const out: ListedWorktree[] = [];
  let current: ListedWorktree | null = null;
  for (const field of raw.split("\0")) {
    if (field === "") {
      if (current) out.push(current);
      current = null;
      continue;
    }
    if (field.startsWith("worktree ")) {
      if (current) out.push(current);
      current = { path: field.slice("worktree ".length), head: null, branch: null, locked: false, prunable: false, bare: false };
    } else if (!current) {
      continue;
    } else if (field.startsWith("HEAD ")) {
      current.head = field.slice(5);
    } else if (field.startsWith("branch ")) {
      current.branch = field.slice(7).replace(/^refs\/heads\//, "");
    } else if (field === "bare") {
      current.bare = true;
    } else if (field === "locked" || field.startsWith("locked ")) {
      current.locked = true;
    } else if (field === "prunable" || field.startsWith("prunable ")) {
      current.prunable = true;
    }
  }
  if (current) out.push(current);
  return out;
}

/** `unreadable` receives the code of each filesystem read that failed, so a
    caller can tell a partial figure from a complete one. */
type MeasureBudget = { entries: number; check: () => void; unreadable?: (code: string) => void };

/** The code of a failed filesystem read; null for any other exception. */
function readFailureCode(error: unknown): string | null {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && /^E[A-Z0-9]+$/.test(code) ? code : null;
}

/** An entry that went away or was replaced mid-walk, as opposed to one that
    is there and cannot be read. */
const pathChanged = (code: string) => code === "ENOENT" || code === "ENOTDIR" || code === "ESTALE";

/** A removal's size walk could not read everything it was about to delete. */
class IncompleteMeasurement extends Error {
  readonly reason: WorktreeKeptReason;
  constructor(code: string) {
    super(`size measurement incomplete (${code})`);
    this.reason = pathChanged(code) ? "changed-during-inspection" : "unreadable-tree";
  }
}

/** Bytes a removal frees: allocated blocks of entries with a single link,
    without following symlinks; a lower bound past the entry limit. */
export function exclusiveBytes(directory: string, excludedDirectories: readonly string[] = [], seenEntries = new Set<string>(),
  budget?: MeasureBudget): Promise<number> {
  return measureDirectory(directory, excludedDirectories, seenEntries, true, MEASURE_ENTRY_LIMIT, Number.POSITIVE_INFINITY, budget);
}

/** Physical allocations retained or used by owned consumers. Shared inode
    identities count hard links and namespace aliases once across walks. */
export function allocatedBytes(directory: string, excludedDirectories: readonly string[] = [], seenEntries = new Set<string>(),
  identityLimit = ALLOCATED_INODE_LIMIT): Promise<number> {
  return measureDirectory(directory, excludedDirectories, seenEntries, false, MEASURE_ENTRY_LIMIT, identityLimit);
}

/** The disk panel runs off-thread. Finish its inventory even on large installs.
 * Only directories and multiply linked files need cross-root identity tracking. */
export function diskConsumerBytes(directory: string, excluded: readonly string[] = [], seen = new Set<string>(),
  budget?: { entries: number; check: () => void }) {
  return measureDirectory(directory, excluded, seen, false, Infinity, Infinity, budget);
}

async function measureDirectory(directory: string, excludedDirectories: readonly string[], seenEntries: Set<string>, singleLinksOnly: boolean,
  entryLimit = MEASURE_ENTRY_LIMIT, identityLimit = Number.POSITIVE_INFINITY,
  budget?: MeasureBudget): Promise<number> {
  const unreadable = (error: unknown) => {
    const code = budget?.unreadable && readFailureCode(error);
    if (code) budget!.unreadable!(code);
    return !!code;
  };
  // Catches only the directory's own reads: opening it, and each later read of
  // a streamed one. What the loop body throws (a pause) passes it by.
  async function* read(current: string): AsyncGenerator<fs.Dirent> {
    let entries: fs.Dirent[] | fs.Dir;
    try {
      entries = budget ? await fs.promises.opendir(current) : await fs.promises.readdir(current, { withFileTypes: true });
    } catch (error) { unreadable(error); return; }
    try { yield* entries; }
    catch (error) { if (!unreadable(error)) throw error; }
  }
  if (budget && budget.entries <= 0) return 0;
  const excluded = new Set<string>();
  for (const excludedDirectory of excludedDirectories) {
    try { const stat = fs.statSync(excludedDirectory); excluded.add(`${stat.dev}:${stat.ino}`); }
    catch (error) {
      // An excluded directory that is gone leaves nothing to exclude.
      if (!pathChanged(readFailureCode(error) ?? "")) unreadable(error);
    }
  }
  try {
    const stat = fs.statSync(directory);
    const identity = `${stat.dev}:${stat.ino}`;
    if (excluded.has(identity) || seenEntries.has(identity) || seenEntries.size >= identityLimit) return 0;
    seenEntries.add(identity);
  }
  catch (error) { unreadable(error); return 0; }
  let bytes = 0;
  let visited = 0;
  const pending = [directory];
  while (pending.length > 0 && visited < entryLimit && seenEntries.size < identityLimit && (!budget || budget.entries > 0)) {
    budget?.check();
    const current = pending.pop()!;
    for await (const entry of read(current)) {
      if (visited >= entryLimit || seenEntries.size >= identityLimit) break;
      visited += 1;
      if (budget) {
        if (budget.entries <= 0) break;
        budget.entries--;
        if (visited % 1024 === 0) budget.check();
      }
      const child = path.join(current, entry.name);
      try {
        const stat = await fs.promises.lstat(child);
        if (entry.isDirectory()) {
          const identity = `${stat.dev}:${stat.ino}`;
          if (excluded.has(identity) || seenEntries.has(identity)) continue;
          seenEntries.add(identity);
          bytes += stat.blocks * 512;
          pending.push(child);
        } else if (!singleLinksOnly || stat.nlink <= 1) {
          const identity = `${stat.dev}:${stat.ino}`;
          if (seenEntries.has(identity)) continue;
          if (entryLimit !== Infinity || stat.nlink > 1) seenEntries.add(identity);
          bytes += stat.blocks * 512;
        }
      } catch (error) {
        unreadable(error);
      }
    }
  }
  return bytes;
}

/** The accounting phase used by the leased worktree-sweep worker for retained
 * checkout allocation. Keep the pause checks in the same recursive walk so a
 * pressure transition can stop this worker at its next directory boundary. */
export function measureKeptWorktreeAllocation(directory: string, excludedDirectories: readonly string[], seenEntries: Set<string>,
  entryLimit: number, check: () => void, unreadable?: (code: string) => void) {
  return measureDirectory(directory, excludedDirectories, seenEntries, false, entryLimit, Number.POSITIVE_INFINITY,
    { entries: Number.POSITIVE_INFINITY, check, unreadable });
}

type RegistryShape = {
  entries?: Record<string, Partial<Pick<AgentRegistryEntry, "key" | "cwd" | "status" | "pendingAction" | "updatedAt"
    | "host" | "structuredHost" | "structuredTerminationSurvivors" | "claimOwner">>>;
  conversations?: Record<string, { engine?: string; turn?: { state: string };
    migration?: { phase: string } | null;
    generations?: Array<{ id?: string; launchProfile?: { cwd?: string | null } | null }> }>;
  heldDeliveries?: Record<string, { conversationId?: string; state?: string }>;
};

export type ConversationCwdStatus = { held: string[]; deferred: string[] };

const isConversationCwdStatus = (value: readonly string[] | ConversationCwdStatus): value is ConversationCwdStatus =>
  !Array.isArray(value);

/** Kernel probes per guard read, on the leased sweep worker. Pages split the
    distinct unproven owner identities, so a page probes at most this many even
    when one identity is shared by many entries; each identity is probed once
    per read and every entry that names it reuses the verdict. The selected page
    comes from the sweep clock, so a worker restart cannot reset progress. */
export const CONVERSATION_PROCESS_PROBE_LIMIT = 4096;

const OWNER_PROOF_CACHE_LIMIT = 65_536;
function ownerProofCachePath(): string { return statePath("worktree-sweep-owner-proofs.json"); }
function identityProofKey(identity: Readonly<ProcessIdentity>): string {
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

/** A captured host tree can outlive its processes while leaving `idle` in the
    registry. Drop that hold only with dead owners and a settled turn. Unknown
    ownership, setup and runnable deliveries continue protecting their cwd.
    Temp retention can also request the recorded time of positively ended
    owners to reject a newer directory at a recycled cwd. A caller that passes
    part of the registry reuses the dead-owner proofs without rewriting them,
    since the rewrite drops every proof the file does not name. */
export function conversationCwdStatus(
  file: RegistryShape,
  now = Date.now(),
  provenDead: (identity: Readonly<ProcessIdentity>) => boolean = processIdentityProvenDead,
  endedCwds?: Map<string, number>,
  rememberProofs = true,
): ConversationCwdStatus {
  const held = new Set<string>();
  const deferred = new Set<string>();
  const settled = new Set<string>();
  const unsettled = new Set<string>();
  for (const conversation of Object.values(file.conversations ?? {})) {
    const generation = conversation.generations?.at(-1);
    // A migration can still launch into this cwd before a host row appears.
    if (conversation.migration && !["committed", "rolled-back", "failed-recoverable"].includes(conversation.migration.phase)) {
      if (generation?.launchProfile?.cwd) held.add(generation.launchProfile.cwd);
      if (endedCwds && generation?.id && conversation.engine) unsettled.add(`${conversation.engine}:${generation.id}`);
      continue;
    }
    if (generation?.id && conversation.engine) {
      const key = `${conversation.engine}:${generation.id}`;
      if (conversation.turn?.state === "terminal" || conversation.turn?.state === "idle") settled.add(key);
      else if (endedCwds) unsettled.add(key);
    }
  }
  const entries = Object.entries(file.entries ?? {}).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const ownersFor = (entry: NonNullable<(typeof entries)[number][1]>) => {
    const owners = [entry.structuredHost?.process]
      .filter((identity): identity is ProcessIdentity => !!identity);
    const survivors = entry.structuredTerminationSurvivors ?? [];
    const claimant = entry.claimOwner ? structuredClaimIdentity(entry.claimOwner) : null;
    if (claimant) owners.push(claimant);
    return { owners, survivors, unreadableClaim: !!entry.claimOwner && !claimant };
  };
  const cacheFile = ownerProofCachePath();
  let cachedProofs: string[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    if (Array.isArray(parsed)) cachedProofs = parsed.filter((item): item is string => typeof item === "string");
  } catch { /* Missing or malformed cache is conservative: owners are reprobed. */ }
  const loadedProofs = [...cachedProofs];
  const cachedProofSet = new Set(cachedProofs);
  const currentIdentities = new Set<string>();
  for (const row of entries) {
    const entry = row[1];
    if (!entry?.cwd) continue;
    const { owners, survivors } = ownersFor(entry);
    const identities = [...owners, ...survivors];
    for (const identity of identities) currentIdentities.add(identityProofKey(identity));
  }
  const ownerPageByIdentity = new Map<string, number>();
  const identitiesToProbe = [...currentIdentities].filter(key => !cachedProofSet.has(key)).sort();
  identitiesToProbe.forEach((key, index) => ownerPageByIdentity.set(key, Math.floor(index / CONVERSATION_PROCESS_PROBE_LIMIT)));
  const pageCount = Math.max(1, Math.ceil(identitiesToProbe.length / CONVERSATION_PROCESS_PROBE_LIMIT));
  const selectedPage = Math.floor(now / WORKTREE_SWEEP_INTERVAL_MS) % pageCount;
  // Live and unverified verdicts are reused too: a live writer's claimOwner can
  // be shared by many entries.
  const verdicts = new Map<string, boolean>();
  const dead = (identity: Readonly<ProcessIdentity>) => {
    const proof = identityProofKey(identity);
    let verdict = verdicts.get(proof);
    if (verdict === undefined) verdicts.set(proof, verdict = provenDead(identity));
    return verdict;
  };
  for (const [key, entry] of entries) {
    if (!entry?.cwd) continue;
    const { owners, survivors, unreadableClaim } = ownersFor(entry);
    if (unreadableClaim) {
      held.add(entry.cwd);
      continue;
    }
    const hosted = entry.status === "live" || entry.status === "idle" || entry.status === "handoff";
    const updated = entry.updatedAt ? Date.parse(entry.updatedAt) : Number.NaN;
    const pending = (entry.status === "starting" || Boolean(entry.pendingAction)) && entry.status !== "dead"
      && Number.isFinite(updated) && now - updated < PENDING_CONVERSATION_MS;
    const ended = (owners.length > 0 || survivors.length > 0) && settled.has(key) && !entry.pendingAction
      && entry.status !== "starting" && !entry.structuredHost?.activeTurnRef;
    if ((hosted || pending) && !ended) { held.add(entry.cwd); continue; }
    const identities = [...owners, ...survivors];
    const unknownOwners = identities.filter(identity => !cachedProofSet.has(identityProofKey(identity)));
    const selectedOwners = unknownOwners.filter(identity => ownerPageByIdentity.get(identityProofKey(identity)) === selectedPage);
    if (unknownOwners.some(identity => ownerPageByIdentity.get(identityProofKey(identity)) !== selectedPage)) deferred.add(entry.cwd);
    if (selectedOwners.some(identity => !dead(identity))) {
      held.add(entry.cwd);
      continue;
    }
    for (const identity of selectedOwners) {
      const proof = identityProofKey(identity);
      cachedProofs.push(proof);
      cachedProofSet.add(proof);
    }
    if (endedCwds && Number.isFinite(updated) && unknownOwners.length === selectedOwners.length && !unsettled.has(key)
      && (ended || entry.status === "dead" && !entry.pendingAction && !entry.structuredHost?.activeTurnRef)) {
      endedCwds.set(entry.cwd, Math.max(endedCwds.get(entry.cwd) ?? 0, updated));
    }
  }
  const liveProofs = [...new Set(cachedProofs.filter(key => currentIdentities.has(key)))].slice(-OWNER_PROOF_CACHE_LIMIT);
  if (rememberProofs && (liveProofs.length !== loadedProofs.length || liveProofs.some((key, index) => key !== loadedProofs[index])))
    writeJsonDurably(cacheFile, liveProofs);
  for (const delivery of Object.values(file.heldDeliveries ?? {})) {
    /* `delivery-uncertain` was written and never confirmed; the reaper counts
       it as undelivered too. */
    if (delivery?.state !== "held" && delivery?.state !== "assigned" && delivery?.state !== "delivery-uncertain") continue;
    const conversation = file.conversations?.[delivery.conversationId ?? ""];
    // The migration coordinator requires an explicit retry here. Assigned and
    // uncertain attempts still drain/reconcile while the switch is parked.
    if (delivery.state === "held" && conversation?.migration?.phase === "failed-recoverable") continue;
    const generations = conversation?.generations ?? [];
    const cwd = generations.at(-1)?.launchProfile?.cwd;
    if (cwd) held.add(cwd);
  }
  return { held: [...held], deferred: [...deferred].filter(cwd => !held.has(cwd)) };
}

export function liveOrWaitingConversationCwds(
  file: RegistryShape,
  now = Date.now(),
  provenDead: (identity: Readonly<ProcessIdentity>) => boolean = processIdentityProvenDead,
  rememberProofs = true,
): string[] {
  const status = conversationCwdStatus(file, now, provenDead, undefined, rememberProofs);
  return [...new Set([...status.held, ...status.deferred])];
}

function pipelinePrCandidates(pipelines: readonly SweptPipeline[]): { heads: Set<string>; numbers: Set<number> } {
  const heads = new Set<string>();
  const numbers = new Set<number>();
  for (const pipeline of pipelines) {
    if (pipeline.archiveFacts) {
      for (const head of pipeline.archiveFacts.heads) heads.add(head);
      for (const number of pipeline.archiveFacts.numbers) numbers.add(number);
      continue;
    }
    if (pipeline.branch) heads.add(pipeline.branch);
    const deliveryBranch = pipeline.delivery?.target.branch?.replace(/^refs\/heads\//, "");
    if (deliveryBranch) heads.add(deliveryBranch);
    if (pipeline.delivery?.target.pr) numbers.add(pipeline.delivery.target.pr);
    for (const run of pipeline.runs ?? []) for (const attempt of run.attempts ?? []) {
      const number = attempt.report?.provenance?.pullRequest?.number;
      if (Number.isSafeInteger(number) && number) numbers.add(number);
    }
  }
  return { heads, numbers };
}

/** What the checkout has checked out now, read in the checkout itself: the
    listing is minutes old by the time a sweep of hundreds reaches it. */
async function checkedOut(git: GitRun, worktree: string): Promise<{ head: string; branch: string | null } | null> {
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], worktree);
  if (head.code !== 0 || !head.stdout.trim()) return null;
  const symbolic = await git(["symbolic-ref", "--quiet", "HEAD"], worktree);
  const branch = symbolic.code === 0 ? symbolic.stdout.trim().replace(/^refs\/heads\//, "") || null : null;
  return { head: head.stdout.trim(), branch };
}

async function mainRoot(git: GitRun, directory: string): Promise<string | null> {
  const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], directory);
  if (common.code !== 0) return null;
  const dir = common.stdout.trim();
  return path.basename(dir) === ".git" ? path.dirname(dir) : null;
}

/** Git's network transports, including scp-style SSH. Local paths and file
    transports can share the very disk this sweep is trying to free. */
function networkRemote(url: string): boolean {
  if (/^(?:https?|ssh|git):\/\/[^/]+\//i.test(url)) return true;
  // Refuse drive letters, file URLs and Git's local remote-helper syntax.
  return /^(?:[^/@:]+@)?[^/\\:]+:[^:].+/.test(url) && !/^(?:file|[a-z]):/i.test(url);
}

/** merge-batch.ts keeps its state beside the batch and resolution roots.
    Landing precedes deferred resolution and closing the original PRs, so a
    merged batch PR alone cannot release this ownership. Read it again with
    every guard check, including through the host namespace in Docker. */
function mergeBatchOwnership(directory: string, branch: string | null, scan: ProcessScan,
  accessible: (directory: string) => string): { owned: boolean; hold: string | null; recorded: boolean } {
  const parent = path.dirname(directory);
  const checkout = path.basename(directory) === "checkout" && /^merge-(?:batch|resolution)-[^/]+$/.test(path.basename(parent));
  const privacy = /^privacy-main-[^/]+$/.test(path.basename(directory));
  const runDirectory = checkout ? path.dirname(parent) : privacy ? parent : null;
  const batchLayout = checkout && path.basename(parent).startsWith("merge-batch-");
  let owned = batchLayout && isMergeBatchRunBranch(branch);
  /* Only state naming this checkout records that the merge batch made it;
     the layout and branch name above prove nothing about who created it. */
  let recorded = false;
  const processes = scan.processes.map(process => ({ pid: process.pid,
    paths: process.paths.map(target => path.resolve(target.replace(/ \(deleted\)$/, ""))) }));
  const samePath = (left: string, right: string) => {
    if (path.resolve(left) === path.resolve(right)) return true;
    try { return fs.realpathSync(accessible(left)) === fs.realpathSync(accessible(right)); }
    catch { return false; }
  };
  const files = new Set<string>(runDirectory ? [path.join(runDirectory, "merge-batch.json")] : []);
  for (const process of processes) for (const target of process.paths)
    if (path.basename(target) === "merge-batch.json") files.add(path.resolve(target));
  for (const file of files) {
    const knownLayout = file === (runDirectory ? path.join(runDirectory, "merge-batch.json") : null);
    const locked = fs.existsSync(accessible(file + ".lock"));
    const physicalRun = resolvePhysicalPath(accessible(path.dirname(file)));
    const holder = processes.find(process => process.paths.some(target =>
      inside(target, path.dirname(file))
      || inside(resolvePhysicalPath(accessible(target)), physicalRun)));
    const holderDetail = holder ? `pid ${holder.pid} holds merge batch ${holder.paths.some(target => samePath(target, file)) ? "state" : "run"}` : null;
    // An open descriptor survives unlink/atomic replacement. The process
    // still owns this run even when the path no longer has a readable file.
    if (knownLayout && holder) return { owned, hold: holderDetail, recorded };
    let state: { version?: unknown; work?: unknown; branch?: unknown; landed?: unknown;
      resolving?: { work?: unknown }; rows?: { status?: unknown; detail?: unknown }[] };
    try {
      const stat = fs.statSync(accessible(file));
      if (!stat.isFile()) throw new Error("unreadable batch state");
      state = JSON.parse(fs.readFileSync(accessible(file), "utf8"));
      if (!state || (state.version !== 1 && state.version !== 3) || typeof state.work !== "string"
        || !isMergeBatchRunBranch(state.branch) || !Array.isArray(state.rows)) throw new Error("invalid batch state");
    } catch (error) {
      if (knownLayout && (locked || (error as NodeJS.ErrnoException).code !== "ENOENT"))
        return { owned, hold: "merge batch ownership is unreadable or locked", recorded };
      continue;
    }
    const named = samePath(state.work as string, directory)
      || typeof state.resolving?.work === "string" && samePath(state.resolving.work, directory);
    if (!named && !(privacy && knownLayout)) continue;
    owned = true;
    if (named) recorded = true;
    const settled = state.landed === true && !state.resolving && state.rows!.every(row => row
      && (row.status === "needs-review" || row.status === "head-moved" || row.status === "culprit"
        || row.status === "merged" && (row.detail === "closed" || row.detail === "head moved after landing; original kept open")));
    if (!settled || locked || holder) return { owned, hold: holder ? holderDetail : "merge batch still owns checkout", recorded };
  }
  return { owned, hold: null, recorded };
}

/** Git's linked-checkout registration is local metadata. Read it without
    yielding after the last Git command: another checkout or a lock created
    while that command ran must still stop a recursive removal. */
function registrationHold(root: string, directory: string, target: string,
  accessible: (directory: string) => string): WorktreeKept | null {
  try {
    const registrations = path.join(root, ".git/worktrees");
    const realDirectory = fs.realpathSync(accessible(directory));
    const realTarget = fs.realpathSync(accessible(target));
    let registered = false;
    for (const entry of fs.readdirSync(accessible(registrations), { withFileTypes: true })) {
      if (!entry.isDirectory()) return { path: directory, reason: "uncommitted", detail: "worktree registration is unreadable" };
      const metadata = path.join(registrations, entry.name);
      const pointer = fs.readFileSync(accessible(path.join(metadata, "gitdir")), "utf8").trim();
      if (!pointer) return { path: directory, reason: "uncommitted", detail: "worktree registration is incomplete" };
      const checkout = path.dirname(path.resolve(metadata, pointer));
      let realCheckout = checkout;
      try { realCheckout = fs.realpathSync(accessible(checkout)); } catch { /* Missing registrations still hold their containers. */ }
      if (checkout === directory || realCheckout === realDirectory) {
        registered = true;
        if (fs.existsSync(accessible(path.join(metadata, "locked")))) return { path: directory, reason: "locked" };
      } else if (inside(checkout, target) || inside(realCheckout, realTarget))
        return { path: directory, reason: "holds-worktree", detail: checkout };
    }
    return registered ? null : { path: directory, reason: "missing" };
  } catch { return { path: directory, reason: "uncommitted", detail: "worktree registration could not be refreshed" }; }
}

type SweepHeadLock = { file: string; prepared: string; dev: string; ino: string; hostNamespace?: string };
type SweepHeadLockRecord = { owner: ProcessIdentity; locks: SweepHeadLock[] };
const HEAD_LOCK_RECORDS = () => statePath("worktree-sweep-locks");

/** Identify the actual mount view before treating an absent lock as removed.
    A vanished proc anchor supplies no evidence about its host filesystem. */
function headLockViewNamespace(file: string, reached: string): string {
  if (reached === file) return fs.readlinkSync("/proc/self/ns/mnt");
  if (!reached.endsWith(file)) throw new Error("unrecognized lock filesystem view");
  try { return fs.readlinkSync(path.join(path.dirname(reached.slice(0, -file.length)), "ns/mnt")); }
  catch { throw new Error("recorded HEAD lock namespace is unavailable"); }
}

/** Only our recorded inodes can be released. Retain the journal on an I/O
    failure so the next sweep can retry, including after a lost namespace view. */
function releaseRecordedHeadLocks(record: SweepHeadLockRecord, journal: string, accessible: (directory: string) => string): void {
  // Validate every view first; a partial view must retain the whole record.
  for (const lock of record.locks) if (lock.hostNamespace
    && headLockViewNamespace(lock.file, accessible(lock.file)) !== lock.hostNamespace)
    throw new Error("recorded HEAD lock namespace is unavailable");
  for (const lock of record.locks) for (const file of [lock.file, lock.prepared]) {
    const reached = accessible(file);
    try {
      const stat = fs.lstatSync(reached, { bigint: true });
      if (String(stat.dev) === lock.dev && String(stat.ino) === lock.ino) {
        fs.unlinkSync(reached);
        fsyncPath(path.dirname(reached));
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  fs.unlinkSync(journal);
  fsyncPath(path.dirname(journal));
}

function recoverCheckoutHeadLocks(accessible: (directory: string) => string, errors: string[]): void {
  let files: string[];
  try { files = fs.readdirSync(HEAD_LOCK_RECORDS()); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push("HEAD lock recovery: records could not be read");
    return;
  }
  for (const file of files.filter(file => file.endsWith(".json"))) {
    const journal = path.join(HEAD_LOCK_RECORDS(), file);
    try {
      const record = JSON.parse(fs.readFileSync(journal, "utf8")) as SweepHeadLockRecord;
      if (!record.owner || !Number.isSafeInteger(record.owner.pid) || record.owner.pid <= 0
        || (record.owner.startIdentity !== null && typeof record.owner.startIdentity !== "string") || !Array.isArray(record.locks)
        || record.locks.some(lock => !path.isAbsolute(lock.file) || !path.isAbsolute(lock.prepared)
          || !lock.file.endsWith(".lock") || path.dirname(lock.file) !== path.dirname(lock.prepared)
          || !path.basename(lock.prepared).startsWith(".delegatus-sweep-") || !/^\d+$/.test(lock.dev) || !/^\d+$/.test(lock.ino)))
        throw new Error("invalid lock record");
      if (processIdentityProvenDead(record.owner)) releaseRecordedHeadLocks(record, journal, accessible);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push("HEAD lock recovery: a record could not be released");
    }
  }
}

/** Git commits and ref updates honor these locks. Prepare an inode and record
    it durably BEFORE linking it at Git's lock name, covering a crash at every
    point between acquisition and removal without claiming somebody else's lock. */
export function lockCheckoutHead(directory: string, accessible: (directory: string) => string, errors: string[]): (() => void) | null {
  const journal = path.join(HEAD_LOCK_RECORDS(), `${randomUUID()}.json`);
  const record: SweepHeadLockRecord = { owner: captureProcessIdentity(process.pid), locks: [] };
  const release = () => {
    if (!record.locks.length) return;
    try { releaseRecordedHeadLocks(record, journal, accessible); }
    catch { errors.push("HEAD lock release: recorded locks await recovery"); }
  };
  try {
    const pointer = fs.readFileSync(path.join(accessible(directory), ".git"), "utf8").trim();
    if (!pointer.startsWith("gitdir: ")) return null;
    const metadata = path.resolve(directory, pointer.slice(8));
    const common = path.resolve(metadata, fs.readFileSync(accessible(path.join(metadata, "commondir")), "utf8").trim());
    if (fs.existsSync(accessible(path.join(common, "reftable")))) return null;
    const claim = (file: string) => {
      const prepared = path.join(path.dirname(file), `.delegatus-sweep-${randomUUID()}`);
      const reached = accessible(file);
      const preparedPath = accessible(prepared);
      const hostNamespace = reached === file ? undefined : headLockViewNamespace(file, reached);
      fs.mkdirSync(path.dirname(reached), { recursive: true });
      const fd = fs.openSync(preparedPath, "wx", 0o600);
      try {
        fs.fsyncSync(fd);
        const stat = fs.fstatSync(fd, { bigint: true });
        record.locks.push({ file, prepared, dev: String(stat.dev), ino: String(stat.ino), ...(hostNamespace ? { hostNamespace } : {}) });
      } finally { fs.closeSync(fd); }
      writeJsonDurably(journal, record);
      fs.linkSync(preparedPath, reached); // Atomic exclusive claim; an existing Git lock stays.
      // Retain the prepared hard link so a replaced Git lock cannot recycle
      // our recorded inode before recovery verifies it.
      fsyncPath(path.dirname(reached));
    };
    claim(path.join(metadata, "HEAD.lock"));
    let value = fs.readFileSync(accessible(path.join(metadata, "HEAD")), "utf8").trim();
    for (let depth = 0; value.startsWith("ref: "); depth++) {
      const ref = value.slice(5);
      if (depth >= 8 || !ref.startsWith("refs/heads/") || ref.split("/").some(part => !part || part === "." || part === "..") || /[\\\s]/.test(ref)) throw new Error("unsupported HEAD reference");
      claim(path.join(common, `${ref}.lock`));
      try { value = fs.readFileSync(accessible(path.join(common, ref)), "utf8").trim(); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; value = "packed"; }
    }
    return release;
  } catch { release(); return null; }
}

/** Tracked files must stay unchanged through the final asynchronous reads.
    Inode and nanosecond change times also detect writes with restored mtime. */
function trackedSnapshot(worktree: string, inventory: string, allowMissing = false): Map<string, string> | null {
  if (inventory && !inventory.endsWith("\0")) return null;
  const snapshot = new Map<string, string>();
  try {
    for (const file of inventory.split("\0").filter(Boolean)) {
      if (snapshot.size >= MEASURE_ENTRY_LIMIT) return null;
      let stat;
      try { stat = fs.lstatSync(path.join(worktree, file), { bigint: true }); }
      catch (error) {
        if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") { snapshot.set(file, "missing"); continue; }
        throw error;
      }
      snapshot.set(file, `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`);
    }
    return snapshot;
  } catch { return null; }
}

function sameTrackedFiles(before: Map<string, string> | null, after: Map<string, string> | null): boolean {
  return before !== null && after !== null && before.size === after.size
    && [...before].every(([file, identity]) => after.get(file) === identity);
}

/** Status can precede the arrival of a new ignored file. Inventory the
    filesystem after the last asynchronous read; unknown contents stay. */
function freshIgnored(worktree: string, tracked: string): string[] {
  const files = new Set(tracked.split("\0").filter(Boolean));
  const directories = new Set<string>();
  for (const file of files) {
    const parts = file.split("/");
    for (let depth = 1; depth < parts.length; depth++) directories.add(parts.slice(0, depth).join("/"));
  }
  const pending = [""];
  let visited = 0;
  try {
    while (pending.length) {
      const relative = pending.pop()!;
      for (const entry of fs.readdirSync(path.join(worktree, relative), { withFileTypes: true })) {
        if (++visited > MEASURE_ENTRY_LIMIT) return ["inspection limit"];
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        if (name === ".git" || files.has(name)) continue;
        if (entry.isDirectory() && directories.has(name)) pending.push(name);
        else if (!disposableIgnored(worktree, name)) return [name];
      }
    }
    return [];
  } catch { return ["unreadable contents"]; }
}

/** Hands each row out once, so a loop that failed on one goes on with the next. */
function* drain<T>(queue: T[]): Generator<T> { while (queue.length) yield queue.shift()!; }

/** One sweep. Never throws for one worktree; its failure is kept with a reason. */
export async function sweepMergedWorktrees(ports: WorktreeSweepPorts): Promise<WorktreeSweepReport> {
  try { return await sweepMergedWorktreesWithRoots(ports); }
  finally { await ports.close?.(); }
}

async function sweepMergedWorktreesWithRoots(ports: WorktreeSweepPorts): Promise<WorktreeSweepReport> {
  const now = ports.now ?? Date.now;
  const accessible = ports.accessiblePath ?? ((directory: string) => directory);
  const measure = ports.measure ?? ((directory: string) => exclusiveBytes(accessible(directory), [], new Set(),
    { entries: Number.POSITIVE_INFINITY, check: () => { if (ports.pause?.()) throw new SweepWalkDeferred("memory"); },
      // A removal never proceeds on a partial walk, even if a retry would succeed.
      unreadable: code => { throw new IncompleteMeasurement(code); } }));
  const maxRemovals = ports.maxRemovals ?? MAX_REMOVALS_PER_SWEEP;
  const dryRun = ports.mode === "dry-run";
  const inspect = (directory: string, git = false, afterQuarantine = false, quietMs = QUIET_FLOOR_MS): WorktreeKeptReason | null => {
    try {
      const result = (ports.inspect ?? inspectTree)(accessible(directory), { git, threshold: now() - quietMs,
        mounts: (ports.mountPoints ? ports.mountPoints(directory) : mountPointsUnder(accessible(directory))), ignoreRootCtime: afterQuarantine,
        checkpoint: ports.pause });
      if (result.interrupted) throw new SweepWalkDeferred("memory");
      recentWritesDue = result.newestMs + quietMs;
      // This walk asks for no socket hold; one would mean a possible listener.
      const hold = result.hold === "git-checkout" || result.hold === "evidence" ? "ignored-files"
        : result.hold === "socket" ? "in-use" : result.hold;
      return hold ?? (now() - result.newestMs < quietMs ? "recent-writes" : null);
    } catch (error) { if (error instanceof SweepWalkDeferred) throw error; return "unreadable-tree"; }
  };
  const intentsDir = statePath("worktree-sweep-removals");
  fs.mkdirSync(intentsDir, { recursive: true });
  type RemovalIntent = { path: string; root: string; head: string; preservation: string; at: string };
  const intentFile = (directory: string) => path.join(intentsDir, createHash("sha256").update(directory).digest("hex") + ".json");
  const readIntent = (directory: string): RemovalIntent | null => {
    try { return JSON.parse(fs.readFileSync(intentFile(directory), "utf8")); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : { path: "", root: "", head: "", preservation: "", at: "" }; }
  };
  const plan = new DeletionPlan("worktree-sweep", { mode: ports.mode, now });
  const report: WorktreeSweepReport = {
    at: new Date(now()).toISOString(),
    mode: ports.mode,
    plan: { pass: plan.pass, run: plan.run },
    repositories: [],
    removed: [],
    removedBytes: 0,
    trimmed: [],
    trimmedBytes: 0,
    kept: [],
    keptCounts: {},
    keptBytes: {},
    errors: [],
  };
  if (!dryRun) recoverCheckoutHeadLocks(accessible, report.errors);
  /** When each path visited in this slice should be visited again even with
      no registration change. Advisory scheduling only; never proof. */
  const dueAt = new Map<string, number>();
  let recentWritesDue: number | undefined;
  /** `retryBy`: a failed read or a transient refusal. The next hourly sweep
      rechecks the row, or the earlier time its verdict can change. */
  const keep = (kept: WorktreeKept, retryBy?: number, observed = true) => {
    if (observed) kept.observedAt = new Date(now()).toISOString();
    if (kept.reason === "recent-writes" && recentWritesDue !== undefined) dueAt.set(kept.path, recentWritesDue);
    // Live holders leave no registration trace; the next hourly sweep rechecks
    // them so the retention clock starts when they let go.
    else if (retryBy !== undefined || RETRIED_REASONS.has(kept.reason))
      dueAt.set(kept.path, Math.min(now() + WORKTREE_SWEEP_INTERVAL_MS, retryBy ?? NEXT_SWEEP));
    else if (kept.reason !== "retention") dueAt.delete(kept.path);
    /* Activity restarts the retention clock. */
    if (BUSY_REASONS.has(kept.reason)
      && !(kept.reason === "live-conversation" && kept.detail === "owner proof deferred by per-pass budget"))
      delete kept.firstSettledAt;
    report.kept.push(kept);
    report.keptCounts[kept.reason] = (report.keptCounts[kept.reason] ?? 0) + 1;
  };
  const previouslyKept = new Map((ports.previous?.kept ?? []).map(kept => [kept.path, kept] as const));
  const tempRoots = (ports.tempRoots ?? []).filter(Boolean).map((root) => path.resolve(root));
  const resolve = (entry: string) => path.resolve(entry);
  const physicalPaths = new Map<string, string>();
  const physical = (entry: string) => {
    let result = physicalPaths.get(entry);
    if (result === undefined) { result = resolvePhysicalPath(accessible(entry)); physicalPaths.set(entry, result); }
    return result;
  };
  // Fresh guard reads must resolve aliases again after asynchronous work.
  const freshPaths = () => physicalPaths.clear();
  const paths = (entries: readonly string[]) => [...new Set([...new Set(entries)].flatMap(entry => [resolve(entry), physical(entry)]))];
  const staleTerminal = (owner: SweptPipeline) => SETTLED_STATES.has(owner.state)
    && sweepTerminalTime([owner]) > 0 && now() - sweepTerminalTime([owner]) >= FINISHED_WORKTREE_RETENTION_MS;
  const holdsCheckout = (owner: SweptPipeline) => pipelineHoldsCheckout(owner) && !staleTerminal(owner);
  const currentPipelines = ports.currentPipelines ?? (() => ports.pipelines);
  // The live list omits archived lanes. Preserve their settled ownership,
  // letting fresh live entries override the initial snapshot by id.
  const ownershipPipelines = () => [...new Map([...ports.pipelines, ...currentPipelines()].map((pipeline) => [pipeline.id, pipeline])).values()];
  /** What a live pipeline, process or conversation holds right now. An open
      pipeline needs its own checkout and the repository it runs git in. */
  const readGuards = (directory?: string) => {
    freshPaths();
    const scan = ports.scan();
    const conversationStatus = directory === undefined ? ports.conversationCwds() : ports.conversationCwds(paths([directory]));
    const conversationCwds = isConversationCwdStatus(conversationStatus) ? conversationStatus.held : conversationStatus;
    const deferredConversationCwds = isConversationCwdStatus(conversationStatus) ? conversationStatus.deferred : [];
    return {
      open: paths(ownershipPipelines().filter(holdsCheckout)
        .flatMap(pipeline => [pipeline.worktreeDir, pipeline.repoDir].filter(Boolean))),
      conversations: paths(conversationCwds),
      deferredConversations: paths(deferredConversationCwds),
      scan: { ...scan, processes: scan.processes.map(process => ({ ...process, paths: paths(process.paths) })) },
    };
  };
  const heldBy = (guards: ReturnType<typeof readGuards>, directory: string, branch: string | null = null): WorktreeKept | null => {
    // The protected-path list, read again at every guard read.
    const protectedHold = plan.hold(directory) ?? (accessible(directory) !== directory ? plan.hold(accessible(directory)) : null);
    if (protectedHold) return { path: directory, reason: "skipped-protected", detail: skippedProtectedReason(protectedHold) };
    const destinations = paths([directory]);
    const holds = (candidate: string) => destinations.some(destination => inside(candidate, destination));
    if (guards.open.some(holds)) return { path: directory, reason: "open-pipeline" };
    const batch = mergeBatchOwnership(directory, branch, guards.scan, accessible);
    if (batch.hold) return { path: directory, reason: "in-use", detail: batch.hold };
    for (const process of guards.scan.processes) {
      if (process.paths.some(holds)) return { path: directory, reason: "in-use", detail: `pid ${process.pid}` };
    }
    if (guards.conversations.some(holds)) return { path: directory, reason: "live-conversation" };
    if (guards.deferredConversations.some(holds))
      return { path: directory, reason: "live-conversation", detail: "owner proof deferred by per-pass budget" };
    return null;
  };
  /* The first read skips what is plainly busy; each removal reads them again.
     A read naming a checkout asks about the conversations inside it alone; the
     last one before a removal reads every conversation, so one that reaches
     the checkout through another path still holds it. */
  const initial = readGuards();
  const ownersAtStart = ownershipPipelines();
  const ownerIndexes = new WeakMap<readonly SweptPipeline[], Map<string, SweptPipeline[]>>();
  const ownersOf = (pipelines: readonly SweptPipeline[], worktree: string) => {
    let index = ownerIndexes.get(pipelines);
    if (!index) {
      index = new Map();
      for (const pipeline of pipelines) if (pipeline.worktreeDir) {
        for (const key of new Set([resolve(pipeline.worktreeDir), physical(pipeline.worktreeDir)])) {
          const rows = index.get(key) ?? []; rows.push(pipeline); index.set(key, rows);
        }
      }
      ownerIndexes.set(pipelines, index);
    }
    return [...new Set([...(index.get(resolve(worktree)) ?? []), ...(index.get(physical(worktree)) ?? [])])];
  };
  const budgetClock = ports.monotonicNow ?? (() => performance.now());
  const candidateLimit = Math.max(1, ports.maxCandidates ?? 16);
  const timeBudget = Math.max(1, ports.timeBudgetMs ?? 1000);
  const minimum = Math.min(candidateLimit, Math.max(1, ports.minCandidates ?? 4));
  /* Registration discovery is outside the slice clock. Even a slow forge
     or candidate must leave a small minimum of progress in each slice. */
  let started: number | undefined;
  const spent = () => {
    if (progress.paused || ports.pause?.()) { progress.paused = true; return true; }
    return progress.visited >= minimum && started !== undefined && budgetClock() - started >= timeBudget;
  };
  const priorProgress = ports.previous?.mode === ports.mode ? ports.previous.progress : undefined;
  const progress: NonNullable<WorktreeSweepReport["progress"]> = { cursor: priorProgress?.cursor ?? "", pending: [] as string[],
    cursors: { ...priorProgress?.cursors }, repositoryCursor: priorProgress?.repositoryCursor,
    fingerprints: {} as Record<string, string>, processed: priorProgress?.complete === false ? { ...priorProgress.processed } : {},
    roots: priorProgress?.complete === false ? { ...priorProgress.roots } : {},
    visited: 0, complete: true };
  const pass = priorProgress?.complete === false && priorProgress.pass ? { ...priorProgress.pass }
    : { startedAt: report.at, slices: 0, visited: 0, discoveryMs: 0, freedBytes: 0 };
  progress.pass = pass;
  report.progress = progress;
  const pending = new Set(priorProgress?.pending ?? []);
  const visited = new Set<string>();
  const discovered = new Set<string>();
  const repositoryByCheckout = new Map<string, string>();
  const selected = new Set<string>();
  ports.phase?.("discovery");

  /* A project registered at a linked checkout, or inside one, is its root. */
  const projectRoots = paths((ports.repositories ?? []).filter(Boolean));
  const inputs = [...new Set([...ports.pipelines.map(pipeline => pipeline.repoDir), ...(ports.repositories ?? [])])].filter(Boolean).sort();
  const discoveryStart = budgetClock();
  const discover = async (observe?: (roots: readonly string[]) => void): Promise<SweepInventory> => {
    const roots = new Set<string>();
    for (const candidate of inputs) {
      if (ports.pause?.()) throw new SweepWalkDeferred("memory");
      if (!fs.existsSync(candidate)) continue;
      let root = progress.roots![candidate];
      if (root === undefined) {
        root = progress.roots![candidate] = await mainRoot(ports.git, candidate);
        if (ports.pause?.()) throw new SweepWalkDeferred("memory");
      }
      if (root) roots.add(root);
    }
    observe?.([...roots].sort());
    const inventory: SweepInventory = [];
    for (const root of [...roots].sort()) {
      if (ports.pause?.()) throw new SweepWalkDeferred("memory");
      const listing = await ports.git(["worktree", "list", "--porcelain", "-z"], root);
      if (ports.pause?.()) throw new SweepWalkDeferred("memory");
      if (listing.code !== 0) {
        report.errors.push(`${root}: git worktree list: ${(listing.stderr || listing.stdout).trim()}`);
        inventory.push({ root, listed: [], failed: true });
        continue;
      }
      inventory.push({ root, listed: parseWorktreeList(listing.stdout).filter(entry => !entry.bare) });
    }
    return inventory;
  };
  const inventory = ports.discovery
    ? await ports.discovery.read(inputs, priorProgress?.complete === false, discover, () => !!ports.pause?.())
    : await discover();
  const sliceDiscoveryMs = budgetClock() - discoveryStart;
  const roots = new Map(inventory.map(row => [row.root, row.root]));
  report.repositories = [...roots.keys()];
  const rootCursor = priorProgress?.repositoryCursor ?? "";
  const rootOrder = inventory.filter(row => row.root > rootCursor).concat(inventory.filter(row => row.root <= rootCursor));
  // Discovery finishes before the selection clock starts. Continuations reuse
  // registrations, while current guards and every destructive proof stay fresh.
  started = budgetClock();
  const checksStart = started;
  // The checkout whose inspection ended the previous helper sits this pass out.
  const interrupted = ports.inFlight?.read() ?? null;
  for (const { root, listed } of rootOrder) {
    const [main, ...linked] = listed;
    if (!main || linked.length === 0) continue;
    const mainPath = resolve(main.path);
    /** The commits this repository's remotes advertise as branch and tag tips,
        read afresh for each preservation proof; null
        when no remote answered. */
    const remoteTips = async () => {
      const remotes = await ports.git(["remote"], root);
      if (remotes.code !== 0) return null;
      const tips = new Set<string>();
      let answered = false;
      for (const name of remotes.stdout.split("\n").map((line) => line.trim()).filter(Boolean)) {
        const url = await ports.git(["remote", "get-url", name], root);
        // Another path on this machine is no proof against losing local work.
        if (url.code !== 0 || !networkRemote(url.stdout.trim())) continue;
        const refs = await ports.git(["ls-remote", "--heads", "--tags", "--", name], root);
        if (refs.code !== 0) continue;
        answered = true;
        for (const line of refs.stdout.split("\n")) {
          const oid = line.split(/\s+/)[0] ?? "";
          if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(oid)) tips.add(oid);
        }
      }
      return answered ? [...tips] : null;
    };
    /* Screening reads the advertised tips once per pass; a proof before
       removal reads them again. */
    let screenTips: Promise<string[] | null> | null = null;
    /** Every commit reachable from `commit` is reachable from an advertised
        tip held locally. A tip this clone never fetched proves nothing. */
    const onRemote = async (commit: string, fresh: boolean): Promise<boolean | null> => {
      const tips = await (fresh ? remoteTips() : (screenTips ??= remoteTips()));
      if (tips === null) return null;
      if (tips.length === 0) return false;
      const outside = await ports.git(["rev-list", "--ignore-missing", "--max-count=1", commit, "--not", ...tips], root);
      return outside.code === 0 && outside.stdout.trim() === "";
    };
    /* Nested worktrees first, so an outer one they emptied can go in the same sweep. */
    const remaining = new Set(linked.map((entry) => resolve(entry.path)));
    const ordered = [...linked].sort((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path));
    for (const entry of ordered) {
      const directory = resolve(entry.path);
      discovered.add(directory);
      repositoryByCheckout.set(directory, root);
      const owners = ownersOf(ownersAtStart, directory);
      const fingerprint = JSON.stringify([entry.head, entry.branch, entry.locked, entry.prunable,
        owners.map(owner => [owner.id, owner.state, pipelineHoldsCheckout(owner), sweepTerminalTime([owner])]),
        heldBy(initial, directory, entry.branch)]);
      progress.fingerprints[directory] = fingerprint;
      if (directory === interrupted) progress.processed![directory] = fingerprint;
      const due = priorProgress?.due?.[directory];
      const processed = progress.processed?.[directory] === fingerprint;
      const previous = previouslyKept.get(directory);
      // Dry-run removals and protected project roots have no kept row. Their
      // pass clock still prevents re-enqueueing them in every continuation.
      const observed = Date.parse(previous?.observedAt ?? priorProgress?.pass?.startedAt ?? ports.previous?.at ?? "");
      if (processed) pending.delete(directory);
      else if (priorProgress?.fingerprints?.[directory] !== fingerprint || previous?.reason === "deferred"
        || !Number.isFinite(observed) || now() < observed
        || (typeof due === "number" ? due <= now() : now() - observed >= WORKTREE_SWEEP_INTERVAL_MS)) pending.add(directory);
    }
    // Once the slice is spent, later repositories are only fingerprinted:
    // their merged pull requests (possibly a gh call) wait for their turn.
    if (progress.visited >= candidateLimit || spent()) continue;
    if (!ordered.some(entry => pending.has(resolve(entry.path)))) continue;
    const remote = await ports.git(["remote", "get-url", "origin"], root);
    const repository = remote.code === 0 ? githubRepositoryOfRemote(remote.stdout.trim()) : null;
    const merged = repository ? await ports.mergedPullRequests(repository) : [];
    const byHead = new Map<string, MergedPullRequest[]>();
    const byNumber = new Map<number, MergedPullRequest>();
    for (const pr of merged ?? []) {
      byNumber.set(pr.number, pr);
      const list = byHead.get(pr.headRefName) ?? [];
      list.push(pr);
      byHead.set(pr.headRefName, list);
    }
    // Reserve at most half the guaranteed minimum for dirty paths. The fair
    // cursor advances even if those paths keep changing and exhaust the clock.
    // Nested registrations remain guards even when deferred.
    const fairPool = ordered.filter(entry => pending.has(resolve(entry.path))).sort((left, right) => resolve(left.path) < resolve(right.path) ? -1 : resolve(left.path) === resolve(right.path) ? 0 : 1);
    const fairCursor = progress.cursors?.[root] ?? "";
    const fair = fairPool.filter(entry => resolve(entry.path) > fairCursor)
      .concat(fairPool.filter(entry => resolve(entry.path) <= fairCursor));
    const dirty = ordered.filter(entry => pending.has(resolve(entry.path))).slice(0, Math.floor(minimum / 2));
    const candidates = [...new Set([...dirty, ...fair])];
    // This slice's deletion plan: the checkouts it may remove or trim,
    // recorded before any of them is touched.
    plan.admit(candidates.map(entry => resolve(entry.path)));
    /* A memory pause inside one candidate's proof keeps that candidate queued
       and ends the slice here, so the report records the cursor and what this
       slice already did. Discarding the slice instead restarted it from the
       same cursor and hit the same pause again. */
    let inFlight: { directory: string; cursor: string; rootCursor?: string; repositoryCursor?: string; dirty: boolean } | undefined;
    const queue = [...candidates];
    while (queue.length) try {
    for (const entry of drain(queue)) {
      if (progress.visited >= candidateLimit || spent()) { queue.length = 0; break; }
      started ??= budgetClock();
      const directory = resolve(entry.path);
      inFlight = { directory, cursor: progress.cursor, rootCursor: progress.cursors![root], repositoryCursor: progress.repositoryCursor, dirty: dirty.includes(entry) };
      progress.visited++;
      progress.repositoryCursor = root;
      if (!dirty.includes(entry)) {
        progress.cursor = directory;
        progress.cursors![root] = directory;
      }
      visited.add(directory); selected.add(directory); pending.delete(directory); dueAt.delete(directory);
      progress.processed![directory] = progress.fingerprints[directory]!;
      ports.inFlight?.note(directory);
      ports.phase?.("candidate", directory);
      await yieldToRuntime();
      const worktree = resolve(entry.path);
      const owners = ownersOf(ownersAtStart, worktree);
      const batch = mergeBatchOwnership(worktree, entry.branch, initial.scan, accessible);
      const pipelineId = owners[0]?.id;
      if (worktree === mainPath || roots.has(worktree) || projectRoots.some((project) => inside(project, worktree))) continue;
      if (owners.length === 0 && selfUpdateRelease(worktree)) {
        keep({ path: worktree, reason: "self-update-release" });
        continue;
      }
      /* A finished lane, or a role's temp checkout nobody owns, follows the
         retention rule; a checkout the operator made by hand never does. */
      const finished = owners.length > 0 ? !owners.some(holdsCheckout) : batch.owned || tempRoots.some((temp) =>
        inside(worktree, temp) && isOwnedTempName(path.relative(temp, worktree).split(path.sep)[0] ?? ""));
      /* A lane's own terminal time dates it on the first pass; otherwise the
         first sweep that saw it settled starts the clock. */
      const terminal = sweepTerminalTime(owners);
      const previous = previouslyKept.get(worktree);
      const terminalAt = terminal ? new Date(terminal).toISOString() : report.at;
      const firstSettledAt = finished ? previous?.firstSettledAt
        ?? (previous && BUSY_REASONS.has(previous.reason) ? report.at : terminalAt) : undefined;
      const settledSince = Math.max(terminal, Date.parse(firstSettledAt ?? report.at));
      const retained = finished && now() - settledSince >= FINISHED_WORKTREE_RETENTION_MS;
      /* Only a pipeline lane takes the hour; role and merge-batch checkouts
         keep the four days. */
      const hourLane = finished && owners.length > 0 && !batch.owned;
      const base = { path: worktree, ...(pipelineId ? { pipelineId } : {}), ...(firstSettledAt ? { firstSettledAt } : {}) };
      const iso = (at: number) => new Date(at).toISOString();
      const retentionDetail = (settled: number, why?: string) => {
        const hour = !why && hourLane && now() - settled < PUSHED_WORKTREE_RETENTION_MS;
        // The earliest time this retention row can change verdict.
        dueAt.set(worktree, settled + (hour ? PUSHED_WORKTREE_RETENTION_MS : FINISHED_WORKTREE_RETENTION_MS));
        return why ? `eligible after ${iso(settled + FINISHED_WORKTREE_RETENTION_MS)}; ${why}`
          : hour ? `eligible after ${iso(settled + PUSHED_WORKTREE_RETENTION_MS)} when clean with every commit on a remote, otherwise after ${iso(settled + FINISHED_WORKTREE_RETENTION_MS)}`
            : `eligible after ${iso(settled + FINISHED_WORKTREE_RETENTION_MS)}`;
      };
      const unproven = (remote: boolean | null) => remote === null ? "no remote of the repository answered" : "a commit of HEAD is in no ref a remote advertises";
      if (initial.open.some((open) => inside(open, worktree))) {
        keep({ ...base, reason: "open-pipeline" });
        continue;
      }
      if (entry.locked) {
        keep({ ...base, reason: "locked" });
        continue;
      }
      if (entry.prunable || !fs.existsSync(accessible(worktree))) {
        keep({ ...base, reason: "missing" });
        continue;
      }
      // Activity also resets retention while a checkout is still young or
      // has no matching PR. It must be observed before either early return.
      const busy = heldBy(initial, worktree, entry.branch);
      if (busy) {
        keep({ ...busy, ...base });
        continue;
      }
      /* By default only a checkout with a record of Delegatus creating it. */
      if (!ports.foreign && owners.length === 0 && !batch.recorded
        && !readWorktreeProvenance(worktree, { commonDir: path.join(root, ".git"), accessible })) {
        keep({ ...base, reason: "not-created-by-delegatus", detail: NOT_CREATED_DETAIL });
        continue;
      }
      const retireBackedUp = async (force = false): Promise<boolean> => {
        if (!(owners.length > 0 && owners.every(staleTerminal))) return false;
        const nested = [...remaining].find(other => other !== worktree && inside(other, worktree));
        if (nested) { keep({ ...base, reason: "holds-worktree", detail: nested }); return true; }
        const quiet = inspect(worktree);
        if (quiet) { keep({ ...base, reason: quiet }); return true; }
        const status = await ports.git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"], worktree);
        if (status.code !== 0) { keep({ ...base, reason: "uncommitted", detail: `git status failed: ${status.stderr}` }, NEXT_SWEEP); return true; }
        const ignored = keptIgnored(accessible(worktree), classifyStatus(status.stdout, true).ignored);
        if (!force && owners.every(ownerActivitySettled)
          && classifyStatus(status.stdout, true).changed.length === 0 && ignored.length === 0) return false;
        if (report.removed.length >= maxRemovals) { keep({ ...base, reason: "deferred" }); return true; }
        const bytes = await measure(worktree);
        const guard = (last = false) => plan.allows(worktree) && !heldBy(last ? readGuards() : readGuards(worktree), worktree, entry.branch)
          && ownersOf(ownershipPipelines(), worktree).length === owners.length
          && owners.every(owner => ownersOf(ownershipPipelines(), worktree).some(current => current.id === owner.id))
          && ownersOf(ownershipPipelines(), worktree).every(staleTerminal) && !inspect(worktree);
        if (!guard()) { keep({ ...base, reason: "in-use" }); return true; }
        if (dryRun) { keep({ ...base, reason: "retention", detail: "requires verified backup before removal" }); return true; }
        const unlock = lockCheckoutHead(worktree, accessible, report.errors);
        if (!unlock) { keep({ ...base, reason: "locked" }); return true; }
        let backup: Awaited<ReturnType<typeof backupWorktree>> | undefined;
        // Runner output is written again by the next run. It stays evidence
        // only where something names it: a recorded check whose root holds
        // the file, or a record that writes its path, one of its directories
        // or its report's entry page. The records read are the lanes that own
        // this checkout and every board task, bridge report, done item and
        // lane record that contains one of those lanes' ids or this
        // checkout's path. When they cannot be read, every capture is linked.
        let mentions: RunnerOutputMentions | null | undefined, recorded: string[] | undefined;
        const regenerable = (relative: string) => {
          const output = runnerOutputPath(relative.split(path.sep).join("/"));
          if (!output) return false;
          const file = path.join(worktree, relative);
          recorded ??= (ports.recordedRoots?.() ?? []).map(root => path.resolve(root));
          if (recorded.some(root => inside(file, root) && (inside(root, worktree) || inside(worktree, root)))) return false;
          if (mentions === undefined) {
            try {
              const lanes = ownersOf(ownershipPipelines(), worktree);
              const needles = [...new Set([...lanes.map(lane => lane.id), worktree, accessible(worktree)])].map(needle => JSON.stringify(needle).slice(1, -1));
              mentions = runnerOutputMentions([...lanes.map(lane => JSON.stringify(lane)), ...(ports.linkRecords?.(needles) ?? [])]);
            } catch { mentions = null; }
          }
          return mentions !== null && !runnerOutputLinked(mentions, output);
        };
        try {
          if (accessible(worktree) !== worktree) throw new Error("backup filesystem view unavailable");
          backup = await backupWorktree({ directory: worktree, pipelineId: owners[0]!.id, head: entry.head!,
            branch: entry.branch, ignored: classifyStatus(status.stdout, true).ignored,
            disposable: relative => disposableIgnored(worktree, relative.split(path.sep).join("/")), regenerable, guard: () => guard() });
          const listing = await ports.git(["worktree", "list", "--porcelain", "-z"], root);
          const current = parseWorktreeList(listing.stdout);
          const row = current.find(row => resolve(row.path) === worktree);
          if (listing.code !== 0 || !row || row.locked || row.prunable || row.head !== entry.head
            || current.some(row => resolve(row.path) !== worktree && inside(resolve(row.path), worktree)))
            throw new Error("worktree registration changed after backup");
          const statusNow = await ports.git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"], worktree);
          if (statusNow.code !== 0 || statusNow.stdout !== status.stdout || !await backup.verify()
            || !guard(true) || !ports.recordResolution(worktree)) throw new Error("worktree changed after backup");
          const removed = await ports.git(["worktree", "remove", "--force", worktree], root);
          if (removed.code !== 0) throw new Error(removed.stderr || "backed-up worktree removal failed");
          remaining.delete(worktree);
          report.removed.push({ ...base, bytes, pr: null, preservation: "backup", branch: entry.branch });
          report.removedBytes += bytes;
        } catch (error) {
          keep({ ...base, reason: "uncommitted", detail: `backup retained checkout: ${String(error)}` }, NEXT_SWEEP);
        } finally { backup?.close(); unlock(); }
        return true;
      };
      if (await retireBackedUp()) continue;
      /* A lane past its hour is screened against the advertised refs. */
      const screened = hourLane && now() - settledSince >= PUSHED_WORKTREE_RETENTION_MS
        ? entry.head ? await onRemote(entry.head, false) : false : undefined;
      const pushed = screened === true;
      /* Past retention the remote proof stands without the forge. */
      if (repository && merged === null && !retained && !pushed) {
        // The forge can answer again, and the remote proof stands without it
        // once the lane's hour (or four days) ends.
        const retentionEnd = !finished ? NEXT_SWEEP
          : settledSince + (hourLane && now() - settledSince < PUSHED_WORKTREE_RETENTION_MS ? PUSHED_WORKTREE_RETENTION_MS : FINISHED_WORKTREE_RETENTION_MS);
        keep({ ...base, reason: "forge-unavailable", detail: `${repository}: neither the forge cache nor gh listed its merged pull requests` }, retentionEnd);
        continue;
      }
      const candidates = pipelinePrCandidates(owners);
      if (entry.branch) candidates.heads.add(entry.branch);
      const prs = new Map<number, MergedPullRequest>();
      for (const head of candidates.heads) for (const pr of byHead.get(head) ?? []) prs.set(pr.number, pr);
      for (const number of candidates.numbers) {
        const pr = byNumber.get(number);
        if (pr) prs.set(pr.number, pr);
      }
      if ((prs.size === 0 || batch.owned) && !retained && !pushed) {
        keep(finished
          ? { ...base, reason: "retention", detail: retentionDetail(settledSince, screened === undefined ? undefined : unproven(screened)) }
          : { ...base, reason: "no-merged-pr", ...(repository ? {} : { detail: "no GitHub origin" }) });
        continue;
      }
      const nested = [...remaining].find((other) => other !== worktree && inside(other, worktree));
      if (nested) {
        keep({ ...base, reason: "holds-worktree", detail: nested });
        continue;
      }
      const quiet = inspect(worktree, false, false, pushed ? PUSHED_WORKTREE_RETENTION_MS : QUIET_FLOOR_MS);
      if (quiet) { keep({ ...base, reason: quiet }); continue; }
      const resume = readIntent(worktree);
      const status = await ports.git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"], worktree);
      if (status.code !== 0) {
        keep({ ...base, reason: "uncommitted", detail: `git status failed: ${(status.stderr || "").trim()}` }, NEXT_SWEEP);
        continue;
      }
      const classified = classifyStatus(status.stdout, true);
      const changed = classified.changed;
      /* An ignored container a nested worktree removed earlier in this sweep
         left empty holds nothing. */
      const ignored = keptIgnored(accessible(worktree), classified.ignored);
      const onlyDeletions = (output: string) => output.split("\0").filter(Boolean).every(row => row.startsWith("!! ") || /^( D|D ) /.test(row));
      const resuming = resume?.path === worktree && resume.root === root && resume.head === entry.head
        && onlyDeletions(status.stdout);
      if (resume && !resuming) { keep({ ...base, reason: "interrupted-removal" }); continue; }
      if (changed.length > 0 && !resuming) {
        keep({ ...base, reason: "uncommitted", detail: `${changed.length} path(s)` });
        continue;
      }
      if (ignored.length > 0) {
        keep({ ...base, reason: "ignored-files", detail: ignored.slice(0, 5).join(", ") + (ignored.length > 5 ? `, … ${ignored.length - 5} more` : "") });
        continue;
      }
      type Preservation = "merged-pr" | "remote-ref";
      /** How long the lane must have been settled for this preservation. */
      const retentionFor = (preservation: Preservation) => preservation === "remote-ref" ? hourLane ? PUSHED_WORKTREE_RETENTION_MS : FINISHED_WORKTREE_RETENTION_MS
        : pushed ? PUSHED_WORKTREE_RETENTION_MS : retained ? FINISHED_WORKTREE_RETENTION_MS : 0;
      /** The merged PR whose head contains what the checkout has checked out
          now, or why none does. `fresh` reads the advertised refs again. */
      const prove = async (fresh: boolean): Promise<{ pr: MergedPullRequest | null; head: string; preservation: Preservation; branch: string | null } | WorktreeKept> => {
        const current = await checkedOut(ports.git, worktree);
        if (!current) return { ...base, reason: "unmerged-commits", detail: HEAD_UNREADABLE };
        const freshOwners = ownersOf(ownershipPipelines(), worktree);
        const aged = retained || pushed;
        if (aged && freshOwners.some(holdsCheckout)) return { ...base, reason: "open-pipeline" };
        const freshSettled = Math.max(settledSince, sweepTerminalTime(freshOwners));
        const settledFor = (ms: number) => now() - freshSettled >= ms;
        const held = (why?: string): WorktreeKept => ({ ...base, firstSettledAt: iso(freshSettled), reason: "retention", detail: retentionDetail(freshSettled, why) });
        /* A lane that ran and settled again since the pass began waits anew. */
        const proven = (preservation: Preservation, pr: MergedPullRequest | null) => !aged || settledFor(retentionFor(preservation))
          ? { pr, head: current.head, preservation, branch: current.branch } : held();
        let known = false;
        for (const pr of [...prs.values()].sort((a, b) => b.number - a.number)) {
          const present = await ports.git(["cat-file", "-e", `${pr.headRefOid}^{commit}`], root);
          if (present.code !== 0) continue;
          known = true;
          const ancestor = await ports.git(["merge-base", "--is-ancestor", current.head, pr.headRefOid], root);
          if (ancestor.code === 0) return proven("merged-pr", pr);
        }
        if (aged) {
          const remote = await onRemote(current.head, fresh);
          if (remote) return proven("remote-ref", null);
          if (!settledFor(FINISHED_WORKTREE_RETENTION_MS) && (retained || prs.size === 0)) return held(unproven(remote));
          if (retained) return { ...base, reason: "local-only-commits", detail: remote === null
            ? "no remote of the repository answered, so its commits are not proven kept elsewhere"
            : "a commit of HEAD is in no ref a remote advertises, so preservation is unproven" };
        }
        return { ...base, reason: known ? "unmerged-commits" : "pr-head-unknown", detail: [...prs.keys()].map((n) => `#${n}`).join(", ") };
      };
      let proof = await prove(false);
      if ("reason" in proof) {
        if (["local-only-commits", "unmerged-commits", "pr-head-unknown"].includes(proof.reason) && await retireBackedUp(true)) continue;
        keep(proof, proof.detail === HEAD_UNREADABLE ? NEXT_SWEEP : undefined);
        continue;
      }
      if (report.removed.length >= maxRemovals) {
        keep({ ...base, reason: "deferred" });
        continue;
      }
      const bytes = await measure(worktree);
      let removal: WorktreeRemoval = { ...base, bytes, pr: proof.pr ? { number: proof.pr.number, url: proof.pr.url } : null, preservation: proof.preservation, branch: proof.branch };
      /* The measurement can take a while; what holds the checkout is read
         again now, as close to the removal as it can be. */
      const busyNow = heldBy(readGuards(worktree), worktree, entry.branch);
      if (busyNow) {
        keep({ ...busyNow, ...base });
        continue;
      }
      const resolutionPaths = [...new Set([worktree, ...ownersOf(ownershipPipelines(), worktree).map(owner => owner.worktreeDir).filter(Boolean)])];
      if (!dryRun && resolutionPaths.some(directory => !ports.recordResolution(directory))) {
        keep({ ...base, reason: "map-write-failed" });
        continue;
      }
      const releaseHead = dryRun ? () => {} : lockCheckoutHead(worktree, accessible, report.errors);
      if (!releaseHead) { keep({ ...base, reason: "locked", detail: "HEAD could not be held through removal" }, NEXT_SWEEP); continue; }
      try {
        /* A commit made since the status read leaves the checkout clean, so the
           removal below would not refuse it: HEAD is proven again last. */
        proof = await prove(true);
        if ("reason" in proof) {
          keep(proof, proof.detail === HEAD_UNREADABLE ? NEXT_SWEEP : undefined);
          continue;
        }
        removal = { ...removal, pr: proof.pr ? { number: proof.pr.number, url: proof.pr.url } : null, preservation: proof.preservation, branch: proof.branch };
        const finalListing = await ports.git(["worktree", "list", "--porcelain", "-z"], root);
        if (finalListing.code !== 0) { keep({ ...base, reason: "uncommitted", detail: "worktree registration could not be refreshed" }, NEXT_SWEEP); continue; }
        const finalWorktrees = parseWorktreeList(finalListing.stdout);
        const finalEntry = finalWorktrees.find(other => resolve(other.path) === worktree);
        if (!finalEntry || finalEntry.prunable) { keep({ ...base, reason: "missing" }); continue; }
        if (finalEntry.locked) { keep({ ...base, reason: "locked" }); continue; }
        const finalNested = finalWorktrees.find(other => resolve(other.path) !== worktree && inside(resolve(other.path), worktree));
        if (finalNested) { keep({ ...base, reason: "holds-worktree", detail: finalNested.path }); continue; }
        const trackedBefore = await ports.git(["ls-files", "-z"], worktree);
        let originalTracked = trackedBefore.code === 0 ? trackedSnapshot(accessible(worktree), trackedBefore.stdout, resuming) : null;
        if (originalTracked === null) { keep({ ...base, reason: "uncommitted", detail: "tracked contents could not be inspected" }, NEXT_SWEEP); continue; }
        let finalStatus = await ports.git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"], worktree);
        let finalClass = classifyStatus(finalStatus.stdout, true);
        if (finalStatus.code !== 0 || (finalClass.changed.length && !(resuming && onlyDeletions(finalStatus.stdout)))) { keep({ ...base, reason: "uncommitted" }, finalStatus.code !== 0 ? NEXT_SWEEP : undefined); continue; }
        if (resuming && finalClass.changed.length) {
          const missing = await ports.git(["ls-files", "--deleted", "-z"], worktree);
          const paths = missing.stdout.split("\0").filter(Boolean);
          if (missing.code !== 0 || !paths.length) { keep({ ...base, reason: "uncommitted", detail: "interrupted removal's missing files could not be identified" }, NEXT_SWEEP); continue; }
          // No --force: checkout-index fills absent paths and refuses to
          // replace a file another process created after ls-files --deleted.
          const restored = await ports.git(["checkout-index", "--", ...paths], worktree);
          if (restored.code !== 0) { keep({ ...base, reason: "uncommitted", detail: "interrupted removal's missing files could not be restored" }, NEXT_SWEEP); continue; }
          finalStatus = await ports.git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"], worktree);
          finalClass = classifyStatus(finalStatus.stdout, true);
          if (finalStatus.code !== 0 || finalClass.changed.length) { keep({ ...base, reason: "uncommitted" }, finalStatus.code !== 0 ? NEXT_SWEEP : undefined); continue; }
          originalTracked = trackedSnapshot(accessible(worktree), trackedBefore.stdout);
          if (originalTracked === null) { keep({ ...base, reason: "uncommitted", detail: "restored tracked contents could not be inspected" }, NEXT_SWEEP); continue; }
        }
        const finalHead = await ports.git(["rev-parse", "--verify", "HEAD"], worktree);
        if (finalHead.code !== 0 || finalHead.stdout.trim() !== proof.head) {
          keep({ ...base, reason: retained ? "local-only-commits" : "unmerged-commits", detail: "HEAD changed after its preservation proof" });
          continue;
        }
        const finalIgnored = keptIgnored(accessible(worktree), finalClass.ignored);
        const trackedNow = await ports.git(["ls-files", "--cached", "-v", "-z"], worktree);
        if (trackedNow.code !== 0) { keep({ ...base, reason: "uncommitted" }, NEXT_SWEEP); continue; }
        const tagged = trackedNow.stdout.split("\0").filter(Boolean);
        // Git status and worktree removal trust these index flags. They cannot
        // establish that a tracked file contains no unique local edits.
        if (tagged.some(file => !file.startsWith("H "))) {
          keep({ ...base, reason: "uncommitted", detail: "Git index flags hide tracked contents" }); continue;
        }
        const trackedPaths = tagged.map(file => file.slice(2)).join("\0") + (tagged.length ? "\0" : "");
        if (!sameTrackedFiles(originalTracked, trackedSnapshot(accessible(worktree), trackedPaths, resuming))) {
          keep({ ...base, reason: "uncommitted", detail: "tracked contents changed during cleanup checks" }); continue;
        }
        const newlyIgnored = freshIgnored(accessible(worktree), trackedPaths);
        const registration = registrationHold(root, worktree, worktree, accessible);
        if (registration) { keep({ ...registration, ...base }); continue; }
        if (finalIgnored.length || newlyIgnored.length) { keep({ ...base, reason: "ignored-files" }); continue; }
        const required = retentionFor(proof.preservation);
        const finalQuiet = inspect(worktree, false, false, required === PUSHED_WORKTREE_RETENTION_MS ? required : QUIET_FLOOR_MS);
        if (finalQuiet) { keep({ ...base, reason: finalQuiet }); continue; }
        const finalBusy = heldBy(readGuards(), worktree, entry.branch);
        if (finalBusy) { keep({ ...finalBusy, ...base }); continue; }
        if (retained || pushed) {
          // A lane can run and settle again during any of the final Git
          // reads. Refresh its terminal clock after the last awaited read.
          const freshSettled = Math.max(settledSince, sweepTerminalTime(ownersOf(ownershipPipelines(), worktree)));
          if (now() - freshSettled < required) {
            keep({ ...base, firstSettledAt: iso(freshSettled), reason: "retention", detail: retentionDetail(freshSettled) });
            continue;
          }
        }
        if (dryRun) {
          report.removed.push(removal);
          report.removedBytes += bytes;
          remaining.delete(worktree);
          continue;
        }
        if (!plan.allows(worktree)) {
          const hold = plan.hold(worktree);
          keep({ ...base, reason: hold ? "skipped-protected" : "deferred", detail: hold ? skippedProtectedReason(hold) : "absent from the recorded deletion plan" });
          continue;
        }
        /* Only a journaled deletion-only checkout at the proven HEAD can force recovery. */
        writeJsonDurably(intentFile(worktree), { path: worktree, root, head: proof.head, preservation: proof.preservation, at: report.at });
        /* Git's own dirty-worktree check is the last guard against a write
           arriving after the filesystem and status snapshots above. */
        const removed = await ports.git(["worktree", "remove", worktree], root);
        if (removed.code !== 0) {
          keep({ ...base, reason: "remove-failed", detail: (removed.stderr || removed.stdout).trim() });
          continue;
        }
        fs.rmSync(intentFile(worktree), { force: true });
        remaining.delete(worktree);
        report.removed.push(removal);
        report.removedBytes += bytes;
      } finally { releaseHead(); }
    }
    } catch (error) {
      if (!(error instanceof SweepWalkDeferred)) {
        /* One checkout whose owners or files moved under its proof is kept and
           read again later; the rest of the slice does not depend on it. */
        if (!inFlight) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        const incomplete = error instanceof IncompleteMeasurement;
        // Nothing inside this checkout is trimmed in this slice either.
        if (incomplete) selected.delete(inFlight.directory);
        if (!incomplete && !(error instanceof StateSnapshotChangedError)) report.errors.push(`${inFlight.directory}: ${detail}`);
        if (remaining.has(inFlight.directory)) keep({ path: inFlight.directory, reason: incomplete ? error.reason : "changed-during-inspection", detail,
          ...(previouslyKept.get(inFlight.directory)?.firstSettledAt ? { firstSettledAt: previouslyKept.get(inFlight.directory)!.firstSettledAt } : {}) });
        continue;
      }
      queue.length = 0;
      progress.paused = true;
      if (inFlight) {
        const { directory } = inFlight;
        delete progress.processed![directory];
        pending.add(directory);
        visited.delete(directory);
        progress.visited = Math.max(0, progress.visited - 1);
        if (!inFlight.dirty) {
          progress.cursor = inFlight.cursor;
          if (inFlight.rootCursor === undefined) delete progress.cursors![root];
          else progress.cursors![root] = inFlight.rootCursor;
        }
        progress.repositoryCursor = inFlight.repositoryCursor;
      }
    }

    // Retained, settled lanes release ignored dependency/build/cache bulk and
    // the evidence drivers' fixture-only bundles, keeping protected contents.
    for (const entry of ordered) {
      const worktree = resolve(entry.path);
      if (!selected.has(worktree) || spent() || !remaining.has(worktree) || entry.locked || entry.prunable
        || worktree === mainPath || roots.has(worktree)
        || projectRoots.some((project) => inside(project, worktree))) continue;
      const owners = ownersOf(ownersAtStart, worktree);
      const owner = owners.find((pipeline) => {
        const source = resolve(pipeline.repoDir);
        return worktree === path.join(path.dirname(source), `${path.basename(source)}-pipeline-${pipeline.id}`);
      });
      if (!owner || owners.some(holdsCheckout) || heldBy(initial, worktree)) continue;
      if (!dryRun) {
        // Only journals written for this settled lane authorize trash replay.
        const trashDir = statePath("worktree-sweep-trash");
        try {
          for (const file of fs.readdirSync(trashDir)) {
            const journal = path.join(trashDir, file);
            const row = JSON.parse(fs.readFileSync(journal, "utf8"));
            if (!inside(row.directory, accessible(worktree))) continue;
            if ((ports.mountPoints ? ports.mountPoints(worktree) : mountPointsUnder(accessible(worktree))).length) continue;
            await finishTreeTrash(journal, trash => !!heldBy(readGuards(), worktree)
              || !!inspectTree(trash, { git: true, mounts: (ports.mountPoints ?? mountPointsUnder)(trash) }).hold, ports.removeTree,
              trash => {
                return !inspect(trash, true) && !fs.existsSync(path.join(trash, ".delegatus-keep"))
                  && !heldBy(readGuards(), worktree);
              });
          }
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") report.errors.push(String(error)); }
      }
      const discover = () => {
        const candidates: string[] = [];
        try {
          for (const child of fs.readdirSync(accessible(worktree), { withFileTypes: true })) {
            if (child.isDirectory() && rebuildableDirectory(child.name)
              && disposableIgnored(accessible(worktree), child.name)) candidates.push(path.join(worktree, child.name));
          }
        } catch { /* Unreadable output trees stay. */ }
        // Inside artifacts, only fixture bundles carry a regeneration proof.
        const pending = [path.join(worktree, ".artifacts")];
        let visited = 0;
        while (pending.length && visited < MEASURE_ENTRY_LIMIT) {
          const current = pending.pop()!;
          try {
            if (!fs.lstatSync(accessible(current)).isDirectory()) continue;
            if (fs.existsSync(path.join(accessible(current), ".git"))) continue;
            for (const child of fs.readdirSync(accessible(current), { withFileTypes: true })) {
              visited += 1;
              if (!child.isDirectory() || child.name === ".git") continue;
              const directory = path.join(current, child.name);
              if (child.name === "node_modules" || child.name === ".next") continue;
              if (child.name === "bundle" && fixtureBundle(accessible(directory))) candidates.push(directory);
              else pending.push(directory);
            }
          } catch { /* Missing or unreadable artifacts stay. */ }
        }
        return candidates;
      };
      const clock = `${entry.head}:${entry.branch}:${owner.id}:${owner.state}:${sweepTerminalTime(owners)}:${previouslyKept.get(worktree)?.firstSettledAt ?? ""}`;
      const candidates = ports.cache?.candidates(accessible(worktree), clock, discover) ?? discover();
      for (const next of candidates) {
        if (report.trimmed.length >= maxRemovals || spent()) break;
        const relative = path.relative(worktree, next);
        const artifact = relative.split(path.sep).includes(".artifacts");
        if (!artifact) {
          const ignored = await ports.git(["check-ignore", "-q", "--", relative], worktree);
          if (ignored.code !== 0) continue;
        }
        const identity = (directory: string) => {
          try {
            const stat = fs.lstatSync(accessible(directory));
            return stat.isDirectory() ? `${stat.dev}:${stat.ino}:${fs.realpathSync(accessible(directory))}` : null;
          } catch { return null; }
        };
        const originalWorktree = identity(worktree);
        const originalNext = identity(next);
        if (!originalWorktree || !originalNext) continue;
        const safeDirectory = (worktrees = listed) => {
          try {
            if (identity(worktree) !== originalWorktree || identity(next) !== originalNext) return false;
            const realWorktree = fs.realpathSync(accessible(worktree));
            const realNext = fs.realpathSync(accessible(next));
            return realNext === path.join(realWorktree, path.relative(worktree, next))
              && !hasEnclosingRepository(worktree, next, accessible)
              && !worktrees.some((other) => inside(resolve(other.path), next));
          } catch { return false; }
        };
        if (!safeDirectory()) continue;
        const initialQuiet = inspect(next, true);
        if (initialQuiet) { keep({ path: next, reason: initialQuiet, pipelineId: owner.id }); continue; }
        const tracked = await ports.git(["ls-files", "-z", "--", path.relative(worktree, next)], worktree);
        if (tracked.code !== 0 || tracked.stdout.length) continue;
        let bytes: number;
        try { bytes = await measure(next); }
        catch (error) {
          if (!(error instanceof IncompleteMeasurement)) throw error;
          keep({ path: next, reason: error.reason, detail: error.message, pipelineId: owner.id });
          continue;
        }
        // The cache measurement yields; Git locks and nested checkouts may have
        // appeared meanwhile. Unknown metadata cannot authorize recursive removal.
        let currentListing;
        try { currentListing = await ports.git(["worktree", "list", "--porcelain", "-z"], root); }
        catch { continue; }
        if (currentListing.code !== 0) continue;
        const currentWorktrees = parseWorktreeList(currentListing.stdout);
        const currentEntry = currentWorktrees.find((other) => resolve(other.path) === worktree);
        if (!currentEntry || currentEntry.bare || currentEntry.locked || currentEntry.prunable) continue;
        // Measurement yields: refresh both activity and directory guards last.
        const nowOwners = ownersOf(ownershipPipelines(), worktree);
        if (!nowOwners.some((pipeline) => pipeline.id === owner.id) || nowOwners.some(holdsCheckout)
          || heldBy(readGuards(), worktree) || !safeDirectory(currentWorktrees)) continue;
        const trackedNow = await ports.git(["ls-files", "-z", "--", path.relative(worktree, next)], worktree);
        if (trackedNow.code !== 0 || trackedNow.stdout.length) continue;
        // A unique log or source added during any async check changes a
        // fixture bundle's classification. Keep the whole directory then.
        if (artifact ? !fixtureBundle(accessible(next)) : !disposableIgnored(accessible(worktree), relative)) continue;
        if (registrationHold(root, worktree, next, accessible) || heldBy(readGuards(), worktree)) continue;
        // The last Git read also yields. Refuse a replaced checkout, cache or
        // artifact parent before recursive removal can follow its new target.
        if (!safeDirectory(currentWorktrees)) continue;
        const finalQuiet = inspect(next, true);
        if (finalQuiet) { keep({ path: next, reason: finalQuiet, pipelineId: owner.id }); continue; }
        try {
          if (!plan.allows(next)) continue;
          if (!dryRun) {
            const journal = statePath("worktree-sweep-trash", randomUUID() + ".json");
            fs.mkdirSync(path.dirname(journal), { recursive: true });
            if (!await removeTreeViaTrash(accessible(next), { journal, remove: ports.removeTree,
              held: trash => !!heldBy(readGuards(), worktree) || ports.scan().processes.some(proc => proc.paths.some(entry => inside(entry, trash))),
              validate: trash => {
                return !inspect(trash, true, true) && !fs.existsSync(path.join(accessible(trash), ".delegatus-keep"))
                  && !heldBy(readGuards(), worktree);
              },
            })) continue;
          }
          report.trimmed.push({ path: next, bytes, pipelineId: owner.id });
          report.trimmedBytes += bytes;
        } catch (error) { report.errors.push(`${next}: build cache trim failed: ${String(error)}`); }
      }
    }
  }
  for (const directory of pending) if (!discovered.has(directory)) pending.delete(directory);
  for (const directory of Object.keys(progress.processed ?? {})) if (!discovered.has(directory)) delete progress.processed![directory];
  // Unvisited rows retain their advisory display/retention state. They do not
  // count as fresh proof and cannot enter the removal path in this slice.
  for (const directory of discovered) if (!visited.has(directory)) {
    const previous = previouslyKept.get(directory);
    if (directory === interrupted) {
      keep({ ...previous, path: directory, reason: "deferred", detail: "its last inspection ended the sweep helper; the next pass tries again" }, undefined, false);
      continue;
    }
    // A prior slice already handled protected roots and dry-run removals.
    // Inventing a deferred row here would schedule them all over again.
    if (!previous && !pending.has(directory)) continue;
    keep(previous ? { ...previous } : { path: directory, reason: "deferred" }, undefined, false);
  }
  for (const root of Object.keys(progress.cursors ?? {})) if (!roots.has(root)) delete progress.cursors![root];
  const due: Record<string, number> = {};
  for (const directory of discovered) {
    const at = visited.has(directory) ? dueAt.get(directory) : priorProgress?.due?.[directory];
    // A visited path due already would only re-enter the next slice.
    if (typeof at === "number" && Number.isFinite(at) && (!visited.has(directory) || at > now())) due[directory] = at;
  }
  progress.due = due;
  progress.pending = [...pending];
  progress.complete = pending.size === 0;
  if (progress.complete) delete progress.roots;
  const seenKept = new Set<string>();
  const checksMs = budgetClock() - checksStart;
  ports.inFlight?.note(null);
  const accountingStart = budgetClock();
  const accountingSpent = () => progress.paused || !!ports.pause?.()
    || spent() && budgetClock() - accountingStart >= (ports.accountingBudgetMs ?? 0);
  ports.phase?.("accounting");
  const accountingAt = now();
  const allocationStamp = (directory: string) => {
    try {
      const stat = fs.statSync(accessible(directory), { bigint: true });
      return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch { return null; }
  };
  const toMeasure = report.kept.filter(row => visited.has(row.path) && row.reason !== "mount-boundary");
  const stamps = new Map<string, string | null>();
  // Display allocation can wait for its periodic audit. Keep all-or-none
  // reuse within this slice so a fresh measurement still deduplicates inodes.
  const reuse = !!ports.cache && report.kept.length === previouslyKept.size
    && report.kept.every(row => previouslyKept.get(row.path)?.reason === row.reason)
    && toMeasure.every(row => {
      const before = previouslyKept.get(row.path)?.allocation;
      const stamp = allocationStamp(row.path);
      stamps.set(row.path, stamp);
      return !!stamp && before?.stamp === stamp && accountingAt >= before.at && accountingAt - before.at < 4 * HOUR_MS;
    });
  /** Without a finished walk the row carries its last figure. A read that
      failed before a pause still withdraws that figure's reuse stamp. */
  const keepEarlierFigure = (kept: WorktreeKept) => {
    const before = previouslyKept.get(kept.path);
    kept.bytes = before?.bytes ?? 0;
    if (before?.partialSize) kept.partialSize ??= before.partialSize;
    if (kept.partialSize) delete kept.allocation;
    else if (before?.allocation) kept.allocation = before.allocation;
  };
  for (const kept of report.kept) {
    kept.repository ??= repositoryByCheckout.get(kept.path);
    kept.pipelineId ??= ownersOf(ownersAtStart, kept.path)[0]?.id;
    // Accounting is advisory and bounded independently of retirement. A cache
    // eviction never schedules a full walk of every retained tree.
    const measured = !reuse && visited.has(kept.path) && !accountingSpent();
    if (measured && kept.reason !== "mount-boundary") {
      const nested = report.kept.filter(other => other.path !== kept.path && inside(other.path, kept.path));
      let rootBytes = 0;
      if (report.kept.some(other => other.path !== kept.path && inside(kept.path, other.path))) {
        try {
          const stat = fs.statSync(accessible(kept.path));
          if (!seenKept.has(`${stat.dev}:${stat.ino}`)) rootBytes = stat.blocks * 512;
        } catch { /* Missing entries contribute no allocated blocks. */ }
      }
      const stamp = ports.cache ? stamps.get(kept.path) ?? allocationStamp(kept.path) : null;
      let measuredBytes: number | null = null;
      try {
        measuredBytes = await measureKeptWorktreeAllocation(accessible(kept.path), nested.map(row => accessible(row.path)), seenKept,
          ports.accountingEntryLimit ?? 4096, () => { if (ports.pause?.()) throw new SweepWalkDeferred("memory"); },
          code => { kept.partialSize ??= `${pathChanged(code) ? "tree-changed" : "unreadable-tree"} (${code})`; });
      } catch (error) {
        // Accounting is advisory: a pause keeps the earlier figure and the
        // slice's progress, which the next slice resumes from.
        if (!(error instanceof SweepWalkDeferred)) throw error;
        progress.paused = true;
      }
      if (measuredBytes === null) keepEarlierFigure(kept);
      else {
        kept.bytes = rootBytes + measuredBytes;
        // Only a complete walk can be reused by a later slice.
        if (!kept.partialSize && stamp && stamp === allocationStamp(kept.path)) kept.allocation = { at: accountingAt, stamp };
      }
    } else keepEarlierFigure(kept);
    report.keptBytes[kept.reason] = (report.keptBytes[kept.reason] ?? 0) + (kept.bytes ?? 0);
  }

  pass.slices++;
  pass.visited += progress.visited;
  pass.discoveryMs += sliceDiscoveryMs;
  pass.freedBytes += dryRun ? 0 : report.removedBytes + report.trimmedBytes;
  pass.removedCount = (pass.removedCount ?? 0) + (dryRun ? 0 : report.removed.length + report.trimmed.length);
  pass.errorCount = (pass.errorCount ?? 0) + report.errors.length;
  report.timings = { fullPassDurationMs: Math.max(0, now() - Date.parse(pass.startedAt)),
    discoveryMs: pass.discoveryMs, sliceDiscoveryMs, checksMs, accountingMs: budgetClock() - accountingStart,
    worktreesPerSlice: progress.visited, slices: pass.slices, freedBytes: pass.freedBytes,
    ...(progress.complete ? { completedAt: new Date(now()).toISOString() } : {}) };

  return report;
}

const REPORT_FILE = () => statePath("worktree-sweep-report.json");

export function readWorktreeSweepReport(): WorktreeSweepReport | null {
  try { return JSON.parse(fs.readFileSync(REPORT_FILE(), "utf8")) as WorktreeSweepReport; }
  catch { return null; }
}

function gigabytes(bytes: number): string {
  return `${(bytes / 1_073_741_824).toFixed(2)} GB`;
}

export function summarizeWorktreeSweep(report: WorktreeSweepReport): string {
  const verb = report.mode === "dry-run" ? "would remove" : "removed";
  const kept = Object.entries(report.keptCounts).map(([reason, count]) => `${count} ${reason} (${gigabytes(report.keptBytes?.[reason as WorktreeKeptReason] ?? 0)})`).join(", ");
  return `[worktree sweep] ${verb} ${report.removed.length} worktree(s) (${gigabytes(report.removedBytes)}) across ${report.repositories.length} repositor${report.repositories.length === 1 ? "y" : "ies"};`
    + ` ${report.mode === "dry-run" ? "would trim" : "trimmed"} ${report.trimmed?.length ?? 0} build cache(s) (${gigabytes(report.trimmedBytes ?? 0)}); kept ${report.kept.length}${kept ? ` (${kept})` : ""}; ${report.errors.length} error(s)`
    + (report.progress ? `; checked ${report.progress.visited}; queued ${report.progress.pending.length}` : "")
    + (report.timings ? `; pass ${report.progress?.complete ? "complete" : "continuing"} in ${report.timings.fullPassDurationMs} ms across ${report.timings.slices} slice(s); discovery ${report.timings.discoveryMs.toFixed(0)} ms` : "");
}

/** Kept reasons that wait for someone: the sweep will not free them by itself. */
const DECISION_REASONS: ReadonlySet<WorktreeKeptReason> = new Set(["local-only-commits", "unmerged-commits", "ignored-files", "pr-head-unknown", "remove-failed", "map-write-failed"]);

/** The last report as the resources read surface carries it: counts and
    bytes per reason, no paths. */
export function worktreeSweepStatus(report: WorktreeSweepReport | null = readWorktreeSweepReport()) {
  if (!report) return null;
  const waiting = report.kept.filter((row) => DECISION_REASONS.has(row.reason));
  return {
    at: report.at, mode: report.mode, summary: summarizeWorktreeSweep(report),
    removed: report.mode === "dry-run" ? 0 : report.removed.length,
    removedBytes: report.mode === "dry-run" ? 0 : report.removedBytes,
    trimmedBytes: report.mode === "dry-run" ? 0 : report.trimmedBytes ?? 0,
    keptCounts: report.keptCounts, keptBytes: report.keptBytes ?? {}, timings: report.timings ?? null,
    waitsForDecision: waiting.length,
    waitsForDecisionBytes: waiting.reduce((sum, row) => sum + (row.bytes ?? 0), 0),
  };
}

/* ── Production ports ───────────────────────────────────────────────────── */

const GIT_TIMEOUT_MS = 120_000;

/** Literal Git objects without prompts or optional locks, so history
    overrides cannot authorize deletion and status never rewrites the index. */
function runGitCommand(command: string, args: string[], cwd: string): Promise<ExecResult> {
  return new Promise((resolveRun) => {
    execFile(command, args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, ...pipelineLiteralGitEnv(), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    }, (error, stdout, stderr) => {
      /* A non-zero exit carries its status in `code`; a spawn failure or a
         timeout carries a string or nothing, which reads as no status at all. */
      const status = (error as { code?: unknown } | null)?.code;
      const code = !error ? 0 : typeof status === "number" ? status : null;
      resolveRun({ code, stdout: String(stdout ?? ""), stderr: String(stderr || error?.message || "") });
    });
  });
}

export const realGit: GitRun = (args, cwd) => runGitCommand("git", args, cwd);

/** Host role checkouts use the same sweep and guards. Files are read through
    the namespace root; Git removes its registered canonical path inside that
    namespace, with the caller's uid and groups. A gone or recycled anchor
    cannot authorize an operation in a different namespace. */
export function hostTempWorktreeAccess(
  roots: readonly TempSweepRoot[], run = runGitCommand,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const namespace = env.LLV_DOCKER_NSENTER_SHIMS === "1" ? stageHostNamespace() : null;
  const foreign = roots.filter(root => namespace && root.via && root.anchor?.namespace === namespace);
  const rootFor = (directory: string) => !fs.existsSync(directory) ? foreign.find(root => inside(directory, root.path)) : undefined;
  const valid = (root: TempSweepRoot) => {
    try { return fs.readlinkSync(path.join(path.dirname(root.via), "ns/mnt")) === root.anchor?.namespace; }
    catch { return false; }
  };
  return {
    accessiblePath: (directory: string) => {
      const root = rootFor(directory);
      return root ? (valid(root) ? root.via : "/proc/0/root") + directory : directory;
    },
    git: (async (args: string[], cwd: string) => {
      const target = args[0] === "worktree" && args[1] === "remove" ? args[2]! : cwd;
      let root = rootFor(target);
      if (!root && args[0] === "worktree" && args[1] === "list" && foreign.length) {
        // List locally first. Only registrations outside our own filesystem
        // need the host view; unrelated private agent namespaces never select it.
        const listed = await run("git", args, cwd);
        if (listed.code !== 0) return listed;
        root = parseWorktreeList(listed.stdout).map(entry => rootFor(entry.path)).find(Boolean);
        if (!root) return listed;
      }
      if (!root) return run("git", args, cwd);
      if (!valid(root)) return Promise.resolve({ code: 1, stdout: "", stderr: "host temp namespace is unavailable" });
      return run("nsenter", hostCommandArgs(root.anchor!.pid, "/bin/sh", ["-c",
        'cd "$1" || exit; shift; exec git "$@"', "sh", cwd, ...args]), os.tmpdir());
    }) satisfies GitRun,
  };
}

/** Merged pull requests from the forge cache the forge sweep keeps (#2059):
    null until it holds a complete read of the repository with head commits. A
    merged PR's head never changes, so the cache is as good as a fresh read. */
export function forgeCacheMergedPullRequests(read: () => ForgeCacheFile) {
  return (repository: string): MergedPullRequest[] | null => {
    const data = read();
    const name = repository.toLowerCase();
    const entry = data.repositories[name] ?? Object.values(data.repositories).find((candidate) => candidate.canonical === name);
    if (!entry?.completeSince || !entry.headRefOids) return null;
    return Object.entries(entry.prs).flatMap(([number, pr]) => pr.state === "merged" && pr.headRefOid
      ? [{ number: Number(number), url: pr.url, headRefName: pr.headRefName, headRefOid: pr.headRefOid }]
      : []);
  };
}

const GH_MERGED_FIELDS = "number,url,headRefName,headRefOid";
/** Merged pull requests one `gh` read lists; an older one past it stays as
    `no-merged-pr`, which keeps its worktree. */
export const GH_MERGED_LIMIT = 5_000;
const GH_TIMEOUT_MS = 60_000;

/** Merged pull requests straight from `gh`, for a repository the forge cache
    has not read completely: the forge sweep reads only the repositories a
    pipeline or a linked task names, and its field list needs a newer `gh` than
    some installs carry. Asks only for fields every `gh` since 2.0 knows.
    Fails closed: a failed command or one malformed row answers null. */
export function ghMergedPullRequests(run: GithubRunner, limit = GH_MERGED_LIMIT) {
  return async (repository: string): Promise<MergedPullRequest[] | null> => {
    let raw: string;
    try {
      raw = await run(["pr", "list", "--repo", repository, "--state", "merged", "--limit", String(limit), "--json", GH_MERGED_FIELDS]);
    } catch {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed)) return null;
    const rows: MergedPullRequest[] = [];
    for (const entry of parsed) {
      const row = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
      if (!Number.isSafeInteger(row.number) || typeof row.url !== "string" || typeof row.headRefName !== "string") return null;
      /* A head commit is what containment is proven against; without one the
         PR matches nothing, and its worktree stays. */
      if (typeof row.headRefOid !== "string" || !/^[0-9a-f]{40}$/i.test(row.headRefOid)) continue;
      rows.push({ number: row.number as number, url: row.url, headRefName: row.headRefName, headRefOid: row.headRefOid });
    }
    return rows;
  };
}

/** The production merge source: the forge cache when it holds a complete read
    of the repository, `gh` otherwise, each repository asked once per sweep. */
export function productionMergedPullRequests(sources: {
  cache: (repository: string) => MergedPullRequest[] | null;
  gh: (repository: string) => Promise<MergedPullRequest[] | null>;
}) {
  const answers = new Map<string, Promise<MergedPullRequest[] | null>>();
  return (repository: string): Promise<MergedPullRequest[] | null> => {
    const key = repository.toLowerCase();
    let answer = answers.get(key);
    if (!answer) {
      const cached = sources.cache(repository);
      answers.set(key, answer = cached ? Promise.resolve(cached) : sources.gh(repository));
    }
    return answer;
  };
}

export function sweepOwner(row: Pipeline): SweptPipeline {
  const { id, state, repoDir, worktreeDir, branch, task } = row;
  return { id, state, repoDir, worktreeDir, branch, task, delivery: undefined,
    archiveFacts: { activitySettled: pipelineActivitySettled(row), terminalAt: latestTerminalTime([row]),
      ...pipelinePrCandidates([row]) } };
}

function withArchived(hot: readonly SweptPipeline[], archived: readonly SweptPipeline[]): SweptPipeline[] {
  const ids = new Set(hot.map((pipeline) => pipeline.id));
  return [...hot, ...archived.filter((pipeline) => !ids.has(pipeline.id))];
}

type SavedOwner = Pick<SweptPipeline, "id" | "state" | "repoDir" | "worktreeDir" | "branch" | "task">
  & { facts: { settled: boolean; at: number; heads: string[]; numbers: number[] } };
const ARCHIVED_OWNERS_VERSION = 1;
/** Above this the facts are kept in memory only. */
const ARCHIVED_OWNERS_MAX_BYTES = 64 * 1024 ** 2;
const archivedOwnersFile = () => statePath("worktree-sweep-archive.json");

/** The archived lanes' facts as the previous helper left them, or undefined for
    a missing, older or malformed file: the archive is then read once more. */
function readArchivedOwners(): OwnerProjection<SweptPipeline> | undefined {
  try {
    const file = archivedOwnersFile();
    if (fs.statSync(file).size > ARCHIVED_OWNERS_MAX_BYTES) return undefined;
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { version?: unknown; identity?: unknown; authority?: unknown; revision?: unknown; rows?: unknown };
    if (saved.version !== ARCHIVED_OWNERS_VERSION || typeof saved.identity !== "string" || typeof saved.authority !== "string"
      || !Number.isSafeInteger(saved.revision) || !Array.isArray(saved.rows)) return undefined;
    const rows: OwnerProjection<SweptPipeline>["rows"] = new Map();
    for (const [key, order, owner] of saved.rows as [string, number, SavedOwner][]) {
      const { id, state, repoDir, worktreeDir, branch, task, facts } = owner;
      if (typeof key !== "string" || !Number.isFinite(order) || [id, state, repoDir, worktreeDir].some(text => typeof text !== "string")
        || typeof facts.settled !== "boolean" || !Number.isFinite(facts.at)
        || !facts.heads.every(head => typeof head === "string") || !facts.numbers.every(Number.isSafeInteger)) return undefined;
      rows.set(key, { order, value: { id, state, repoDir, worktreeDir, branch, task, delivery: undefined,
        archiveFacts: { activitySettled: facts.settled, terminalAt: facts.at, heads: new Set(facts.heads), numbers: new Set(facts.numbers) } } });
    }
    return { identity: saved.identity, authority: saved.authority, revision: saved.revision as number, rows };
  } catch { return undefined; }
}

function saveArchivedOwners(projection: OwnerProjection<SweptPipeline>): void {
  try {
    const rows = [...projection.rows].map(([key, { order, value }]) => {
      const { id, state, repoDir, worktreeDir, branch, task } = value, facts = value.archiveFacts!;
      return [key, order, { id, state, repoDir, worktreeDir, branch, task,
        facts: { settled: facts.activitySettled, at: facts.terminalAt, heads: [...facts.heads], numbers: [...facts.numbers] } } satisfies SavedOwner];
    });
    writeJsonDurably(archivedOwnersFile(), { version: ARCHIVED_OWNERS_VERSION, identity: projection.identity,
      authority: projection.authority, revision: projection.revision, rows }, { space: 0 });
  } catch (error) {
    // The next helper reads the archive itself.
    console.error("[worktree sweep] archived lane facts not saved", error instanceof Error ? error.message : String(error));
  }
}

let archivedOwners: { file: string; projection: OwnerProjection<SweptPipeline> } | undefined;
/** The archive holds gigabytes of run and report history and changes a few
    times a day. Its lanes' facts outlive the helper that read them, so a slice
    decodes only the lanes archived since. */
async function loadArchivedOwners(store: typeof import("./store")): Promise<SweptPipeline[]> {
  const file = archivedOwnersFile();
  const prior = archivedOwners?.file === file ? archivedOwners.projection : readArchivedOwners();
  const projection = await store.projectArchivedOwners(sweepOwner, prior);
  archivedOwners = { file, projection };
  if (projection !== prior) saveArchivedOwners(projection);
  return projectedOwners(projection);
}

/** The ports as the Viewer runs them, over its own state. `run` is the `gh`
    seam, replaceable to run the image's `gh` from outside it. */
export async function productionWorktreeSweepPorts(
  mode: WorktreeSweepMode,
  run: GithubRunner = githubRunner(os.tmpdir(), GH_TIMEOUT_MS),
): Promise<WorktreeSweepPorts> {
  const [store, { projectCurationSnapshot }, { agentRegistry }, { recordWorktreeResolution }, { readForgeCache }, { recordedRootDirectories }, { stateRowsContaining }] = await Promise.all([
    import("@/lib/pipelines/store"),
    import("@/lib/projects/curation"),
    import("@/lib/agent/registry"),
    import("@/lib/scanner/describe"),
    import("@/lib/forge/cache"),
    import("@/lib/recordedChecks/store"),
    import("@/lib/state/sqliteStateStore"),
  ]);
  const currentPipelines = store.worktreeOwnerReader(sweepOwner);
  const archived = await loadArchivedOwners(store);
  const pipelines = withArchived(currentPipelines(), archived);
  const repositories = projectCurationSnapshot().manualProjects.map((project) => project.root);
  const view = await openHostTempRoots(discoverSweepRoots([...ownTempRoots(), statePath("scratch")]));
  const temp = view.roots;
  const access = hostTempWorktreeAccess(temp);
  // Taken before its read, so a write during the read shows at the next question.
  let conversations: { stamp: string | null; read: ReturnType<ReturnType<typeof agentRegistry>["worktreeProtectionSnapshot"]> } | undefined;
  return {
    mode,
    foreign: worktreeSweepForeign(),
    close: view.close,
    previous: readWorktreeSweepReport(),
    ...access,
    mergedPullRequests: productionMergedPullRequests({
      cache: forgeCacheMergedPullRequests(() => readForgeCache().data),
      gh: ghMergedPullRequests(run),
    }),
    /* Settled lanes move to the archive after a while; their delivered PR
       numbers are what find a PR whose head is not the lane branch. */
    pipelines,
    currentPipelines,
    repositories,
    conversationCwds: within => {
      const registry = agentRegistry();
      // A part of the registry must not rewrite the proofs of the rest.
      if (within) return conversationCwdStatus(registry.worktreeProtectionSnapshot(within), undefined, undefined, undefined, false);
      const stamp = registry.worktreeProtectionStamp();
      if (stamp === null || conversations?.stamp !== stamp) conversations = { stamp, read: registry.worktreeProtectionSnapshot() };
      return conversationCwdStatus(conversations.read);
    },
    scan: () => scanProcesses(),
    recordedRoots: () => recordedRootDirectories(),
    linkRecords: needles => stateRowsContaining(statePath("state.sqlite"), ["tasks", "bridge_reports", "done_items", "pipelines", "pipelines_archive"], needles),
    recordResolution: (worktree) => recordWorktreeResolution(worktree, access.accessiblePath(worktree)) !== null,
    tempRoots: [...new Set(temp.map(root => root.path))],
  };
}

/** The last sweep in full, at `state/worktree-sweep-report.json`. */
export function recordWorktreeSweep(report: WorktreeSweepReport, pipelines: readonly SweptPipeline[] = []): void {
  fs.mkdirSync(path.dirname(REPORT_FILE()), { recursive: true, mode: 0o700 });
  writeJsonDurably(REPORT_FILE(), report);
  try { recordWorktreeDrilldown(report, pipelines); }
  catch (error) {
    // A derived display artifact cannot interrupt retirement, cache persistence
    // or the next slice. The next sweep retries from its own kept rows.
    console.error("[worktree sweep] drilldown projection failed; the next sweep will retry", error instanceof Error ? error.message : String(error));
  }
}

/** The production sweep: mode from the environment, report to the state directory. */
export async function runWorktreeSweep(
  env: Readonly<Record<string, string | undefined>> = process.env,
  portsFor?: (mode: WorktreeSweepMode) => Promise<WorktreeSweepPorts>,
): Promise<WorktreeSweepReport | null> {
  const mode = worktreeSweepMode(env);
  if (mode === null) return null;
  if (!portsFor) {
    const { runWorktreeSweepOffThread } = await import("./worktreeSweepWorker");
    return runWorktreeSweepOffThread(mode);
  }
  let ports: WorktreeSweepPorts;
  const inputsAt = Date.now(), preparationStart = performance.now();
  try {
    ports = await portsFor(mode);
  } catch (error) {
    /* Without the pipelines and the conversations nothing can be proven safe to
       remove. The pass record names what could not be read. */
    console.error("[worktree sweep] skipped: its inputs could not be read", error instanceof Error ? error.message : String(error));
    throw error;
  }
  const preparationMs = performance.now() - preparationStart;
  const report = await sweepMergedWorktrees(ports);
  const pass = report.progress?.pass;
  if (pass && report.timings) {
    pass.startedAt = new Date(Math.min(Date.parse(pass.startedAt), inputsAt)).toISOString();
    pass.discoveryMs += preparationMs;
    report.timings.discoveryMs = pass.discoveryMs;
    report.timings.sliceDiscoveryMs += preparationMs;
    report.timings.fullPassDurationMs = Math.max(0, (ports.now ?? Date.now)() - Date.parse(pass.startedAt));
  }
  recordWorktreeSweep(report, ports.pipelines);
  console.log(summarizeWorktreeSweep(report));
  return report;
}

/** The production in-flight note: one small file, left behind only by a helper
    that ended inside an inspection. */
export function worktreeSweepInFlight(file = statePath("maintenance", "worktrees-in-flight.json")): NonNullable<WorktreeSweepPorts["inFlight"]> {
  return {
    read: () => {
      try {
        const directory = (JSON.parse(fs.readFileSync(file, "utf8")) as { directory?: unknown }).directory;
        return typeof directory === "string" ? directory : null;
      } catch { return null; }
    },
    note: directory => {
      try {
        if (directory === null) { fs.rmSync(file, { force: true }); return; }
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        writeJsonDurably(file, { directory }, { space: 0, sync: false });
      } catch { /* The note only saves a repeated inspection. */ }
    },
  };
}

const sweepHost = globalThis as typeof globalThis & {
  __llvWorktreeSweepTimer?: ReturnType<typeof setTimeout>;
  __llvWorktreePressureStop?: () => void;
};

/** Starts the hourly sweep once per process, from the release that owns
    traffic. Each sweep is scheduled when the previous one has finished, so two
    never overlap. */
export function startWorktreeSweep(ports: {
  schedule?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  sweep?: () => Promise<unknown>;
  firstDelayMs?: number;
  intervalMs?: number;
  now?: () => number;
  previous?: WorktreeSweepReport | null;
  env?: Readonly<Record<string, string | undefined>>;
} = {}): void {
  if (sweepHost.__llvWorktreeSweepTimer) return;
  if (worktreeSweepMode(ports.env) === null) return;
  const schedule = ports.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const sweep = ports.sweep ?? (() => runWorktreeSweep());
  const now = ports.now ?? Date.now;
  const interval = ports.intervalMs ?? WORKTREE_SWEEP_INTERVAL_MS;
  const prior = ports.previous === undefined ? readWorktreeSweepReport() : ports.previous;
  const completedAt = Date.parse(prior?.timings?.completedAt ?? "");
  let pressureAfter = prior?.timings?.freedBytes === 0 && Number.isFinite(completedAt) ? completedAt + interval : 0;
  let continuing = prior?.progress?.complete === false;
  let retryInterrupted = continuing;
  let pressureQueued = false;
  let running = false;
  const arm = (delayMs: number) => {
    const timer = schedule(() => {
      running = true;
      pressureQueued = false;
      let continuation = false;
      let deferred = false;
      void sweep().then(result => {
        const progress = result && typeof result === "object" && "progress" in result ? (result as WorktreeSweepReport).progress : undefined;
        if (!progress && continuing && retryInterrupted) {
          retryInterrupted = false;
          deferred = true;
          return;
        }
        deferred = progress?.paused === true;
        retryInterrupted = progress?.complete === false && progress.visited > 0;
        // A slice that visited nothing (discovery alone outlasted its budget)
        // waits the normal interval instead of repeating discovery every 5 s.
        continuation = progress?.complete === false && (progress.visited ?? 0) > 0;
        continuing = continuation || deferred && progress?.complete === false;
        const report = result as WorktreeSweepReport | null;
        if (!continuation && report && ((report.timings?.freedBytes ?? ((report.removedBytes ?? 0) + (report.trimmedBytes ?? 0))) === 0))
          pressureAfter = now() + interval;
      })
        .catch((error) => {
          // A failed slice is asked again soon and goes on from its cursor;
          // the pass record's back-off decides when it really runs.
          deferred = true;
          if (!(error instanceof SweepWalkDeferred)) console.error("[worktree sweep] failed", error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          running = false;
          if (sweepHost.__llvWorktreeSweepTimer === timer) arm(deferred ? 30_000 : continuation ? 5000 : interval);
        });
    }, delayMs);
    timer.unref?.();
    sweepHost.__llvWorktreeSweepTimer = timer;
  };
  sweepHost.__llvWorktreePressureStop = registerDiskPressureSweep("worktrees", () => {
    if (!running && !continuing && !pressureQueued && now() >= pressureAfter && sweepHost.__llvWorktreeSweepTimer) {
      clearTimeout(sweepHost.__llvWorktreeSweepTimer); pressureQueued = true; arm(0);
    }
  });
  arm(Math.max(ports.firstDelayMs ?? FIRST_SWEEP_DELAY_MS, pressureAfter - now()));
}

/** Test seam: the timer is process-global. */
export function stopWorktreeSweep(): void {
  sweepHost.__llvWorktreePressureStop?.();
  if (sweepHost.__llvWorktreeSweepTimer) clearTimeout(sweepHost.__llvWorktreeSweepTimer);
  sweepHost.__llvWorktreeSweepTimer = undefined;
}
