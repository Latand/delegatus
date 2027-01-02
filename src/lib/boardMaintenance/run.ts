import { maintenanceWindowOpen } from "./window";
import { statePath } from "@/lib/configDir";
import { activeDrain } from "@/lib/selfUpdate/drain";
import { launchAutonomousConversation as launchMaintenanceConversation, observeSpawnedTurn, type AutonomousLaunchGuard } from "@/lib/agent/autonomousConversation";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createTask, patchTask } from "@/lib/tasks/commands";
import { loadTasksForList, mutateTasks, mutateTasksFile } from "@/lib/tasks/store";
import { taskSeatHoldingSnapshot } from "@/lib/tasks/seatHolding";
import { holdPullRequestState, seatRoundLookup } from "@/lib/tasks/holdEvidence";
import { waitingRoute, waitingRouteIndex } from "@/lib/tasks/waitingRoute";
import { overlayAttentionRoutes } from "@/lib/attention/routeOverlay";
import { waitingRoundIds } from "@/lib/attention/routing";
import { seatDecisionNotices, withPrototypeReviewSummaries } from "@/lib/prototypeReview/read";
import { archiveConversationPaths } from "@/lib/board/archivePlacement";
import { boardFor } from "@/lib/board/store";
import { applyBoardCommand } from "@/lib/board/command";
import { canonicalOrchestratorProject } from "@/lib/orchestrator/seats";
import { mergeOnReviewEnabled } from "@/lib/projects/settings";
import { operatorLocale, operatorTimeZone } from "@/lib/operator/settings";
import { repoDirForProject, pipelineSummary, viewerOwnProjectKeys, type SeatTickSources } from "@/lib/monitor/seatTickSources";
import { resolveRole } from "@/lib/roles/registry";
import { effectiveSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { SEAT_TICK_WAKE_INTERVAL_MS } from "@/lib/monitor/seatTick";
import type { SeatTickCheckInput } from "@/lib/monitor/types";
import { redactMonitorText } from "@/lib/monitor/redact";
import { spawnNoticeFinalMessage } from "@/lib/spawnNotice/production";
import { claimMaintenanceRun, readMaintenanceProject, readMaintenanceRun, maintenanceRuns, previousMaintenanceRun, patchMaintenanceRun, recordMaintenanceTriage } from "./store";
import { triageStuckLanes, type StuckLaneTriagePorts } from "./triage";
import { maintenanceRunIsLive, MAINTENANCE_LAUNCH_TIMEOUT_MS, MAINTENANCE_LAUNCH_GRACE_MS, MAINTENANCE_RUN_TIMEOUT_MS, type MaintenanceRun } from "./types";
import { maintenanceBrief, maintenanceCardText, maintenanceCardDetails, parseMaintenanceReport } from "./text";
import { newestWorkAt, taskWorkEvidence, type TaskWorkEvidence, type WorkerEvidence } from "./evidence";

export interface BoardMaintenanceController {
  reconcile(project: string, sweepIsCurrent?: SeatTickCheckInput["sweepIsCurrent"]): Promise<string | null>;
  launchIfDue(input: SeatTickCheckInput): Promise<string | null>;
}
export interface MaintenanceObservation {
  state: "running" | "ended" | "failed";
  failure?: MaintenanceRun["failure"];
  conversationId?: string;
  launchId?: string;
  path?: string | null;
  finalText?: string | null;
  turnError?: string | null;
}
export interface BoardMaintenancePorts {
  sources: SeatTickSources;
  launch?: typeof launchMaintenanceConversation;
  observe?: (run: MaintenanceRun) => Promise<MaintenanceObservation>;
  evidence?: (project: string, now: number, repoDir: string | null) => Promise<TaskWorkEvidence[]>;
  /** Replaces what the stuck-lane triage reads and does (`triage.ts`). */
  triage?: Partial<Pick<StuckLaneTriagePorts, "git" | "exists" | "record" | "closeLane" | "workStamp" | "budgetMs">>;
  archive?: (run: MaintenanceRun) => void;
  locale?: () => "uk" | "en";
  timeZone?: () => string | undefined;
  launchTimeoutMs?: number;
}

export { launchAutonomousConversation as launchMaintenanceConversation } from "@/lib/agent/autonomousConversation";
export async function maintenanceWorkEvidence(project: string, now: number, sources: SeatTickSources, repoDir: string | null): Promise<TaskWorkEvidence[]> {
  const tasks = sources.tasks().filter(t => canonicalOrchestratorProject(t.project) === project && t.status !== "done");
  const pipelines = sources.pipelines().filter(p => canonicalOrchestratorProject(p.project) === project);
  const records = await sources.liveness({ project, stallAfterMs: 30 * 60_000, limit: 200 }).catch(() => []);
  const byId = new Map(records.filter(r => r.conversationId).map(r => [r.conversationId!, r]));
  const byPath = new Map(records.flatMap(r => [r.transcriptPath, ...(r.previousPaths ?? [])].map(path => [path, r] as const)));
  const branches = [...new Set(pipelines.map(p => p.branch).filter(Boolean))];
  const commits = new Map<string, string>();
  if (repoDir && branches.length) {
    try {
      const { stdout } = await promisify(execFile)("git", ["for-each-ref", "--format=%(refname:short) %(committerdate:unix)", "--", ...branches.map(b => `refs/heads/${b}`)], { cwd: repoDir, timeout: 5000, maxBuffer: 256 * 1024 });
      for (const line of stdout.split("\n")) {
        const match = /^(\S+) (\d+)$/.exec(line);
        if (match) commits.set(match[1], new Date(Number(match[2]) * 1000).toISOString());
      }
    } catch { /* The evidence line explicitly renders missing commits as unread. */ }
  }
  return tasks.map(task => {
    const lanes = pipelines.filter(p => p.taskIds?.includes(task.id));
    const workers: WorkerEvidence[] = [];
    const add = (id: string | null | undefined, via: WorkerEvidence["via"], pipelineId?: string, stageId?: string) => {
      if (!id || workers.some(w => w.conversationId === id && w.via === via)) return;
      const r = byId.get(id);
      workers.push({ conversationId: id, via, pipelineId, stageId, lifecycle: r?.lifecycle ?? "unknown", lastRecordAt: r?.lastRecordAt ?? null });
    };
    task.assignments.forEach(a => add(a.conversationId ?? (a.path ? byPath.get(a.path)?.conversationId : null), "assignment"));
    lanes.forEach(p => p.runs.forEach(r => r.attempts.forEach(a => add(a.conversationId, "stage", p.id, r.stageId))));
    return taskWorkEvidence(task, workers, lanes.map(p => ({ pipelineId: p.id, state: p.state, closedAt: p.closedAt, hiddenAt: p.hiddenAt, branch: p.branch, movedAt: newestWorkAt(pipelineSummary(p).activityAt ?? []), branchCommitAt: commits.get(p.branch) ?? null })), now);
  }).filter(e => e.verdict !== "idle");
}
export async function observeMaintenanceRun(run: MaintenanceRun, sources: SeatTickSources, finalMessage: typeof spawnNoticeFinalMessage = spawnNoticeFinalMessage): Promise<MaintenanceObservation> {
  return observeSpawnedTurn(run, sources, finalMessage, MAINTENANCE_LAUNCH_GRACE_MS);
}
function createCard(run: MaintenanceRun, ports: BoardMaintenancePorts): string {
  const input = { project: run.project, text: maintenanceCardText((ports.locale ?? (() => operatorLocale() ?? "uk"))(), run, ports.timeZone?.() ?? operatorTimeZone() ?? undefined), details: maintenanceCardDetails(run), icon: "brush-cleaning", color: "slate", placement: "unplaced", clientRequestId: `board-maintenance:${run.runId}` };
  const outcome = mutateTasksFile(state => {
    const result = createTask(state.tasks, input, state.recentCreates, { allowBoardOverflow: true });
    return { state: result.ok && !result.replay ? { tasks: result.tasks, recentCreates: result.recentCreates } : undefined, result };
  }, statePath("tasks.json"));
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome.task.id;
}
function patchCard(id: string, patch: Record<string, unknown>): void {
  mutateTasks(tasks => {
    const task = tasks.find(t => t.id === id);
    const safePatch = { ...patch };
    if (typeof safePatch.appendLine === "string" && task?.details?.split("\n").includes(safePatch.appendLine)) delete safePatch.appendLine;
    const outcome = patchTask(tasks, id, safePatch, undefined, { allowBoardOverflow: true });
    if (!outcome.ok) throw new Error(outcome.error);
    return { tasks: outcome.tasks, result: undefined };
  }, statePath("tasks.json"));
}
function archiveRun(run: MaintenanceRun, sources: SeatTickSources): void {
  if (!run.conversationId && !run.transcriptPath) return;
  const snapshot = sources.registry().readOnlySnapshot();
  const conversation = run.conversationId ? snapshot.conversations[run.conversationId as `conversation_${string}`] : null;
  const paths = [...new Set([...(conversation?.generations.map(g => g.path) ?? []), ...(run.transcriptPath ? [run.transcriptPath] : []), ...(run.launchId ? [`spawn:${run.launchId}`] : [])])];
  if (!paths.length) throw new Error("maintenance conversation has no archivable path yet");
  archiveConversationPaths(run.project, "archive", paths, snapshot, { boardFor, applyBoardCommand: (input, record) => applyBoardCommand(input, { registrySnapshot: () => record }) });
}
function settle(run: MaintenanceRun, patch: Partial<MaintenanceRun>, ports: BoardMaintenancePorts): void {
  const fresh = readMaintenanceRun(run.runId);
  if (!fresh || !maintenanceRunIsLive(fresh)) return;
  const next = { ...fresh, ...patch, ...(patch.log ? { log: { ...fresh.log, attention: patch.log.attention, leftAlone: patch.log.leftAlone, seat: patch.log.seat, verdict: patch.log.verdict } } : {}), endedAt: new Date(ports.sources.now()).toISOString() };
  if (next.failure) next.failure = { ...next.failure, detail: redactMonitorText(next.failure.detail).replace(/\s+/g, " ").slice(0, 300) };
  if (next.taskId) patchCard(next.taskId, { text: maintenanceCardText((ports.locale ?? (() => operatorLocale() ?? "uk"))(), next, ports.timeZone?.() ?? operatorTimeZone() ?? undefined), status: next.state === "succeeded" ? "done" : next.failure?.kind === "no-account" || next.failure?.kind === "needs-decision" ? "blocked" : "inbox", ...(next.state !== "succeeded" && (next.failure?.kind === "no-account" || next.failure?.kind === "needs-decision") ? { hold: { kind: "operator", note: "Review the maintenance failure and choose the next action." } } : { hold: null }), board: next.state === "succeeded" ? "hidden" : "shown", appendLine: `Result: ${next.state} ${next.endedAt}; ${next.failure ? `${next.failure.kind}: ${next.failure.detail}` : `${next.counts.writes} writes on ${next.counts.tasks} tasks${next.log.verdict ? "" : "; no verdict line"}`}.` });
  if (next.state === "succeeded") (ports.archive ?? (r => archiveRun(r, ports.sources)))(next);
  const superseded: string[] = [];
  const tasks = loadTasksForList(statePath("tasks.json"));
  for (const old of maintenanceRuns(run.project)) {
    if (old.runId === run.runId || !old.taskId || tasks.find(t => t.id === old.taskId)?.status === "done") continue;
    if (old.conversationId || old.transcriptPath) (ports.archive ?? (r => archiveRun(r, ports.sources)))(old);
    patchCard(old.taskId, { status: "done", board: "hidden", appendLine: `Superseded by maintenance run ${run.runId} (card ${run.taskId}).` });
    superseded.push(old.taskId);
  }
  patchMaintenanceRun(run.runId, { ...next, supersededTaskIds: superseded });
}
/** The engine the maintainer row launches on: what a refused launch ran on. */
function maintainerEngine(project: string): { engine?: "claude" | "codex" } {
  try {
    const resolved = resolveRole("maintainer", {}, {}, undefined, project);
    const engine = resolved.ok ? resolved.value.config.engine : null;
    return engine === "claude" || engine === "codex" ? { engine } : {};
  } catch { return {}; }
}
function deferMaintenanceAdmission(run: MaintenanceRun, ports: BoardMaintenancePorts): boolean {
  if (!activeDrain() || run.conversationId || run.launchId
    || ports.sources.registry().spawnReceiptForClientAttempt(run.clientAttemptId)) return false;
  if (!run.admissionDeferred) patchMaintenanceRun(run.runId, { admissionDeferred: true });
  return true;
}
function maintenanceScheduleHold(run: MaintenanceRun, ports: BoardMaintenancePorts): string | null {
  if (run.conversationId || run.launchId || ports.sources.registry().spawnReceiptForClientAttempt(run.clientAttemptId)) return null;
  const now = ports.sources.now();
  const settings = effectiveSeatTickSettings(ports.sources.settings(run.project), now, SEAT_TICK_WAKE_INTERVAL_MS);
  if (!settings.maintenance.enabled) return "maintenance: paused while maintenance is off";
  return maintenanceWindowOpen(settings.maintenance.window, now) ? null : "maintenance: outside scheduled window";
}

function maintenanceWaiting(project: string, tasks: ReturnType<SeatTickSources["tasks"]>, sources: SeatTickSources, evidence: readonly TaskWorkEvidence[], now: number) {
  if (!tasks.some(task => task.status === "blocked" && canonicalOrchestratorProject(task.project) === project)) {
    return { operator: 0, lines: [] };
  }
  const summarized = withPrototypeReviewSummaries(tasks, undefined, now);
  const waiting = summarized.filter(task => task.status === "blocked" && canonicalOrchestratorProject(task.project) === project);
  const lanes = sources.pipelines().filter(lane => canonicalOrchestratorProject(lane.project) === project).map(lane => ({ ...lane }));
  const seatDecisions = seatDecisionNotices(project);
  overlayAttentionRoutes([], lanes, waitingRoundIds(summarized, seatDecisions), now / 1000);
  // The same prerequisite evidence the seat tick reads, so both classify a wait alike.
  const index = waitingRouteIndex(summarized, lanes, new Set(evidence.flatMap(row => row.workers
    .filter(worker => worker.lifecycle === "running" || worker.lifecycle === "starting").map(worker => worker.conversationId))),
  {}, holdPullRequestState(summarized, sources.pipelines()), seatRoundLookup(seatDecisions));
  const working = new Set(evidence.filter(row => row.workers.some(worker =>
    worker.via === "assignment" && (worker.lifecycle === "running" || worker.lifecycle === "starting"))).map(row => row.taskId));
  const lines: string[] = [];
  let operator = 0;
  for (const task of waiting) {
    const route = waitingRoute(task, index, now, working.has(task.id));
    if (!route) continue;
    if (route.owner === "operator") operator++;
    else lines.push(`- ${task.id} | ${route.owner}/${route.rule} | ${route.action}`);
  }
  return { operator, lines };
}

/** Closes and hands over the project's stuck lanes, once per run. A triage that
    cannot run says so on the run and never holds the agent back. */
async function triageRun(run: MaintenanceRun, ports: BoardMaintenancePorts): Promise<void> {
  if (run.log.triage?.done) return;
  const previous = previousMaintenanceRun(run.project, run.runId);
  try {
    await triageStuckLanes(run.project, {
      ...ports.triage,
      sources: ports.sources,
      seen: new Set(previous?.log.triage?.seat.map(row => row.pipelineId)),
      resume: run.log.triage ?? null,
      save: triage => recordMaintenanceTriage(run.runId, triage),
      noteTask: (taskId, line) => patchCard(taskId, { appendLine: line }),
    });
  } catch (error) {
    const held = readMaintenanceRun(run.runId)?.log.triage;
    recordMaintenanceTriage(run.runId, { at: held?.at ?? new Date(ports.sources.now()).toISOString(), closing: [], closed: held?.closed ?? [],
      seat: held?.seat ?? [], seatOmitted: held?.seatOmitted ?? 0, done: true,
      error: redactMonitorText(error instanceof Error ? error.message : "stuck-lane triage failed").replace(/\s+/g, " ").slice(0, 300) });
  }
}

async function launchRun(run: MaintenanceRun, ports: BoardMaintenancePorts, sweepIsCurrent?: SeatTickCheckInput["sweepIsCurrent"]): Promise<string> {
  if (deferMaintenanceAdmission(run, ports)) return "maintenance: held for the automatic update";
  // Recovered claims and launch replays obey the current switch too.
  const wakesEnabled = () => effectiveSeatTickSettings(ports.sources.settings(run.project), ports.sources.now(), SEAT_TICK_WAKE_INTERVAL_MS).enabled;
  if (!wakesEnabled()) return "maintenance: paused while wakes are off";
  let scheduleHold = maintenanceScheduleHold(run, ports);
  if (scheduleHold) return scheduleHold;
  if (!run.taskId) {
    run = patchMaintenanceRun(run.runId, { taskId: createCard(run, ports) })!;
  }
  if (!run.launchBody) {
    await triageRun(run, ports);
    run = readMaintenanceRun(run.runId)!;
    if (!maintenanceRunIsLive(run)) return "maintenance: already settled";
  }
  if (!run.repoDir) { settle(run, { state: "failed", failure: { kind: "no-repository", detail: "project repository could not be found" } }, ports); return "maintenance: failed, no repository"; }
  if (!run.launchBody) {
    const previous = previousMaintenanceRun(run.project, run.runId);
    const evidence = await (ports.evidence ?? ((project, now, cwd) => maintenanceWorkEvidence(project, now, ports.sources, cwd)))(run.project, ports.sources.now(), run.repoDir);
    if (deferMaintenanceAdmission(run, ports)) return "maintenance: held for the automatic update";
    const tasks = ports.sources.tasks();
    const now = ports.sources.now();
    const holding = taskSeatHoldingSnapshot();
    let deployment: ReturnType<SeatTickSources["latestDeployment"]> = { state: "ok", value: null };
    try { deployment = ports.sources.latestDeployment(); } catch { /* installs without a deployment ledger */ }
    const productionLine = viewerOwnProjectKeys().includes(run.project) ? `Delegatus deployment: ${(deployment.state === "ok" ? deployment.value?.revision : null) ?? "unread"}; for a deployed note, confirm it succeeded and git merge-base --is-ancestor <merge sha> <deployed revision>.` : "Delegatus records no deployments for this project. Read its instruction files for how it ships; when they name none, a merged pull request is shipped.";
    const brief = maintenanceBrief({ run, previous, previousCardText: tasks.find(t => t.id === previous?.taskId)?.text ?? null, seatTaskIds: tasks.filter(t => t.project === run.project && holding(t) === "holds").map(t => t.id), productionLine, mergeOnReview: mergeOnReviewEnabled(run.project), evidence, openCount: tasks.filter(t => t.project === run.project && t.status !== "done").length, now, waiting: maintenanceWaiting(run.project, tasks, ports.sources, evidence, now) });
    const body = { role: "maintainer", roleParams: {}, cwd: run.repoDir, project: run.project, "prompt": brief, title: tasks.find(t => t.id === run.taskId)?.text.split("\n")[0], taskId: run.taskId, clientAttemptId: run.runId, mcpServers: ["viewer"], notifyLauncher: false };
    // Persist the exact spawn payload before dispatch; restart replays the same digest.
    run = patchMaintenanceRun(run.runId, { state: "launching", launchBody: body })!;
  }
  // Refresh after evidence, before the final synchronous settings and release checks.
  if (sweepIsCurrent?.refresh) {
    if (!await sweepIsCurrent.refresh()) return "maintenance: viewer release replaced";
    const current = readMaintenanceRun(run.runId);
    if (!current || current.state !== run.state || current.launchedAt !== run.launchedAt) return "maintenance: launch changed";
    run = current;
  }
  if (!maintenanceRunIsLive(run)) return "maintenance: already settled";
  if (!wakesEnabled()) return "maintenance: paused while wakes are off";
  scheduleHold = maintenanceScheduleHold(run, ports);
  if (scheduleHold) return scheduleHold;
  if (deferMaintenanceAdmission(run, ports)) return "maintenance: held for the automatic update";
  // Keep the prepared claim for the successor. A submitted launch still
  // records its receipt below, even if traffic moves while it is in flight.
  if (sweepIsCurrent && !sweepIsCurrent()) return "maintenance: viewer release replaced";
  // Spawn calls this again under the reservation lock. A receipt already
  // bound to this attempt keeps its launch and settlement across succession.
  let replaced = false;
  const reservation = sweepIsCurrent?.forReservation?.() ?? sweepIsCurrent;
  const admitted = () => ports.sources.registry().spawnReceiptForClientAttempt(run.clientAttemptId);
  const refuse = () => {
    replaced = true;
    throw new Error("maintenance: viewer release replaced");
  };
  const authorize: AutonomousLaunchGuard = () => {
    if (admitted()) return;
    // A timed-out spawn may resume after its slot has been reclaimed.
    if (readMaintenanceProject(run.project)?.currentRunId !== run.runId) refuse();
    if (!reservation) return;
    try { if (reservation()) return; }
    catch { /* The check deadline can throw before the guard returns. */ }
    refuse();
  };
  const refresh = reservation?.refresh;
  if (refresh) authorize.refresh = async () => {
    if (admitted()) return;
    try { if (await refresh()) return; }
    catch { /* A receipt can still have won while the read was pending. */ }
    if (!admitted()) refuse();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attemptedAt = ports.sources.now();
  const response = await Promise.race([
    (ports.launch ?? launchMaintenanceConversation)(run.launchBody!, authorize),
    new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ports.launchTimeoutMs ?? MAINTENANCE_LAUNCH_TIMEOUT_MS); }),
  ]).catch(error => {
    if (!replaced) throw error;
    return null;
  }).finally(() => { if (timer) clearTimeout(timer); });
  // The spawn handler can translate authorization errors to HTTP failures.
  if (replaced) return "maintenance: viewer release replaced";
  if (!response) {
    if (run.launchPendingSince === undefined) patchMaintenanceRun(run.runId, { launchPendingSince: attemptedAt });
    return "maintenance: launch pending";
  }
  if (response.body.code === "AUTO_UPDATE_DRAIN") {
    patchMaintenanceRun(run.runId, { admissionDeferred: true });
    return "maintenance: held for the automatic update";
  }
  // Until spawn answers, the deadline can still fence the reservation.
  // Leave the payload replayable under its original key without a cooldown.
  if (!run.launchedAt || run.admissionDeferred) {
    const launchedAt = admitted()?.createdAt ?? new Date(ports.sources.now()).toISOString();
    run = patchMaintenanceRun(run.runId, { launchedAt, admissionDeferred: false })!;
  }
  if (response.status < 200 || response.status >= 300) {
    const kind = ["project_account_refused", "ENGINE_NOT_CONNECTED", "service_tier_unavailable"].includes(String(response.body.code)) ? "no-account" : "launch-refused";
    settle(run, { state: "failed", failure: { kind, detail: String(response.body.error ?? "spawn refused"), ...(kind === "no-account" ? maintainerEngine(run.project) : {}) } }, ports);
    return `maintenance: failed, ${kind}`;
  }
  patchMaintenanceRun(run.runId, { state: response.body.state === "starting" ? "launching" : "running", launchId: typeof response.body.launchId === "string" ? response.body.launchId : null, conversationId: typeof response.body.conversationId === "string" ? response.body.conversationId : null, transcriptPath: typeof response.body.path === "string" ? response.body.path : null });
  return `maintenance: launched ${run.runId}`;
}
export async function reconcileBoardMaintenance(project: string, ports: BoardMaintenancePorts, sweepIsCurrent?: SeatTickCheckInput["sweepIsCurrent"]): Promise<string | null> {
  const id = readMaintenanceProject(project)?.currentRunId;
  let run = id ? readMaintenanceRun(id) : null;
  if (!run || !maintenanceRunIsLive(run)) return null;
  if (deferMaintenanceAdmission(run, ports)) return "maintenance: held for the automatic update";
  if (run.state === "claimed") {
    if (!run.admissionDeferred && ports.sources.now() - Date.parse(run.claimedAt) > MAINTENANCE_LAUNCH_GRACE_MS) { settle(run, { state: "failed", failure: { kind: "launch-failed", detail: "claimed launch expired before dispatch" } }, ports); return "maintenance: launch expired"; }
    // A restarted controller never spends the same slot twice.
    return launchRun(run, ports, sweepIsCurrent);
  }
  if (run.state === "launching" && (!run.launchedAt || run.admissionDeferred)) {
    // The receipt can outlive a lost reply or an expired check. Observe that
    // launch even under a hold, before considering another reservation.
    const receipt = ports.sources.registry().spawnReceiptForClientAttempt(run.clientAttemptId);
    if (!receipt) {
      // Older pending rows have only the claim clock. Preserve an enabled
      // successor's retry of a prepared payload that never reached spawn.
      const now = ports.sources.now();
      if (!run.admissionDeferred && now - (run.launchPendingSince ?? Date.parse(run.claimedAt)) >= MAINTENANCE_LAUNCH_GRACE_MS
        && (run.launchPendingSince !== undefined || !effectiveSeatTickSettings(ports.sources.settings(project), now, SEAT_TICK_WAKE_INTERVAL_MS).enabled)) {
        settle(run, { state: "failed", failure: { kind: "launch-failed", detail: "launch expired without a reservation" } }, ports);
        return "maintenance: launch expired";
      }
      return launchRun(run, ports, sweepIsCurrent);
    }
    run = patchMaintenanceRun(run.runId, { launchedAt: receipt.createdAt, admissionDeferred: false })!;
  }
  const observed = await (ports.observe ?? (r => observeMaintenanceRun(r, ports.sources)))(run);
  if (observed.conversationId) run = patchMaintenanceRun(run.runId, { conversationId: observed.conversationId, launchId: observed.launchId ?? run.launchId, transcriptPath: observed.path ?? run.transcriptPath })!;
  if (observed.state === "failed") settle(run, { state: "failed", failure: observed.failure ?? { kind: "launch-failed", detail: "launch failed" } }, ports);
  else if (observed.state === "ended") {
    if (observed.turnError) settle(run, { state: "failed", failure: { kind: "turn-error", detail: observed.turnError } }, ports);
    else {
      const parsed = parseMaintenanceReport(observed.finalText ?? "");
      const failureKind = parsed.verdict === "fail" ? "agent-fail" : parsed.verdict === "needs_decision" ? "needs-decision" : null;
      settle(run, { state: failureKind ? "failed" : "succeeded", log: { ...run.log, ...parsed }, failure: failureKind ? { kind: failureKind, detail: (observed.finalText ?? "").slice(-300) || "The run cannot continue without an operator decision." } : null }, ports);
    }
  } else if (ports.sources.now() - Date.parse(run.launchedAt ?? run.claimedAt) > MAINTENANCE_RUN_TIMEOUT_MS) settle(run, { state: "failed", failure: { kind: "timed-out", detail: "maintenance turn exceeded 90 minutes" } }, ports);
  else if (run.state === "launching" && !observed.conversationId && !run.conversationId) return launchRun(run, ports, sweepIsCurrent);
  else return null;
  return `maintenance: settled ${run.runId}`;
}
export async function launchBoardMaintenanceIfDue(input: SeatTickCheckInput, ports: BoardMaintenancePorts): Promise<string | null> {
  const setting = input.settings.maintenance;
  if (!setting.enabled) return null;
  if (!input.settings.enabled) return "maintenance: paused while wakes are off";
  if (!maintenanceWindowOpen(setting.window, ports.sources.now())) return "maintenance: outside scheduled window";
  if (!input.seat) return "maintenance: waits for a seat";
  if (activeDrain()) return "maintenance: held for the automatic update";
  const held = readMaintenanceProject(input.project)?.currentRunId;
  if (held && maintenanceRunIsLive(readMaintenanceRun(held)!)) return null;
  try { const deploy = ports.sources.latestDeployment(); if (deploy.state === "ok" && deploy.value && !deploy.value.terminal) return "maintenance: waits, a deployment is running"; } catch { /* No ledger on standalone installs. */ }
  const registry = ports.sources.registry();
  const conversation = registry.conversation(input.seat.conversationId as `conversation_${string}`);
  const repoDir = repoDirForProject(input.project, ports.sources) ?? conversation?.generations.at(-1)?.launchProfile.cwd ?? null;
  const claim = claimMaintenanceRun({ project: input.project, now: ports.sources.now(), intervalHours: setting.intervalHours, seat: { seatEpoch: input.seat.seatEpoch, conversationId: input.seat.conversationId }, repoDir });
  return claim.claimed ? launchRun(claim.run, ports, input.sweepIsCurrent) : null;
}
export function productionBoardMaintenanceController(sources: SeatTickSources, overrides: Omit<BoardMaintenancePorts, "sources"> = {}): BoardMaintenanceController {
  const ports = { sources, ...overrides };
  return { reconcile: (project, sweepIsCurrent) => reconcileBoardMaintenance(project, ports, sweepIsCurrent), launchIfDue: input => launchBoardMaintenanceIfDue(input, ports) };
}
