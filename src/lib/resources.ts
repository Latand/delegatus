import { agentStateMetricsForStorage, validAgentStateDisplay, agentStateActivity } from "@/lib/agentState/model";
import { normalizeAgentStateMetrics } from "@/lib/agentState/store";
import { withoutUnsupportedApiCredentials } from "@/lib/environmentIsolation";
import { procBackend } from "@/lib/proc";
import { systemLoad } from "@/lib/proc/load";
import type { ProcBackend } from "@/lib/proc";
import { systemBootEpoch, systemBootEpochAsync } from "@/lib/processIdentity";
import crypto from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { completedFileScan, currentResourceFileScan, lastScannedFiles } from "@/lib/scanner/scanCache";
import {
  createResourceCollector,
  createResourceDiagnosticTail,
  ResourceCollectorFailureError,
  type ResourceCollectorResult,
  type ResourceDegradedReason,
  type ResourceFailureCause,
  type ResourceFailureDiagnostic,
  type ResourceObservation,
} from "@/lib/resourceCollector";
import { descendantPids } from "@/lib/proc/memory";
import {
  accountMigrationHostArgv,
  resourceAgentProcesses,
  readStructuredHostStamp,
  structuredHostEngine,
  structuredHostStamp,
  type AgentProcess,
} from "@/lib/scanner/process";
import { resourceWorkerRequestProblem } from "@/lib/resourceWorkerRequest";
import { readViewerTree, readViewerTreeAsync, type ViewerTreeRead } from "@/lib/resourceViewerTree";
import { overlayResourceSessionTitles } from "@/lib/session/titleProjection";
import { statePath } from "@/lib/configDir";
import { stateOwner } from "@/lib/stateOwnership";
import { recordHelperGroup } from "@/lib/helperLease";
import { fsyncPath } from "@/lib/state/durableJson";

import { RESOURCE_STRUCTURED_HOST_LIMIT, type FileEntry, type ResourceSession, type ResourcesPayload, type ResourcesViewer } from "./types";
import type { BackgroundWork } from "./maintenance/types";

/**
 * System memory pressure + per-agent-session memory attribution, the data
 * behind the rail resources block and its cleanup list. Each structured host
 * is one session; the tree sum is what actually frees up when it is killed —
 * the MCP children (`npm exec`, node servers) hanging off the CLI usually
 * outweigh the CLI itself.
 */

/** Per-session process attribution is expensive on large transcript inventories.
 * System memory is refreshed independently, and explicit post-kill refreshes
 * bypass this cache. */
const CACHE_MS = 600_000;

type ResourceBuildPhase = "systemMemory" | "readFiles" | "readHosts" | "ppidMap" | "processMemory" | "attach" | "serialization";
type ResourceBuildPhases = Record<ResourceBuildPhase, number>;

export type ResourceBuildDiagnostic = {
  fresh: boolean;
  status: "complete" | "failed";
  durationMs: number;
  phases: ResourceBuildPhases;
};

export type ServedResourceDiagnostic = Omit<ResourceBuildDiagnostic, "status"> & {
  /** `pending`: the caller's wait ended while the first collection was still
      running. Nothing failed; the table arrives with a later read. */
  status: ResourceBuildDiagnostic["status"] | "pending";
  generation: number;
  startedAt: string;
  completedAt: string;
  collectorId: string;
  cache: ResourceCacheAttribution;
  degradedReason?: ResourceDegradedReason;
  failure?: ResourceFailureDiagnostic;
};

export type ResourceCacheAttribution = Readonly<{
  status: "miss" | "memory" | "durable";
  collectorId?: string;
  generation?: number;
}>;

export type ResourcesRead = {
  payload: ResourcesPayload;
  diagnostic: ServedResourceDiagnostic;
};

export function resourceDiagnosticHeader(value: unknown): string {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError("resource diagnostic cannot be serialized");
  return json.replace(/[\u007f-\uffff]/g, (character) => (
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`
  ));
}

function emptyResourceBuildPhases(): ResourceBuildPhases {
  return {
    systemMemory: 0,
    readFiles: 0,
    readHosts: 0,
    ppidMap: 0,
    processMemory: 0,
    attach: 0,
    serialization: 0,
  };
}

function measureResourcePhase<T>(phases: ResourceBuildPhases, phase: ResourceBuildPhase, work: () => T): T {
  const startedAt = performance.now();
  try {
    return work();
  } finally {
    phases[phase] += performance.now() - startedAt;
  }
}

async function measureResourcePhaseAsync<T>(phases: ResourceBuildPhases, phase: ResourceBuildPhase, work: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  try {
    return await work();
  } finally {
    phases[phase] += performance.now() - startedAt;
  }
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function parseResourcesFixture(raw: string): ResourcesPayload {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("invalid resources fixture: expected JSON");
  }
  const candidate = value as Partial<ResourcesPayload> | null;
  const system = candidate?.system;
  const validSystem = system === null || (
    typeof system === "object"
    && finiteNonNegative(system.ramTotal)
    && finiteNonNegative(system.ramAvailable)
    && finiteNonNegative(system.swapTotal)
    && finiteNonNegative(system.swapUsed)
    && validResourceLoad(system)
    && typeof system.capturedAt === "string"
    && Number.isFinite(Date.parse(system.capturedAt))
  );
  /* Rows a fixture lists are shown and never killable: the kill allowlist a
     fixture read notes is always empty. */
  if (!candidate || !validSystem || !Array.isArray(candidate.sessions)
    || candidate.sessions.length > RESOURCE_OBSERVATION_MAX_SESSIONS
    || !candidate.sessions.every(validResourceSession)) {
    throw new Error("invalid resources fixture: expected system metrics and a sessions list");
  }
  const sessionsCapturedAt = candidate.sessionsCapturedAt;
  if (sessionsCapturedAt !== undefined && sessionsCapturedAt !== null
    && (typeof sessionsCapturedAt !== "string" || !Number.isFinite(Date.parse(sessionsCapturedAt)))) {
    throw new Error("invalid resources fixture: sessionsCapturedAt must be an ISO time or null");
  }
  if (candidate.sessionsStale !== undefined && typeof candidate.sessionsStale !== "boolean") {
    throw new Error("invalid resources fixture: sessionsStale must be a boolean");
  }
  if (candidate.viewer !== undefined && candidate.viewer !== null && !validResourceViewer(candidate.viewer)) {
    throw new Error("invalid resources fixture: viewer must be a Delegatus process section");
  }
  if (candidate.background !== undefined && !validBackgroundWork(candidate.background)) {
    throw new Error("invalid resources fixture: background must be a background work report");
  }
  return {
    system: system ?? null,
    sessions: candidate.sessions,
    ...(sessionsCapturedAt !== undefined ? { sessionsCapturedAt } : {}),
    ...(candidate.sessionsStale !== undefined ? { sessionsStale: candidate.sessionsStale } : {}),
    ...(candidate.viewer !== undefined ? { viewer: candidate.viewer } : {}),
    ...(candidate.background !== undefined ? { background: candidate.background } : {}),
  };
}

function validBackgroundWork(value: unknown): value is BackgroundWork {
  return record(value) && ["on", "dry-run", "off", "forced-off"].includes(value.cleaner as string) && Array.isArray(value.workers)
    && value.workers.every((worker) => record(worker) && typeof worker.id === "string" && typeof worker.running === "boolean"
      && (worker.cpuPercent === null || finiteNonNegative(worker.cpuPercent)) && (worker.rssBytes === null || finiteNonNegative(worker.rssBytes))
      && Array.isArray(worker.passes) && Array.isArray(worker.waiting));
}

function validResourceViewer(value: unknown): value is ResourcesViewer {
  if (!record(value) || value.actionable !== false || typeof value.capturedAt !== "string"
    || !Number.isFinite(Date.parse(value.capturedAt))
    || !finiteNonNegative(value.rssBytes) || !finiteNonNegative(value.swapBytes)
    || !Number.isSafeInteger(value.procCount) || !Array.isArray(value.processes)) return false;
  return value.processes.every((item) => record(item)
    && Number.isSafeInteger(item.pid) && (item.pid as number) > 0
    && (item.role === "server" || item.role === "runtime-host" || item.role === "worker")
    && typeof item.name === "string"
    && finiteNonNegative(item.rssBytes) && finiteNonNegative(item.swapBytes)
    && Number.isSafeInteger(item.procCount));
}

function timestampSystemMemory(system: ReturnType<ProcBackend["systemMemory"]>): ResourcesPayload["system"] {
  /* The load average rides on every memory stamp: the same poll, the same
     payload, no second timer. A host that cannot report one omits both keys. */
  const load = system ? systemLoad() : null;
  return system ? { ...system, ...(load ?? {}), capturedAt: new Date().toISOString() } : null;
}

type CaptureResourceSystem = (previous?: ResourcesPayload["system"]) => ResourcesPayload["system"];

/** Keep the latest completed Darwin probe available to bounded and cached
    responses while a new sample is in flight. Collection joins that flight. */
function portableSystemSampler(readMemory: NonNullable<ProcBackend["resourceSystemMemory"]>) {
  let latest: ResourcesPayload["system"] | undefined;
  let sampledAt = -Infinity;
  let flight: Promise<ResourcesPayload["system"]> | null = null;
  const sample = () => {
    flight ??= readMemory().then((system) => {
      latest = timestampSystemMemory(system);
      sampledAt = performance.now();
      return latest;
    }).finally(() => { flight = null; });
    return flight;
  };
  const read: CaptureResourceSystem = (previous) => {
    if (performance.now() - sampledAt >= 1_000) {
      void sample().catch((error: unknown) => console.error("[resources] system memory sample failed", error));
      if (previous === undefined) return null;
    }
    return latest === undefined ? previous ?? null : latest;
  };
  const readLive = async (previous: ResourcesPayload["system"]) => {
    // read() already started the refresh. Unbounded reads can join it.
    if (flight) await flight.catch(() => {});
    return latest === undefined ? previous : latest;
  };
  return { sample, read, readLive };
}

/** The reference an observation persisted before pane hosts were retired
    carries for a pane row. Nothing acts on it; it is kept so such an
    observation still parses. */
export interface StoredPaneKillRef {
  tmuxServerPid: number;
  tmuxServerStartIdentity: string | null;
  paneId: string;
  panePid: number;
  paneStartIdentity: string | null;
}

/** What the kill path needs to take a snapshot row down safely: the pid, start
    identity, and boot epoch observed with a structured host. */
export type KillTargetRef = StoredPaneKillRef | StructuredHostKillRef;

/**
 * One structured host as the registry knows it, assembled by the viewer and
 * handed to the collector. The collector owns no registry access of its own —
 * it runs in a contained worker process — so everything the list needs about
 * a host's identity, role and ownership travels in this record.
 */
export interface StructuredHostRecord {
  agentState?: import("./agentState/model").AgentStateDisplay;
  /** Session key id (`<engine>:<sessionId>`), the row's stable target suffix. */
  id: string;
  engine: "claude" | "codex" | "copilot" | "antigravity";
  sessionId: string | null;
  pid: number;
  /** Kernel start-time token captured with the pid; a recycled pid fails it. */
  startIdentity: string | null;
  /** Kernel boot epoch captured with the process. */
  bootEpoch: string | null;
  cwd: string;
  path: string | null;
  conversationId: string | null;
  title: string | null;
  role: string | null;
  model: string | null;
  /** Pipeline stage this host serves, when it belongs to one. */
  stage: string | null;
  /** A live orchestrator seat, excluded from bulk kills unless ticked. Null
      means the registry cannot establish whether this host holds one. */
  seat: boolean | null;
  /** Null means the registry cannot establish whether the turn settled. */
  turnBusy: boolean | null;
  /** The runtime still holds this host and can end it through its own lifecycle. */
  owned: boolean;
}

/**
 * Server-held authority for one structured kill. It carries the process fence
 * (pid, start identity, and boot epoch) and everything the kill route needs to
 * refuse a target on its own terms, so a client can never widen what a listed
 * row authorizes.
 */
export interface StructuredHostKillRef {
  /** Discriminates this ref from a pane reference in the one target map.
      A ref without it is a tmux pane, which is what every observation
      persisted before structured hosts were listed carries. */
  kind: "structured";
  pid: number;
  startIdentity: string;
  bootEpoch: string | null;
  engine: "claude" | "codex" | "copilot" | "antigravity";
  sessionId: string | null;
  conversationId: string | null;
  seat: boolean | null;
  turnBusy: boolean | null;
  owned: boolean;
  lastActiveAt: string | null;
}

export function isStructuredHostKillRef(ref: KillTargetRef): ref is StructuredHostKillRef {
  return (ref as Partial<StructuredHostKillRef>).kind === "structured";
}

/** Structured rows carry this prefix so a pane target and a host target can
    never be mistaken for one another on the wire. */
const STRUCTURED_TARGET_PREFIX = "structured:";

const globalStore = globalThis as unknown as {
  __llvResourcesReader?: ResourcesReader;
  __llvResourceNamespaceRefused?: boolean;
  __llvResourcesReaderVersion?: number;
  __llvResourceTargets?: Map<string, KillTargetRef>;
  __llvLastResourceTargets?: Array<{ target: string; ref: KillTargetRef }>;
  __llvResourceTargetsGeneration?: number;
  __llvResourceTargetEpoch?: number;
  __llvLastResourceBuild?: ResourceBuildDiagnostic;
};

export function lastResourceBuildDiagnostic(): ResourceBuildDiagnostic | null {
  const diagnostic = globalStore.__llvLastResourceBuild;
  return diagnostic ? { ...diagnostic, phases: { ...diagnostic.phases } } : null;
}

/**
 * Server-held allowlist for both kill paths: only targets present in the last
 * resources snapshot may be killed. A client-supplied arbitrary target could
 * name the user's own work pane — or the runtime host — so it is refused.
 *
 * Each target keeps the evidence its transport verifies at kill time. A pane
 * keeps the stable pane id and pane pid it had in the snapshot: display
 * coordinates renumber as windows close (`renumber-windows on`), so the kill
 * must address the pane by id and verify the pid still matches. A structured
 * host keeps its pid, start identity, and boot epoch, so a recycled identity
 * fails the fence and protects the process that inherited the number.
 */
export function noteSessionTargets(sessions: Iterable<{ target: string; ref: KillTargetRef }>): void {
  const map = new Map<string, KillTargetRef>();
  for (const { target, ref } of sessions) map.set(target, ref);
  globalStore.__llvResourceTargets = map;
  rememberResourceTargets([...map].map(([target, ref]) => ({ target, ref })));
}

function rememberResourceTargets(sessions: Iterable<{ target: string; ref: KillTargetRef }>): void {
  globalStore.__llvLastResourceTargets = [...sessions].map(({ target, ref }) => ({ target, ref }));
}

/** Applies a served observation exactly once in generation order. A consumed
    target therefore cannot return through a late observation. */
export function applyResourceTargets(
  generation: number,
  sessions: Iterable<{ target: string; ref: KillTargetRef }>,
  collectionEpoch = globalStore.__llvResourceTargetEpoch ?? 0,
): void {
  if (collectionEpoch !== (globalStore.__llvResourceTargetEpoch ?? 0)) return;
  if (generation <= (globalStore.__llvResourceTargetsGeneration ?? 0)) return;
  noteSessionTargets(sessions);
  globalStore.__llvResourceTargetsGeneration = generation;
}

/** Serializable target refs from the observation most recently derived in
    this runtime. Worker adapters return these to the viewer, which remains
    the only runtime that applies the kill allowlist. */
export function lastResourceTargetRefs(): Array<{ target: string; ref: KillTargetRef }> {
  return globalStore.__llvLastResourceTargets?.map(({ target, ref }) => ({ target, ref: { ...ref } })) ?? [];
}

/** Drops `target` from the allowlist after a kill, so a repeated POST does
    not pass the gate again. */
export function consumeKillTarget(target: string): void {
  if (globalStore.__llvResourceTargets?.delete(target)) {
    globalStore.__llvResourceTargetEpoch = (globalStore.__llvResourceTargetEpoch ?? 0) + 1;
  }
}

/** Snapshot host ref recorded for `target`, or null when it was never listed
    (the operator's own shell, the viewer, the runtime host and the migration
    workers are never listed, so nothing can name them) or when the row it
    names is a tmux pane. */
export function allowedStructuredHostTarget(target: string): StructuredHostKillRef | null {
  if (target === "") return null;
  const ref = globalStore.__llvResourceTargets?.get(target) ?? null;
  return ref !== null && isStructuredHostKillRef(ref) ? ref : null;
}

function isoFromUnix(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

export interface ResourceSnapshotDependencies {
  readFiles(fresh: boolean): Promise<ResourceFileObservation[]>;
  proc: Pick<ProcBackend, "systemMemory" | "ppidMap" | "processMemory" | "resourceSystemMemory" | "resourcePpidMap" | "resourceProcessMemory">;
  sampleSystem?(): Promise<ResourcesPayload["system"]>;
  bootEpoch?(): string | null | Promise<string | null>;
  /** Structured-host records the registry holds. The viewer reads them and
      hands them to the collector; nothing here ever opens the registry. */
  readStructuredHosts?(fresh: boolean): Promise<StructuredHostRecord[]>;
  /** Live claude/codex processes, for the host shapes no record covers. */
  listAgentProcesses?(fresh: boolean): AgentProcess[] | Promise<AgentProcess[]>;
  /** Whether a host's working directory still exists — a deleted worktree is
      what makes an otherwise healthy record an orphan. */
  directoryExists?(directory: string): boolean;
  /** Liveness and recycled-pid fence for a recorded host process. */
  processIdentity?(pid: number): string | null;
  /** Viewer provenance a live process carries, for the scan-discovered hosts
      no registry record covers. */
  hostStamp?(pid: number): string | null;
}

/** The registry read behind the inventory, loaded on demand: the contained
    collector worker imports this module and must never pull the registry in
    with it. */
async function readStructuredHostRecordsForCollection(): Promise<StructuredHostRecord[]> {
  return (await import("@/lib/runtime/structuredHostControl")).readStructuredHostRecords();
}

const resourceSnapshotDependencies: ResourceSnapshotDependencies = {
  readFiles: readResourceFileSnapshot,
  proc: procBackend,
  readStructuredHosts: readStructuredHostRecordsForCollection,
  listAgentProcesses: resourceAgentProcesses,
  directoryExists: (directory) => existsSync(directory),
  processIdentity: (pid) => procBackend.processIdentity(pid),
  hostStamp: readStructuredHostStamp,
};

export type ResourceFileObservation = Readonly<Pick<FileEntry,
  "path" | "parent" | "title" | "project" | "activity" | "mtime" | "engine" | "pid" | "proc"
> & { conversationId?: string | null }>;
export type ResourceWorkerFileObservation = ResourceFileObservation & { conversationId: string | null };

export function resourceWorkerFileSnapshot(
  entries: ResourceFileObservation[],
  conversationIdForPath: (pathname: string) => string | null,
): ResourceWorkerFileObservation[] {
  return entries.map((entry) => ({
    path: entry.path,
    parent: entry.parent,
    title: entry.title,
    project: entry.project,
    activity: entry.activity,
    mtime: entry.mtime,
    engine: entry.engine,
    pid: entry.pid,
    proc: entry.proc,
    conversationId: conversationIdForPath(entry.path) ?? entry.conversationId ?? null,
  }));
}

/** The handed-over file list: titles and conversation identity projected from
    the registry, then cut back to exactly the fields the worker accepts. The
    title projection writes more than titles: every spawned conversation's
    transcript also gets its project metadata (`projectName`, `projectRoot`,
    `projectOwnership`), and a request carrying those keys is refused whole,
    which is how every collection failed from 2026-09-20 (#2110). */
export function resourceWorkerFileHandoff(
  entries: ResourceFileObservation[],
  overlay: (entries: FileEntry[]) => void = overlayResourceSessionTitles,
): ResourceWorkerFileObservation[] {
  const files = resourceWorkerFileSnapshot(entries, () => null);
  overlay(files as FileEntry[]);
  return resourceWorkerFileSnapshot(files, () => null);
}

/** The Viewer's file observation, titles and conversation identity already
    projected from the registry. The collector worker takes it as handed over:
    the registry is the Viewer's to read, never the worker's (#1870). */
export async function readResourceFileSnapshot(fresh: boolean): Promise<ResourceWorkerFileObservation[]> {
  /* A process with no completed generation, in memory or on disk, has only a
     full-corpus scan to wait for: 2.9 s over 2,500 transcripts, where the
     staged projection a fresh read takes answers in 0.3 s. The table needs the
     scan's scope and none of its enrichment, so the cold read takes that
     projection too, and the full generation completes behind it. */
  const scan = fresh || lastScannedFiles() === null
    ? await currentResourceFileScan()
    : await completedFileScan({ revalidate: false });
  return resourceWorkerFileHandoff(scan.snapshot.files);
}

/** The outermost consecutive ancestor carrying this viewer's host stamp.
    Scan-only discovery often sees the inner Claude/Codex CLI while the
    viewer-owned `nsenter`/`setpriv`/shell wrapper sits above it. That wrapper
    is the root the resource row must verify, account for, and terminate. */
function structuredHostRoot(
  pid: number,
  ppids: ReadonlyMap<number, number>,
  stampOf: (pid: number) => string | null,
  expectedStamp: string,
): number {
  let root = pid;
  const seen = new Set([pid]);
  while (true) {
    const parent = ppids.get(root);
    if (parent === undefined || parent <= 1 || seen.has(parent) || stampOf(parent) !== expectedStamp) return root;
    seen.add(parent);
    root = parent;
  }
}

/**
 * Every structured host worth listing, with its process tree.
 *
 * The registry names the set the runtime owns or spawned, and the process scan
 * covers the one class it cannot: a host whose record was already cleared while
 * the process kept running — the case that left 19 idle hosts on the machine
 * with nothing in the UI to reach them (#1199). A record whose pid is gone, or
 * whose pid the kernel handed to something else, is dropped rather than shown
 * as a host that cannot be killed.
 */
async function structuredHostTrees(
  fresh: boolean,
  ppids: Map<number, number>,
  dependencies: ResourceSnapshotDependencies,
): Promise<Array<{ record: StructuredHostRecord & { startIdentity: string }; tree: number[] }>> {
  const records = (await dependencies.readStructuredHosts?.(fresh)) ?? [];
  const identity = dependencies.processIdentity ?? ((pid: number) => procBackend.processIdentity(pid));
  const currentBootEpoch = await (dependencies.bootEpoch ?? systemBootEpochAsync)();
  const stampOf = dependencies.hostStamp ?? readStructuredHostStamp;
  const ourStamp = structuredHostStamp();
  const live: Array<StructuredHostRecord & { startIdentity: string }> = [];
  const claimed = new Set<number>();
  for (const record of records) {
    if (!Number.isSafeInteger(record.pid) || record.pid <= 1 || claimed.has(record.pid)) continue;
    /* The identity observed now, not the one the record stored: a row is only
       ever shown — and only ever killable — while the pid still belongs to the
       process the viewer means, and a record that never captured an identity
       must not inherit a null that would disable that fence downstream. */
    const observed = identity(record.pid);
    if (observed === null) continue;
    if (record.startIdentity !== null && record.startIdentity !== observed) continue;
    if (record.bootEpoch !== null && currentBootEpoch !== null && record.bootEpoch !== currentBootEpoch) continue;
    claimed.add(record.pid);
    live.push({ ...record, startIdentity: observed });
    if (live.length >= RESOURCE_STRUCTURED_HOST_LIMIT) break;
  }
  for (const candidate of (await dependencies.listAgentProcesses?.(fresh)) ?? []) {
    if (live.length >= RESOURCE_STRUCTURED_HOST_LIMIT) break;
    if (claimed.has(candidate.pid) || accountMigrationHostArgv(candidate.argv)) continue;
    const engine = structuredHostEngine(candidate.argv);
    if (engine === null) continue;
    /* No registry record vouches for this process, so its own environment has
       to: the command line is public, and a Codex client or another harness
       wearing it is nobody's to kill. Only this viewer's stamp gets in. */
    if (stampOf(candidate.pid) !== ourStamp) continue;
    const rootPid = structuredHostRoot(candidate.pid, ppids, stampOf, ourStamp);
    if (claimed.has(rootPid)) continue;
    const observed = identity(rootPid);
    if (observed === null) continue;
    claimed.add(candidate.pid);
    claimed.add(rootPid);
    live.push({
      id: `pid:${rootPid}`,
      engine,
      sessionId: null,
      pid: rootPid,
      startIdentity: observed,
      bootEpoch: currentBootEpoch,
      cwd: candidate.cwd,
      path: null,
      conversationId: null,
      title: null,
      role: null,
      model: null,
      stage: null,
      seat: null,
      turnBusy: null,
      owned: false,
    });
  }
  return live.map((record) => ({ record, tree: descendantPids(record.pid, ppids) }));
}

/** `fresh` advances the shared file scan and skips the pane/agent-process
    memos. A rebuild triggered right after a kill must use one newer corpus for
    host ownership, metadata, and the kill allowlist. */
export async function buildResourceSnapshot(
  fresh: boolean,
  dependencies: ResourceSnapshotDependencies = resourceSnapshotDependencies,
): Promise<ResourcesPayload> {
  const startedAt = performance.now();
  const phases = emptyResourceBuildPhases();
  try {
    const system = await measureResourcePhaseAsync(phases, "systemMemory", async () => {
      if (dependencies.sampleSystem) return dependencies.sampleSystem();
      const captured = dependencies.proc.resourceSystemMemory
        ? await dependencies.proc.resourceSystemMemory()
        : dependencies.proc.systemMemory();
      return timestampSystemMemory(captured);
    });
    const files = await measureResourcePhaseAsync(phases, "readFiles", () => dependencies.readFiles(fresh));
    const ppids = await measureResourcePhaseAsync(phases, "ppidMap", () => dependencies.proc.resourcePpidMap?.(fresh) ?? Promise.resolve(dependencies.proc.ppidMap()));
    const structured = await measureResourcePhaseAsync(phases, "readHosts", () => structuredHostTrees(fresh, ppids, dependencies));
    const sessions: ResourceSession[] = [];
    const byPath = new Map(files.map((entry) => [entry.path, entry]));

    /* Trees first, memory second: one processMemory() batch over the union
       keeps the portable backend at a single `ps` spawn for every host. */
    const treePids = new Set<number>();
    /* A host already counted inside another row's tree is that row's memory;
       listing it twice would double the total the footer shows. Registry
       records come first, so a recorded host always outranks a process the
       scan found inside it. */
    const structuredTrees: typeof structured = [];
    for (const item of structured) {
      if (treePids.has(item.record.pid)) continue;
      structuredTrees.push(item);
      for (const pid of item.tree) treePids.add(pid);
    }
    const memory = await measureResourcePhaseAsync(phases, "processMemory", () => dependencies.proc.resourceProcessMemory?.(treePids) ?? Promise.resolve(dependencies.proc.processMemory(treePids)));
    const treeMemory = (tree: number[]) => {
      let rssBytes = 0;
      let swapBytes = 0;
      for (const pid of tree) {
        const mem = memory.get(pid);
        if (!mem) continue;
        rssBytes += mem.rssBytes;
        swapBytes += mem.swapBytes;
      }
      return { rssBytes, swapBytes };
    };

    const killRefs: Array<{ target: string; ref: KillTargetRef }> = [];
    for (const { record, tree } of structuredTrees) {
      const entry = record.path ? byPath.get(record.path) ?? null : null;
      const lastActiveAt = entry ? isoFromUnix(entry.mtime) : null;
      const target = STRUCTURED_TARGET_PREFIX + record.id;
      const centralState = record.agentState;
      sessions.push({
        ...(centralState ? { agentState: centralState } : {}),
        target,
        panePid: record.pid,
        kind: "structured",
        path: record.path,
        engine: record.engine,
        title: record.title ?? entry?.title ?? null,
        project: entry?.project || null,
        activity: centralState ? agentStateActivity(centralState, record.turnBusy) : entry?.activity ?? null,
        lastActiveAt,
        cwd: record.cwd || null,
        ...treeMemory(tree),
        procCount: tree.length,
        model: record.model,
        role: record.role,
        conversationId: record.conversationId,
        stage: record.stage,
        /* No session id means no registry record covers this process at all;
           a deleted worktree means the record outlived what it was hosting.
           Either way the runtime cannot reach it through its own lifecycle. A
           record with no cwd at all says nothing either way, so it is not read
           as a vanished worktree. */
        ownership: record.sessionId === null
          || (record.cwd.length > 0 && dependencies.directoryExists?.(record.cwd) === false)
          ? "orphaned"
          : record.owned ? "owned" : "released",
        seat: record.seat,
        turnBusy: record.turnBusy,
      });
      killRefs.push({
        target,
        ref: {
          kind: "structured",
          pid: record.pid,
          startIdentity: record.startIdentity,
          bootEpoch: record.bootEpoch,
          engine: record.engine,
          sessionId: record.sessionId,
          conversationId: record.conversationId,
          seat: record.seat,
          turnBusy: record.turnBusy,
          owned: record.owned,
          lastActiveAt,
        },
      });
    }

    sessions.sort((a, b) => b.rssBytes + b.swapBytes - (a.rssBytes + a.swapBytes));
    rememberResourceTargets(killRefs);

    globalStore.__llvLastResourceBuild = { fresh, status: "complete", durationMs: performance.now() - startedAt, phases };
    return { system, sessions };
  } catch (error) {
    globalStore.__llvLastResourceBuild = { fresh, status: "failed", durationMs: performance.now() - startedAt, phases };
    throw error;
  }
}

export interface ResourcesReadOptions {
  /** The longest an ordinary read waits for a first collection. Past it the
      read answers `pending` with any available system sample and no session
      rows, and collection carries on. A fresh read ignores it: its
      caller asked for the completed observation. */
  waitMs?: number;
}

export function resourcePlatformUsesBoundedPressure(platform: string): boolean {
  return platform === "darwin" || platform === "win32";
}

export async function readPressureWithDeadline<T>(
  platform: string,
  deadline: number | undefined,
  read: () => Promise<T>,
  readFallback: () => Promise<T>,
): Promise<T> {
  if (deadline === undefined || !resourcePlatformUsesBoundedPressure(platform)) return read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<T>(resolve => { timer = setTimeout(() => { void readFallback().then(resolve); }, Math.max(0, deadline - performance.now())); }),
    ]);
  } finally { clearTimeout(timer); }
}

export interface ResourcesReader {
  isCurrent(collectorId: string, generation: number): boolean;
  read(fresh?: boolean, options?: ResourcesReadOptions): Promise<ResourcesRead>;
}

export type CollectedResources = {
  payload: ResourcesPayload;
  diagnostic: ResourceBuildDiagnostic;
  hostCount: number;
  treeCount: number;
  /** Kill authority for the rows this payload listed: a pane reference for a
      tmux row, a structured host reference for a host row. */
  targets: Array<{ target: string; ref: KillTargetRef }>;
  targetEpoch?: number;
};

const RESOURCE_OBSERVE_TIMEOUT_MS = 30_000;
/** Exact path discovery stays bounded through high-pressure scheduler turns. */
const RESOURCE_FILE_HANDOFF_TIMEOUT_MS = 5_000;
const RESOURCE_WORKER_CLOSE_TIMEOUT_MS = 1_000;
const RESOURCE_OBSERVE_HEADROOM_MS = 500;
const RESOURCE_WORKER_TIMEOUT_MS = RESOURCE_OBSERVE_TIMEOUT_MS
  - RESOURCE_FILE_HANDOFF_TIMEOUT_MS
  - RESOURCE_WORKER_CLOSE_TIMEOUT_MS
  - RESOURCE_OBSERVE_HEADROOM_MS;
const RESOURCE_WORKER_FRAME_HEADROOM_BYTES = 64 * 1_024;
const RESOURCE_OBSERVATION_SCHEMA_VERSION = 1;
const RESOURCE_OBSERVATION_FILE = "resources-observation.json";
export const RESOURCE_OBSERVATION_MAX_BYTES = 16 * 1024 * 1024;
export const RESOURCE_WORKER_OUTPUT_MAX_BYTES = RESOURCE_OBSERVATION_MAX_BYTES + RESOURCE_WORKER_FRAME_HEADROOM_BYTES;
const RESOURCE_WORKER_SUPERVISOR_EXIT_GRACE_MS = 50;
const RESOURCE_WORKER_SUPERVISOR = `
const { spawn } = require("node:child_process");
const child = spawn(process.argv[1], process.argv.slice(2), { stdio: "inherit" });
let finished = false;
let terminationRequested = false;
const finish = (code, signal) => {
  if (finished) return;
  finished = true;
  setTimeout(() => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  }, terminationRequested
    ? ${RESOURCE_WORKER_SUPERVISOR_EXIT_GRACE_MS}
    : ${Math.ceil(RESOURCE_WORKER_SUPERVISOR_EXIT_GRACE_MS / 2)});
};
child.once("error", () => finish(127, null));
child.once("exit", finish);
process.on("SIGTERM", () => { terminationRequested = true; });
process.on("SIGINT", () => { terminationRequested = true; });
`;
/** The worker runs as PID 1 in a private namespace. Its brief TERM grace lets
    child handlers finish while the kernel retains authority over every fork. */
export const RESOURCE_WORKER_PID_NAMESPACE_ENTRYPOINT = `
token="$1"
shift
read host_pid _ < /proc/self/stat
printf '%s %s %s\n' "$token" "$host_pid" "$(readlink /proc/self/ns/pid)"
IFS= read -r acknowledgment || exit 125
[ "$acknowledgment" = "$token" ] || exit 125
exec "$@"
`;
const RESOURCE_OBSERVATION_MAX_SESSIONS = 10_000;
const RESOURCE_OBSERVATION_MAX_TARGETS = 10_000;
const RESOURCE_READER_VERSION = 5;

function resourceWorkerExecutableCanBeSupervised(executable: string): boolean {
  try {
    const stat = statSync(executable);
    return stat.isFile() && (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

type ResourceWorkerLimits = Partial<{
  observeTimeoutMs: number;
  inputTimeoutMs: number;
  timeoutMs: number;
  closeTimeoutMs: number;
  cleanupTimeoutMs: number;
  headroomMs: number;
  outputMaxBytes: number;
}>;

type ResourceWorkerNamespaceReference = Readonly<{
  members(): number[] | null;
  close(): void;
}>;

type ResourceWorkerProcessRuntime = Readonly<{
  kernelContainment?: "proven" | "unavailable";
  pidAlive(pid: number): boolean;
  processIdentity(pid: number): string | null;
  processExited?(pid: number): boolean;
  descendants(pid: number): number[];
  processGroupId(pid: number): number | null;
  processGroupMembers(groupId: number): number[];
  namespaceMembers?(owner: string): number[] | null;
  processNamespaceId?(pid: number): string | null;
  processNamespacePid?(pid: number): number | null;
  openNamespaceReference?(pid: number, namespaceId: string): ResourceWorkerNamespaceReference | null;
  signal(pid: number, signal: NodeJS.Signals | 0): void;
}>;

function linuxWorkerDescendants(root: number): number[] {
  const descendants: number[] = [];
  const seen = new Set<number>([root]);
  const pending = [root];
  while (pending.length > 0) {
    const pid = pending.pop()!;
    descendants.push(pid);
    let children: string;
    try {
      children = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8");
    } catch {
      continue;
    }
    for (const raw of children.trim().split(/\s+/)) {
      const child = Number(raw);
      if (!Number.isInteger(child) || child <= 0 || seen.has(child)) continue;
      seen.add(child);
      pending.push(child);
    }
  }
  return descendants;
}

function workerDescendants(root: number): number[] {
  if (procBackend.name === "linux") return linuxWorkerDescendants(root);
  return descendantPids(root, procBackend.ppidMap());
}

function linuxProcessGroupId(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const group = Number(stat.slice(close + 2).trim().split(/\s+/)[2]);
    return Number.isInteger(group) && group > 0 ? group : null;
  } catch {
    return null;
  }
}

function portableProcessGroupId(pid: number): number | null {
  // eslint-disable-next-line no-restricted-syntax -- Legacy non-Linux process-group lookup during serving worker cleanup.
  const result = spawnSync("ps", ["-p", String(pid), "-o", "pgid="], {
    encoding: "utf8",
    timeout: 1_000,
    windowsHide: true,
  });
  const group = Number(result.status === 0 ? result.stdout.trim() : "");
  return Number.isInteger(group) && group > 0 ? group : null;
}

function linuxProcessGroupMembers(groupId: number): number[] {
  const members: number[] = [];
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return members;
  }
  for (const name of names) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (linuxProcessGroupId(pid) === groupId) members.push(pid);
  }
  return members;
}

function portableProcessGroupMembers(groupId: number): number[] {
  // eslint-disable-next-line no-restricted-syntax -- Legacy non-Linux process-group enumeration during serving worker cleanup.
  const result = spawnSync("ps", ["-axo", "pid=,pgid="], {
    encoding: "utf8",
    timeout: 1_000,
    windowsHide: true,
  });
  if (result.status !== 0) return [];
  const members: number[] = [];
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match && Number(match[2]) === groupId) members.push(Number(match[1]));
  }
  return members;
}

const RESOURCE_WORKER_OWNER_ENV = "LLV_RESOURCE_COLLECTOR_OWNER";

function linuxWorkerNamespaceMembers(owner: string): number[] | null {
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return null;
  }
  const marker = `${RESOURCE_WORKER_OWNER_ENV}=${owner}`;
  const members: number[] = [];
  for (const name of names) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    let environment: string;
    try {
      environment = readFileSync(`/proc/${pid}/environ`, "utf8");
    } catch {
      continue;
    }
    if (!environment.split("\0").includes(marker)) continue;
    const identity = procBackend.processIdentity(pid);
    if (identity === null) continue;
    try {
      environment = readFileSync(`/proc/${pid}/environ`, "utf8");
    } catch {
      continue;
    }
    if (environment.split("\0").includes(marker)
      && procBackend.processIdentity(pid) === identity) members.push(pid);
  }
  return members;
}

function portableWorkerNamespaceMembers(owner: string): number[] | null {
  const marker = `${RESOURCE_WORKER_OWNER_ENV}=${owner}`;
  // eslint-disable-next-line no-restricted-syntax -- Legacy non-Linux worker-namespace enumeration during serving cleanup.
  const result = spawnSync("ps", ["eww", "-axo", "pid=,command="], {
    encoding: "utf8",
    timeout: 1_000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) return null;
  const members: number[] = [];
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+/.exec(line);
    if (match && line.includes(marker)) members.push(Number(match[1]));
  }
  return members;
}

function linuxProcessNamespaceId(pid: number): string | null {
  try {
    const namespaceId = readlinkSync(`/proc/${pid}/ns/pid`);
    return /^pid:\[\d+\]$/.test(namespaceId) ? namespaceId : null;
  } catch {
    return null;
  }
}

function linuxProcessNamespacePid(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const line = status.split("\n").find((candidate) => candidate.startsWith("NSpid:"));
    const namespacePid = Number(line?.trim().split(/\s+/).at(-1));
    return Number.isInteger(namespacePid) && namespacePid > 0 ? namespacePid : null;
  } catch {
    return null;
  }
}

function linuxProcessExited(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/, 1)[0];
    return state === "Z" || state === "X" || state === "x";
  } catch {
    return false;
  }
}

function openLinuxProcessNamespaceReference(pid: number, namespaceId: string): ResourceWorkerNamespaceReference | null {
  let fd: number;
  try {
    fd = openSync(`/proc/${pid}/ns/pid`, "r");
  } catch {
    return null;
  }
  try {
    if (readlinkSync(`/proc/self/fd/${fd}`) !== namespaceId) {
      closeSync(fd);
      return null;
    }
    const namespace = fstatSync(fd, { bigint: true });
    let closed = false;
    return {
      members: () => {
        let names: string[];
        try {
          names = readdirSync("/proc");
        } catch {
          return null;
        }
        const members: number[] = [];
        for (const name of names) {
          const member = Number(name);
          if (!Number.isInteger(member) || member <= 0) continue;
          try {
            const candidate = statSync(`/proc/${member}/ns/pid`, { bigint: true });
            if (candidate.dev === namespace.dev && candidate.ino === namespace.ino) members.push(member);
          } catch {
            // Processes may exit between the /proc directory scan and namespace inspection.
          }
        }
        return members;
      },
      close: () => {
        if (closed) return;
        closed = true;
        closeSync(fd);
      },
    };
  } catch {
    closeSync(fd);
    return null;
  }
}

const defaultResourceWorkerProcessRuntime: ResourceWorkerProcessRuntime = {
  pidAlive: (pid) => procBackend.pidAlive(pid),
  processIdentity: (pid) => procBackend.processIdentity(pid),
  processExited: (pid) => procBackend.name === "linux" && linuxProcessExited(pid),
  descendants: workerDescendants,
  processGroupId: (pid) => procBackend.name === "linux" ? linuxProcessGroupId(pid) : portableProcessGroupId(pid),
  processGroupMembers: (groupId) => procBackend.name === "linux"
    ? linuxProcessGroupMembers(groupId)
    : portableProcessGroupMembers(groupId),
  namespaceMembers: (owner) => procBackend.name === "linux"
    ? linuxWorkerNamespaceMembers(owner)
    : portableWorkerNamespaceMembers(owner),
  processNamespaceId: (pid) => procBackend.name === "linux" ? linuxProcessNamespaceId(pid) : null,
  processNamespacePid: (pid) => procBackend.name === "linux" ? linuxProcessNamespacePid(pid) : null,
  openNamespaceReference: (pid, namespaceId) => procBackend.name === "linux"
    ? openLinuxProcessNamespaceReference(pid, namespaceId)
    : null,
  signal: (pid, signal) => process.kill(pid, signal),
};

type ResourceWorkerLaunchOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  exists?: (pathname: string) => boolean;
  versions?: { bun?: string };
};

export function resolveResourceWorkerLaunch(options: ResourceWorkerLaunchOptions = {}): {
  executable: string;
  workerPath: string;
} {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const execPath = options.execPath ?? process.execPath;
  const versions = options.versions ?? process.versions;
  const sourceWorker = path.join(cwd, "src/lib/resourceCollector.worker.ts");
  const bundledWorker = path.join(cwd, ".next/server/resource-collector-worker.js");
  const sourceWorkerExists = exists(sourceWorker);
  const bundledWorkerExists = exists(bundledWorker);
  const availableWorker = sourceWorkerExists || !bundledWorkerExists ? sourceWorker : bundledWorker;
  if (env.LLV_RESOURCE_COLLECTOR_EXECUTABLE) {
    return {
      executable: env.LLV_RESOURCE_COLLECTOR_EXECUTABLE,
      workerPath: bundledWorkerExists ? bundledWorker : availableWorker,
    };
  }
  const bunContainer = "/usr/local/bin/bun-container";
  if (sourceWorkerExists && exists(bunContainer)) return { executable: bunContainer, workerPath: sourceWorker };
  if (bundledWorkerExists) {
    return { executable: versions.bun ? execPath : (env.LLV_BUN_EXECUTABLE || "bun"), workerPath: bundledWorker };
  }
  return { executable: "bun", workerPath: sourceWorker };
}

function collectedResources(
  payload: ResourcesPayload,
  diagnostic: ResourceBuildDiagnostic,
  targets: Array<{ target: string; ref: KillTargetRef }> = [],
  targetEpoch = globalStore.__llvResourceTargetEpoch ?? 0,
): CollectedResources {
  return {
    payload,
    diagnostic,
    hostCount: payload.sessions.length,
    treeCount: payload.sessions.reduce((total, session) => total + session.procCount, 0),
    targets,
    targetEpoch,
  };
}

type ResourceWorkerMessage =
  | { type: "observation"; payload: ResourcesPayload; diagnostic: ResourceBuildDiagnostic; targets: Array<{ target: string; ref: KillTargetRef }> }
  | { type: "failure"; error: string };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => allowed.has(key));
}

function nullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function nullableBoolean(value: unknown): value is boolean | null {
  return value === null || typeof value === "boolean";
}

/** Both load keys are present together or absent together; an older payload and a host with no load average carry neither. */
function validResourceLoad(value: { loadAverage?: unknown; cpuCores?: unknown }): boolean {
  const hasLoad = value.loadAverage !== undefined;
  const hasCores = value.cpuCores !== undefined;
  if (!hasLoad && !hasCores) return true;
  return finiteNonNegative(value.loadAverage) && Number.isSafeInteger(value.cpuCores) && (value.cpuCores as number) > 0;
}

function validResourceSystem(value: unknown): boolean {
  if (value === null) return true;
  if (!record(value) || !exactKeys(value, ["ramTotal", "ramAvailable", "swapTotal", "swapUsed", "capturedAt"], ["loadAverage", "cpuCores"])) return false;
  return finiteNonNegative(value.ramTotal)
    && finiteNonNegative(value.ramAvailable)
    && finiteNonNegative(value.swapTotal)
    && finiteNonNegative(value.swapUsed)
    && validResourceLoad(value)
    && typeof value.capturedAt === "string"
    && Number.isFinite(Date.parse(value.capturedAt));
}

function validResourceSession(value: unknown): boolean {
  if (!record(value) || !exactKeys(value, [
    "target", "panePid", "path", "engine", "title", "project", "activity", "lastActiveAt", "cwd", "rssBytes", "swapBytes", "procCount",
  ], ["hostConflict", "kind", "model", "role", "conversationId", "stage", "ownership", "seat", "turnBusy", "agentState"])) return false;
  if (value.agentState !== undefined && !validAgentStateDisplay(value.agentState)) return false;
  if (value.kind !== undefined && value.kind !== "tmux" && value.kind !== "structured") return false;
  if (value.ownership !== undefined
    && value.ownership !== "owned" && value.ownership !== "released" && value.ownership !== "orphaned") return false;
  if ((value.model !== undefined && !nullableString(value.model))
    || (value.role !== undefined && !nullableString(value.role))
    || (value.conversationId !== undefined && !nullableString(value.conversationId))
    || (value.stage !== undefined && !nullableString(value.stage))
    || (value.seat !== undefined && !nullableBoolean(value.seat))
    || (value.turnBusy !== undefined && !nullableBoolean(value.turnBusy))) return false;
  return typeof value.target === "string" && value.target.length > 0
    && Number.isSafeInteger(value.panePid) && (value.panePid as number) > 0
    && nullableString(value.path)
    && (value.engine === "claude" || value.engine === "codex" || value.engine === "copilot" || value.engine === "antigravity" || value.engine === null)
    && nullableString(value.title)
    && nullableString(value.project)
    && (value.activity === "live" || value.activity === "recent" || value.activity === "stalled" || value.activity === "idle" || value.activity === null)
    && nullableString(value.lastActiveAt)
    && (value.lastActiveAt === null || Number.isFinite(Date.parse(value.lastActiveAt)))
    && nullableString(value.cwd)
    && finiteNonNegative(value.rssBytes)
    && finiteNonNegative(value.swapBytes)
    && Number.isSafeInteger(value.procCount) && (value.procCount as number) >= 0
    && (value.hostConflict === undefined || typeof value.hostConflict === "boolean");
}

function normalizeResourcesPayload(value: unknown): ResourcesPayload | null {
  if (!record(value) || !exactKeys(value, ["system", "sessions"], ["agentState"]) || !validResourceSystem(value.system) || !Array.isArray(value.sessions)
    || value.sessions.length > RESOURCE_OBSERVATION_MAX_SESSIONS || !value.sessions.every(validResourceSession)) return null;
  const payload = { system: value.system as ResourcesPayload["system"], sessions: value.sessions };
  if (value.agentState === undefined) return payload;
  const agentState = normalizeAgentStateMetrics(value.agentState);
  return agentState ? { ...payload, agentState } : null;
}

function validResourceDiagnostic(value: unknown): value is ResourceBuildDiagnostic {
  if (!record(value) || !exactKeys(value, ["fresh", "status", "durationMs", "phases"]) || !record(value.phases)) return false;
  const phases = value.phases;
  const phaseNames: ResourceBuildPhase[] = ["systemMemory", "readFiles", "readHosts", "ppidMap", "processMemory", "attach", "serialization"];
  return typeof value.fresh === "boolean"
    && (value.status === "complete" || value.status === "failed")
    && finiteNonNegative(value.durationMs)
    && exactKeys(phases, phaseNames)
    && phaseNames.every((phase) => finiteNonNegative(phases[phase]));
}

function validKillTargetRef(value: unknown): value is KillTargetRef {
  if (!record(value)) return false;
  /* A ref with no kind is a pane: that is what every observation persisted
     before host rows existed carries, and it must keep parsing unchanged. */
  if (value.kind !== undefined) return validStructuredHostKillRef(value);
  if (!exactKeys(value, ["tmuxServerPid", "tmuxServerStartIdentity", "paneId", "panePid", "paneStartIdentity"])) return false;
  return Number.isSafeInteger(value.tmuxServerPid) && (value.tmuxServerPid as number) > 0
    && nullableString(value.tmuxServerStartIdentity)
    && typeof value.paneId === "string" && /^%\d+$/.test(value.paneId)
    && Number.isSafeInteger(value.panePid) && (value.panePid as number) > 0
    && nullableString(value.paneStartIdentity);
}

function validResourceTarget(value: unknown): value is { target: string; ref: KillTargetRef } {
  return record(value)
    && exactKeys(value, ["target", "ref"])
    && typeof value.target === "string"
    && value.target.length > 0
    && validKillTargetRef(value.ref);
}

function validStructuredHostKillRef(value: unknown): value is StructuredHostKillRef {
  if (!record(value) || !exactKeys(value, [
    "kind", "pid", "startIdentity", "bootEpoch", "engine", "sessionId", "conversationId", "seat", "turnBusy", "owned", "lastActiveAt",
  ])) return false;
  return value.kind === "structured"
    && Number.isSafeInteger(value.pid) && (value.pid as number) > 1
    /* Never nullable: kill authority is bound to the identity observed with
       the pid, and a null would hand the fence a pid the kernel may have
       recycled since (#1199). */
    && typeof value.startIdentity === "string" && value.startIdentity.length > 0
    && nullableString(value.bootEpoch)
    && (value.engine === "claude" || value.engine === "codex" || value.engine === "copilot" || value.engine === "antigravity")
    && nullableString(value.sessionId)
    && nullableString(value.conversationId)
    && nullableBoolean(value.seat)
    && nullableBoolean(value.turnBusy)
    && typeof value.owned === "boolean"
    && nullableString(value.lastActiveAt)
    && (value.lastActiveAt === null || Number.isFinite(Date.parse(value.lastActiveAt as string)));
}

/** Authority is only ever granted for a row the same payload listed, on the
    transport that row declared, and only for the pid the row showed. */
function resourceTargetsMatchPayload(
  payload: ResourcesPayload,
  targets: Array<{ target: string; ref: KillTargetRef }>,
): boolean {
  const sessionsByTarget = new Map<string, ResourceSession>();
  for (const session of payload.sessions) {
    if (sessionsByTarget.has(session.target)) return false;
    sessionsByTarget.set(session.target, session);
  }
  const seen = new Set<string>();
  return targets.every(({ target, ref }) => {
    if (seen.has(target)) return false;
    seen.add(target);
    const session = sessionsByTarget.get(target);
    if (!session) return false;
    return isStructuredHostKillRef(ref)
      ? session.kind === "structured" && session.panePid === ref.pid
      : session.kind !== "structured" && session.panePid === ref.panePid;
  });
}

function normalizeCollectedResources(value: unknown): CollectedResources | null {
  if (!record(value) || !exactKeys(value, ["payload", "diagnostic", "hostCount", "treeCount", "targets"], ["targetEpoch"])
    || !validResourceDiagnostic(value.diagnostic)
    || !Number.isSafeInteger(value.hostCount) || (value.hostCount as number) < 0
    || !Number.isSafeInteger(value.treeCount) || (value.treeCount as number) < 0
    || (value.targetEpoch !== undefined && (!Number.isSafeInteger(value.targetEpoch) || (value.targetEpoch as number) < 0))
    || !Array.isArray(value.targets)
    || value.targets.length > RESOURCE_OBSERVATION_MAX_TARGETS
    || !value.targets.every(validResourceTarget)) return null;
  const payload = normalizeResourcesPayload(value.payload);
  if (!payload || value.diagnostic.status !== "complete"
    || !resourceTargetsMatchPayload(payload, value.targets)
    || value.hostCount !== payload.sessions.length
    || value.treeCount !== payload.sessions.reduce((total, session) => total + session.procCount, 0)) return null;
  return { ...value, payload } as CollectedResources;
}

function resourceWorkerMessage(value: unknown): ResourceWorkerMessage | null {
  if (!record(value)) return null;
  const candidate = value;
  if (candidate.type === "failure") {
    return exactKeys(candidate, ["type", "error"])
      && typeof candidate.error === "string"
      && candidate.error.length <= 4_096
      ? candidate as ResourceWorkerMessage
      : null;
  }
  if (candidate.type !== "observation" || !exactKeys(candidate, ["type", "payload", "diagnostic", "targets"])
    || !validResourceDiagnostic(candidate.diagnostic)
    || !Array.isArray(candidate.targets)
    || candidate.targets.length > RESOURCE_OBSERVATION_MAX_TARGETS
    || !candidate.targets.every(validResourceTarget)) return null;
  const payload = normalizeResourcesPayload(candidate.payload);
  if (!payload || candidate.diagnostic.status !== "complete" || !resourceTargetsMatchPayload(payload, candidate.targets)) return null;
  return { type: "observation", payload, diagnostic: candidate.diagnostic, targets: candidate.targets };
}

export function parsePersistedResourceObservation(raw: string): ResourceObservation<CollectedResources> | null {
  if (Buffer.byteLength(raw) <= 0 || Buffer.byteLength(raw) > RESOURCE_OBSERVATION_MAX_BYTES) return null;
  try {
    const candidate = JSON.parse(raw) as unknown;
    if (!record(candidate) || !exactKeys(candidate, ["version", "observation"])
      || candidate.version !== RESOURCE_OBSERVATION_SCHEMA_VERSION
      || !record(candidate.observation)) return null;
    const observation = candidate.observation;
    if (!exactKeys(observation, ["generation", "startedAt", "completedAt", "collectorId", "value"], ["degradedReason"])
      || !Number.isSafeInteger(observation.generation) || (observation.generation as number) < 0
      || !finiteNonNegative(observation.startedAt) || !finiteNonNegative(observation.completedAt)
      || observation.completedAt < observation.startedAt
      || typeof observation.collectorId !== "string" || observation.collectorId.length === 0 || observation.collectorId.length > 256
      || (observation.degradedReason !== undefined
        && observation.degradedReason !== "collector-busy"
        && observation.degradedReason !== "timeout"
        && observation.degradedReason !== "collector-crash")) return null;
    const value = normalizeCollectedResources(observation.value);
    return value ? { ...observation, value } as ResourceObservation<CollectedResources> : null;
  } catch {
    return null;
  }
}

function persistedObservation(): ResourceObservation<CollectedResources> | null {
  try {
    const filename = statePath(RESOURCE_OBSERVATION_FILE);
    const size = statSync(filename).size;
    if (size <= 0 || size > RESOURCE_OBSERVATION_MAX_BYTES) return null;
    return parsePersistedResourceObservation(readFileSync(filename, "utf8"));
  } catch {
    return null;
  }
}

/** Fleet reads consume the collector's durable table without starting a collection,
 * measuring the Viewer tree, or persisting another observation. */
export function readCachedResourceSessions(): { sessions: ResourceSession[]; stale: boolean } {
  const observation = persistedObservation();
  const now = Date.now();
  return { sessions: observation?.value.payload.sessions ?? [],
    stale: !observation || !globalStore.__llvResourcesReader?.isCurrent(observation.collectorId, observation.generation)
      || observation.completedAt > now || now - observation.completedAt >= CACHE_MS
      || observation.value.payload.sessionsStale === true || observation.degradedReason !== undefined };
}

/** The stored system reading keeps the five memory keys earlier releases read
    strictly: the load average is a live display value, and an older MCP server or
    a rolled-back Viewer rejects the whole observation if it finds the load pair. */
function systemForStorage(system: ResourcesPayload["system"]): ResourcesPayload["system"] {
  if (!system) return system;
  const { ramTotal, ramAvailable, swapTotal, swapUsed, capturedAt } = system;
  return { ramTotal, ramAvailable, swapTotal, swapUsed, capturedAt };
}

export function serializeResourceObservationForStorage(observation: ResourceObservation<CollectedResources>): string {
  const payload = observation.value.payload;
  const storedPayload = {
    ...payload,
    system: systemForStorage(payload.system),
    ...(payload.agentState ? { agentState: agentStateMetricsForStorage(payload.agentState) } : {}),
  };
  const storedObservation = { ...observation, value: { ...observation.value, payload: storedPayload } };
  return JSON.stringify({ version: RESOURCE_OBSERVATION_SCHEMA_VERSION, observation: storedObservation }) + "\n";
}

function persistObservation(observation: ResourceObservation<CollectedResources>): boolean {
  const filename = statePath(RESOURCE_OBSERVATION_FILE);
  let temporary: string | undefined;
  try {
    mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    temporary = path.join(path.dirname(filename), `.${path.basename(filename)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    const serialized = serializeResourceObservationForStorage(observation);
    if (Buffer.byteLength(serialized) > RESOURCE_OBSERVATION_MAX_BYTES) throw new Error("resource observation exceeded durable size limit");
    writeFileSync(temporary, serialized, { mode: 0o600 });
    fsyncPath(temporary);
    renameSync(temporary, filename);
    chmodSync(filename, 0o600);
    fsyncPath(path.dirname(filename));
    return true;
  } catch (error) {
    if (temporary) {
      try { unlinkSync(temporary); } catch { /* temporary write never completed */ }
    }
    console.error(`[resources] observation persistence failed: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function validateDurableResourceObservation(observation: ResourceObservation<CollectedResources>): void {
  const serialized = serializeResourceObservationForStorage(observation);
  if (Buffer.byteLength(serialized) > RESOURCE_OBSERVATION_MAX_BYTES) {
    throw new ResourceCollectorFailureError(
      "collector-crash",
      "observation-limit",
      "resource observation exceeded durable size limit",
    );
  }
}

/** One bounded worker owns one observation. Terminating after either outcome
    prevents a crashed or wedged collection from surviving a request timeout. */
async function collectResourcesInWorker(
  fresh: boolean,
  readFiles: (fresh: boolean) => Promise<ResourceWorkerFileObservation[]> = readResourceFileSnapshot,
  limits: ResourceWorkerLimits = {},
  targetEpoch = globalStore.__llvResourceTargetEpoch ?? 0,
  processRuntime: ResourceWorkerProcessRuntime = defaultResourceWorkerProcessRuntime,
  readHostRecords: () => Promise<StructuredHostRecord[]> = readStructuredHostRecordsForCollection,
): Promise<CollectedResources> {
  const launch = resolveResourceWorkerLaunch();
  const inputTimeoutMs = limits.inputTimeoutMs ?? RESOURCE_FILE_HANDOFF_TIMEOUT_MS;
  const filesTask = readFiles(fresh);
  /* The registry is the viewer's to read: the worker runs contained and never
     opens it. Started alongside the file scan and bounded by the same handoff
     budget — a slow or failing inventory must not cost the whole observation,
     it just leaves the payload with whatever hosts the process scan sees. */
  let hostsTimer: ReturnType<typeof setTimeout> | undefined;
  const hostsTask = Promise.race([
    readHostRecords(),
    new Promise<StructuredHostRecord[]>((resolve) => {
      hostsTimer = setTimeout(() => resolve([]), inputTimeoutMs);
    }),
  ]).catch((error) => {
    console.error(`[resources] structured host inventory failed: ${error instanceof Error ? error.message : String(error)}`);
    return [] as StructuredHostRecord[];
  }).finally(() => {
    if (hostsTimer) clearTimeout(hostsTimer);
  });
  let inputTimer: ReturnType<typeof setTimeout> | undefined;
  const files = await Promise.race([
    filesTask,
    new Promise<ResourceWorkerFileObservation[]>((_, reject) => {
      inputTimer = setTimeout(() => reject(new ResourceCollectorFailureError(
        "timeout",
        "file-handoff-timeout",
        "resource collector file handoff timed out",
      )), inputTimeoutMs);
    }),
  ]).finally(() => {
    if (inputTimer) clearTimeout(inputTimer);
  });
  const hosts = await hostsTask;
  const requestValue = {
    type: "collect",
    fresh,
    files,
    identityEpoch: systemBootEpoch(),
    hosts,
  };
  /* The worker would refuse it anyway; naming the field here puts the cause in
     the Viewer's own failure record. */
  const requestProblem = resourceWorkerRequestProblem(requestValue);
  if (requestProblem) {
    throw new ResourceCollectorFailureError(
      "collector-crash",
      "worker-input",
      `resource collector request refused before spawn: ${requestProblem}`,
    );
  }
  const request = JSON.stringify(requestValue) + "\n";
  if (Buffer.byteLength(request) > RESOURCE_WORKER_OUTPUT_MAX_BYTES) {
    throw new ResourceCollectorFailureError(
      "collector-crash",
      "worker-input",
      "resource collector input exceeded transport limit",
    );
  }
  return startResourceWorker(launch, request, fresh, targetEpoch, limits, processRuntime);
}

async function startResourceWorker(
  launch: ReturnType<typeof resolveResourceWorkerLaunch>,
  request: string,
  fresh: boolean,
  targetEpoch: number,
  limits: ResourceWorkerLimits,
  processRuntime: ResourceWorkerProcessRuntime,
  retryDeadline?: number,
): Promise<CollectedResources> {
  const observeTimeoutMs = limits.observeTimeoutMs ?? RESOURCE_OBSERVE_TIMEOUT_MS;
  const inputTimeoutMs = limits.inputTimeoutMs ?? RESOURCE_FILE_HANDOFF_TIMEOUT_MS;
  const closeTimeoutMs = limits.closeTimeoutMs ?? RESOURCE_WORKER_CLOSE_TIMEOUT_MS;
  const memberCleanupPhaseMs = Math.max(0, Math.min(100, Math.floor(closeTimeoutMs * 0.75)));
  const headroomMs = limits.headroomMs ?? RESOURCE_OBSERVE_HEADROOM_MS;
  const cleanupAbsenceConfirmationMs = Math.min(25, Math.max(5, closeTimeoutMs));
  const cleanupTimeoutMs = Math.max(
    closeTimeoutMs + cleanupAbsenceConfirmationMs + 5,
    limits.cleanupTimeoutMs ?? closeTimeoutMs + Math.floor(headroomMs / 2),
  );
  const successCleanupTimeoutMs = Math.max(
    cleanupTimeoutMs,
    closeTimeoutMs + cleanupAbsenceConfirmationMs + RESOURCE_WORKER_SUPERVISOR_EXIT_GRACE_MS,
  );
  const settlementHeadroomMs = Math.max(
    Math.min(250, Math.ceil(observeTimeoutMs * 0.2)),
    RESOURCE_WORKER_SUPERVISOR_EXIT_GRACE_MS + cleanupAbsenceConfirmationMs + Math.max(
      0,
      headroomMs - Math.max(0, successCleanupTimeoutMs - closeTimeoutMs),
    ),
  );
  const workerBudgetMs = Math.max(
    0,
    observeTimeoutMs - inputTimeoutMs - successCleanupTimeoutMs - settlementHeadroomMs,
  );
  const timeoutMs = Math.min(limits.timeoutMs ?? RESOURCE_WORKER_TIMEOUT_MS, workerBudgetMs);
  const outputMaxBytes = limits.outputMaxBytes ?? RESOURCE_WORKER_OUTPUT_MAX_BYTES;
  const canSupervise = resourceWorkerExecutableCanBeSupervised(launch.executable);
  const linuxWorker = processRuntime === defaultResourceWorkerProcessRuntime && process.platform === "linux"
    && (canSupervise || !launch.executable.includes(path.sep));
  const namespaceExecutable = linuxWorker && !globalStore.__llvResourceNamespaceRefused
    ? ["/usr/bin/unshare", "/bin/unshare"].find(existsSync) : undefined;
  const containmentRequested = namespaceExecutable !== undefined;
  // Without a PID namespace the supervisor keeps the group leader alive
  // through worker exit. Cleanup also checks descendants and the owner stamp.
  const groupSupervised = linuxWorker && !containmentRequested;
  const superviseWorker = processRuntime === defaultResourceWorkerProcessRuntime && (groupSupervised || canSupervise);
  const workerOwner = crypto.randomUUID();
  const workerExecutable = superviseWorker ? process.execPath : launch.executable;
  const workerArguments = superviseWorker
    ? ["-e", RESOURCE_WORKER_SUPERVISOR, launch.executable, launch.workerPath]
    : [launch.workerPath];
  const containmentToken = crypto.randomUUID();
  const worker = spawn(
    containmentRequested ? namespaceExecutable : workerExecutable,
    containmentRequested
      ? [
          "--user",
          "--map-root-user",
          "--pid",
          "--fork",
          "/bin/sh",
          "-c",
          RESOURCE_WORKER_PID_NAMESPACE_ENTRYPOINT,
          "llv-resource-worker",
          containmentToken,
          workerExecutable,
          ...workerArguments,
        ]
      : workerArguments,
    {
      cwd: process.cwd(),
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...withoutUnsupportedApiCredentials(process.env), [RESOURCE_WORKER_OWNER_ENV]: workerOwner },
    },
  );
  /* Its group ends with this Viewer's generation even when the Viewer dies
     before the deadline below would have ended it. */
  recordHelperGroup("resource-collector", worker);
  return new Promise<CollectedResources>((resolve, reject) => {
    let requestSent = false;
    const sendWorkerRequest = () => {
      if (requestSent) return;
      requestSent = true;
      try {
        worker.stdin.end(containmentRequested ? `${containmentToken}\n${request}` : request);
      } catch (error) {
        onStdinError(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const pid = worker.pid;
    const expectedIdentity = typeof pid === "number" ? processRuntime.processIdentity(pid) : null;
    const groupEstablished = typeof pid === "number"
      && expectedIdentity !== null
      && processRuntime.processGroupId(pid) === pid
      && processRuntime.processIdentity(pid) === expectedIdentity;
    type WorkerOutcome =
      | { type: "success"; value: CollectedResources }
      | {
          type: "failure";
          reason: ResourceDegradedReason;
          cause: ResourceFailureCause;
          message: string;
          error?: unknown;
        };
    let outcome: WorkerOutcome | null = null;
    let exitFailure: Extract<WorkerOutcome, { type: "failure" }> | null = null;
    let sawStdout = false;
    let outputBytes = 0;
    const stderrTail = createResourceDiagnosticTail();
    const stderrDecoder = new StringDecoder("utf8");
    const ownedProcesses = new Map<number, string>();
    if (typeof pid === "number" && expectedIdentity !== null) ownedProcesses.set(pid, expectedIdentity);
    const ownershipTimers: Array<ReturnType<typeof setTimeout>> = [];
    let rootCleanupTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let cleanupDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let cleanupPoll: ReturnType<typeof setTimeout> | undefined;
    let cleanupAbsentSince: number | null = null;
    let cleanupStarted = false;
    let cleanupComplete = false;
    let cleanupIssue: unknown;
    let cleanupFailure: Error | null = null;
    let cleanupVerificationFailed = false;
    let namespaceScanComplete = processRuntime.namespaceMembers === undefined;
    let containmentNamespaceId: string | null = null;
    let containmentRootPid: number | null = null;
    let containmentRootIdentity: string | null = null;
    let containmentReference: ResourceWorkerNamespaceReference | null = null;
    let containmentRootRetired = false;
    const injectedContainmentProven = processRuntime !== defaultResourceWorkerProcessRuntime
      && processRuntime.kernelContainment !== "unavailable";
    let containmentScanComplete = injectedContainmentProven;
    let containmentMembershipEmpty = injectedContainmentProven;
    let containmentProven = injectedContainmentProven;
    let groupContinuityLost = false;
    let groupSignalSent = false;
    let leaderExited = false;
    let workerClosed = false;
    let streamsDetached = false;
    let stderrEnded = false;
    let settled = false;
    const workerFailure = (
      reason: ResourceDegradedReason,
      cause: ResourceFailureCause,
      message: string,
      error?: unknown,
    ) => new ResourceCollectorFailureError(reason, cause, message, {
      cause: error,
      stderr: stderrTail.value(),
      secondaryCauses: cleanupFailure ? [cleanupFailure] : [],
    });
    const rememberCleanupIssue = (error: unknown) => {
      cleanupIssue ??= error;
    };
    const failCleanupVerification = (message: string) => {
      cleanupVerificationFailed = true;
      rememberCleanupIssue(new Error(message));
    };
    const processExitVerified = (ownedPid: number, identity: string): boolean => {
      const currentIdentity = processRuntime.processIdentity(ownedPid);
      if (currentIdentity === null) return !processRuntime.pidAlive(ownedPid);
      if (currentIdentity !== identity || !processRuntime.processExited?.(ownedPid)) return false;
      const confirmedIdentity = processRuntime.processIdentity(ownedPid);
      return confirmedIdentity === currentIdentity
        || (confirmedIdentity === null && !processRuntime.pidAlive(ownedPid));
    };
    const finishStderr = () => {
      if (stderrEnded) return;
      stderrEnded = true;
      stderrTail.append(stderrDecoder.end());
    };
    const clearOwnershipTimers = () => {
      for (const timer of ownershipTimers) clearTimeout(timer);
      ownershipTimers.length = 0;
    };
    const retainLiveContainmentMembers = (): boolean => {
      if (!containmentProven || containmentNamespaceId === null || containmentReference === null) {
        return false;
      }
      let members: number[] | null;
      try {
        if (!containmentRootRetired && containmentRootPid !== null && containmentRootIdentity !== null) {
          const currentRootIdentity = processRuntime.processIdentity(containmentRootPid);
          if (currentRootIdentity === containmentRootIdentity) {
            if (processExitVerified(containmentRootPid, containmentRootIdentity)) {
              containmentRootRetired = true;
            } else {
              const namespaceId = processRuntime.processNamespaceId?.(containmentRootPid);
              const namespacePid = processRuntime.processNamespacePid?.(containmentRootPid);
              const confirmedIdentity = processRuntime.processIdentity(containmentRootPid);
              if (confirmedIdentity !== currentRootIdentity) containmentRootRetired = true;
              else if (namespaceId !== containmentNamespaceId || namespacePid !== 1) {
                failCleanupVerification("resource collector PID namespace root identity changed");
              }
            }
          } else if (currentRootIdentity !== null) {
            containmentRootRetired = true;
            failCleanupVerification("resource collector PID namespace root identity was recycled");
          } else if (!processRuntime.pidAlive(containmentRootPid)) {
            containmentRootRetired = true;
          }
        }
        members = containmentReference.members();
      } catch (error) {
        containmentScanComplete = false;
        containmentMembershipEmpty = false;
        rememberCleanupIssue(error);
        return false;
      }
      containmentScanComplete = members !== null;
      containmentMembershipEmpty = members?.length === 0;
      if (members === null) {
        rememberCleanupIssue(new Error("resource collector PID namespace could not be inspected"));
        return false;
      }
      let discovered = false;
      for (const member of members) {
        const identity = processRuntime.processIdentity(member);
        if (identity === null
          || processRuntime.processNamespaceId?.(member) !== containmentNamespaceId
          || processRuntime.processIdentity(member) !== identity) continue;
        const prior = ownedProcesses.get(member);
        if (prior !== undefined && prior !== identity) {
          failCleanupVerification("resource collector PID namespace member identity was recycled");
          continue;
        }
        if (prior === undefined) {
          ownedProcesses.set(member, identity);
          discovered = true;
        }
      }
      return discovered;
    };
    const retainLiveGroupMembers = () => {
      if (containmentNamespaceId !== null || !groupEstablished || groupContinuityLost || groupSignalSent || leaderExited
        || typeof pid !== "number" || expectedIdentity === null) return;
      if (processRuntime.processIdentity(pid) !== expectedIdentity) {
        groupContinuityLost = true;
        failCleanupVerification("resource collector worker group leader identity changed");
        return;
      }
      let members: number[];
      try {
        members = processRuntime.processGroupMembers(pid);
      } catch (error) {
        groupContinuityLost = true;
        failCleanupVerification("resource collector worker group membership could not be inspected");
        rememberCleanupIssue(error);
        return;
      }
      if (!members.includes(pid)) {
        groupContinuityLost = true;
        failCleanupVerification("resource collector worker group continuity was lost");
        return;
      }
      const observed: Array<readonly [number, string]> = [];
      for (const member of members) {
        const identity = processRuntime.processIdentity(member);
        if (identity === null || processRuntime.processGroupId(member) !== pid
          || processRuntime.processIdentity(member) !== identity) {
          continue;
        }
        observed.push([member, identity]);
      }
      if (processRuntime.processIdentity(pid) !== expectedIdentity) {
        groupContinuityLost = true;
        failCleanupVerification("resource collector worker group leader identity changed");
        return;
      }
      for (const [member, identity] of observed) {
        const prior = ownedProcesses.get(member);
        if (prior !== undefined && prior !== identity) {
          groupContinuityLost = true;
          failCleanupVerification("resource collector worker group member identity changed");
          return;
        }
        ownedProcesses.set(member, identity);
      }
    };
    const retainLiveNamespaceMembers = (): boolean => {
      if (!processRuntime.namespaceMembers) return false;
      let members: number[] | null;
      try {
        members = processRuntime.namespaceMembers(workerOwner);
      } catch (error) {
        namespaceScanComplete = false;
        rememberCleanupIssue(error);
        return false;
      }
      namespaceScanComplete = members !== null;
      if (members === null) {
        rememberCleanupIssue(new Error("resource collector worker namespace could not be inspected"));
        return false;
      }
      let discovered = false;
      for (const member of members) {
        const identity = processRuntime.processIdentity(member);
        if (identity === null || processRuntime.processIdentity(member) !== identity) continue;
        const prior = ownedProcesses.get(member);
        if (prior !== undefined && prior !== identity) {
          failCleanupVerification("resource collector namespace member identity was recycled");
          continue;
        }
        if (prior === undefined) {
          ownedProcesses.set(member, identity);
          discovered = true;
        }
      }
      return discovered;
    };
    const refreshOwnedProcesses = (includeNamespace = true): boolean => {
      let discovered = false;
      const pending = [...ownedProcesses.keys()];
      const inspected = new Set<number>();
      while (pending.length > 0) {
        const root = pending.pop()!;
        if (inspected.has(root)) continue;
        inspected.add(root);
        const rootIdentity = ownedProcesses.get(root);
        if (rootIdentity === undefined || processRuntime.processIdentity(root) !== rootIdentity) continue;
        let descendants: number[];
        try {
          descendants = processRuntime.descendants(root);
        } catch (error) {
          rememberCleanupIssue(error);
          continue;
        }
        if (processRuntime.processIdentity(root) !== rootIdentity) continue;
        for (const descendant of descendants) {
          if (descendant === root) continue;
          const identity = processRuntime.processIdentity(descendant);
          if (identity === null
            || processRuntime.processIdentity(root) !== rootIdentity
            || processRuntime.processIdentity(descendant) !== identity) continue;
          const prior = ownedProcesses.get(descendant);
          if (prior !== undefined && prior !== identity) {
            failCleanupVerification("resource collector descendant identity was recycled");
            continue;
          }
          if (prior === undefined) {
            ownedProcesses.set(descendant, identity);
            discovered = true;
          }
          pending.push(descendant);
        }
      }
      retainLiveGroupMembers();
      const containmentDiscovered = retainLiveContainmentMembers();
      const namespaceDiscovered = includeNamespace && containmentNamespaceId === null
        ? retainLiveNamespaceMembers()
        : false;
      return namespaceDiscovered || containmentDiscovered || discovered;
    };
    const ownedProcessState = () => {
      const active: number[] = [];
      let uncertain = false;
      for (const [ownedPid, identity] of ownedProcesses) {
        const currentIdentity = processRuntime.processIdentity(ownedPid);
        if (currentIdentity === identity) {
          if (processExitVerified(ownedPid, identity)) continue;
          const confirmedIdentity = processRuntime.processIdentity(ownedPid);
          if (confirmedIdentity === identity) active.push(ownedPid);
          else if (confirmedIdentity === null && processRuntime.pidAlive(ownedPid)) uncertain = true;
          else if (confirmedIdentity !== null && containmentNamespaceId !== null) {
            failCleanupVerification("resource collector contained process identity was recycled");
          }
          continue;
        }
        if (currentIdentity === null && processRuntime.pidAlive(ownedPid)) uncertain = true;
        else if (currentIdentity !== null && containmentNamespaceId !== null) {
          failCleanupVerification("resource collector contained process identity was recycled");
        }
      }
      return { active, uncertain };
    };
    const probeWorkerGroup = (): "absent" | "present" | "denied" | "unknown" => {
      if (typeof pid !== "number") return "absent";
      try {
        processRuntime.signal(-pid, 0);
        return "present";
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ESRCH") {
          if (!groupSignalSent) groupContinuityLost = true;
          return "absent";
        }
        if (code === "EPERM") return "denied";
        rememberCleanupIssue(error);
        return "unknown";
      }
    };
    const workerGroupOwned = (): boolean => {
      if (!groupEstablished || groupContinuityLost || typeof pid !== "number" || expectedIdentity === null) return false;
      for (const [member, identity] of ownedProcesses) {
        if (processRuntime.processIdentity(member) === identity
          && processRuntime.processGroupId(member) === pid
          && processRuntime.processIdentity(member) === identity) return true;
      }
      return false;
    };
    const signalOwnedCleanup = (
      signal: NodeJS.Signals,
      includeNamespace = true,
      containmentPhase: "members" | "root" | "all" = "all",
    ) => {
      refreshOwnedProcesses(includeNamespace);
      if (containmentNamespaceId !== null && containmentRootPid !== null && containmentRootIdentity !== null) {
        const containmentMembers = ownedProcessState().active.filter((ownedPid) => ownedPid !== containmentRootPid
          && processRuntime.processNamespaceId?.(ownedPid) === containmentNamespaceId);
        const containmentMemberSet = new Set(containmentMembers);
        let containmentTargets = signal === "SIGTERM" ? containmentMembers : [];
        if (signal === "SIGTERM" && containmentPhase === "members") {
          containmentTargets = containmentMembers.filter((ownedPid) => {
            const identity = ownedProcesses.get(ownedPid);
            if (identity === undefined || processRuntime.processIdentity(ownedPid) !== identity) return false;
            let descendants: number[];
            try {
              descendants = processRuntime.descendants(ownedPid);
            } catch (error) {
              rememberCleanupIssue(error);
              return false;
            }
            if (processRuntime.processIdentity(ownedPid) !== identity) return false;
            return !descendants.some((descendant) => descendant !== ownedPid
              && containmentMemberSet.has(descendant));
          });
        }
        for (const ownedPid of containmentTargets) {
          const identity = ownedProcesses.get(ownedPid);
          if (identity === undefined) continue;
          const currentIdentity = processRuntime.processIdentity(ownedPid);
          if (currentIdentity === null) continue;
          const namespaceId = processRuntime.processNamespaceId?.(ownedPid);
          const confirmedIdentity = processRuntime.processIdentity(ownedPid);
          /* A member that exits between these reads leaves no namespace link
             to read. It is gone, as an ESRCH from the signal below would say,
             and nothing has taken its place. */
          if (currentIdentity === identity && confirmedIdentity === null) continue;
          if (currentIdentity !== identity
            || namespaceId !== containmentNamespaceId
            || confirmedIdentity !== currentIdentity) {
            failCleanupVerification("resource collector PID namespace member identity changed before cleanup");
            continue;
          }
          try {
            processRuntime.signal(ownedPid, signal);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") rememberCleanupIssue(error);
          }
        }
        if (containmentPhase === "members") return;
        const signalWorkerWrapper = () => {
          if (typeof pid !== "number" || expectedIdentity === null || pid === containmentRootPid) return;
          const wrapperIdentity = processRuntime.processIdentity(pid);
          if (wrapperIdentity === null) return;
          if (wrapperIdentity !== expectedIdentity || processRuntime.processIdentity(pid) !== wrapperIdentity) {
            failCleanupVerification("resource collector worker wrapper identity changed before cleanup");
            return;
          }
          if (processExitVerified(pid, expectedIdentity)) return;
          try {
            processRuntime.signal(pid, signal);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") rememberCleanupIssue(error);
          }
        };
        if (containmentRootRetired) {
          signalWorkerWrapper();
          return;
        }
        const currentIdentity = processRuntime.processIdentity(containmentRootPid);
        if (currentIdentity === null) {
          if (!processRuntime.pidAlive(containmentRootPid)) containmentRootRetired = true;
          signalWorkerWrapper();
          return;
        }
        if (processExitVerified(containmentRootPid, containmentRootIdentity)) {
          containmentRootRetired = true;
          signalWorkerWrapper();
          return;
        }
        if (currentIdentity !== containmentRootIdentity) {
          containmentRootRetired = true;
          failCleanupVerification("resource collector PID namespace root identity changed before cleanup");
          signalWorkerWrapper();
          return;
        }
        if (processRuntime.processNamespaceId?.(containmentRootPid) !== containmentNamespaceId
          || processRuntime.processNamespacePid?.(containmentRootPid) !== 1
          || processRuntime.processIdentity(containmentRootPid) !== currentIdentity) {
          failCleanupVerification("resource collector PID namespace root identity changed before cleanup");
          signalWorkerWrapper();
          return;
        }
        try {
          processRuntime.signal(containmentRootPid, signal);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") rememberCleanupIssue(error);
        }
        signalWorkerWrapper();
        return;
      }
      const state = ownedProcessState();
      const group = probeWorkerGroup();
      if (group === "present") {
        if (workerGroupOwned()) {
          try {
            processRuntime.signal(-pid!, signal);
            groupSignalSent = true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") rememberCleanupIssue(error);
          }
        } else {
          if (groupSignalSent) {
            rememberCleanupIssue(new Error("resource collector worker group ownership could not be verified"));
          } else {
            failCleanupVerification("resource collector worker group ownership could not be verified");
          }
        }
      }
      for (const ownedPid of state.active) {
        const identity = ownedProcesses.get(ownedPid);
        if (identity === undefined || processRuntime.processIdentity(ownedPid) !== identity) {
          if (!groupSignalSent) {
            failCleanupVerification("resource collector worker identity changed before individual cleanup");
          }
          continue;
        }
        try {
          processRuntime.signal(ownedPid, signal);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") rememberCleanupIssue(error);
        }
      }
    };
    const cleanupIsAbsent = (): boolean => {
      const state = ownedProcessState();
      const wrapperExited = typeof pid === "number" && expectedIdentity !== null
        && processExitVerified(pid, expectedIdentity);
      let group = probeWorkerGroup();
      if (containmentNamespaceId !== null
        && containmentMembershipEmpty
        && wrapperExited
        && group === "present") {
        group = "absent";
      }
      const processChecksAbsent = namespaceScanComplete
        && group === "absent"
        && state.active.length === 0
        && !state.uncertain;
      const absent = processChecksAbsent && (groupSupervised || (containmentScanComplete && containmentMembershipEmpty));
      if (processChecksAbsent && !groupSupervised && !containmentProven && cleanupFailure === null) {
        cleanupVerificationFailed = true;
        cleanupFailure = new Error("resource collector kernel containment could not be established");
        return true;
      }
      if (absent && cleanupVerificationFailed && cleanupFailure === null) {
        cleanupFailure = new Error(
          "resource collector worker cleanup ownership verification failed",
          cleanupIssue === undefined ? undefined : { cause: cleanupIssue },
        );
      }
      return absent;
    };
    const releaseWorkerHandles = () => {
      if (streamsDetached) return;
      streamsDetached = true;
      try {
        containmentReference?.close();
      } catch (error) {
        rememberCleanupIssue(error);
        cleanupFailure ??= new Error("resource collector PID namespace reference could not be closed", { cause: error });
      }
      containmentReference = null;
      finishStderr();
      worker.removeAllListeners();
      for (const stream of [worker.stdin, worker.stdout, worker.stderr]) {
        stream.removeAllListeners();
        stream.destroy();
        (stream as typeof stream & { unref?: () => void }).unref?.();
      }
      worker.unref();
    };
    const acceptContainmentHandshake = (line: string): boolean => {
      if (!containmentRequested || !line.startsWith(`${containmentToken} `)) return false;
      const [token, rawRootPid, namespaceId, ...extra] = line.split(" ");
      const rootPid = Number(rawRootPid);
      if (line.length > 512 || token !== containmentToken || !Number.isInteger(rootPid) || rootPid <= 0
        || !/^pid:\[\d+\]$/.test(namespaceId) || extra.length > 0
        || !processRuntime.openNamespaceReference || !processRuntime.processNamespaceId
        || !processRuntime.processNamespacePid) {
        failCleanupVerification("resource collector PID namespace handshake was invalid");
        return true;
      }
      const rootIdentity = processRuntime.processIdentity(rootPid);
      const liveRootIsValid = rootIdentity !== null
        && processRuntime.processNamespaceId(rootPid) === namespaceId
        && processRuntime.processNamespacePid(rootPid) === 1
        && processRuntime.processIdentity(rootPid) === rootIdentity;
      const reference = liveRootIsValid
        ? processRuntime.openNamespaceReference(rootPid, namespaceId)
        : null;
      const liveRootRemainsValid = reference !== null
        && processRuntime.processIdentity(rootPid) === rootIdentity
        && processRuntime.processNamespaceId(rootPid) === namespaceId
        && processRuntime.processNamespacePid(rootPid) === 1
        && processRuntime.processIdentity(rootPid) === rootIdentity;
      if (!liveRootRemainsValid) {
        reference?.close();
        failCleanupVerification("resource collector PID namespace root could not be verified");
        return true;
      }
      containmentNamespaceId = namespaceId;
      containmentRootPid = rootPid;
      containmentRootIdentity = rootIdentity;
      containmentReference = reference;
      containmentProven = true;
      containmentScanComplete = false;
      containmentMembershipEmpty = false;
      namespaceScanComplete = true;
      retainLiveContainmentMembers();
      // Keep the namespace root alive until its kernel identity is proven.
      // Only then can a fast worker consume its request and finish.
      sendWorkerRequest();
      return true;
    };
    if (!containmentRequested && !groupSupervised && !containmentProven) {
      failCleanupVerification("resource collector kernel containment is unavailable");
    }
    const clearLifecycleTimers = () => {
      clearTimeout(workerTimer);
      if (rootCleanupTimer) clearTimeout(rootCleanupTimer);
      if (killTimer) clearTimeout(killTimer);
      if (cleanupDeadlineTimer) clearTimeout(cleanupDeadlineTimer);
      if (cleanupPoll) clearTimeout(cleanupPoll);
      clearOwnershipTimers();
    };
    const settleIfReady = () => {
      if (settled || !outcome || (!workerClosed && !streamsDetached) || !cleanupComplete) return;
      settled = true;
      const completed = outcome;
      clearLifecycleTimers();
      releaseWorkerHandles();
      if (cleanupFailure) {
        if (completed.type === "success") {
          reject(workerFailure(
            "collector-crash",
            "worker-cleanup",
            "resource collector worker cleanup failed",
          ));
        } else {
          reject(workerFailure(
            completed.reason,
            completed.cause,
            completed.message,
            completed.error,
          ));
        }
        return;
      }
      if (completed.type === "success") resolve(completed.value);
      else reject(workerFailure(completed.reason, completed.cause, completed.message, completed.error));
    };
    const confirmCleanup = () => {
      if (!cleanupStarted || cleanupComplete) return;
      if (refreshOwnedProcesses()) cleanupAbsentSince = null;
      const absent = cleanupIsAbsent();
      if (!absent) cleanupAbsentSince = null;
      else if (cleanupAbsentSince === null) cleanupAbsentSince = Date.now();
      if (absent && Date.now() - cleanupAbsentSince! >= cleanupAbsenceConfirmationMs) {
        cleanupComplete = true;
        if (killTimer) clearTimeout(killTimer);
        if (cleanupPoll) clearTimeout(cleanupPoll);
        settleIfReady();
        return;
      }
      cleanupPoll = setTimeout(confirmCleanup, 5);
      cleanupPoll.unref();
    };
    const terminate = () => {
      if (cleanupStarted) return;
      cleanupStarted = true;
      clearOwnershipTimers();
      const cleanupDeadlineMs = outcome?.type === "success" ? successCleanupTimeoutMs : cleanupTimeoutMs;
      cleanupDeadlineTimer = setTimeout(() => {
        refreshOwnedProcesses();
        const absentAtDeadline = cleanupIsAbsent();
        if (absentAtDeadline && cleanupIssue === undefined) {
          cleanupComplete = true;
          releaseWorkerHandles();
          settleIfReady();
          return;
        }
        if (!outcome && exitFailure) outcome = exitFailure;
        cleanupFailure = new Error(
          "resource collector worker cleanup deadline expired",
          cleanupIssue === undefined ? undefined : { cause: cleanupIssue },
        );
        cleanupComplete = true;
        releaseWorkerHandles();
        settleIfReady();
      }, cleanupDeadlineMs);
      cleanupDeadlineTimer.unref();
      if (containmentNamespaceId === null) {
        signalOwnedCleanup("SIGTERM", false);
      } else {
        signalOwnedCleanup("SIGTERM", false, "members");
        rootCleanupTimer = setTimeout(() => {
          if (cleanupComplete) return;
          signalOwnedCleanup("SIGTERM", false, "root");
          confirmCleanup();
        }, memberCleanupPhaseMs);
        rootCleanupTimer.unref();
      }
      killTimer = setTimeout(() => {
        signalOwnedCleanup("SIGKILL");
        confirmCleanup();
      }, closeTimeoutMs);
      killTimer.unref();
      confirmCleanup();
    };
    const finish = (next: WorkerOutcome) => {
      if (outcome) {
        if (outcome.type === "success" && next.type === "failure" && next.cause === "worker-output-limit") {
          outcome = next;
        }
        return;
      }
      outcome = next;
      clearTimeout(workerTimer);
      terminate();
    };
    refreshOwnedProcesses();
    for (const delay of [0, 5, 20, 40]) {
      const timer = setTimeout(() => {
        if (!cleanupStarted && !leaderExited) refreshOwnedProcesses();
      }, delay);
      timer.unref();
      ownershipTimers.push(timer);
    }
    const deadline = retryDeadline ?? performance.now() + timeoutMs;
    const workerTimer = setTimeout(() => finish({
      type: "failure",
      reason: "timeout",
      cause: "worker-timeout",
      message: "resource collector worker timed out",
    }), retryDeadline === undefined ? timeoutMs : Math.max(0, retryDeadline - performance.now()));
    const onWorkerError = (error: Error) => {
      if (typeof pid !== "number") {
        containmentProven = true;
        containmentScanComplete = true;
        containmentMembershipEmpty = true;
        namespaceScanComplete = true;
      }
      finish({
        type: "failure",
        reason: "collector-crash",
        cause: "worker-spawn",
        message: "resource collector worker failed to start",
        error,
      });
    };
    const onWorkerExit = (code: number | null, signal: NodeJS.Signals | null) => {
      leaderExited = true;
      clearOwnershipTimers();
      clearTimeout(workerTimer);
      exitFailure = {
        type: "failure",
        reason: "collector-crash",
        cause: "worker-exit",
        message: `resource collector worker exited before observation (${signal ?? code ?? "unknown"})`,
      };
      terminate();
    };
    const onWorkerClose = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(workerTimer);
      finishStderr();
      workerClosed = true;
      // unshare reports setup failures with exit 1 and localized diagnostics.
      // The entrypoint must print a handshake and wait for our acknowledgment
      // before exec. Even a rejected handshake consumes its line from the buffer.
      if (containmentRequested && !requestSent && !outcome && !sawStdout && code === 1
        && probeWorkerGroup() === "absent") {
        settled = true;
        clearLifecycleTimers();
        releaseWorkerHandles();
        globalStore.__llvResourceNamespaceRefused = true;
        if (performance.now() >= deadline) {
          reject(workerFailure("timeout", "worker-timeout", "resource collector worker timed out"));
        } else {
          resolve(startResourceWorker(launch, request, fresh, targetEpoch, limits, processRuntime, deadline));
        }
        return;
      }
      if (!outcome) {
        outcome = exitFailure ?? {
          type: "failure",
          reason: "collector-crash",
          cause: "worker-exit",
          message: `resource collector worker closed before observation (${signal ?? code ?? "unknown"})`,
        };
        terminate();
      }
      confirmCleanup();
      settleIfReady();
    };
    worker.once("error", onWorkerError);
    worker.once("exit", onWorkerExit);
    worker.once("close", onWorkerClose);
    let output = "";
    worker.stdout.setEncoding("utf8");
    const onStdout = (received: string) => {
      sawStdout = true;
      let chunk = received;
      outputBytes += Buffer.byteLength(chunk);
      /* The handshake can share one read with the output behind it. Taking it
         before the limit check lets a limit failure in the same chunk clean up
         a proven namespace promptly; with nothing proven, cleanup waited out
         the one-second SIGKILL fallback. */
      if (containmentRequested && !containmentProven && !outcome) {
        const pending = output + chunk;
        const newline = pending.indexOf("\n");
        const line = newline < 0 ? "" : pending.slice(0, newline);
        if (newline >= 0 && acceptContainmentHandshake(line)) {
          outputBytes -= Buffer.byteLength(line) + 1;
          output = "";
          chunk = pending.slice(newline + 1);
        }
      }
      if (outputBytes > outputMaxBytes + (containmentRequested && !containmentProven ? 512 : 0)) {
        finish({
          type: "failure",
          reason: "collector-crash",
          cause: "worker-output-limit",
          message: "resource collector worker exceeded stdout limit",
        });
        return;
      }
      if (outcome) return;
      output += chunk;
      while (!outcome) {
        const newline = output.indexOf("\n");
        if (newline < 0) return;
        const raw = output.slice(0, newline);
        output = output.slice(newline + 1);
        if (acceptContainmentHandshake(raw)) {
          outputBytes -= Buffer.byteLength(raw) + 1;
          if (outputBytes > outputMaxBytes) {
            finish({
              type: "failure",
              reason: "collector-crash",
              cause: "worker-output-limit",
              message: "resource collector worker exceeded stdout limit",
            });
          }
          continue;
        }
        if (outputBytes > outputMaxBytes) {
          finish({
            type: "failure",
            reason: "collector-crash",
            cause: "worker-output-limit",
            message: "resource collector worker exceeded stdout limit",
          });
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          finish({
            type: "failure",
            reason: "collector-crash",
            cause: "worker-output-invalid",
            message: "resource collector worker emitted invalid JSON",
          });
          return;
        }
        const message = resourceWorkerMessage(parsed);
        if (!message) {
          finish({
            type: "failure",
            reason: "collector-crash",
            cause: "worker-output-invalid",
            message: "resource collector worker emitted an invalid message",
          });
          return;
        }
        if (message.type === "observation" && message.diagnostic.fresh !== fresh) {
          finish({
            type: "failure",
            reason: "collector-crash",
            cause: "worker-output-invalid",
            message: "resource collector worker returned mismatched freshness",
          });
          return;
        }
        if (message.type === "failure") {
          finish({
            type: "failure",
            reason: "collector-crash",
            cause: "worker-failure",
            message: "resource collector worker reported a failure",
            error: new Error(message.error),
          });
          return;
        }
        finish({
          type: "success",
          value: collectedResources(message.payload, message.diagnostic, message.targets, targetEpoch),
        });
        output = "";
      }
    };
    const onStderr = (chunk: Buffer) => {
      outputBytes += chunk.length;
      stderrTail.append(stderrDecoder.write(chunk));
      if (outputBytes > outputMaxBytes + (containmentRequested && !containmentProven ? 512 : 0)) {
        finish({
          type: "failure",
          reason: "collector-crash",
          cause: "worker-output-limit",
          message: "resource collector worker exceeded output limit",
        });
      }
    };
    const onStdinError = (error: Error) => {
      /* A worker that goes away without reading its request breaks the pipe.
         What it did is still on its way: the message it wrote, or its exit.
         Finishing here would report the pipe in place of either. A worker
         that only closed its input and says nothing ends at its timeout. */
      if ((error as NodeJS.ErrnoException).code === "EPIPE") return;
      finish({
        type: "failure",
        reason: "collector-crash",
        cause: "worker-input",
        message: "resource collector worker input failed",
        error,
      });
    };
    worker.stdin.once("error", onStdinError);
    worker.stdout.on("data", onStdout);
    worker.stderr.on("data", onStderr);
    if (!containmentRequested) sendWorkerRequest();
  });
}

function fixtureRead(payload: ResourcesPayload, fresh: boolean): ResourcesRead {
  const capturedAt = Date.now();
  return {
    payload: {
      ...payload,
      sessionsCapturedAt: payload.sessionsCapturedAt === undefined ? new Date(capturedAt).toISOString() : payload.sessionsCapturedAt,
      sessionsStale: payload.sessionsStale ?? false,
    },
    diagnostic: {
      fresh,
      status: "complete",
      durationMs: 0,
      phases: emptyResourceBuildPhases(),
      generation: 0,
      startedAt: new Date(capturedAt).toISOString(),
      completedAt: new Date(capturedAt).toISOString(),
      collectorId: "fixture",
      cache: { status: "miss" },
    },
  };
}

function resourceCacheAttribution(
  observation: ResourceObservation<CollectedResources> | null,
  collectorId: string,
  servedFromCache: boolean,
): ResourceCacheAttribution {
  if (!observation || !servedFromCache) return { status: "miss" };
  return {
    status: observation.collectorId === collectorId ? "memory" : "durable",
    collectorId: observation.collectorId,
    generation: observation.generation,
  };
}

/** The most a working collector lets the session table age: the cache window
    plus one bounded revalidation. Anything older was left by a collector that
    stopped producing, whatever the last read reported. */
const SESSIONS_STALE_AFTER_MS = CACHE_MS + RESOURCE_OBSERVE_TIMEOUT_MS;

/** The session table's own capture time, and whether it is still current. */
function sessionTableStamp(
  observation: ResourceObservation<CollectedResources> | null,
  stale: boolean,
  now: number,
): Required<Pick<ResourcesPayload, "sessionsCapturedAt" | "sessionsStale">> {
  if (!observation) return { sessionsCapturedAt: null, sessionsStale: true };
  return {
    sessionsCapturedAt: new Date(observation.completedAt).toISOString(),
    sessionsStale: stale || observation.completedAt > now || now - observation.completedAt > SESSIONS_STALE_AFTER_MS,
  };
}

/** The answer to a read whose wait ended before the first collection did. */
function pendingResourceRead(
  result: ResourceCollectorResult<CollectedResources>,
  captureSystem: CaptureResourceSystem,
): ResourcesRead {
  return {
    payload: { system: captureSystem(), sessions: [], sessionsCapturedAt: null, sessionsStale: true },
    diagnostic: {
      fresh: false,
      status: "pending",
      durationMs: Math.max(0, result.completedAt - result.startedAt),
      phases: emptyResourceBuildPhases(),
      generation: result.generation,
      startedAt: new Date(result.startedAt).toISOString(),
      completedAt: new Date(result.completedAt).toISOString(),
      collectorId: result.collectorId,
      cache: { status: "miss" },
    },
  };
}

function resourceReadFromResult(
  result: ResourceCollectorResult<CollectedResources>,
  captureSystem: CaptureResourceSystem,
  fresh: boolean,
  servedFromCache = false,
  now = Date.now(),
): ResourcesRead {
  const { observation, failure } = result;
  const cache = resourceCacheAttribution(observation, result.collectorId, servedFromCache || failure !== undefined);
  // An earlier collector can belong to another machine or boot, even inside
  // the cache window. Only this reader's observations establish freshness.
  const stamp = sessionTableStamp(observation, failure !== undefined || cache.status === "durable", now);
  if (failure) {
    return {
      payload: { ...(observation?.value.payload ?? { sessions: [] }), system: captureSystem(), ...stamp },
      diagnostic: {
        fresh,
        status: "failed",
        durationMs: Math.max(0, result.completedAt - result.startedAt),
        phases: emptyResourceBuildPhases(),
        generation: result.generation,
        startedAt: new Date(result.startedAt).toISOString(),
        completedAt: new Date(result.completedAt).toISOString(),
        collectorId: result.collectorId,
        cache,
        degradedReason: failure.reason,
        failure: failure.diagnostic,
      },
    };
  }
  if (!observation) throw new Error("resource collector returned no observation or failure");
  const { payload, diagnostic } = observation.value;
  if (!stamp.sessionsStale && observation.collectorId === result.collectorId && observation.value.targetEpoch !== undefined) {
    applyResourceTargets(observation.generation, observation.value.targets, observation.value.targetEpoch);
  }
  return {
    payload: { ...payload, system: fresh ? payload.system : captureSystem(stamp.sessionsStale ? undefined : payload.system), ...stamp },
    diagnostic: {
      ...diagnostic,
      fresh,
      generation: observation.generation,
      startedAt: new Date(observation.startedAt).toISOString(),
      completedAt: new Date(observation.completedAt).toISOString(),
      collectorId: result.collectorId,
      cache,
    },
  };
}

export function createResourcesReader(
  build: (fresh: boolean) => Promise<ResourcesPayload>,
  captureSystem: CaptureResourceSystem,
  now: () => number = Date.now,
  diagnosticForBuild: () => ResourceBuildDiagnostic | null = lastResourceBuildDiagnostic,
  options: {
    inProcess?: boolean;
    collectorId?: string;
    initial?: ResourceObservation<CollectedResources> | null;
    persist?: (observation: ResourceObservation<CollectedResources>) => boolean;
    readLiveSystem?: (previous: ResourcesPayload["system"]) => Promise<ResourcesPayload["system"]>;
    readFiles?: (fresh: boolean) => Promise<ResourceWorkerFileObservation[]>;
    readHostRecords?: () => Promise<StructuredHostRecord[]>;
    workerLimits?: ResourceWorkerLimits;
    workerProcessRuntime?: ResourceWorkerProcessRuntime;
  } = {},
): ResourcesReader {
  // Other platforms collect in the Viewer. Linux supervises a separate worker.
  const inProcess = options.inProcess ?? (process.env.LLV_RESOURCE_COLLECTOR_IN_PROCESS === "1" || process.platform !== "linux");
  const collectorId = options.collectorId ?? (inProcess
    ? `in-process:${process.pid}:${crypto.randomUUID()}`
    : `worker:${process.pid}:${crypto.randomUUID()}`);
  const collector = createResourceCollector<CollectedResources, boolean>({
    collectorId,
    now,
    initial: options.initial,
    validateObservation: validateDurableResourceObservation,
    collect: inProcess ? async (fresh = false) => {
      const targetEpoch = globalStore.__llvResourceTargetEpoch ?? 0;
      const payload = await build(fresh);
      const diagnostic = diagnosticForBuild();
      if (!diagnostic) throw new Error("resource build completed without diagnostics");
      return collectedResources(payload, diagnostic, lastResourceTargetRefs(), targetEpoch);
    } : (fresh = false) => collectResourcesInWorker(
      fresh,
      options.readFiles,
      options.workerLimits,
      globalStore.__llvResourceTargetEpoch ?? 0,
      options.workerProcessRuntime,
      options.readHostRecords,
    ),
  });
  let lastPersistedGeneration = options.initial?.generation ?? 0;
  /* A failed collection used to leave no trace outside the read that served
     it, so a request contract that broke on 2026-09-20 went unnoticed for four
     days (#2110). Each failed generation is logged once, with its cause chain. */
  let latestFailure: ResourceCollectorResult<CollectedResources> | null = null;
  let lastLoggedFailureGeneration = -1;
  const recordFailure = (result: ResourceCollectorResult<CollectedResources>) => {
    if (!result.failure || result.generation <= lastLoggedFailureGeneration) return;
    latestFailure = result;
    lastLoggedFailureGeneration = result.generation;
    const { reason, diagnostic } = result.failure;
    const chain = [diagnostic.message, ...diagnostic.causes.filter((cause) => cause !== diagnostic.message)].join(" <- ");
    const stderr = diagnostic.stderr?.trim() ? ` stderr: ${diagnostic.stderr.trim().slice(-500)}` : "";
    console.error(`[resources] collection ${result.generation} failed (${reason}, ${diagnostic.cause}): ${chain}${stderr}`);
  };
  const persist = (observation: ResourceObservation<CollectedResources>) => {
    if (observation.degradedReason || observation.generation <= lastPersistedGeneration) return;
    const succeeded = options.persist?.(observation) ?? true;
    if (succeeded) lastPersistedGeneration = observation.generation;
  };
  let freshFlight: Promise<ResourcesRead> | null = null;
  let backgroundFlight: Promise<void> | null = null;
  const observeTimeoutMs = options.workerLimits?.observeTimeoutMs ?? RESOURCE_OBSERVE_TIMEOUT_MS;
  const { readLiveSystem } = options;

  const clearFailure = (observation: ResourceObservation<CollectedResources>) => {
    if (latestFailure && observation.generation >= latestFailure.generation) {
      latestFailure = null;
    }
  };

  const observeInBackground = (fence: number) => {
    if (backgroundFlight) return;
    const task = collector.observe(fence, observeTimeoutMs, false)
      .then((result) => {
        if (result.failure) {
          recordFailure(result);
          return;
        }
        if (result.observation) {
          clearFailure(result.observation);
        }
      })
      .finally(() => {
        if (backgroundFlight === task) backgroundFlight = null;
      });
    backgroundFlight = task;
  };

  const readOnce = async (fresh: boolean, waitMs?: number): Promise<ResourcesRead> => {
    const latest = collector.latest();
    if (!fresh && latest) {
      clearFailure(latest);
      const age = now() - latest.completedAt;
      if (latestFailure || latest.collectorId !== collectorId || age < 0 || age >= CACHE_MS) {
        /* The completed file snapshot remains the response while a bounded
           current scan revalidates in the collector. Its rejection is held
           by the collector, so polling never leaks an unhandled rejection. */
        observeInBackground(latest.generation);
      }
      persist(latest);
      if (latestFailure) {
        return resourceReadFromResult(latestFailure, captureSystem, false, true, now());
      }
      return resourceReadFromResult({
        observation: latest,
        generation: latest.generation,
        startedAt: latest.startedAt,
        completedAt: latest.completedAt,
        collectorId,
      }, captureSystem, false, true, now());
    }
    const fence = fresh ? collector.fence() : -1;
    const bounded = !fresh && waitMs !== undefined && waitMs < observeTimeoutMs;
    const result = await collector.observe(
      fence,
      bounded ? waitMs : observeTimeoutMs,
      fresh,
    );
    if (bounded && !result.observation && result.failure?.diagnostic.cause === "observation-timeout") {
      /* The collection outlived this caller's wait and is still running. It
         keeps one observer, so its outcome is logged and the next read finds
         the table or the failure. */
      observeInBackground(-1);
      return pendingResourceRead(result, captureSystem);
    }
    if (result.observation && !result.failure) {
      persist(result.observation);
      clearFailure(result.observation);
    }
    recordFailure(result);
    return resourceReadFromResult(result, captureSystem, fresh, false, now());
  };

  return {
    isCurrent(id, generation) {
      return !latestFailure && id === collectorId && generation === collector.latest()?.generation;
    },
    async read(fresh = false, options: ResourcesReadOptions = {}): Promise<ResourcesRead> {
      if (!fresh) {
        const read = await readOnce(false, options.waitMs);
        if (options.waitMs !== undefined || read.diagnostic.status !== "complete" || !readLiveSystem) return read;
        return { ...read, payload: { ...read.payload, system: await readLiveSystem(read.payload.system) } };
      }
      if (freshFlight) return freshFlight;
      const task = readOnce(true);
      freshFlight = task;
      try {
        return await task;
      } finally {
        if (freshFlight === task) freshFlight = null;
      }
    },
  };
}

function resourcesReader(): ResourcesReader {
  let reader = globalStore.__llvResourcesReader;
  if (globalStore.__llvResourcesReaderVersion !== RESOURCE_READER_VERSION || !reader) {
    globalStore.__llvResourcesReaderVersion = RESOURCE_READER_VERSION;
    const portableMemory = procBackend.name === "portable" && procBackend.resourceSystemMemory
      ? portableSystemSampler(procBackend.resourceSystemMemory)
      : null;
    const build = portableMemory
      ? (fresh: boolean) => buildResourceSnapshot(fresh, { ...resourceSnapshotDependencies, sampleSystem: portableMemory.sample })
      : buildResourceSnapshot;
    reader = createResourcesReader(
      build,
      portableMemory?.read ?? (() => timestampSystemMemory(procBackend.systemMemory())),
      Date.now,
      lastResourceBuildDiagnostic,
      { initial: persistedObservation(), persist: persistObservation, readLiveSystem: portableMemory?.readLive },
    );
    globalStore.__llvResourcesReader = reader;
  }
  return reader;
}

export function resetResourcesForTests(): void {
  globalStore.__llvResourcesReader = undefined;
  globalStore.__llvResourcesReaderVersion = undefined;
  globalStore.__llvResourceTargets = undefined;
  globalStore.__llvLastResourceTargets = undefined;
  globalStore.__llvResourceTargetsGeneration = undefined;
  globalStore.__llvResourceTargetEpoch = undefined;
  globalStore.__llvLastResourceBuild = undefined;
}

/** Snapshot for GET /api/resources, cached briefly so UI polling stays cheap.
    `fresh` forces a rebuild — used right after a kill so the freed memory and
    the shorter session list show up immediately. */
export async function readResources(fresh = false): Promise<ResourcesPayload> {
  return (await readResourcesWithDiagnostic(fresh)).payload;
}

/** The Viewer's own tree is measured separately from the cached session table.
    A current table's session roots are handed in so agent trees stay out
    of it; a stale table's pids may since belong to anything, so the tree then
    relies on the host stamp and the command line alone. */
async function withViewerSection(read: ResourcesRead, deadline?: number): Promise<ResourcesRead> {
  const agentRoots = read.payload.sessionsStale ? [] : read.payload.sessions.map((session) => session.panePid);
  let tree: ViewerTreeRead;
  if (procBackend.name === "linux" || stateOwner() !== "viewer") {
    tree = readViewerTree(agentRoots);
  } else if (read.diagnostic.status === "pending") {
    tree = { viewer: null, unavailable: null };
  } else if (deadline === undefined) {
    tree = await readViewerTreeAsync(agentRoots);
  } else {
    // The optional tree uses only the time left over from collection.
    const timeLeft = deadline - performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unavailable = { viewer: null, unavailable: null };
    try {
      tree = timeLeft <= 0 ? unavailable : await Promise.race([
        readViewerTreeAsync(agentRoots),
        new Promise<ViewerTreeRead>((resolve) => { timer = setTimeout(resolve, timeLeft, unavailable); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  const { viewer, unavailable } = tree;
  return { ...read, payload: { ...read.payload, viewer, viewerUnavailable: unavailable } };
}

/** Only the Viewer started these processes, so only it reports them. A failed
    reading leaves the section out. */
async function readViewerBackgroundWork(): Promise<BackgroundWork | null> {
  if (stateOwner() !== "viewer") return null;
  try {
    const [{ readBackgroundWork }, { cleanerPanelState }] = await Promise.all([
      import("@/lib/maintenance/workers"), import("@/lib/cleaner/mode"),
    ]);
    const { operatorDiskCleanerEnabled } = await import("@/lib/operator/settings");
    return await readBackgroundWork({ cleaner: cleanerPanelState(process.env, operatorDiskCleanerEnabled()) });
  } catch (error) {
    console.error(`[resources] background work unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

export async function readResourcesWithDiagnostic(fresh = false, options: ResourcesReadOptions = {}): Promise<ResourcesRead> {
  const fixturePath = process.env.LLV_RESOURCES_FIXTURE;
  if (fixturePath) {
    noteSessionTargets([]);
    return fixtureRead(parseResourcesFixture(readFileSync(fixturePath, "utf8")), fresh);
  }
  const deadline = !fresh && options.waitMs !== undefined ? performance.now() + options.waitMs : undefined;
  const read = await withViewerSection(await resourcesReader().read(fresh, options), deadline);
  /* Loaded here, never by the collector worker that imports this module. */
  const [
    { readDiskPressure, readDiskPressureInHelper },
    { worktreeSweepStatus },
    { tempSweepStatus },
    { releaseRetentionStatus },
    { filesResponseSweepStatus },
  ] = await Promise.all([
    import("@/lib/state/diskPressure"),
    import("@/lib/pipelines/worktreeSweep"),
    import("@/lib/tempSweep"),
    import("@/lib/selfUpdate/retention"),
    import("@/lib/scanner/filesResponseResults"),
  ]);
  const { readAgentStateMetrics } = await import("@/lib/agentState/store");
  const { agentRegistry } = await import("@/lib/agent/registry");
  const { servingAgentStateService } = await import("@/lib/agentState/service");
  if (!read.payload.sessionsStale) {
    servingAgentStateService()?.observeResourceSample(read.payload.sessions, Date.parse(read.payload.sessionsCapturedAt ?? ""));
  }
  const pressure = await readPressureWithDeadline(
    process.platform,
    deadline,
    readDiskPressure,
    () => readDiskPressureInHelper({ readOnly: true }),
  );
  const { currentMemoryPressure } = await import("@/lib/state/memoryPressure");
  const memoryPressure = currentMemoryPressure();
  const background = await readViewerBackgroundWork();
  return {
    ...read,
    payload: {
      ...read.payload,
      agentState: readAgentStateMetrics(agentRegistry()),
      diskPressure: pressure,
      ...(memoryPressure ? { memoryPressure } : {}),
      ...(background ? { background } : {}),
      worktreeSweep: worktreeSweepStatus(),
      tempSweep: tempSweepStatus(),
      releaseRetention: releaseRetentionStatus(),
      filesResponseSweep: filesResponseSweepStatus(),
    },
  };
}
