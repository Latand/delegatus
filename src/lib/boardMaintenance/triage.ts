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
 * liveness read leaves the lane for the seat.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";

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
/** The newest conversations of a lane asked whether anything still works. */
const LIVE_CONVERSATIONS = 6;

export interface StuckLaneTriagePorts {
  sources: Pick<SeatTickSources, "now" | "pipelines" | "tasks" | "liveness">;
  /** Runs Git in `cwd` and answers its output; throws when it fails. */
  git?: (args: string[], cwd: string, timeoutMs: number) => Promise<string>;
  exists?: (directory: string) => boolean;
  /** The lane as stored now, with the revision a close is fenced on. */
  record?: (pipelineId: string) => Promise<{ pipeline: Pipeline; revision: string } | null>;
  /** Closes the lane only while it is still at `revision`. */
  closeLane?: (pipelineId: string, revision: string) => Promise<{ ok: true } | { ok: false; error: string }>;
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

const productionClose: NonNullable<StuckLaneTriagePorts["closeLane"]> = async (pipelineId, revision) => {
  const { patchPipeline } = await import("@/lib/pipelines/engine");
  const { findPipelineRecord, pipelineRevision } = await import("@/lib/pipelines/store");
  /* The engine asks this before it enters the pipeline mutation, inside it and
     before it persists, so a lane that moved after it was examined is refused. */
  const unchanged = () => {
    const current = findPipelineRecord(pipelineId);
    if (!current || current.state !== "closed" && pipelineRevision(current) !== revision) {
      throw new Error("the lane changed after it was examined");
    }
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

async function liveWork(lane: Pipeline, sources: StuckLaneTriagePorts["sources"]): Promise<string | null> {
  const attempts = lane.runs.flatMap(entry => entry.attempts).filter(attempt => attempt.conversationId)
    .sort((a, b) => Date.parse(b.startedAt ?? "") - Date.parse(a.startedAt ?? "") || 0);
  for (const conversationId of [...new Set(attempts.map(attempt => attempt.conversationId!))].slice(0, LIVE_CONVERSATIONS)) {
    let rows: Awaited<ReturnType<SeatTickSources["liveness"]>>;
    try { rows = await sources.liveness({ conversationId, stallAfterMs: LIVENESS_STALL_AFTER_MS }); }
    catch { return "agent activity could not be read"; }
    if (rows.some(row => row.lifecycle === "starting" || row.lifecycle === "running" || row.lifecycle === "stalled"
      || row.lifecycle === "waiting" && row.turnState === "busy")) return "an agent of this lane is still working";
  }
  return null;
}

interface Evidence {
  /** Set when every commit of the lane is proven to be on its base branch. */
  onMain: string | null;
  /** The newest commit any of the lane's heads holds. */
  commitAt: number | null;
  /** Commits of its own the lane's branch still holds that are not proven on main. */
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
  for (const ref of [`refs/remotes/origin/${baseBranch}`, `refs/heads/${baseBranch}`]) {
    if (!await resolve(ref)) continue;
    const proofs: string[] = [];
    for (const head of own) {
      const proof = await onRef(read, head, ref);
      if (!proof) break;
      proofs.push(proof);
    }
    if (proofs.length === own.length) {
      return { onMain: `${proofs.join("; ")} (${ref.replace(/^refs\/(?:heads|remotes)\//, "")})`, commitAt, unproven: false };
    }
  }
  return { onMain: null, commitAt, unproven: true };
}

/**
 * Whether `head`'s own work is on `ref`: its commits are there, or every path it
 * changed since the two parted carried the same blob somewhere in the branch's
 * history since (a squash or batch merge changes commit identity, so blobs are
 * what is compared) and the branch has not since put that path back as it was.
 */
async function onRef(read: (args: string[]) => Promise<string>, head: string, ref: string): Promise<string | null> {
  const fork = (await read(["merge-base", head, `${ref}^{commit}`])).trim();
  if (fork === head) return `head ${head.slice(0, 8)} is contained in it`;
  if (Number((await read(["rev-list", "--count", "--no-merges", `${ref}..${head}`])).trim()) === 0) return null;
  const changed = gitPostimages(await read(["diff", "--raw", "-z", "--no-abbrev", "--no-renames", fork, head, "--"]));
  if (!changed.length) return `head ${head.slice(0, 8)} holds nothing it lacks`;
  if (await localLaneContentMissing(fork, head, ref, read)) return null;
  const paths = changed.map(([file]) => file);
  const standing = new Set(gitPostimages(await read(["--literal-pathspecs", "diff", "--raw", "-z", "--no-abbrev", "--no-renames", fork, ref, "--", ...paths])).map(([file]) => file));
  if (paths.some(file => !standing.has(file))) return null;
  return `head ${head.slice(0, 8)}: all ${paths.length} changed path(s) landed with the same blobs`;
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
  const working = await liveWork(lane, ports.sources);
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
    return { close: { rule: "stale", evidence: `stopped since ${day(since)} (${days} d), nothing moved since ${day(lastMovement)}, no agent working, nothing uncommitted${evidence.unproven ? "; its branch keeps commits that are not on the base branch" : ""}` } };
  }
  const stop = lane.state === "paused" ? lane.pause?.reason ?? lane.stateDetail : lane.stateDetail;
  return { seat: `${evidence.unproven ? "its commits are not on the base branch" : "it has no commits to deliver"}${stop ? `; ${stop}` : ""}` };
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
  const now = ports.sources.now();
  const deadline = Date.now() + (input.budgetMs ?? STUCK_LANE_TRIAGE_BUDGET_MS);
  const tasks = ports.sources.tasks().filter(task => canonicalOrchestratorProject(task.project) === project);
  const lanes = ports.sources.pipelines().filter(lane => canonicalOrchestratorProject(lane.project) === project);
  /* The routes are stamped on copies: the stored records keep none. */
  const routed = lanes.filter(isStoppedLane).map(lane => ({ ...lane }));
  if (routed.length) {
    const decisions = seatDecisionNotices(project);
    overlayAttentionRoutes([], routed, waitingRoundIds(withPrototypeReviewSummaries(ports.sources.tasks(), undefined, now), decisions), now / 1000);
  }
  const formWaits = new Set(routed.filter(lane => laneRouteNow(lane)?.owner === "form").map(lane => lane.id));
  const systemOwned = new Set(routed.filter(lane => laneRouteNow(lane)?.owner === "system").map(lane => lane.id));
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
  const context = { ports, tasks, formWaits, systemOwned, now, deadline };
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
  for (const entry of planned) {
    const result = await closeLane(entry.lane.id, entry.revision);
    triage.closing = triage.closing.filter(row => row.pipelineId !== entry.lane.id);
    if (result.ok) recordClose(entry.close);
    else handOver(entry.lane, entry.since, `closing it was refused: ${result.error}`);
    save(false);
  }
  save(true);
  return triage;
}
