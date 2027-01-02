/**
 * Stuck-lane triage (docs/design/board-maintainer.md, "Stuck lanes").
 *
 * A lane that has stood stopped past `LANE_STUCK_AFTER_MS` is closed here, by
 * Delegatus itself and with its evidence recorded, in two cases only: all of its
 * work is already on its base branch, or it has stood past
 * `STUCK_LANE_STALE_AFTER_MS` with nothing moving. Everything else goes to the
 * seat as one list. Closing keeps the branch and the worktree; nothing here
 * deletes either.
 *
 * Whatever cannot be read is not proof, so an unreadable repository, worktree or
 * liveness read leaves the lane for the seat. Every automatic close is proven a
 * second time right before it is made, and is refused if new work reaches one of
 * the lane's conversations before the engine admits it.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { agentRegistry, type AgentRegistry } from "@/lib/agent/registry";
import type { AgentLivenessRecord } from "@/lib/lifecycle/liveness";
import { localLaneContentMissing, gitPostimages, type SeatTickSources } from "@/lib/monitor/seatTickSources";
import { redactMonitorText } from "@/lib/monitor/redact";
import { canonicalOrchestratorProject } from "@/lib/orchestrator/seats";
import { isStoppedLane, laneMovedAt, laneStoppedSinceMs, LANE_STUCK_AFTER_MS } from "@/lib/pipelines/laneMovement";
import { pausedByOperator } from "@/lib/pipelines/pauseReminder";
import { PIPELINE_MERGE_LIVE_STATES, type Pipeline } from "@/lib/pipelines/types";
import { overlayAttentionRoutes } from "@/lib/attention/routeOverlay";
import { waitingRoundIds } from "@/lib/attention/routing";
import { laneRouteNow } from "@/lib/attention/routeTypes";
import { seatDecisionNotices, withPrototypeReviewSummaries } from "@/lib/prototypeReview/read";
import type { BoardTask } from "@/lib/tasks/types";

import type { MaintenanceTriage, StuckLaneClose, StuckLaneForSeat, StuckLaneRule } from "./types";

/** A stopped lane that has stood this long, with no movement of its own and no
    live work, is stale: closed by itself, its branch kept. */
export const STUCK_LANE_STALE_AFTER_MS = 14 * 24 * 60 * 60_000;
/** Lanes the stored seat list keeps; the rest are counted. */
export const STUCK_LANE_SEAT_LIMIT = 200;
/** One run's whole budget for reading evidence. A lane it did not reach goes to
    the seat and is examined first by the next run. */
export const STUCK_LANE_TRIAGE_BUDGET_MS = 90_000;
const GIT_TIMEOUT_MS = 10_000;
const LIVENESS_STALL_AFTER_MS = 30 * 60_000;
/** Rows one targeted activity read may answer: one per retained transcript. */
const LIVENESS_ROWS = 20;

export interface StuckLaneTriagePorts {
  sources: Pick<SeatTickSources, "now" | "pipelines" | "tasks" | "allTasks" | "liveness">;
  /** Runs Git in `cwd` and answers its output; throws when it fails. */
  git?: (args: string[], cwd: string, timeoutMs: number) => Promise<string>;
  exists?: (directory: string) => boolean;
  /** The lane as stored now, with the revision a close is fenced on. */
  record?: (pipelineId: string) => Promise<{ pipeline: Pipeline; revision: string } | null>;
  /** Closes the lane only while it is still at `revision` and `admit` accepts. */
  closeLane?: (pipelineId: string, revision: string, admit: () => void) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** The registry's record of work on these conversations. Two readings differ
      once anything new has reached one of them. */
  workStamp?: (conversationIds: readonly string[]) => string;
  /** Records the evidence on one of the lane's tasks. */
  noteTask?: (taskId: string, line: string) => void;
  /** Lane ids an earlier run left for the seat; examined after the others. */
  seen?: ReadonlySet<string>;
  /** The record as the previous attempt of this same run left it. */
  resume?: MaintenanceTriage | null;
  save: (triage: MaintenanceTriage) => void;
  budgetMs?: number;
}

const run = promisify(execFile);
const productionGit: NonNullable<StuckLaneTriagePorts["git"]> = async (args, cwd, timeoutMs) =>
  (await run("git", args, { cwd, timeout: timeoutMs, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })).stdout;

const productionRecord: NonNullable<StuckLaneTriagePorts["record"]> = async pipelineId => {
  const { findPipelineRecord, pipelineRevision } = await import("@/lib/pipelines/store");
  const pipeline = findPipelineRecord(pipelineId);
  return pipeline ? { pipeline, revision: pipelineRevision(pipeline) } : null;
};

/** What new work on a conversation changes in the registry: its turn, its
    hosts, a delivery or a launch. */
export function laneWorkStamp(conversationIds: readonly string[], registry?: Pick<AgentRegistry, "livenessConversationSnapshot">): string {
  return JSON.stringify(conversationIds.map(conversationId => {
    const rows = (registry ?? agentRegistry()).livenessConversationSnapshot(conversationId);
    return [conversationId,
      Object.values(rows.conversations).map(row => [row.id, row.generations.length, row.turn.state, row.turn.terminalAt]),
      Object.values(rows.entries).map(row => [row.status, row.claimEpoch, row.pendingAction, row.structuredHost?.activeTurnRef ?? null]),
      Object.values(rows.heldDeliveries).map(row => [row.id, row.state]),
      Object.values(rows.receipts).map(row => [row.launchId, row.state])];
  }));
}

const productionClose: NonNullable<StuckLaneTriagePorts["closeLane"]> = async (pipelineId, revision, admit) => {
  const { patchPipeline } = await import("@/lib/pipelines/engine");
  const { findPipelineRecord, pipelineRevision } = await import("@/lib/pipelines/store");
  /* The engine asks this before it enters the pipeline mutation, inside it and
     before it persists, so a lane that moved or took new work after it was
     examined is refused. */
  const unchanged = () => {
    const current = findPipelineRecord(pipelineId);
    if (current?.state === "closed") return;
    if (!current || pipelineRevision(current) !== revision) throw new Error("the lane changed after it was examined");
    admit();
  };
  try {
    const result = await patchPipeline(pipelineId, { action: "close" }, undefined, { kind: "agent", role: "board-maintenance", conversationId: null }, unchanged);
    return result.error ? { ok: false, error: result.error } : { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "close failed" };
  }
};

const bounded = (text: string, max: number) => redactMonitorText(text).replace(/\s+/g, " ").trim().slice(0, max);
const day = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Controller or publication work a close would cut across, or null. A record
    the engine keeps after its work settled holds nothing. */
function inFlight(lane: Pipeline, now: number): string | null {
  if (lane.closeTeardown && lane.closeTeardown.phase !== "settled") return "a close is still in progress";
  if (lane.delivery?.operation && lane.delivery.operation.state !== "settled") return "a publication is still in progress";
  if (lane.delivery?.pendingFirstPullRequest || lane.delivery?.pendingPullRequestRefresh) return "its pull request is still being opened or updated";
  if (lane.publicationAdmission?.state === "pending" || lane.remoteAction?.state === "pending") return "a delivery action is still pending";
  if (lane.merge && (PIPELINE_MERGE_LIVE_STATES.has(lane.merge.state) || lane.merge.state === "refreshing")) return "its merge is still running";
  if (lane.runs.some(entry => entry.attempts.some(attempt => attempt.activation && attempt.activation.phase !== "settled"))) return "a stage launch is still in progress";
  /* A later attempt supersedes what an earlier one had scheduled. */
  for (const attempt of lane.runs.flatMap(entry => entry.attempts.slice(-1))) {
    if (attempt.backgroundWait && Date.parse(attempt.backgroundWait.until) > now) return "a stage is waiting for background work";
    if (attempt.providerWait?.stageRetry && !attempt.providerWait.retryCancelled || attempt.suspension?.retryRequestedAt) return "an automatic retry is scheduled";
    if (attempt.publicationRetry && !attempt.publicationRetry.exhausted) return "a publication retry is scheduled";
  }
  return null;
}

/** Why the lane is held back from every automatic close, or null. */
function held(lane: Pipeline, tasks: readonly BoardTask[], formWaits: ReadonlySet<string>, systemOwned: ReadonlySet<string>, now: number): string | null {
  if (lane.state === "paused" && pausedByOperator(lane)) return "paused by the operator; only the operator resumes it";
  const condition = lane.state === "paused" ? lane.pause?.resumeCondition : undefined;
  if (condition?.kind === "account-usage" || condition?.kind === "date" && Date.parse(condition.at) > now) return "paused until its resume condition is met";
  if (formWaits.has(lane.id)) return "waits on the operator's decision form";
  if (systemOwned.has(lane.id)) return "an automatic retry owns it";
  for (const task of tasks) {
    if (task.hold?.kind === "operator") return "its task waits for an action only the operator can take";
    if (task.hold?.until && Date.parse(task.hold.until) > now) return `its task is held until ${task.hold.until.slice(0, 10)}`;
  }
  return inFlight(lane, now);
}

/** Every conversation that has run work for the lane, newest attempt first. A
    launch retired before any host ran it is the one kind left out. */
function laneConversations(lane: Pipeline): string[] {
  const attempts = lane.runs.flatMap(entry => entry.attempts)
    .sort((a, b) => Date.parse(b.startedAt ?? "") - Date.parse(a.startedAt ?? "") || 0);
  return [...new Set([
    ...attempts.flatMap(attempt => [
      attempt.conversationId,
      ...(attempt.runtimeSwitches ?? []).flatMap(change => [change.from.conversationId, change.launch?.conversationId]),
      attempt.priorWriterStop?.conversationId,
      ...(attempt.priorWriterStops ?? []).map(stop => stop.conversationId),
    ]),
    ...(lane.unconfirmedHosts ?? []).map(host => host.conversationId),
  ].filter((id): id is string => !!id))];
}

/** A host that exited over a settled turn, or one that is alive and idle. */
const quiet = (row: AgentLivenessRecord) => row.lifecycle === "gone"
  || row.lifecycle === "waiting" && (row.reason === "host_alive_turn_idle" || row.reason === "pipeline_stage_settled");

/** Why the lane's agents are not proven idle, or null when every one is. */
async function liveWork(lane: Pipeline, sources: StuckLaneTriagePorts["sources"], deadline: number): Promise<string | null> {
  if (lane.runs.some(entry => entry.attempts.some(attempt => !attempt.conversationId && !attempt.completedAt
    && (attempt.launchId || attempt.agentPath || attempt.paneId)))) return "a stage launch of this lane cannot be checked for a working agent";
  for (const conversationId of laneConversations(lane)) {
    if (Date.now() >= deadline) return "not every agent of this lane could be checked within this run's time budget";
    let rows: AgentLivenessRecord[];
    try { rows = await sources.liveness({ conversationId, stallAfterMs: LIVENESS_STALL_AFTER_MS, limit: LIVENESS_ROWS }); }
    catch { return "agent activity could not be read"; }
    /* An empty answer is what a spent read budget or an unknown transcript
       gives, so it says nothing about the agent. */
    if (!rows.length) return "agent activity could not be confirmed for every conversation of this lane";
    if (!rows.every(quiet)) return "an agent of this lane is still working";
  }
  return null;
}

interface Evidence {
  /** Set when every commit of the lane is proven to be on its base branch. */
  onMain: string | null;
  /** The newest commit any of the lane's heads holds. */
  commitAt: number | null;
  /** The lane holds commits of its own whose work is not proven on the base. */
  unproven: boolean;
}

/** Reads the lane's Git evidence, or says why it cannot be trusted. */
async function gitEvidence(lane: Pipeline, ports: Required<Pick<StuckLaneTriagePorts, "git" | "exists">>, deadline: number): Promise<Evidence | { unreadable: string }> {
  const { git, exists } = ports;
  const timeout = () => Math.max(1, Math.min(GIT_TIMEOUT_MS, deadline - Date.now()));
  const worktree = lane.worktreeDir && exists(lane.worktreeDir) ? lane.worktreeDir : null;
  if (worktree) {
    let status: string;
    try { status = await git(["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"], worktree, timeout()); }
    catch { return { unreadable: "its worktree could not be read" }; }
    if (status.trim()) return { unreadable: "its worktree holds uncommitted changes" };
  }
  if (!lane.repoDir || !exists(lane.repoDir)) {
    /* A lane that never provisioned has no work to lose. */
    return lane.lastPassedCommit ? { unreadable: "its repository is not on this machine" } : { onMain: null, commitAt: null, unproven: false };
  }
  const repo = lane.repoDir;
  const read = (args: string[], cwd = repo) => git(args, cwd, timeout());
  const resolve = async (name: string, cwd = repo): Promise<string | null> => {
    try { return (await read(["rev-parse", "--verify", "--quiet", `${name}^{commit}`], cwd)).trim() || null; }
    catch { return null; }
  };
  try { await read(["rev-parse", "--git-dir"]); }
  catch { return { unreadable: "its repository could not be read" }; }
  const branchTip = lane.branch ? await resolve(`refs/heads/${lane.branch}`) : null;
  const heads = [...new Set([
    branchTip,
    worktree ? await resolve("HEAD", worktree) : null,
    /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(lane.lastPassedCommit) ? await resolve(lane.lastPassedCommit) : null,
  ].filter((head): head is string => !!head))];
  if (!heads.length) {
    return lane.lastPassedCommit ? { unreadable: "its commits are not on this machine" } : { onMain: null, commitAt: null, unproven: false };
  }
  let commitAt: number | null = null;
  for (const head of heads) {
    const seconds = Number((await read(["log", "-1", "--format=%ct", head])).trim());
    if (Number.isFinite(seconds)) commitAt = Math.max(commitAt ?? 0, seconds * 1000);
  }
  const base = lane.baseRef ? await resolve(lane.baseRef) : null;
  const own: string[] = [];
  for (const head of heads) {
    if (head === base) continue;
    if (base && Number((await read(["rev-list", "--count", `${base}..${head}`])).trim()) === 0) continue;
    own.push(head);
  }
  if (!base) return { onMain: null, commitAt, unproven: true };
  if (!own.length) return { onMain: null, commitAt, unproven: false };
  const baseBranch = lane.baseBranch || "main";
  if (!/^[A-Za-z0-9._/-]+$/.test(baseBranch) || baseBranch.includes("..")) return { onMain: null, commitAt, unproven: true };
  const tracking = `refs/remotes/origin/${baseBranch}`;
  const local = `refs/heads/${baseBranch}`;
  let ref = await resolve(tracking) ? tracking : null;
  /* A local branch can hold work nobody published. It proves delivery only where
     there is nowhere else to deliver to: no remote on the lane or the repository. */
  if (!ref && !lane.delivery?.target.remote && !(await read(["remote"])).trim() && await resolve(local)) ref = local;
  if (!ref) return { onMain: null, commitAt, unproven: true };
  const proofs: string[] = [];
  for (const head of own) {
    const proof = await onRef(read, head, ref, base);
    if (!proof) return { onMain: null, commitAt, unproven: true };
    proofs.push(proof);
  }
  return { onMain: `${proofs.join("; ")} (${ref.replace(/^refs\/(?:heads|remotes)\//, "")})`, commitAt, unproven: false };
}

/**
 * Whether `head`'s own work is on `ref`. Its work is what it changed since it
 * parted from `ref`, or, for a head `ref` already contains, since the lane began:
 * containment alone proves nothing, because a merge can be reverted. Every such
 * path must have carried the head's blob somewhere in `ref`'s history since (a
 * squash or batch merge changes commit identity, so blobs are what is compared),
 * none may stand as it was before the work, and applying the work to `ref` again
 * must add nothing.
 */
async function onRef(read: (args: string[]) => Promise<string>, head: string, ref: string, laneBase: string): Promise<string | null> {
  const fork = (await read(["merge-base", head, `${ref}^{commit}`])).trim();
  const contained = fork === head;
  if (!contained && Number((await read(["rev-list", "--count", "--no-merges", `${ref}..${head}`])).trim()) === 0) return null;
  const start = contained ? (await read(["merge-base", head, laneBase])).trim() : fork;
  const changed = gitPostimages(await read(["diff", "--raw", "-z", "--no-abbrev", "--no-renames", start, head, "--"]));
  if (!changed.length) return `head ${head.slice(0, 8)} holds nothing it lacks`;
  if (await localLaneContentMissing(start, head, ref, read)) return null;
  const paths = changed.map(([file]) => file);
  const standing = new Set(gitPostimages(await read(["--literal-pathspecs", "diff", "--raw", "-z", "--no-abbrev", "--no-renames", start, ref, "--", ...paths])).map(([file]) => file));
  if (paths.some(file => !standing.has(file))) return null;
  if (await reapplyAdds(read, start, head, ref)) return null;
  return `head ${head.slice(0, 8)}: all ${paths.length} changed path(s) landed with the same blobs and still stand`;
}

/**
 * Whether a three-way merge of `head` into `ref` over `start` would still change
 * a path, which is what a revert leaves behind even after the same file moved on.
 * A path that conflicts says nothing either way. The merge runs in a throwaway
 * repository that reads the lane's objects, writes only its own and merges text
 * whatever the lane's repository configures (Git 2.38 or newer).
 */
async function reapplyAdds(read: (args: string[]) => Promise<string>, start: string, head: string, ref: string): Promise<boolean> {
  const objects = (await read(["rev-parse", "--path-format=absolute", "--git-path", "objects"])).trim();
  const proof = await fs.promises.mkdtemp(path.join(os.tmpdir(), "llv-triage-proof-"));
  try {
    for (const directory of ["objects/info", "refs", "info"]) await fs.promises.mkdir(path.join(proof, directory), { recursive: true });
    await Promise.all(Object.entries({
      HEAD: "ref: refs/heads/proof\n",
      config: "[core]\n\tbare = true\n[merge]\n\trenames = false\n[user]\n\tname = Delegatus\n\temail = maintenance@invalid\n",
      "info/attributes": "* merge=text\n",
      "objects/info/alternates": `${JSON.stringify(objects)}\n`,
    }).map(([file, body]) => fs.promises.writeFile(path.join(proof, file), body)));
    const own = (args: string[]) => read([`--git-dir=${proof}`, ...args]);
    const commit = async (tree: string, parent?: string) => (await own(["commit-tree", `${tree}^{tree}`, ...parent ? ["-p", parent] : [], "-m", "delivery proof", "--no-gpg-sign"])).trim();
    /* The throwaway repository holds no refs, so the base tip goes in by id. */
    const tip = (await read(["rev-parse", "--verify", `${ref}^{commit}`])).trim();
    const base = await commit(start);
    const ours = await commit(tip, base);
    const theirs = await commit(head, base);
    let merged: string;
    try { merged = await own(["merge-tree", "--write-tree", "--name-only", "-z", "--no-messages", ours, theirs]); }
    catch (error) {
      /* Exit 1 is a merge with conflicts, answered like a clean one. */
      const refused = error as { code?: unknown; stdout?: unknown };
      if (refused.code !== 1 || typeof refused.stdout !== "string") throw error;
      merged = refused.stdout;
    }
    const [tree, ...conflicts] = merged.split("\0").filter(Boolean);
    const added = (await own(["diff-tree", "-r", "--name-only", "-z", "--no-renames", ours, tree!])).split("\0").filter(Boolean);
    return added.some(file => !conflicts.includes(file));
  } finally {
    await fs.promises.rm(proof, { recursive: true, force: true });
  }
}

type Verdict = { close: { rule: StuckLaneRule; evidence: string } } | { seat: string };

async function judge(lane: Pipeline, context: {
  ports: Required<Pick<StuckLaneTriagePorts, "git" | "exists">> & StuckLaneTriagePorts;
  tasks: readonly BoardTask[]; formWaits: ReadonlySet<string>; systemOwned: ReadonlySet<string>; now: number; deadline: number;
}): Promise<Verdict> {
  const { ports, now, deadline } = context;
  const since = laneStoppedSinceMs(lane)!;
  const linked = context.tasks.filter(task => lane.taskIds.includes(task.id));
  const holding = held(lane, linked, context.formWaits, context.systemOwned, now);
  if (holding) return { seat: holding };
  const working = await liveWork(lane, ports.sources, deadline);
  if (working) return { seat: working };
  let evidence: Evidence | { unreadable: string };
  try { evidence = await gitEvidence(lane, ports, deadline); }
  catch { evidence = { unreadable: "its Git evidence could not be read" }; }
  if ("unreadable" in evidence) return { seat: evidence.unreadable };
  if (evidence.onMain) return { close: { rule: "on-main", evidence: `its work is on the base branch: ${evidence.onMain}` } };
  const moved = laneMovedAt(lane);
  const lastMovement = Math.max(since, Number.isFinite(moved) ? moved : since, evidence.commitAt ?? since);
  if (now - lastMovement > STUCK_LANE_STALE_AFTER_MS) {
    const days = Math.floor((now - since) / (24 * 60 * 60_000));
    return { close: { rule: "stale", evidence: `stopped since ${day(since)} (${days} d), nothing moved since ${day(lastMovement)}, no agent working, nothing uncommitted${evidence.unproven ? "; its branch keeps work that is not proven on the base branch" : ""}` } };
  }
  const stop = lane.state === "paused" ? lane.pause?.reason ?? lane.stateDetail : lane.stateDetail;
  return { seat: `${evidence.unproven ? "its work is not proven on the base branch" : "it has no commits to deliver"}${stop ? `; ${stop}` : ""}` };
}

/**
 * Triages the project's stuck lanes once. The record is saved before the first
 * close and after every close, so a restart finishes what was started and closes
 * nothing twice.
 */
export async function triageStuckLanes(project: string, input: StuckLaneTriagePorts): Promise<MaintenanceTriage> {
  const ports = { ...input, git: input.git ?? productionGit, exists: input.exists ?? fs.existsSync };
  const record = input.record ?? productionRecord;
  const closeLane = input.closeLane ?? productionClose;
  const workStamp = input.workStamp ?? (conversations => laneWorkStamp(conversations));
  const budget = input.budgetMs ?? STUCK_LANE_TRIAGE_BUDGET_MS;
  const now = ports.sources.now();
  const deadline = Date.now() + budget;
  const lanes = ports.sources.pipelines().filter(lane => canonicalOrchestratorProject(lane.project) === project);
  /* What the board holds against these lanes, as it reads at this moment. */
  const board = (rows: readonly Pipeline[], at: number) => {
    const every = (ports.sources.allTasks ?? ports.sources.tasks)();
    const tasks = every.filter(task => canonicalOrchestratorProject(task.project) === project);
    /* The routes are stamped on copies: the stored records keep none. */
    const routed = rows.filter(isStoppedLane).map(lane => ({ ...lane }));
    if (routed.length) {
      const decisions = seatDecisionNotices(project);
      overlayAttentionRoutes([], routed, waitingRoundIds(withPrototypeReviewSummaries(every, undefined, at), decisions), at / 1000);
    }
    return {
      tasks,
      formWaits: new Set(routed.filter(lane => laneRouteNow(lane)?.owner === "form").map(lane => lane.id)),
      systemOwned: new Set(routed.filter(lane => laneRouteNow(lane)?.owner === "system").map(lane => lane.id)),
    };
  };
  const stuck = lanes.flatMap(lane => {
    const since = laneStoppedSinceMs(lane);
    return since !== null && now - since > LANE_STUCK_AFTER_MS ? [{ lane, since }] : [];
  }).sort((a, b) => a.since - b.since || a.lane.id.localeCompare(b.lane.id));

  const previous = input.resume ?? null;
  const triage: MaintenanceTriage = { at: previous?.at ?? new Date(now).toISOString(), closing: [], closed: [...previous?.closed ?? []], seat: [], seatOmitted: 0, done: false };
  const recordClose = (close: StuckLaneClose) => {
    const at = new Date(ports.sources.now()).toISOString();
    triage.closed.push({ ...close, at });
    const line = `Board maintenance ${at.slice(0, 10)}: closed pipeline ${close.pipelineId} (${close.rule}) — ${close.evidence}. Its branch and worktree are kept.`;
    for (const taskId of close.taskIds) {
      /* A task whose details are full still has the record on the run. */
      try { input.noteTask?.(taskId, line); } catch (error) { console.error("[board maintenance] evidence line refused", error instanceof Error ? error.name : "unknown"); }
    }
  };
  /* A close this run had planned and the store now shows closed was made. Any
     other planned lane is judged again below. */
  for (const planned of previous?.closing ?? []) {
    if (triage.closed.some(row => row.pipelineId === planned.pipelineId)) continue;
    if ((await record(planned.pipelineId))?.pipeline.state === "closed") recordClose(planned);
  }

  const forSeat: StuckLaneForSeat[] = [];
  const handOver = (lane: Pipeline, since: number, reason: string) => forSeat.push({
    pipelineId: lane.id, taskIds: [...lane.taskIds], state: lane.state as StuckLaneForSeat["state"], since: new Date(since).toISOString(), reason: bounded(reason, 200),
  });
  const examined = [...stuck].sort((a, b) => Number(input.seen?.has(a.lane.id) ?? false) - Number(input.seen?.has(b.lane.id) ?? false));
  const context = { ports, ...board(lanes, now), now, deadline };
  const planned: Array<{ lane: Pipeline; since: number; revision: string; close: StuckLaneClose }> = [];
  for (const { lane, since } of examined) {
    if (Date.now() >= deadline) { handOver(lane, since, "not examined within this run's time budget"); continue; }
    /* Judged on the stored record, whose revision then fences the close. */
    const stored = await record(lane.id);
    if (!stored || laneStoppedSinceMs(stored.pipeline) === null) continue;
    const verdict = await judge(stored.pipeline, context);
    if ("seat" in verdict) handOver(stored.pipeline, since, verdict.seat);
    else planned.push({ lane: stored.pipeline, since, revision: stored.revision, close: { pipelineId: lane.id, taskIds: [...lane.taskIds], ...verdict.close, evidence: bounded(verdict.close.evidence, 400) } });
  }

  const save = (done: boolean) => {
    const ordered = [...forSeat].sort((a, b) => a.since.localeCompare(b.since) || a.pipelineId.localeCompare(b.pipelineId));
    triage.seat = ordered.slice(0, STUCK_LANE_SEAT_LIMIT);
    triage.seatOmitted = ordered.length - triage.seat.length;
    triage.done = done;
    input.save(structuredClone(triage));
  };
  triage.closing = planned.map(entry => entry.close);
  save(false);
  /* Work can reach a lane while the others are examined, so each is proven again
     right before its close, within a budget of its own. */
  const closeDeadline = Date.now() + budget;
  const closeProven = async (entry: (typeof planned)[number]): Promise<string | null> => {
    if (Date.now() >= closeDeadline) return "not closed within this run's time budget";
    const stored = await record(entry.lane.id);
    if (!stored || stored.revision !== entry.revision) return "closing it was refused: the lane changed after it was examined";
    const conversations = laneConversations(stored.pipeline);
    /* Read before the evidence, so whatever arrives from here on shows at admission. */
    let stamp: string;
    try { stamp = workStamp(conversations); }
    catch { return "closing it was refused: its agents' records could not be read"; }
    const at = ports.sources.now();
    const verdict = await judge(stored.pipeline, { ports, ...board([stored.pipeline], at), now: at, deadline: closeDeadline });
    if ("seat" in verdict) return `closing it was refused: ${verdict.seat}`;
    const close = { ...entry.close, ...verdict.close, evidence: bounded(verdict.close.evidence, 400) };
    triage.closing = triage.closing.map(row => row.pipelineId === close.pipelineId ? close : row);
    save(false);
    const result = await closeLane(entry.lane.id, entry.revision, () => {
      if (workStamp(conversations) !== stamp) throw new Error("an agent of this lane received new work during the close");
    });
    if (!result.ok) return `closing it was refused: ${result.error}`;
    recordClose(close);
    return null;
  };
  for (const entry of planned) {
    const refused = await closeProven(entry);
    triage.closing = triage.closing.filter(row => row.pipelineId !== entry.lane.id);
    if (refused) handOver(entry.lane, entry.since, refused);
    save(false);
  }
  save(true);
  return triage;
}
