import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { NextResponse, type NextRequest } from "next/server";
import { readRequestBody } from "@modelcontextprotocol/sdk/server/requestBody.js";

import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { agentRegistry, type RegistryConversation, type SpawnReceipt } from "@/lib/agent/registry";
import { agentCapabilityClaim, spawnCapabilityDigest } from "@/lib/agent/callerClaims";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { callerConversationId, requireOperatorAuthority } from "@/lib/agent/operatorAuthority";
import { statePath } from "@/lib/configDir";
import { projectTitle } from "@/lib/displayNames";
import { ensureSelf, readSelf } from "@/lib/links/self";
import { currentLegatusSeat, legatusReachableProjects, legatusSeatProjectAccess } from "@/lib/orchestrator/legatusSeat";
import { currentSeat } from "@/lib/orchestrator/seatChannel";
import { latestOperationalStageAttempt } from "@/lib/pipelines/attemptSelection";
import { findPipelineRecord, withPipelineProjectAdmission } from "@/lib/pipelines/store";
import type { Pipeline } from "@/lib/pipelines/types";
import { canonicalProject, projectAliasKeys, projectAliasSnapshot } from "@/lib/projects/aliases";
import { sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { projectPresentationSnapshot, presentationName } from "@/lib/projects/presentation";
import { localTimerForm } from "@/lib/prototypeReview/formDeadlines";
import { createOwnedDirectory, evidenceStamp, ownedFile, physical, removeOwnedFile } from "@/lib/recordedChecks/wire";
import { recordedAgentScope } from "@/lib/runtime/agentScope";
import { readAttemptTempOwner } from "@/lib/runtime/attemptTempRetention";
import { readHostExit } from "@/lib/runtime/hostExit";
import { rejectCrossOrigin, rejectForeignHost } from "@/lib/sameOrigin";
import { loadTasksByIds } from "@/lib/tasks/store";
import { teamActor } from "@/lib/team/actor";
import { requestWorkspaceScope, WorkspaceRefusal } from "@/lib/team/workspaceRoute";
import { existingTeamStore } from "@/lib/team/store";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { WORK_QUEUE_WIRE_BYTES, workQueueDecideInput, workQueueReadInput, workQueueRequestInput, type WorkQueueDecideInput,
  type WorkQueueReadInput, type WorkQueueRequestInput } from "./input";
import { emptyWorkQueue, newWorkEntryId, readWorkQueue, readWorkQueueAsync, WorkQueueError, WorkQueueStore,
  workMutationReceipt, WORK_START_WINDOW_MS, type MutationReceipt, type WorkActor, type WorkEntry, type WorkSelection } from "./store";

const MANIFEST_BYTES = 256 * 1024;
type RequestAction = WorkQueueRequestInput;
type DecideAction = WorkQueueDecideInput;
type Mutation = RequestAction | DecideAction;
type ManifestInput = Extract<RequestAction, { action: "enqueue" }>["manifest"];
type Binding = Pick<WorkEntry, "conversationId" | "attempt" | "launchId" | "capabilityDigest" | "scopeUnit" | "scopeBoot">;
type Caller = {
  actor: WorkActor;
  memberId: string | null;
  launch: SpawnReceipt | null;
  stage: { pipeline: Pipeline; stageId: string; binding: Binding | null } | null;
  allows(project: string): boolean;
};

function refuse(message: string): never { throw new WorkQueueError("workspace_forbidden", message, 403); }
function invalid(message: string): never { throw new WorkQueueError("invalid-request", message, 400); }
function hash(data: string | Buffer) { return createHash("sha256").update(data).digest("hex"); }
function minutes(value: number) { return Math.round(value * 60_000); }

/** A launch outlives its host: a replacement leaves the old process's exit on the
 * receipt. The host row names the current process, so it decides. */
function launchExited(launch: SpawnReceipt, key: Parameters<ReturnType<typeof agentRegistry>["hostEntry"]>[0]): boolean {
  const row = agentRegistry().hostEntry(key);
  if (row && !row.structuredHost?.process && (row.status === "dead" || row.status === "unhosted")) return true;
  const held = row?.hostExitProcess ?? row?.structuredHost?.exitProcess ?? row?.structuredHost?.process;
  if (launch.hostExit && (!held || sameRecordedProcessIdentity(launch.hostExit.process, held))) return true;
  return Boolean(readHostExit(held)?.exit);
}

/** A resume gives a conversation a new launch, so entries name the conversation
 * and every decision reads its launch here. */
function currentLaunch(conversation: RegistryConversation | null): SpawnReceipt | null {
  const generation = conversation?.generations.at(-1);
  if (!conversation || conversation.supersededBy || !generation) return null;
  const key = { engine: conversation.engine, sessionId: generation.id };
  const launch = agentRegistry().spawnReceiptForHost(key);
  return launch?.spawnCapabilityDigest && launch.conversationId === conversation.id
    && !["failed", "conflicted"].includes(launch.state) && !launchExited(launch, key) ? launch : null;
}

/** A go binds only an attempt that can still run: a retry after a park gets a new
 * attempt. The parked attempt keeps its other request actions through its idle host,
 * also after a resume gave it another launch. */
function activeBinding(pipeline: Pipeline, stageId: string, includeParked = false): Binding | null {
  const parked = includeParked ? ["needs_decision"] : [];
  if (!["running", ...parked].includes(pipeline.state) || pipeline.cursor?.stageId !== stageId
    || pipeline.closedAt || pipeline.activationCloseRequested) return null;
  const attempt = latestOperationalStageAttempt(pipeline, stageId);
  if (!attempt?.launchId || !["running", "reviewing", "committing", ...parked].includes(attempt.state)
    || attempt.historical) return null;
  const conversation = attempt.conversationId ? agentRegistry().conversation(attempt.conversationId as RegistryConversation["id"]) : null;
  const launch = currentLaunch(conversation);
  if (!launch || launch.conversationId !== attempt.conversationId || conversation?.generations.at(-1)?.id !== attempt.sessionId) return null;
  return launchBinding(launch, attempt.n);
}

function launchBinding(launch: SpawnReceipt, attempt: number | null): Binding {
  const scope = recordedAgentScope(launch.key ? agentRegistry().hostEntry(launch.key)?.structuredHost : null);
  return { conversationId: launch.conversationId, attempt, launchId: launch.launchId, capabilityDigest: launch.spawnCapabilityDigest, scopeUnit: scope?.unit ?? null, scopeBoot: scope?.bootEpoch ?? null };
}

function resolveCaller(request: NextRequest): Caller {
  const capability = request.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER)?.trim();
  const scope = requestWorkspaceScope(request);
  if (!capability) {
    const human = teamActor(request);
    if (!requireOperatorAuthority(request).ok
      || human.kind !== "operator" && !(human.kind === "member" && scope?.owner)) refuse("The operator or an identified launch is required.");
    return { actor: { role: "operator", project: null, conversationId: null },
      memberId: human.kind === "member" ? human.memberId : null, launch: null, stage: null, allows: () => true };
  }
  if (agentCapabilityClaim(request) !== "valid") refuse("The launch capability is unavailable.");
  const conversationId = callerConversationId(request) as `conversation_${string}` | null;
  if (!conversationId) refuse("The launch capability is unavailable.");
  const registry = agentRegistry();
  const conversation = registry.conversation(conversationId);
  const generation = conversation?.generations.at(-1);
  const launch = currentLaunch(conversation);
  if (!conversation || !generation || launch?.spawnCapabilityDigest !== spawnCapabilityDigest(capability))
    refuse("The current launch is unavailable.");

  let project = conversationProjectKey(conversation.projectOwnership, generation.launchProfile);
  const legatus = currentLegatusSeat(conversation.id);
  if (legatus) {
    const reaches = legatusSeatProjectAccess(legatus);
    return { actor: { role: "legatus", project, conversationId: conversation.id }, memberId: null, launch, stage: null,
      allows: target => reaches(target) && (!scope || scope.canAct(target)) };
  }

  const members = registry.conversationMemberships(conversation.id).filter(member => member.kind === "pipeline");
  const member = members.length === 1 ? members[0] : null;
  const pipeline = member && findPipelineRecord(member.containerId);
  if (pipeline) project = canonicalProject(pipeline.project);
  const seat = project ? currentSeat(project) : null;
  const isSeat = seat?.conversationId === conversation.id;
  const seatAllows = isSeat && seat?.workspace ? legatusSeatProjectAccess(seat) : () => true;
  let stage: Caller["stage"] = null;
  if (member?.stageId && pipeline?.stages.some(item => item.id === member.stageId)) {
    const binding = activeBinding(pipeline, member.stageId, true);
    stage = { pipeline, stageId: member.stageId, binding: binding && binding.attempt === member.round
      && member.slot === member.stageId + ":" + member.round && binding.launchId === launch.launchId ? binding : null };
  }
  return { actor: { role: isSeat ? "seat" : members.length ? "stage" : "agent", conversationId: conversation.id, project },
    memberId: null, launch, stage,
    allows: target => project !== null && canonicalProject(target) === project && seatAllows(target) && (!scope || scope.canAct(target)) };
}

function checkEntry(caller: Caller, entry: WorkEntry | null, install: string | undefined): WorkEntry {
  if (!entry || entry.install !== install || !caller.allows(entry.project))
    refuse("The WORK entry is unavailable to this caller.");
  return entry;
}

function requestAuthority(caller: Caller, entry: WorkEntry, action: RequestAction["action"]) {
  const { actor, stage } = caller;
  const boundStage = stage?.binding && stage.pipeline.id === entry.pipelineId && stage.stageId === entry.stageId;
  // The caller already proved its conversation's current launch. A resume after
  // the go keeps the entry's conversation and attempt.
  const bound = boundStage
    ? (!entry.conversationId || entry.conversationId === actor.conversationId)
      && (entry.attempt === null || entry.attempt === stage.binding!.attempt)
    : actor.role !== "stage" && entry.kind === "launch" && actor.conversationId !== null && entry.conversationId === actor.conversationId;
  const owner = actor.conversationId && entry.requestedBy.conversationId === actor.conversationId;
  const requester = owner && (actor.role !== "stage" || boundStage);
  if (action === "start") {
    if (!bound || boundStage && !activeBinding(stage.pipeline, stage.stageId)) refuse("Starting requires the entry's bound attempt or launch.");
  } else if (action === "receipt") {
    if (!bound && actor.role !== "seat") refuse("A receipt requires the bound attempt, launch or project seat.");
  } else if (!requester && actor.role !== "seat") {
    refuse("The entry may be changed by its requester or project seat.");
  }
}

function enqueueTarget(caller: Caller, input: Extract<RequestAction, { action: "enqueue" }>) {
  const { actor, stage } = caller;
  if (!["seat", "legatus", "stage"].includes(actor.role)) refuse("Enqueue requires a project seat, a stage or Legatus.");
  if (input.estimateMinutes > input.limitMinutes) invalid("The estimate must fit within the limit.");
  const priority = input.priority ?? "normal";
  if (priority === "incident" || priority === "operator-request") {
    if (actor.role === "stage") refuse("Elevated priority requires a project seat or Legatus.");
    if (!input.priorityReason) invalid("Supply a reason for elevated priority.");
  }
  const kind = input.kind ?? (input.pipelineId || actor.role === "stage" ? "stage" : "launch");
  if (kind === "publication") invalid("Publication entries are created by the publication controller.");
  const pipelineId = input.pipelineId ?? (actor.role === "stage" ? stage?.pipeline.id : undefined);
  const stageId = input.stageId ?? (actor.role === "stage" ? stage?.stageId : undefined);
  if (actor.role === "stage" && (!stage?.binding || pipelineId !== stage.pipeline.id || stageId !== stage.stageId || kind !== "stage"))
    refuse("A stage may enqueue only for its own current stage.");
  const pipeline = pipelineId ? (stage?.pipeline.id === pipelineId ? stage.pipeline : findPipelineRecord(pipelineId)) : null;
  if (kind === "stage" && (!pipeline || pipeline.state === "closed" || pipeline.closedAt || pipeline.activationCloseRequested
    || !pipeline.stages.some(item => item.id === stageId))) refuse("The target stage is unavailable.");
  if (kind === "launch" && (pipelineId || stageId) || kind === "stage" && input.launchId) invalid("The fields do not match the entry kind.");
  const named = kind === "launch" && input.launchId ? agentRegistry().spawnReceipt(input.launchId) : null;
  const target = kind !== "launch" ? null
    : input.launchId ? named && agentRegistry().conversation(named.conversationId) : caller.launch && agentRegistry().conversation(caller.launch.conversationId);
  const targetLaunch = currentLaunch(target);
  if (kind === "launch" && !targetLaunch) refuse("The target launch is unavailable.");
  const targetProject = targetLaunch && conversationProjectKey(target?.projectOwnership, targetLaunch.launchProfile);
  const project = input.project ? canonicalProject(input.project) : pipeline ? canonicalProject(pipeline.project) : targetProject ?? actor.project;
  if (!project || !caller.allows(project) || pipeline && canonicalProject(pipeline.project) !== project || targetLaunch && targetProject !== project)
    refuse("The caller cannot enqueue for that project.");
  const taskIds = [...new Set(input.taskIds ?? pipeline?.taskIds ?? [])];
  const tasks = loadTasksByIds(new Set(taskIds));
  if (tasks.length !== taskIds.length || tasks.some(task => canonicalProject(task.project) !== project))
    refuse("The request names a task outside the target project.");
  return { kind, project, taskIds, priority, pipelineId: pipelineId ?? null, stageId: stageId ?? null, conversationId: target?.id ?? null } as const;
}

function launchEvidence(launch: SpawnReceipt, pipelineId: string | undefined) {
  const relative = pipelineId ?? "agents/" + hash(launch.launchId).slice(0, 32);
  if (!/^[\w-]+(?:\/[\w-]+)?$/.test(relative)) refuse("The launch evidence directory is unavailable.");
  return relative;
}

function verifySource(caller: Caller, source: string) {
  const launch = caller.launch;
  if (!launch || !path.isAbsolute(source) || path.normalize(source) !== source) refuse("Use an absolute manifest path in your scratch or evidence directory.");
  const evidence = statePath("evidence", launchEvidence(launch, caller.stage?.pipeline.id));
  const relativeEvidence = path.relative(evidence, source);
  if (relativeEvidence && !relativeEvidence.startsWith(".." + path.sep) && relativeEvidence !== ".." && !path.isAbsolute(relativeEvidence))
    return ownedFile(evidence, relativeEvidence);
  const scratch = statePath("scratch");
  const relative = path.relative(scratch, source);
  const [directory, ...rest] = relative.split(path.sep);
  if (!directory || directory === ".." || path.isAbsolute(relative) || !rest.length)
    refuse("The manifest must be in the caller's scratch or evidence directory.");
  const root = path.join(scratch, directory);
  const owner = readAttemptTempOwner(root);
  if (!owner || owner.launchId !== launch.launchId || owner.released || owner.identity !== physical(root))
    refuse("The manifest scratch directory is outside this launch.");
  return ownedFile(root, rest.join(path.sep));
}

async function readManifest(caller: Caller, input: ManifestInput) {
  try {
    const source = verifySource(caller, input.path);
    const before = fs.lstatSync(source);
    if (before.size > MANIFEST_BYTES) throw new WorkQueueError("manifest-too-large", "The manifest exceeds 256 KB.", 413);
    const fd = await open(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const current = await fd.stat();
      const named = fs.lstatSync(verifySource(caller, input.path));
      if (!current.isFile() || current.nlink !== 1 || current.ino !== before.ino || current.dev !== before.dev
        || current.ino !== named.ino || current.dev !== named.dev) refuse("The manifest changed while it was opened.");
      const buffer = Buffer.alloc(MANIFEST_BYTES + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await fd.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > MANIFEST_BYTES) throw new WorkQueueError("manifest-too-large", "The manifest exceeds 256 KB.", 413);
      const data = buffer.subarray(0, offset);
      if (hash(data) !== input.sha256) throw new WorkQueueError("manifest-sha-mismatch", "The manifest SHA-256 does not match.", 400);
      return data;
    } finally { await fd.close(); }
  } catch (error) {
    if (error instanceof WorkQueueError) throw error;
    refuse("The manifest must be a readable regular file in this launch's scratch or evidence directory.");
  }
}

function retainManifest(components: string[], filename: string, sha256: string, data: Buffer) {
  const root = statePath("evidence");
  const created: [string, string][] = [];
  const removeEmptyDirectories = () => {
    for (const [directory, identity] of created.slice().reverse()) {
      try { if (physical(directory) === identity) fs.rmdirSync(directory); }
      catch { /* A peer may already be using this directory. */ }
    }
  };
  try {
    const first = fs.mkdirSync(root, { mode: 0o700, recursive: true });
    if (first === root) created.push([root, physical(root)]);
    const directory = createOwnedDirectory(root, components, (dir, identity) => created.push([dir, identity]));
    const file = path.join(directory, filename);
    if (fs.lstatSync(file, { throwIfNoEntry: false })) {
      const existing = ownedFile(directory, filename);
      if (fs.statSync(existing).size > MANIFEST_BYTES || hash(fs.readFileSync(existing)) !== sha256)
        throw new Error("The retained manifest does not match.");
      return undefined;
    }
    const temporary = path.join(directory, ".manifest-" + randomUUID() + ".tmp");
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
    const stamp = evidenceStamp(directory, filename);
    return () => { removeOwnedFile(file, stamp); removeEmptyDirectories(); };
  } catch (error) {
    removeEmptyDirectories();
    throw error;
  }
}

function settingsApproval(caller: Caller, input: Extract<DecideAction, { action: "settings" }>, changes: object) {
  if (caller.actor.role === "operator") return;
  const seat = caller.actor.role === "legatus" ? currentLegatusSeat(caller.actor.conversationId) : null;
  if (!seat || legatusReachableProjects(seat)?.length === 0) refuse("Machine settings require the operator or a Legatus seat with project access.");
  if (Object.keys(changes).length === 1 && input.enforcement === "observe") return;
  const form = input.formId ? localTimerForm(input.formId)?.round : undefined;
  const decision = form?.decision;
  const author = decision?.decidedBy;
  const owner = author?.kind === "member" ? existingTeamStore()?.member(author.memberId) : null;
  if (!form || !decision || decision.rejected || form.source.conversationId !== caller.actor.conversationId
    || !(author?.kind === "operator" || owner?.role === "owner" && owner.status === "active"))
    refuse("Changing these settings requires a settled operator form for this Legatus seat.");
  const selected = new Set((decision.answers ?? []).flatMap(answer => {
    const question = form.questions?.find(item => item.id === answer.questionId);
    return answer.options.map(index => question?.options[index]?.label);
  }));
  if (!Object.entries(changes).every(([key, value]) => selected.has("work queue " + key + "=" + value)))
    refuse("The operator form must select a work queue key=value option for each changed setting.");
}

function decideRole(caller: Caller, action: DecideAction) {
  if (caller.actor.role !== "operator" && caller.actor.role !== "legatus") refuse("Decisions require Legatus or the operator.");
  if (action.action === "admit" && action.force && caller.actor.role !== "operator") refuse("Only the operator can force concurrency.");
}

function readProjection(request: NextRequest, caller: Caller, input: WorkQueueReadInput, now: number) {
  const install = readSelf()?.installId;
  const { actor, stage, launch } = caller;
  const scope = input.scope ?? (actor.role === "operator" || actor.role === "legatus" ? "machine" : actor.role === "seat" ? "project" : "mine");
  const filter: WorkSelection = { entryId: input.entryId };
  if (scope !== "machine") {
    filter.install = install;
    if (!install || actor.project && !caller.allows(actor.project) || scope === "project" && !actor.project)
      filter.projects = [];
    else if (scope === "project") filter.projects = projectAliasKeys(actor.project!);
    else if (stage) {
      filter.pipelineId = stage.pipeline.id;
      filter.stageId = stage.stageId;
    } else if (actor.conversationId) {
      filter.conversationId = actor.conversationId;
    }
  }
  return withViewerOperation("work-queue.read", () => readWorkQueueAsync(async store => {
    const read = store ? await store.read(now, filter, input.settled, request.signal) : emptyWorkQueue();
    const current = resolveCaller(request);
    if (current.actor.role !== actor.role || current.actor.project !== actor.project
      || current.launch?.launchId !== launch?.launchId) refuse("The caller changed while reading the queue.");
    return projectQueue(read, current, install, now, scope);
  }));
}

function visibleActor(actor: WorkActor | null) {
  return actor && { role: actor.role, conversationId: actor.conversationId };
}

function projectQueue(read: ReturnType<typeof emptyWorkQueue>, caller: Caller, install: string | undefined, now: number, scope: string) {
  const aliases = projectAliasSnapshot();
  const names = projectPresentationSnapshot();
  const visible = read.active.concat(read.queued.map(row => row.entry));
  const readable = (entry: WorkEntry) => caller.allows(entry.project) && (caller.actor.role === "operator" || entry.install === install);
  const taskIds = new Set(visible.filter(readable).flatMap(entry => entry.taskIds));
  const done = new Set(loadTasksByIds(taskIds).filter(task => task.status === "done").map(task => task.id));
  const closed = new Map<string, boolean>();
  const row = (entry: WorkEntry, position?: number) => {
    if (!readable(entry)) {
      const project = canonicalProject(entry.project);
      const name = projectTitle(project, aliases.displayNames[project]) ?? "Unnamed project";
      return { projectName: presentationName(names[project], name), priority: entry.priority, status: entry.status, estimateMs: entry.estimateMs, position };
    }
    const { capabilityDigest: _capability, scopeUnit: _unit, scopeBoot: _boot, rank: _rank, requestedBy, goBy, ...answer } = entry;
    const live = ["queued", "admitted", "running"].includes(entry.status);
    if (live && entry.pipelineId && !closed.has(entry.pipelineId)) {
      const pipeline = findPipelineRecord(entry.pipelineId);
      closed.set(entry.pipelineId, Boolean(pipeline?.closedAt));
    }
    const stale = entry.status === "queued" && now - entry.updatedAt >= 86_400_000
      || entry.status === "admitted" && now - entry.goAt! > entry.startWindowMs / 2
      || entry.status === "running" && now - entry.startedAt! > entry.estimateMs * 1.5
      || live && ((entry.pipelineId && closed.get(entry.pipelineId)) || entry.taskIds.some(id => done.has(id)));
    return { ...answer, requestedBy: visibleActor(requestedBy), goBy: visibleActor(goBy),
      priorityBy: visibleActor(read.priorityActors.get(entry.id) ?? requestedBy), position, stale: Boolean(stale) };
  };
  const { mode, enforcement, concurrency, unmanaged, revision } = read.settings;
  const ownEntryIds = [...visible, ...read.settled].filter(entry => readable(entry) &&
    (caller.stage ? entry.pipelineId === caller.stage.pipeline.id && entry.stageId === caller.stage.stageId
      : caller.actor.conversationId && (entry.requestedBy.conversationId === caller.actor.conversationId
        || entry.conversationId === caller.actor.conversationId))).map(entry => entry.id);
  return { scope, machine: { mode, enforcement, concurrency, unmanaged, revision,
    conditions: [{ name: "concurrency", ok: read.concurrencyAvailable, reason: read.concurrencyAvailable ? "Admission capacity available." : "All admission lanes are occupied." }] },
  ownEntryIds,
  active: read.active.map(entry => row(entry)),
  queued: read.queued.map(({ entry, position, etaStartAt, etaEndAt, basis }) => readable(entry)
    ? { ...row(entry, position), etaStartAt, etaEndAt, basis } : row(entry, position)),
  settled: read.settled.map(entry => row(entry)) };
}

function authorize(caller: Caller, tool: "work_queue_request" | "work_queue_decide", input: Mutation, store: WorkQueueStore | null, install: string | undefined, now: number) {
  if (tool === "work_queue_decide") decideRole(caller, input as DecideAction);
  if (input.action === "enqueue") return { enqueue: enqueueTarget(caller, input) };
  if (input.action === "settings") {
    const { mode, enforcement, unmanaged, concurrency } = input;
    const changes = { ...(mode !== undefined && { mode }), ...(enforcement !== undefined && { enforcement }),
      ...(unmanaged !== undefined && { unmanaged }), ...(concurrency !== undefined && { concurrency }) };
    if (!Object.keys(changes).length) invalid("Supply at least one setting.");
    settingsApproval(caller, input, changes);
    return { changes };
  }
  const entry = checkEntry(caller, store?.get(input.entryId, now) ?? null, install);
  if (tool === "work_queue_request") requestAuthority(caller, entry, input.action as RequestAction["action"]);
  return { entry };
}

async function mutate(request: NextRequest, caller: Caller, tool: "work_queue_request" | "work_queue_decide", input: Mutation) {
  if (tool === "work_queue_decide") decideRole(caller, input as DecideAction);
  const digest = hash(JSON.stringify(input));
  const operation = (install: string) => ({
    key: hash(JSON.stringify([install, caller.memberId, caller.actor.conversationId, tool, input.clientRequestId])), digest,
  });
  const replayAuthority = (who: Caller, store: WorkQueueStore, now: number, install: string) => (answer: MutationReceipt) => {
    if ("entryId" in answer) {
      const entry = checkEntry(who, store.get(answer.entryId, now), install);
      if (input.action === "enqueue" && entry.requestedBy.conversationId !== who.actor.conversationId) refuse("The request belongs to another caller.");
      if (tool === "work_queue_request" && input.action !== "enqueue") requestAuthority(who, entry, input.action as RequestAction["action"]);
    }
    if (tool === "work_queue_decide") decideRole(who, input as DecideAction);
    if (input.action === "settings") authorize(who, tool, input, store, install, now);
  };
  const now = Date.now();
  const existingInstall = readSelf()?.installId;
  let pipelineId: string | null | undefined;
  const preflight = readWorkQueue(store => {
    if (store && existingInstall) {
      const previous = store.replay(operation(existingInstall), replayAuthority(caller, store, now, existingInstall));
      if (previous) return previous;
    }
    const authorized = authorize(caller, tool, input, store, existingInstall, now);
    pipelineId = authorized.enqueue?.pipelineId ?? authorized.entry?.pipelineId;
    if (input.action === "settings" && input.expectedRevision !== (store?.settings().revision ?? 0))
      throw new WorkQueueError("revision-conflict", "The queue item changed. Read its current revision and retry.");
    if (input.action === "enqueue" && (!store || !existingInstall) && input.supersedes)
      throw new WorkQueueError("invalid-supersedes", "The replaced entry must be an expired or refused entry for this work.");
    return null;
  });
  if (preflight) return preflight;
  const manifest = input.action === "enqueue" || input.action === "amend" ? input.manifest : undefined;
  const data = manifest ? await readManifest(caller, manifest) : undefined;
  const apply = () => {
    const current = manifest || pipelineId ? resolveCaller(request) : caller;
    if (current.launch?.launchId !== caller.launch?.launchId || current.actor.role !== caller.actor.role
      || current.actor.project !== caller.actor.project || current.memberId !== caller.memberId)
      refuse("The caller changed while preparing the WORK queue operation.");
    const at = Date.now();
    // Recheck the target after file I/O and pipeline admission, before making
    // the installation identity or opening a writable queue on first use.
    const target = manifest && readWorkQueue(store => ({
      ...authorize(current, tool, input, store, readSelf()?.installId, at), cold: !store,
    }));
    const prepareManifest = (id: string, pipelineId: string | null, revision: number) => {
      const directory = [...launchEvidence(current.launch!, pipelineId ?? undefined).split("/"), "work-queue"];
      const extension = path.extname(manifest!.path).slice(1);
      // The old revision stays readable until its replacement commits.
      const version = revision > 1 ? "." + revision + "." + manifest!.sha256 : "";
      const filename = id + version + "." + (/^[\da-z]{1,12}$/i.test(extension) ? extension : "manifest");
      return {
        fields: { manifestRef: [...directory, filename].join("/"), manifestSha256: manifest!.sha256,
          manifestSummary: manifest!.summary, tree: manifest!.tree ?? null },
        retain: () => retainManifest(directory, filename, manifest!.sha256, data!),
      };
    };
    const newId = input.action === "enqueue" ? newWorkEntryId() : undefined;
    const enqueueManifest = newId && target ? prepareManifest(newId, target.enqueue!.pipelineId, 1) : undefined;
    // A cold request's uniquely named copy must succeed before any durable
    // initialization. Warm publication stays inside the queue writer fence.
    const cold = target?.cold;
    let cleanup = cold ? enqueueManifest?.retain() : undefined;
    let install: string;
    let opened: WorkQueueStore | undefined;
    try {
      opened = new WorkQueueStore();
      const identity = readSelf() ?? ensureSelf();
      if (!identity) throw new WorkQueueError("install-unavailable", "The installation identity is unavailable.", 503);
      install = identity.installId;
    } catch (error) {
      opened?.close();
      cleanup?.();
      throw error;
    }
    const store = opened;
    let enteredWriter = false;
    const run = (): MutationReceipt => {
      enteredWriter = true;
      const { enqueue, entry, changes } = authorize(current, tool, input, store, install, at);
      const actor = current.actor;
      if (input.action === "settings") {
        const { revision, mode, enforcement, unmanaged, concurrency } = store.updateSettings(input.expectedRevision, actor, at, changes!, input.formId);
        return { revision, settings: { mode, enforcement, unmanaged, concurrency } };
      }
      if (input.action === "enqueue") {
        const { conversationId, ...requestTarget } = enqueue!;
        const result = store.enqueue({ ...requestTarget, id: newId!, install, ...enqueueManifest!.fields,
          estimateMs: minutes(input.estimateMinutes), limitMs: minutes(input.limitMinutes), cpuSet: input.cpuSet ?? null, workers: input.workers ?? null,
          priorityReason: input.priorityReason ?? null, supersedes: input.supersedes ?? null,
          startWindowMs: input.startWindowMinutes === undefined ? WORK_START_WINDOW_MS : minutes(input.startWindowMinutes) }, actor, at, conversationId);
        if (!cold) cleanup = enqueueManifest!.retain();
        return workMutationReceipt(result);
      }
      const { entryId, expectedRevision } = input;
      if (entry!.revision !== expectedRevision) throw new WorkQueueError("revision-conflict", "The queue item changed. Read its current revision and retry.");
      switch (input.action) {
        case "amend": {
          const replacement = manifest && entry!.status === "queued" ? prepareManifest(entryId, entry!.pipelineId, expectedRevision + 1) : undefined;
          const patch = {
            ...(input.estimateMinutes !== undefined && { estimateMs: minutes(input.estimateMinutes) }),
            ...(input.limitMinutes !== undefined && { limitMs: minutes(input.limitMinutes) }),
            ...(input.cpuSet !== undefined && { cpuSet: input.cpuSet }), ...(input.workers !== undefined && { workers: input.workers }),
            ...(input.priority !== undefined && { priority: input.priority }),
            ...(input.priorityReason !== undefined && { priorityReason: input.priorityReason }),
            ...replacement?.fields,
          };
          if (!Object.keys(patch).length && entry!.status === "queued") invalid("Supply at least one amendment.");
          const result = store.amend(entryId, expectedRevision, actor, at, patch);
          if (replacement) cleanup = replacement.retain();
          return workMutationReceipt(result);
        }
        case "withdraw": return workMutationReceipt(store.refuse(entryId, expectedRevision, actor, at, { code: "withdrawn", text: input.reason ?? "Withdrawn by the requester." }));
        case "start": return workMutationReceipt(store.start(entryId, expectedRevision, actor, at,
          entry!.kind === "launch" ? launchBinding(current.launch!, null) : current.stage!.binding!));
        case "receipt":
        case "release": return workMutationReceipt(store.release(entryId, expectedRevision, actor, at, input));
        case "admit": {
          const pipeline = entry!.pipelineId ? findPipelineRecord(entry!.pipelineId) : null;
          if (entry!.pipelineId && (!pipeline || pipeline.state === "closed" || pipeline.closedAt || pipeline.activationCloseRequested
            || canonicalProject(pipeline.project) !== canonicalProject(entry!.project) || !pipeline.stages.some(stage => stage.id === entry!.stageId)))
            refuse("The target stage is unavailable.");
          const targetLaunch = entry!.kind === "launch"
            ? currentLaunch(agentRegistry().conversation(entry!.conversationId as RegistryConversation["id"])) : null;
          if (entry!.kind === "launch" && !targetLaunch)
            refuse("The target conversation has no running launch. The entry keeps its place; resume the conversation and admit it again.");
          const binding = pipeline ? activeBinding(pipeline, entry!.stageId!) : targetLaunch ? launchBinding(targetLaunch, null) : null;
          return workMutationReceipt(store.admit(entryId, expectedRevision, actor, at, { ...input, binding: binding ?? undefined }));
        }
        case "reorder":
          if ((input.before && input.after) || (!input.before && !input.after && !input.priority)) invalid("Supply one neighbour or a priority.");
          return workMutationReceipt(store.reorder(entryId, expectedRevision, actor, at, input, target =>
            target.install === install && current.allows(target.project)));
        case "cancel": return workMutationReceipt(store.cancel(entryId, expectedRevision, actor, at, input.reason));
        case "extend": return workMutationReceipt(store.extend(entryId, expectedRevision, actor, at, minutes(input.extraMinutes), input.reason));
      }
    };
    try { return store.perform(operation(install), run, replayAuthority(current, store, at, install), () => cleanup?.()); }
    finally {
      // A replay or a busy BEGIN did not use this request's new manifest.
      if (!enteredWriter) cleanup?.();
      store.close();
    }
  };
  return pipelineId ? withPipelineProjectAdmission(apply) : apply();
}

const headers = { "cache-control": "private, no-store" };

function workQueueFailure(error: unknown) {
  if (error instanceof WorkspaceRefusal) error = new WorkQueueError("workspace_forbidden", error.message, 403);
  if (error instanceof WorkQueueError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers });
  return NextResponse.json({ error: "WORK queue is temporarily unavailable.", code: "work-queue-unavailable" }, { status: 503, headers });
}

export async function workQueueGet(request: NextRequest) {
  const foreignHost = rejectForeignHost(request);
  if (foreignHost) return foreignHost;
  try {
    const caller = resolveCaller(request);
    if (caller.actor.role !== "operator") refuse("The browser queue read requires operator authority.");
    return NextResponse.json(await readProjection(request, caller, {}, Date.now()), { headers });
  } catch (error) { return workQueueFailure(error); }
}

export async function workQueuePost(request: NextRequest) {
  const crossOrigin = rejectCrossOrigin(request);
  if (crossOrigin) return crossOrigin;
  try {
    const body = await readRequestBody(request, WORK_QUEUE_WIRE_BYTES);
    if (body.tooLarge) return NextResponse.json({ error: "The WORK queue request exceeds its size bound." }, { status: 413, headers });
    let wire;
    try { wire = JSON.parse(body.text); } catch { invalid("A JSON request is required."); }
    const caller = resolveCaller(request);
    if (wire?.tool === "work_queue") {
      const input = workQueueReadInput.safeParse(wire.input);
      if (!input.success) invalid("Invalid WORK queue read.");
      return NextResponse.json(await readProjection(request, caller, input.data, Date.now()), { headers });
    }
    const tool = wire?.tool;
    if (tool !== "work_queue_request" && tool !== "work_queue_decide") invalid("Unknown WORK queue tool.");
    const input = (tool === "work_queue_request" ? workQueueRequestInput : workQueueDecideInput).safeParse(wire.input);
    if (!input.success) invalid("Invalid WORK queue action or arguments.");
    return NextResponse.json(await mutate(request, caller, tool, input.data), { headers });
  } catch (error) { return workQueueFailure(error); }
}
