import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { agentRegistry } from "@/lib/agent/registry";
import { statePath } from "@/lib/configDir";
import {
  McpToolRefusal, openAsyncMcpReceiptStore, receiptKey, requestDigest,
  type McpRequestBinding, type McpToolPayload, type ProjectStartReceiptStore,
} from "@/lib/mcp/server";
import { mandatePreflight } from "@/lib/orchestrator/handoffDigest";
import { ORCHESTRATOR_PROMPT_VERSION, ORCHESTRATOR_SYSTEM_PROMPT } from "@/lib/orchestrator/prompt";
import { orchestratorRelayPayload, resolveOrchestratorRelay } from "@/lib/orchestrator/relay";
import { activeSeatCommandDependencies, executeOrchestratorSeatRequest, reconcileOrchestratorSeatLaunch } from "@/lib/orchestrator/seatCommand";
import { failOrchestratorSeatIntent, orchestratorSeatForOrUnknown } from "@/lib/orchestrator/seats";
import { operatorTimeZone } from "@/lib/operator/settings";
import { assertSafeRepositoryRoot, preparePipelineRepository, recoverProjectRepository, type RepositoryInitializationOperation } from "@/lib/pipelines/initializeRepository";
import { preflightPipelineRepo } from "@/lib/pipelines/preflight";
import { realExec } from "@/lib/workflows/provision";
import { loadPipelinesForTask } from "@/lib/pipelines/store";
import { captureProcessIdentity, processIdentityMayOwn, sameRecordedProcessIdentity } from "@/lib/processIdentity";
import { lookupOriginalSend } from "@/lib/runtime/sendSettlement";
import { assertStructuredTextEnvelope } from "@/lib/runtime/structuredContent";
import { enqueueStructuredMessage } from "@/lib/runtime/structuredMessageDelivery";
import type { RuntimeHostClient } from "@/lib/runtime/client";
import { projectRootForCwd } from "@/lib/scanner/describe";
import { knownProjectFileRootsForProject } from "@/lib/scanner/projectDirectories";
import { publishNoReplace } from "@/lib/pipelines/dependencyScratch";
import { createTask } from "@/lib/tasks/commands";
import { taskSeatHoldingSnapshot } from "@/lib/tasks/seatHolding";
import { loadTasksByIds, mutateTaskAppendAsync, readTaskAppendAnswer } from "@/lib/tasks/store";
import { cleanWorkspaceName, workspaceNameKey } from "@/lib/team/contract";
import { existingTeamStore } from "@/lib/team/store";
import { workspaceCatalog } from "@/lib/team/workspaces";
import { viewerReleaseOwnsTraffic } from "@/lib/viewerReleaseTraffic";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { canonicalProject } from "./aliases";
import { createManualProject, projectStartRegistration, releaseProjectStartName, reserveProjectStartName } from "./curation";
import { boundedTarget } from "./directorySuggestions";
import { folderName } from "./folderName";
import { isCanonicalProjectId, localRepositoryProjectId, repositoryRootForPath } from "./identity";
import {
  assertProjectStartLaunch, assertProjectStartRoot, assertProjectStartSeat, assertProjectStartSource, assertProjectStartTarget,
  projectStartDirectory, projectStartIdentity, projectStartNative, projectStartRuntime, ProjectStartRefusal, sameDirectory,
} from "./startAuthority";
import { canRenewProjectStart, PROJECT_START_ROLE, projectStartKey, type ProjectStartCheckpoint, type ProjectStartSource, type StartProjectInput } from "./startContract";
import { readProjectStartLink } from "./startReceipt";
import { defaultProjectsParent, suggestionRoots } from "./suggestionRoots";

const DEADLINE_MS = 15 * 60_000;
const RECHECK_MS = 2_000;
const BATCH = 8;
const marker = ".delegatus-initialization-project-start";
const hash = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

function verifiedDirectorySuccession(checkpoint: ProjectStartCheckpoint): boolean {
  if (!checkpoint.originalProject.startsWith("dir-") || !checkpoint.prepared) return false;
  try {
    const canonical = canonicalProject(checkpoint.originalProject);
    const identity = projectStartIdentity(checkpoint.root);
    const file = path.join(checkpoint.root, ".git", "delegatus-initialization.json");
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16_000) return false;
    const contents = fs.readFileSync(file, "utf8");
    if (hash(contents) !== checkpoint.prepared.digest
      || !sameDirectory(projectStartDirectory(path.dirname(file)), checkpoint.prepared.directory)) return false;
    const marker = JSON.parse(contents) as { operationId?: unknown; project?: unknown };
    // Installation precedes report(), which records the alias. Only the
    // retained local installation may bridge that interval.
    if (canonical !== identity && canonical !== checkpoint.originalProject) return false;
    if (identity !== localRepositoryProjectId(checkpoint.root)) return false;
    return marker.operationId === checkpoint.operationId && marker.project === identity;
  } catch { return false; }
}

async function requireUsableHead(root: string): Promise<void> {
  const ignoredGitEnvironment = Object.fromEntries(Object.keys(process.env)
    .filter(key => key.startsWith("GIT_")).map(key => [key, undefined]));
  const result = await realExec("git", ["rev-parse", "--verify", "HEAD^{commit}"], root, {
    ...ignoredGitEnvironment, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  }, { timeoutMs: 4_000 });
  if (result.code !== 0 || !/^[a-f0-9]{40,64}$/i.test(result.stdout.trim()))
    throw new ProjectStartRefusal("repository_unusable", 409);
}

function refusalDetails(error: ProjectStartRefusal) {
  return { code: error.code, status: error.status, retryable: error.retryable, ...(error.field ? { field: error.field } : {}) };
}

// The controller sets checkpoint.project only once repository preparation
// finishes. A verified registration is already useful during that transition.
function disclosedProject(checkpoint: ProjectStartCheckpoint): string | null {
  if (checkpoint.project) return checkpoint.project;
  const { originalProject, operationId, input, effects } = checkpoint;
  if (input.target.kind === "new_project") {
    if (effects.registration === "not-started") return null;
    const saved = projectStartRegistration(originalProject, operationId);
    if (!saved && effects.registration !== "observed") return null;
    if (!saved || saved.root !== checkpoint.root || saved.displayName !== input.target.name)
      throw new ProjectStartRefusal("target_changed");
  }
  if (!checkpoint.prepared || !fs.lstatSync(path.join(checkpoint.root, ".git"), { throwIfNoEntry: false })) return originalProject;
  if (!verifiedDirectorySuccession(checkpoint)) throw new ProjectStartRefusal("target_changed");
  return localRepositoryProjectId(checkpoint.root);
}

function publicResult(checkpoint: ProjectStartCheckpoint): McpToolPayload {
  const project = disclosedProject(checkpoint);
  const { operationId, phase, taskId, seat, launchId, messageOperationId, arrival, work, effects, cause } = checkpoint;
  const nextAction = arrival === "lost" ? "resend-brief-to-existing-seat"
    : canRenewProjectStart(checkpoint, Date.now()) ? "retry-original-key"
    : checkpoint.nextAt !== null ? "original-key-lookup"
    : project && effects.repository === "refused" ? "resolve-cause-and-use-existing-project" : "manual-check";
  return {
    operationId, folder: path.basename(checkpoint.root), accepted: true, state: checkpoint.disposition, phase, project, taskId, launchId, messageOperationId,
    seat: seat && { conversationId: seat.conversationId, seatEpoch: seat.seatEpoch, reused: seat.reused },
    arrival, work, effects,
    ...(cause ? { cause } : {}),
    ...(phase !== "settled" ? { nextAction } : {}),
  };
}

function selectedDirectory(raw: string, roots: readonly string[]): string {
  if (!path.isAbsolute(raw) || raw.trim() !== raw || path.resolve(raw) !== raw || raw.includes("\0"))
    throw new ProjectStartRefusal("INVALID_ROOT", 400, "target.folder");
  if (boundedTarget(raw, roots) !== raw) throw new ProjectStartRefusal("OUTSIDE_ROOTS", 400, "target.folder");
  return raw;
}

function nearestParent(root: string): ProjectStartCheckpoint["parent"] {
  for (let candidate = path.dirname(root); ; candidate = path.dirname(candidate)) {
    const identity = projectStartDirectory(candidate);
    if (identity) return { path: candidate, identity };
    if (candidate === path.dirname(candidate)) throw new ProjectStartRefusal("INVALID_ROOT", 400);
  }
}

function createProjectStartFolder(checkpoint: ProjectStartCheckpoint, assert: () => void): void {
  // A sibling may have published part of the missing suffix since admission.
  // Keep the original anchor and pin the deepest current parent for the rename.
  for (let previous = checkpoint.parent.path.length - 1; ; ) {
    assert();
    const current = nearestParent(checkpoint.root);
    if (current.path.length <= previous) throw new ProjectStartRefusal("DUPLICATE_PROJECT");
    previous = current.path.length;
    const parts = path.relative(current.path, checkpoint.root).split(path.sep);
    const held = fs.openSync(current.path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const parent = process.platform === "linux" ? `/proc/self/fd/${held}` : current.path;
    const directories: { name: string; identity: fs.Stats }[] = [];
    let ownedMarker: { name: string; identity: fs.Stats } | undefined;
    let published = false;
    const check = () => {
      assert();
      if (!sameDirectory(fs.fstatSync(held), current.identity)
        || !sameDirectory(projectStartDirectory(current.path), current.identity)
        || fs.realpathSync(current.path) !== current.path) throw new ProjectStartRefusal("target_changed");
      if (repositoryRootForPath(current.path)) throw new ProjectStartRefusal("PARENT_IN_REPOSITORY", 400);
    };
    try {
      check();
      const staging = fs.mkdtempSync(path.join(parent, ".delegatus-initialization-folder-"));
      let leaf = staging;
      for (const [index, part] of parts.entries()) {
        if (index) {
          leaf = path.join(leaf, part);
          fs.mkdirSync(leaf);
        }
        directories.push({ name: leaf, identity: fs.lstatSync(leaf) });
      }
      const identity = projectStartDirectory(leaf);
      const name = path.join(leaf, marker);
      const fd = fs.openSync(name, "wx", 0o600);
      try {
        ownedMarker = { name, identity: fs.fstatSync(fd) };
        fs.writeFileSync(fd, JSON.stringify({ token: checkpoint.folderToken, identity }));
      } finally { fs.closeSync(fd); }
      check();
      if (!directories.every(dir => sameDirectory(dir.identity, projectStartDirectory(dir.name)))
        || !sameDirectory(ownedMarker.identity, fs.lstatSync(name))) throw new ProjectStartRefusal("target_changed");
      published = publishNoReplace(staging, path.join(parent, parts[0]!));
      if (published) return;
      if (parts.length === 1) throw new ProjectStartRefusal("DUPLICATE_PROJECT");
      // Retry only when a new ancestor appeared. Each pass must move deeper.
    } finally {
      try {
        if (!published && directories.every(dir => sameDirectory(dir.identity, projectStartDirectory(dir.name)))) {
          if (ownedMarker && sameDirectory(ownedMarker.identity, fs.lstatSync(ownedMarker.name))) fs.unlinkSync(ownedMarker.name);
          for (const dir of directories.reverse()) fs.rmdirSync(dir.name);
        }
      } catch { /* Leave replaced or non-empty staging untouched. */ }
      finally { fs.closeSync(held); }
    }
  }
}

function taskBrief(id: string): string {
  return `Begin work on task ${id}. Read the existing card with get_task and use its details and the project's normal workflow.`;
}

function checkSeatRuntime(project: string) {
  const runtime = projectStartRuntime(project);
  if (!mandatePreflight(ORCHESTRATOR_SYSTEM_PROMPT, "spawn", PROJECT_START_ROLE, project).ok)
    throw new ProjectStartRefusal("mandate_too_large", 413);
  return runtime;
}

async function checkFreshSeat(project: string, assert: () => void): Promise<string> {
  const { engine, digest } = checkSeatRuntime(project);
  const readiness = await activeSeatCommandDependencies().engineReadiness?.(engine, project);
  assert();
  if (checkSeatRuntime(project).digest !== digest) throw new ProjectStartRefusal("role_changed");
  if (readiness !== "connected") throw new ProjectStartRefusal("engine_not_connected", 409);
  return digest;
}

async function planStart(input: ProjectStartCheckpoint["input"], source: ProjectStartSource, id: string, assertCaller: () => void): Promise<ProjectStartCheckpoint> {
  const roots = suggestionRoots();
  const target = input.target;
  let root: string;
  let originalProject: string;
  let directory: ProjectStartCheckpoint["directory"];
  let repositoryPresent = false;
  if (target.kind === "existing_project") {
    originalProject = target.project;
    if (!isCanonicalProjectId(originalProject) || canonicalProject(originalProject) !== originalProject)
      throw new ProjectStartRefusal("unknown_project", 404, "target.project");
    const unique = [...new Set(knownProjectFileRootsForProject(originalProject).map(candidate => projectRootForCwd(candidate) ?? candidate))];
    if (unique.length !== 1 || !unique[0]) throw new ProjectStartRefusal("project_directory_unavailable", 409);
    root = selectedDirectory(unique[0], roots);
    directory = projectStartDirectory(root);
    if (!directory || projectStartIdentity(root) !== originalProject) throw new ProjectStartRefusal("target_changed");
  } else {
    const clean = cleanWorkspaceName(target.name);
    const nameKey = clean ? workspaceNameKey(clean) : "";
    if (!clean || !nameKey) throw new ProjectStartRefusal("INVALID_NAME", 400, "target.name");
    if (workspaceCatalog().projects.some(row => {
      const name = cleanWorkspaceName(row.displayName);
      return name && workspaceNameKey(name) === nameKey;
    })) throw new ProjectStartRefusal("DUPLICATE_NAME");
    const folder = target.folder;
    root = selectedDirectory(folder.mode === "by_name" ? path.join(defaultProjectsParent(), folderName(clean)) : folder.root, roots);
    directory = projectStartDirectory(root);
    if (folder.mode === "reuse" && !directory) throw new ProjectStartRefusal("MISSING_DIRECTORY", 400);
    if (folder.mode !== "reuse" && directory) throw new ProjectStartRefusal("DUPLICATE_PROJECT");
    originalProject = projectStartIdentity(root);
    if (canonicalProject(originalProject) !== originalProject
      || workspaceCatalog().projects.some(row => row.project === originalProject)
      || existingTeamStore()?.workspaceProjectRows().some(row => canonicalProject(row.project) === originalProject))
      throw new ProjectStartRefusal("DUPLICATE_PROJECT");
    if (folder.mode !== "reuse" && repositoryRootForPath(path.dirname(root))) throw new ProjectStartRefusal("PARENT_IN_REPOSITORY", 400);
  }
  const parent = nearestParent(root);
  const slot = orchestratorSeatForOrUnknown(originalProject);
  if (!slot) throw new ProjectStartRefusal("seat_unavailable", 503);
  if (slot.pending && !slot.pending.intent.error) throw new ProjectStartRefusal("seat_busy");
  let seat: ProjectStartCheckpoint["seat"] = null;
  let runtimeDigest: ProjectStartCheckpoint["runtimeDigest"] = null;
  if (slot.active) {
    if (target.kind !== "existing_project") throw new ProjectStartRefusal("DUPLICATE_PROJECT");
    const native = slot.active.conversationId && projectStartNative(slot.active.conversationId, originalProject);
    if (!native) throw new ProjectStartRefusal("seat_unavailable", 409);
    seat = { ...native, seatEpoch: slot.active.seatEpoch, reused: true };
  } else {
    runtimeDigest = await checkFreshSeat(originalProject, assertCaller);
  }
  const reservedTaskId = crypto.randomUUID();
  const dueTimeZone = operatorTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const preview = createTask([], { ...input.task, project: originalProject, placement: "unplaced" }, [], {
    requireDue: true, dueTimeZone: dueTimeZone ?? undefined, id: () => reservedTaskId,
  });
  if (!preview.ok) throw new ProjectStartRefusal(preview.code ?? "task_invalid", preview.status, preview.field);
  const message = orchestratorRelayPayload(taskBrief(reservedTaskId), { conversationId: source.conversationId, project: source.project, path: null });
  if (message.origin.kind !== "agent" || message.origin.role !== "orchestrator" || !message.origin.project)
    throw new ProjectStartRefusal("caller_forbidden", 403);
  const relay = { text: message.text, origin: { kind: "agent", role: "orchestrator", project: message.origin.project, conversationId: source.conversationId } } as const;
  assertStructuredTextEnvelope(relay.text);
  await assertSafeRepositoryRoot(root).catch(() => { throw new ProjectStartRefusal("OUTSIDE_ROOTS", 400); });
  assertCaller();
  if (directory) {
    const check = await preflightPipelineRepo(root);
    assertCaller();
    if (!check.ok && check.code !== "not_git") throw new ProjectStartRefusal(check.code);
    if (check.ok && check.repoDir !== root) throw new ProjectStartRefusal("PARENT_IN_REPOSITORY", 400);
    if (check.ok) await requireUsableHead(root);
    repositoryPresent = check.ok;
  }
  if (!repositoryPresent && process.platform !== "linux" && process.platform !== "darwin")
    throw new ProjectStartRefusal("initialization_refused");
  const now = Date.now();
  const checkpoint: ProjectStartCheckpoint = {
    version: 1, operationId: id, input, source, root, parent, directory,
    folderToken: crypto.randomUUID(), prepared: null, repositoryPresent,
    originalProject, project: null, reservedTaskId, taskId: null, seat, launchId: null, messageOperationId: null, relay,
    phase: "admission", effects: { folder: "not-started", registration: "not-started", repository: "not-started", task: "not-started", seat: "not-started", delivery: "not-started" },
    arrival: "pending", arrivedAt: null, work: { state: "pending", pipelineIds: [], launchIds: [] }, disposition: "accepted", cause: null,
    dueTimeZone, mandate: ORCHESTRATOR_SYSTEM_PROMPT, mandateVersion: ORCHESTRATOR_PROMPT_VERSION, runtimeDigest,
    nextAt: now, deadline: now + DEADLINE_MS,
  };
  assertProjectStartRoot(checkpoint);
  return checkpoint;
}

export async function startProject(input: StartProjectInput, source: ProjectStartSource, assertCaller: () => void, store: ProjectStartReceiptStore,
  retainDisclosure: (check: () => void) => void = () => {}): Promise<McpToolPayload> {
  const assert = () => { assertCaller(); assertProjectStartSource(source); };
  const key = receiptKey("start_project", input.clientRequestId, source.conversationId);
  const { recoveryOnly, ...argumentsForDigest } = input;
  const digest = requestDigest("start_project", argumentsForDigest);
  const disclose = (checkpoint: ProjectStartCheckpoint) => {
    assert();
    const project = disclosedProject(checkpoint);
    const target = { ...checkpoint, project };
    if (project) assertProjectStartTarget(target);
    else assertProjectStartRoot(target);
    if (checkpoint.seat) assertProjectStartSeat(checkpoint.project ? target
      : { ...target, project: canonicalProject(checkpoint.originalProject) });
  };
  const inspect = async (renew = !recoveryOnly): Promise<McpToolPayload | null> => {
    assert();
    const record = await store.lookup(key);
    assert();
    if (!record) return null;
    const binding = record.binding;
    const held = binding?.projectStart;
    if (!binding || !held || held.source.conversationId !== source.conversationId) throw new ProjectStartRefusal("authority_changed", 403);
    const disclosure = () => {
      assertProjectStartSource(held.source, undefined, held.input.target.kind === "existing_project"
        && verifiedDirectorySuccession(held));
      disclose(held);
    };
    disclosure();
    if (record.digest !== digest) throw new ProjectStartRefusal("idempotency_conflict");
    const now = Date.now();
    const checkpoint = held.deadline <= now ? reconcileDeadline(held) : held;
    if (renew && canRenewProjectStart(checkpoint, now)) {
      const resumed: ProjectStartCheckpoint = { ...checkpoint, nextAt: now, deadline: now + DEADLINE_MS,
        disposition: "in-progress", cause: null };
      const next = { ...binding, owner: captureProcessIdentity(process.pid), claimGeneration: crypto.randomUUID(), projectStart: resumed };
      const guard = () => {
        disclosure();
        if (!checkpoint.directory && projectStartDirectory(checkpoint.root)) throw new ProjectStartRefusal("DUPLICATE_PROJECT");
        if (held !== checkpoint && reconcileDeadline(held).taskId !== checkpoint.taskId)
          throw new ProjectStartRefusal("project_start_custody_unavailable");
        if (checkpoint.taskId) {
          const task = loadTasksByIds(new Set([checkpoint.taskId]))[0];
          if (!task || canonicalProject(task.project) !== checkpoint.project) throw new ProjectStartRefusal("target_changed");
        }
      };
      // A concurrent controller or caller may win. Read that exact checkpoint
      // back once, without extending its deadline again.
      await store.updateProjectStart(key, digest, binding, next, guard);
      return inspect(false);
    }
    retainDisclosure(disclosure);
    return { ...publicResult(checkpoint), replayed: true };
  };
  try {
    const held = await inspect();
    if (held) return held;
    if (recoveryOnly) throw new ProjectStartRefusal("outcome_unknown", 409, undefined, true);
    const id = hash(key);
    const checkpoint = await planStart(argumentsForDigest, source, id, assert);
    const owner = captureProcessIdentity(process.pid);
    const binding: McpRequestBinding = {
      version: 1, toolName: "start_project", clientRequestId: input.clientRequestId,
      caller: { kind: "worker", conversationId: source.conversationId, project: source.project },
      target: { project: checkpoint.originalProject, identity: id },
      downstreamKey: id, owner, claimGeneration: crypto.randomUUID(), claimedAt: new Date().toISOString(), projectStart: checkpoint,
    };
    const claim = await store.claim(key, digest, "durable", binding, () => disclose(checkpoint));
    assert();
    if (claim.kind !== "fresh") {
      const replay = await inspect();
      if (replay) return replay;
      throw new ProjectStartRefusal("outcome_unknown", 409, undefined, true);
    }
    disclose(checkpoint);
    retainDisclosure(() => disclose(checkpoint));
    return publicResult(checkpoint);
  } catch (error) {
    if (error instanceof ProjectStartRefusal) throw new McpToolRefusal(error.code, {
      ...refusalDetails(error),
      ...(error.code === "outcome_unknown" ? { outcome: "unknown", evidence: "none", nextAction: "original-key-lookup" } : {}),
    });
    throw error;
  }
}

type Effect = keyof ProjectStartCheckpoint["effects"];
const observed = (effect: ProjectStartCheckpoint["effects"][Effect]) => effect === "observed" || effect === "reused";
const finished = { nextAt: null, phase: "settled" } as const;

function lookupBrief(checkpoint: ProjectStartCheckpoint) {
  const conversationId = checkpoint.seat!.conversationId;
  const clientMessageId = projectStartKey("message", checkpoint.operationId);
  return lookupOriginalSend(agentRegistry().deliverySnapshotForMessageKey(conversationId, clientMessageId),
    { ...checkpoint.relay, conversationId, clientMessageId });
}

function failedBrief(checkpoint: ProjectStartCheckpoint, arrival: ReturnType<typeof lookupBrief>): ProjectStartCheckpoint | null {
  if (arrival.kind !== "found" || arrival.receipt.state !== "failed"
    || arrival.operationId !== projectStartKey("message", checkpoint.operationId)
    || checkpoint.messageOperationId && checkpoint.messageOperationId !== arrival.operationId) return null;
  const lost = arrival.receipt.resend === "safe" && !arrival.receipt.duplicateRisk;
  return {
    ...checkpoint, phase: "delivery", nextAt: null, messageOperationId: arrival.operationId,
    effects: { ...checkpoint.effects, delivery: lost ? "failed" : "unknown" },
    arrival: lost ? "lost" : "unknown", disposition: lost ? "partial" : "unknown",
    cause: { code: lost ? "brief_delivery_lost" : "brief_delivery_unverified", retryable: false },
  };
}

/** A read-only projection, including for previously settled deadline rows.
 * The append receipt and live task must agree before the caller can renew. */
function reconcileDeadline(checkpoint: ProjectStartCheckpoint): ProjectStartCheckpoint {
  if (checkpoint.nextAt === null && checkpoint.cause?.code !== "project_start_deadline") return checkpoint;
  try {
    if (checkpoint.effects.delivery === "dispatching" && checkpoint.seat)
      return failedBrief(checkpoint, lookupBrief(checkpoint)) ?? checkpoint;
    if (checkpoint.phase !== "task" || checkpoint.effects.task !== "dispatching" || !checkpoint.project) return checkpoint;
    const id = checkpoint.reservedTaskId;
    if (readTaskAppendAnswer(projectStartKey("task", checkpoint.operationId)) !== id) return checkpoint;
    const task = loadTasksByIds(new Set([id]))[0];
    return task && canonicalProject(task.project) === checkpoint.project
      ? { ...checkpoint, taskId: id, effects: { ...checkpoint.effects, task: "observed" } } : checkpoint;
  } catch {
    // An unreadable downstream record cannot renew an expired dispatch.
    // Stop polling. A later authorized lookup can still reconcile it.
    return checkpoint;
  }
}

export async function advanceProjectStart(store: ProjectStartReceiptStore, key: string, messageClient?: () => RuntimeHostClient | null): Promise<void> {
  const record = await store.lookup(key);
  let binding = record?.binding;
  if (!record || !binding?.projectStart || binding.projectStart.nextAt === null) return;
  let checkpoint = binding.projectStart;
  const owner = captureProcessIdentity(process.pid);
  const { digest } = record;
  const release = () => {
    if (!viewerReleaseOwnsTraffic()) throw new ProjectStartRefusal("release_changed", 503, undefined, true);
  };
  const assert = () => {
    release();
    const current = readProjectStartLink(checkpoint.operationId);
    if (!current || current.claimGeneration !== binding?.claimGeneration)
      throw new ProjectStartRefusal("project_start_owner_changed", 409, undefined, true);
    assertProjectStartSource(checkpoint.source, undefined, checkpoint.input.target.kind === "existing_project"
      && (observed(checkpoint.effects.repository) || verifiedDirectorySuccession(checkpoint)));
    assertProjectStartRoot(checkpoint);
    if (checkpoint.seat) assertProjectStartSeat({
      ...checkpoint,
      project: checkpoint.project ?? (verifiedDirectorySuccession(checkpoint)
        ? canonicalProject(checkpoint.originalProject) : checkpoint.originalProject),
    });
    if (checkpoint.deadline <= Date.now()) throw new ProjectStartRefusal("project_start_deadline");
  };
  const save = async (patch: Partial<ProjectStartCheckpoint>, guard = assert, transfer = false) => {
    const next = { ...checkpoint, ...patch };
    const updated = { ...binding!, ...(transfer ? { owner, claimGeneration: crypto.randomUUID() } : {}), projectStart: next };
    if (!await store.updateProjectStart(key, digest, binding!, updated, guard)) throw new ProjectStartRefusal("project_start_owner_changed", 409, undefined, true);
    checkpoint = next;
    binding = updated;
  };
  const mark = (step: Effect, effect: ProjectStartCheckpoint["effects"][Effect], phase: ProjectStartCheckpoint["phase"] = step) =>
    save({ phase, disposition: "in-progress", effects: { ...checkpoint.effects, [step]: effect } });
  const waiting = (phase: ProjectStartCheckpoint["phase"], unknown = false) => save({
    nextAt: Date.now() + RECHECK_MS, phase, disposition: unknown ? "unknown" : "in-progress",
    cause: unknown ? { code: "outcome_unknown", retryable: true } : null,
    ...(phase === "delivery" ? { arrival: unknown ? "unknown" : "pending" } : {}),
  });
  const uncertain = () => new ProjectStartRefusal("project_start_custody_unavailable");
  let effect: Effect | null = null;
  let folderCreationRefused = false;
  let registrationRefused = false;
  let refusedSeatAdmission: string | null = null;
  try {
    release();
    if (!sameRecordedProcessIdentity(binding.owner, owner)) await save({}, release, true);
    assert();
    const { root, originalProject, input, operationId, source } = checkpoint;
    if (input.target.kind === "new_project" && !observed(checkpoint.effects.registration)) {
      const displayName = cleanWorkspaceName(input.target.name);
      if (!displayName) throw new ProjectStartRefusal("INVALID_NAME", 400, "target.name");
      const nameKey = workspaceNameKey(displayName);
      const reserved = reserveProjectStartName({
        scope: "global", key: nameKey,
        project: originalProject, operationId, assertCurrent: assert,
      });
      if (!reserved) throw new ProjectStartRefusal("DUPLICATE_NAME");
      assert();
    }
    if (!observed(checkpoint.effects.folder)) {
      effect = "folder";
      if (checkpoint.directory) {
        await mark("folder", "reused");
      } else {
        const dispatched = checkpoint.effects.folder === "dispatching";
        if (!dispatched) await mark("folder", "dispatching");
        assert();
        try {
          if (!projectStartDirectory(root)) createProjectStartFolder(checkpoint, assert);
          else if (!dispatched) throw new ProjectStartRefusal("DUPLICATE_PROJECT");
        } catch (error) {
          // A replay of a prior dispatch may already have published a folder.
          folderCreationRefused = !dispatched;
          throw error;
        }
        const directory = projectStartDirectory(root);
        if (!directory) throw uncertain();
        const saved = fs.openSync(path.join(root, marker), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        try {
          const stat = fs.fstatSync(saved);
          if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024
            || fs.readFileSync(saved, "utf8") !== JSON.stringify({ token: checkpoint.folderToken, identity: directory })) throw uncertain();
        } finally { fs.closeSync(saved); }
        await save({ directory, effects: { ...checkpoint.effects, folder: "observed" } });
      }
    }

    if (!observed(checkpoint.effects.registration)) {
      effect = "registration";
      if (input.target.kind === "existing_project") {
        await mark("registration", "reused");
      } else {
        const dispatched = checkpoint.effects.registration === "dispatching";
        if (!dispatched) await mark("registration", "dispatching");
        if (!projectStartRegistration(originalProject, operationId)) {
          assert();
          if (projectStartIdentity(root) !== originalProject) {
            registrationRefused = !dispatched;
            throw new ProjectStartRefusal("target_changed");
          }
          const displayName = cleanWorkspaceName(input.target.name);
          if (!displayName) throw new ProjectStartRefusal("INVALID_NAME", 400, "target.name");
          const result = createManualProject(input.target.name, root, new Set(workspaceCatalog().projects.map(row => row.project)), {
            allowedRoots: suggestionRoots(), projectStart: { id: operationId, assertCurrent: assert,
              nameReservation: { scope: "global", key: workspaceNameKey(displayName) } },
          });
          if (!result.ok) {
            registrationRefused = !dispatched;
            throw new ProjectStartRefusal(result.code);
          }
        }
        const saved = projectStartRegistration(originalProject, operationId);
        if (!saved || saved.root !== root || saved.displayName !== input.target.name) throw uncertain();
        await mark("registration", "observed");
      }
    }

    if (!observed(checkpoint.effects.repository)) {
      effect = "repository";
      const dispatched = checkpoint.effects.repository === "dispatching";
      if (!dispatched) await mark("repository", "dispatching");
      const operation: RepositoryInitializationOperation = {
        id: operationId, assertCurrent: assert, prepared: checkpoint.prepared, scratch: checkpoint.scratch,
        recordScratch: scratch => save({ scratch }),
        recordPrepared: prepared => save({ prepared }),
      };
      const ready = checkpoint.repositoryPresent ? await preflightPipelineRepo(root)
        : checkpoint.prepared ? await recoverProjectRepository(root, operation)
          : await preparePipelineRepository(root, true, {}, operation);
      assert();
      if (!ready) throw uncertain();
      if (!ready.ok) {
        if (checkpoint.prepared) throw uncertain();
        throw new ProjectStartRefusal(ready.code);
      }
      if (checkpoint.repositoryPresent) await requireUsableHead(root);
      assert();
      const project = projectStartIdentity(root);
      const expected = checkpoint.prepared ? localRepositoryProjectId(root) : originalProject;
      if (ready.repoDir !== root || !expected || project !== expected || canonicalProject(originalProject) !== project)
        throw new ProjectStartRefusal("target_changed");
      const complete = { ...checkpoint, project };
      assertProjectStartTarget(complete);
      await save({ project, phase: "identity", effects: { ...checkpoint.effects, repository: checkpoint.prepared ? "observed" : "reused" } });
    }

    const project = checkpoint.project!;
    if (!checkpoint.seat) {
      const slot = orchestratorSeatForOrUnknown(project);
      const expected = projectStartKey("seat", operationId);
      if (!slot || slot.active && slot.active.intent.clientRequestId !== expected
        || slot.pending && !slot.pending.intent.error && slot.pending.intent.clientRequestId !== expected)
        throw new ProjectStartRefusal("already_designated");
    }
    if (!observed(checkpoint.effects.task)) {
      effect = "task";
      if (checkpoint.effects.task !== "dispatching") await mark("task", "dispatching");
      const id = checkpoint.reservedTaskId;
      const assertTaskSeatSlot = () => {
        if (checkpoint.seat) { assertProjectStartSeat(checkpoint); return; }
        const current = orchestratorSeatForOrUnknown(project);
        const expectedSeatKey = projectStartKey("seat", operationId);
        if (!current || current.active && current.active.intent.clientRequestId !== expectedSeatKey
          || current.pending && !current.pending.intent.error && current.pending.intent.clientRequestId !== expectedSeatKey)
          throw new ProjectStartRefusal("already_designated");
      };
      const author = { kind: "agent", role: "orchestrator", conversationId: source.conversationId } as const;
      // The task writer persists this result in the very same SQLite
      // transaction. It survives recent-create eviction and task deletion.
      await mutateTaskAppendAsync(projectStartKey("task", operationId), tasks => {
        assert();
        assertTaskSeatSlot();
        const created = createTask(tasks, { ...input.task, project, placement: "unplaced" }, [], {
          requireDue: true, dueTimeZone: checkpoint.dueTimeZone ?? undefined, explicit: true,
          actor: "agent", noteAuthor: { kind: "orchestrator", conversationId: source.conversationId },
          conversationId: source.conversationId, seatHolding: taskSeatHoldingSnapshot(), statusActor: author, id: () => id,
        });
        if (!created.ok) throw new ProjectStartRefusal(created.code ?? "task_invalid", created.status, created.field);
        if (created.task.id !== id) throw uncertain();
        assert();
        return { tasks: created.tasks, answer: () => { assert(); assertTaskSeatSlot(); return id; } };
      }, saved => {
        if (saved !== id) throw uncertain();
        return id;
      });
      assert();
      assertTaskSeatSlot();
      const task = loadTasksByIds(new Set([id]))[0];
      if (!task || canonicalProject(task.project) !== project) throw uncertain();
      await save({ taskId: id, effects: { ...checkpoint.effects, task: "observed" } });
    } else if (!observed(checkpoint.effects.delivery)) {
      const currentTask = loadTasksByIds(new Set([checkpoint.taskId!]))[0];
      if (!currentTask || canonicalProject(currentTask.project) !== project) throw uncertain();
    }
    if (!observed(checkpoint.effects.seat)) {
      effect = "seat";
      if (checkpoint.seat) {
        assertProjectStartSeat(checkpoint);
        await mark("seat", "reused");
      } else {
        const clientRequestId = projectStartKey("seat", operationId);
        let receipt = agentRegistry().spawnReceiptForClientAttempt(clientRequestId);
        const canDispatch = () => {
          const registry = agentRegistry();
          receipt = registry.spawnReceiptForClientAttempt(clientRequestId);
          const slot = orchestratorSeatForOrUnknown(project);
          if (!slot || slot.active && slot.active.intent.clientRequestId !== clientRequestId
            || slot.pending && !slot.pending.intent.error && slot.pending.intent.clientRequestId !== clientRequestId)
            throw new ProjectStartRefusal("already_designated");
          if (!receipt) return !checkpoint.launchId && !slot.active
            && (!slot.pending || slot.pending.intent.clientRequestId !== clientRequestId || !slot.pending.intent.error);
          if (receipt.state !== "starting" || receipt.transport !== "structured" || receipt.key || receipt.pane
            || receipt.rejection || receipt.hostSetupStartedAt || receipt.queuedPinnedSpawn
            || receipt.admissionOwner && processIdentityMayOwn(receipt.admissionOwner)) return false;
          if (!registry.spawnReceiptDispatchStranded(receipt)
            && !(receipt.membershipAdmitted === false && !registry.spawnReceiptAdmissionLive(receipt))) return false;
          assertProjectStartLaunch(receipt, registry);
          return true;
        };
        if (checkpoint.effects.seat === "not-started" || checkpoint.effects.seat === "dispatching" && canDispatch()) {
          const assertSeatAdmission = () => {
            assert();
            if (checkSeatRuntime(project).digest !== checkpoint.runtimeDigest) throw new ProjectStartRefusal("role_changed");
          };
          if (checkpoint.effects.seat === "not-started") await mark("seat", "dispatching");
          await checkFreshSeat(project, assert);
          assertSeatAdmission();
          if (!canDispatch()) { await waiting("mandate"); return; }
          const result = await executeOrchestratorSeatRequest({
            project, cwd: root, mandate: checkpoint.mandate, promptVersion: checkpoint.mandateVersion, clientRequestId,
          }, activeSeatCommandDependencies(),
          { kind: "agent", conversationId: source.conversationId, seatEpoch: source.seatEpoch },
          { autonomous: true, assertOwner: assertSeatAdmission, assertAccount: assertSeatAdmission, assertProjectStart: assertSeatAdmission });
          assert();
          if (result.status >= 400 && result.body.admission === "refused") {
            refusedSeatAdmission = safeCode(result.body.code, "seat_refused");
            throw new ProjectStartRefusal(safeCode(result.body.code, "seat_refused"), result.status);
          }
          receipt = agentRegistry().spawnReceiptForClientAttempt(clientRequestId);
        }
        const registry = agentRegistry();
        if (receipt?.state === "failed" && receipt.rejection) throw new ProjectStartRefusal(safeCode(receipt.rejection.code, "seat_refused"));
        const slot = orchestratorSeatForOrUnknown(project);
        const intent = slot?.active ?? slot?.pending;
        if (!intent || intent.intent.clientRequestId !== clientRequestId
          || intent.triggeredBy?.conversationId !== source.conversationId || intent.triggeredBy.seatEpoch !== source.seatEpoch) throw uncertain();
        if (receipt && checkpoint.launchId !== receipt.launchId) await save({ launchId: receipt.launchId });
        if (!receipt || receipt.state !== "completed") { await waiting("mandate", !receipt); return; }
        if (!slot?.active) {
          assert();
          await reconcileOrchestratorSeatLaunch(project);
          assert();
        }
        const active = orchestratorSeatForOrUnknown(project)?.active;
        const native = active?.conversationId === receipt.conversationId && projectStartNative(receipt.conversationId, project);
        if (!active || active.intent.clientRequestId !== clientRequestId || !native) { await waiting("mandate"); return; }
        const mandate = lookupOriginalSend(registry.deliverySnapshotForMessageKey(receipt.conversationId, `spawn_${receipt.launchId}`),
          { conversationId: receipt.conversationId, clientMessageId: `spawn_${receipt.launchId}` });
        if (mandate.kind !== "found" || mandate.receipt.state !== "delivered" || !mandate.receipt.settledAt) { await waiting("mandate"); return; }
        await save({ seat: { ...native, seatEpoch: active.seatEpoch, reused: false }, effects: { ...checkpoint.effects, seat: "observed" } });
      }
    }

    const seat = checkpoint.seat!;
    assertProjectStartSeat(checkpoint);
    if (!observed(checkpoint.effects.delivery)) {
      effect = "delivery";
      const clientMessageId = projectStartKey("message", operationId);
      const payload = checkpoint.relay;
      const registry = agentRegistry();
      if (checkpoint.effects.delivery === "not-started") await mark("delivery", "dispatching");
      // The registry reserves the original message key before dispatch.
      // An existing reservation always belongs to its delivery controller.
      if (!checkpoint.messageOperationId && lookupBrief(checkpoint).kind === "absent") {
        const guard = () => { assert(); assertProjectStartSeat(checkpoint); };
        guard();
        const path = registry.sessionTarget(seat.conversationId, "");
        if (path.unavailable || !path.path) throw new ProjectStartRefusal("seat_unavailable");
        const resolved = resolveOrchestratorRelay(project, seat.conversationId, payload, taskBrief(checkpoint.taskId!), clientMessageId);
        if (!resolved.ok) throw new ProjectStartRefusal(resolved.code, resolved.status);
        const sent = await enqueueStructuredMessage({
          ...payload, path: path.path, conversationId: seat.conversationId, clientMessageId, operationId: clientMessageId,
          policy: "queue", admissionGuard: guard, recoveryAuthorityGuard: guard,
        }, { authorizeBeforeWrite: guard, ...(messageClient ? { enabled: () => true, client: messageClient } : {}) });
        guard();
        if (sent?.operationId) await save({ messageOperationId: sent.operationId });
        if (sent && !sent.ok && sent.admission === "refused") throw new ProjectStartRefusal(safeCode(sent.code, "delivery_refused"), sent.status);
      }
      const arrival = lookupBrief(checkpoint);
      const failure = failedBrief(checkpoint, arrival);
      if (failure) { await save(failure); return; }
      if (arrival.kind !== "found") { await waiting("delivery", true); return; }
      if (arrival.receipt.state !== "delivered" || !arrival.receipt.acceptedAt || !arrival.receipt.settledAt) {
        await waiting("delivery", arrival.receipt.state === "failed");
        return;
      }
      await save({
        messageOperationId: arrival.operationId, arrival: "confirmed", arrivedAt: arrival.receipt.acceptedAt,
        phase: "work", effects: { ...checkpoint.effects, delivery: "observed" },
      });
    }

    assert();
    assertProjectStartSeat(checkpoint);
    const tasks = loadPipelinesForTask(checkpoint.taskId!);
    const arrivalTime = Date.parse(checkpoint.arrivedAt ?? "");
    const work = tasks.filter(lane => lane.state !== "draft" && lane.creationRequest && lane.srcConversationId === seat.conversationId
      && canonicalProject(lane.project) === project && lane.taskIds.includes(checkpoint.taskId!)
      && Date.parse(lane.createdAt) >= arrivalTime);
    const task = loadTasksByIds(new Set([checkpoint.taskId!]))[0];
    const registry = agentRegistry();
    const launches = (task?.assignments ?? []).flatMap(assignment => {
      if (!assignment.launchId || !assignment.clientAttemptId) return [];
      const launch = registry.spawnReceipt(assignment.launchId);
      return launch && !launch.rejection && launch.state !== "failed" && launch.state !== "conflicted"
        && launch.clientAttemptId === assignment.clientAttemptId && launch.parentConversationId === seat.conversationId
        && launch.launchProfile.project === project && Date.parse(launch.createdAt) >= arrivalTime ? [launch.launchId] : [];
    });
    if (!work.length && !launches.length) { await waiting("work"); return; }
    await save({
      ...finished, disposition: "started", cause: null,
      work: { state: "admitted", pipelineIds: work.map(lane => lane.id), launchIds: launches },
    });
  } catch (error) {
    if (error instanceof ProjectStartRefusal && (error.code === "release_changed" || error.code === "project_start_owner_changed")) return;
    const reason = error instanceof ProjectStartRefusal ? error : new ProjectStartRefusal(isMissing(error) ? "project_start_custody_unavailable" : "project_start_interrupted");
    const unknown = ["project_start_custody_unavailable", "project_start_deadline", "project_start_interrupted"].includes(reason.code);
    if (reason.code === "project_start_deadline") {
      const reconciled = reconcileDeadline(checkpoint);
      if (reconciled !== checkpoint) {
        await save(reconciled.phase === "delivery" ? reconciled : {
          ...reconciled, nextAt: null, disposition: "partial", cause: refusalDetails(reason),
        }, release);
        return;
      }
    }
    const effects = { ...checkpoint.effects };
    const folderProvedNoEffect = checkpoint.effects.folder === "not-started" || folderCreationRefused;
    const unusedName = folderProvedNoEffect && checkpoint.effects.registration === "not-started"
      || checkpoint.effects.folder === "reused" && registrationRefused;
    if (checkpoint.input.target.kind === "new_project" && unusedName
      && !projectStartRegistration(checkpoint.originalProject, checkpoint.operationId)) {
      const displayName = cleanWorkspaceName(checkpoint.input.target.name);
      if (displayName) releaseProjectStartName({
        scope: "global", key: workspaceNameKey(displayName),
        project: checkpoint.originalProject, operationId: checkpoint.operationId,
      });
    }
    const seatKey = projectStartKey("seat", checkpoint.operationId);
    if (refusedSeatAdmission && !agentRegistry().spawnReceiptForClientAttempt(seatKey)) {
      const exactPending = orchestratorSeatForOrUnknown(checkpoint.project ?? checkpoint.originalProject)?.pending;
      if (exactPending?.intent.clientRequestId === seatKey && exactPending.intent.error === null) {
        failOrchestratorSeatIntent(checkpoint.project ?? checkpoint.originalProject, seatKey, refusedSeatAdmission);
      }
    }
    let currentSeat = !agentRegistry().spawnReceiptForClientAttempt(seatKey)
      ? orchestratorSeatForOrUnknown(checkpoint.project ?? checkpoint.originalProject)
      : null;
    if (currentSeat && !currentSeat.active && currentSeat.pending?.intent.clientRequestId === seatKey
      && currentSeat.pending.intent.error === null) {
      try { await reconcileOrchestratorSeatLaunch(checkpoint.project ?? checkpoint.originalProject); }
      catch { /* retain the durable intent and project-start receipt for recovery */ }
      currentSeat = orchestratorSeatForOrUnknown(checkpoint.project ?? checkpoint.originalProject);
    }
    const retryPendingSeatIntent = Boolean(currentSeat && !currentSeat.active
      && currentSeat.pending?.intent.clientRequestId === seatKey && currentSeat.pending.intent.error === null);
    // A launch/dispatch window keeps its uncertainty even if current
    // authority positively refuses further work.
    if (effect && effects[effect] === "dispatching") effects[effect] = unknown || ["authority_changed", "target_changed", "workspace_forbidden"].includes(reason.code) ? "unknown" : "refused";
    if (registrationRefused) effects.registration = "refused";
    await save({
      nextAt: retryPendingSeatIntent && Date.now() < checkpoint.deadline ? Date.now() + RECHECK_MS : null,
      disposition: retryPendingSeatIntent || unknown ? "unknown" : "partial", effects,
      cause: refusalDetails(reason), ...(effects.delivery === "unknown" ? { arrival: "unknown" } : {}),
    }, release);
  }
}

function safeCode(value: unknown, fallback: string): string {
  return typeof value === "string" && /^[a-z0-9_]{1,80}$/i.test(value) ? value : fallback;
}

let controller: ReturnType<typeof setTimeout> | null = null;
export function startProjectController(): void {
  if (controller || !viewerReleaseOwnsTraffic()) return;
  let cursor = "";
  let store: Awaited<ReturnType<typeof openAsyncMcpReceiptStore>> | undefined;
  const tick = async () => {
    if (!viewerReleaseOwnsTraffic()) { store?.close(); controller = null; return; }
    try {
      await withViewerOperation("projects.start", async () => {
        const receipts = store ??= await openAsyncMcpReceiptStore(statePath("mcp-receipts.sqlite"));
        const keys = await receipts.pendingProjectStarts(Date.now(), cursor, BATCH);
        for (const key of keys) {
          if (!viewerReleaseOwnsTraffic()) break;
          cursor = key;
          try { await advanceProjectStart(receipts, key); }
          catch { console.warn("[project start] checkpoint advance deferred"); }
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        if (keys.length < BATCH) cursor = "";
      });
    } catch { console.warn("[project start] receipt scan deferred"); }
    controller = setTimeout(() => void tick(), RECHECK_MS);
    controller.unref?.();
  };
  controller = setTimeout(() => void tick(), 0);
  controller.unref?.();
}
