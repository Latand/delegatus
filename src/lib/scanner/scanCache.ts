import crypto from "node:crypto";
import { performanceSpans } from "@/lib/performanceSpans";
import fs from "node:fs";
import path from "node:path";

import { statePath } from "@/lib/configDir";
import { MCP_PROBE_READ_ONLY_ENV } from "@/lib/stateOwnership";
import { fsyncPath, readJsonCache } from "@/lib/state/durableJson";
import type { listFilesWithProjectCatalog } from "@/lib/scanner";
import { primeTranscriptTurnEvidence } from "@/lib/scanner/activity";
import { globalCache } from "@/lib/scanner/caches";
import { MeasuredCache } from "@/lib/cacheTelemetry";
import { primeContextUsage } from "@/lib/scanner/context";
import { primePersistedLineageFacts } from "@/lib/scanner/links";
import { QUESTION_CACHE_NAME } from "@/lib/scanner/questions";
import { fileScanPaused, fileScanWarning, type ScanTrigger } from "./fileScanPass";
import { FileScanIncompleteError, isFileScanIncompleteError } from "@/lib/scanner/incompleteScan";
import { coordinatedFileScan, resetFileScanCoordinatorForTests, runFileCatalogScan } from "@/lib/scanner/scanCoordinator";
import { catalogMembershipMatchesOpenCode } from "@/lib/scanner/catalogMembership";
import { publishInventoryCatalog } from "@/lib/scanner/inventoryCatalog";
import { registerRetainedProjectCatalog } from "@/lib/scanner/retainedProjectCatalog";
import type { Engine, FileEntry, PendingQuestion, TranscriptEngine } from "@/lib/types";
import type { TurnState } from "@/lib/accounts/migration/contracts";

type FileScanRunner = typeof runFileCatalogScan;
let testFileScanRunner: FileScanRunner | null = null;
let testMembershipProbe: (() => Promise<string | null>) | null = null;

export function setFileCatalogMembershipProbeForTests(probe: (() => Promise<string | null>) | null): void {
  testMembershipProbe = probe;
}

export function setFileScanRunnerForTests(runner: FileScanRunner | null): void {
  testFileScanRunner = runner;
}

function configuredFileScanRunner(...args: Parameters<FileScanRunner>): ReturnType<FileScanRunner> {
  return (testFileScanRunner ?? runFileCatalogScan)(...args);
}

function canPersistFileScan(): boolean {
  return process.env.LLV_RESOURCE_OBSERVATION_WORKER !== "1" && process.env[MCP_PROBE_READ_ONLY_ENV] !== "1";
}

export type FileScanSnapshot = Awaited<ReturnType<typeof listFilesWithProjectCatalog>>;
type FileScanRefresh = {
  generation: number;
  promise: Promise<FileScanSnapshot>;
  resourcePromise: Promise<FileScanSnapshot>;
  controller: AbortController;
  subscribers: number;
  settled: boolean;
  cancelBeforeStart?: () => boolean;
};
type FileScanReason = Exclude<ScanTrigger, "controller" | "worker">;
type FileScanDiagnostic = {
  generation: number;
  reason: FileScanReason;
  status: "complete" | "failed";
  durationMs: number;
};
type PinnedFileScanSnapshot = Pick<CachedFileScan, "snapshot" | "pinOverlayPaths"> & {
  generation: number;
  refreshedAt: number;
};
type FileScanCacheSlot = {
  schemaVersion: typeof FILE_SCAN_CACHE_SCHEMA_VERSION;
  /** Which generation counter this slot's generations belong to (#2072). */
  epoch: string;
  snapshot?: FileScanSnapshot;
  snapshotGeneration: number;
  requestedGeneration: number;
  forcedRevision?: number;
  forcedGeneration?: number;
  freshObservationGeneration?: number;
  refreshedAt: number;
  completedAt?: number;
  refresh?: FileScanRefresh;
  pinnedSnapshots?: Map<string, PinnedFileScanSnapshot>;
  pinnedGenerations?: Map<string, number>;
  requestCount?: number;
  lastScan?: FileScanDiagnostic;
  lastScanError?: { error: unknown; generation: number; failedAt: number };
  ordinaryRefreshRequestedAt?: number;
  membership?: string;
  membershipProbe?: Promise<string | null>;
  membershipRefreshStartedAt?: number;
};

export type CachedFileScan = {
  snapshot: FileScanSnapshot;
  pinOverlayPaths?: string[];
  /** The epoch `generation` counts in: generations restart at zero with a new
      slot (a new process, a schema change), so two of them compare only
      within one epoch (#2072). */
  epoch?: string;
  generation: number;
  targetGeneration: number;
  cacheStatus: "hit" | "stale" | "miss";
  warning?: "memory-cap" | "time-cap";
  requestCount: number;
  cloneDurationMs: number;
  refreshedAt?: number;
  lastScan?: FileScanDiagnostic;
};

const FILE_SCAN_FRESH_MS = 1_000;
/** Poll-driven attempts share the client's fallback cadence, including failures. */
const FILE_SCAN_ORDINARY_REFRESH_MS = 300_000;
/** New catalog members coalesce within one board scan interval. */
const FILE_SCAN_MEMBERSHIP_REFRESH_MS = 10_000;
const FILE_SCAN_PIN_CACHE_MAX = 8;
// v8: lastTurn boundaries follow the shared meta/command classification
// (issue #406) — persisted v7 snapshots carry windows opened by meta records
// and must be recomputed.
// Bumped to 9 for issue #339: engine-native subagent titles/lineage and the
// `spawnOrigin` provenance marker must not replay from a pre-#339 snapshot.
// Bumped to 10 for issue #1207: entries carry the `openclaw-sessions` root and
// the `openclaw` engine/format, which a pre-#1207 validator rejects — and a
// pre-#1207 snapshot has no OpenClaw rows at all, so it must be rescanned
// rather than served as a complete inventory.
// v11: pre-#1718 snapshots lack lastAgentWorkAt. Recompute activity before
// publishing either files representation; absence in a v11 row can still be
// genuine unknown activity from a bounded tail.
// v12: entries may carry the `copilot-sessions` root and the `copilot`
// engine/format; a pre-Copilot snapshot has no Copilot rows and is rescanned.
// v13: entries may carry the `antigravity-sessions` root and the `antigravity`
// engine/format; a pre-Antigravity snapshot has no Antigravity rows and is rescanned.
const FILE_SCAN_CACHE_SCHEMA_VERSION = 13 as const;
const FILE_SCAN_SNAPSHOT_VERSION = 1 as const;
const FILE_SCAN_SNAPSHOT_FILE = "files-scan-snapshot.json";
const FILE_SCAN_PERSISTENCE_DIAGNOSTIC_MS = 60_000;
let lastFileScanPersistenceDiagnosticAt = Number.NEGATIVE_INFINITY;
const fileScanCacheStore = globalThis as typeof globalThis & {
  __llvFilesRouteScans?: Map<string, unknown>;
  __llvFilesBootstrapEpoch?: string;
  __llvMeasuredFileScanSlots?: WeakSet<FileScanCacheSlot>;
};

function fileScanCache(): Map<string, unknown> {
  fileScanCacheStore.__llvFilesRouteScans ??= new Map();
  return fileScanCacheStore.__llvFilesRouteScans;
}

/** A slot owns one full generation and at most eight pinned generations.
 * Charge publication, never the readers that borrow or clone a snapshot. */
const measuredSlots = fileScanCacheStore.__llvMeasuredFileScanSlots ??= new WeakSet<FileScanCacheSlot>();
function measureFileScanSlot(slot: FileScanCacheSlot): FileScanCacheSlot {
  if (measuredSlots.has(slot)) return slot;
  measuredSlots.add(slot);
  let snapshot = slot.snapshot;
  const measured = new MeasuredCache<string, FileScanSnapshot>("snapshot", "scanner/scanCache");
  const update = () => { if (snapshot) measured.set("snapshot", snapshot); else measured.clear(); };
  update();
  Object.defineProperty(slot, "snapshot", { enumerable: true, configurable: true,
    get: () => snapshot,
    set: (value: FileScanSnapshot | undefined) => { snapshot = value; update(); },
  });
  return slot;
}

let fileScanEpochs = 0;
function newFileScanEpoch(): string {
  fileScanEpochs += 1;
  return `${Date.now().toString(36)}${fileScanEpochs.toString(36)}`;
}

/** Reserve the new counter's identity without reading or priming a scan. A
 * persisted board predates generation one, including if a scan is in flight. */
export function fileScanBootstrapEpoch(): string {
  const slot = fileScanCache().get("") as FileScanCacheSlot | undefined;
  if (slot?.schemaVersion === FILE_SCAN_CACHE_SCHEMA_VERSION && slot.epoch) return slot.epoch;
  return fileScanCacheStore.__llvFilesBootstrapEpoch ??= newFileScanEpoch();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isTurnState(value: unknown): value is TurnState {
  if (!isRecord(value)) return false;
  return (value.state === "busy" || value.state === "terminal" || value.state === "idle" || value.state === "unknown")
    && (value.source === "lifecycle" || value.source === "tool" || value.source === "assistant" || value.source === "empty")
    && (value.terminalAt === null || typeof value.terminalAt === "string");
}

function isFileScanSnapshot(value: unknown): value is FileScanSnapshot {
  if (!isRecord(value) || value.complete !== true || !Array.isArray(value.files) || !Array.isArray(value.projectCatalog)) return false;
  const filesValid = value.files.every((candidate) => {
    if (!isRecord(candidate)) return false;
    return typeof candidate.path === "string"
      && (candidate.root === "codex-sessions" || candidate.root === "claude-projects" || candidate.root === "claude-tasks" || candidate.root === "openclaw-sessions" || candidate.root === "copilot-sessions" || candidate.root === "antigravity-sessions" || candidate.root === "opencode-sessions")
      && typeof candidate.name === "string"
      && typeof candidate.project === "string"
      && typeof candidate.title === "string"
      && (candidate.engine === "codex" || candidate.engine === "claude" || candidate.engine === "shell" || candidate.engine === "openclaw" || candidate.engine === "copilot" || candidate.engine === "antigravity" || candidate.engine === "opencode")
      && typeof candidate.kind === "string"
      && (candidate.fmt === "codex" || candidate.fmt === "claude" || candidate.fmt === "plain" || candidate.fmt === "openclaw" || candidate.fmt === "copilot" || candidate.fmt === "antigravity" || candidate.fmt === "opencode")
      && (candidate.parent === null || typeof candidate.parent === "string")
      && typeof candidate.mtime === "number" && Number.isFinite(candidate.mtime)
      && typeof candidate.size === "number" && Number.isFinite(candidate.size)
      && (candidate.sessionStartedAt === undefined || candidate.sessionStartedAt === null || typeof candidate.sessionStartedAt === "string")
      && (candidate.nativeParentThreadId === undefined || candidate.nativeParentThreadId === null || typeof candidate.nativeParentThreadId === "string")
      && (candidate.nativeForkSourceThreadId === undefined || candidate.nativeForkSourceThreadId === null || typeof candidate.nativeForkSourceThreadId === "string")
      && (candidate.activity === "live" || candidate.activity === "recent" || candidate.activity === "stalled" || candidate.activity === "idle")
      && (candidate.authoritativeTurn === undefined || isTurnState(candidate.authoritativeTurn))
      && (candidate.recoveryReleased === undefined || typeof candidate.recoveryReleased === "boolean")
      && (candidate.proc === null || candidate.proc === "running" || candidate.proc === "done" || candidate.proc === "killed")
      && (candidate.pid === null || typeof candidate.pid === "number")
      && (candidate.model === null || typeof candidate.model === "string")
      && (candidate.pendingQuestion === null || isRecord(candidate.pendingQuestion))
      && (candidate.waitingInput === null || isRecord(candidate.waitingInput));
  });
  const catalogValid = value.projectCatalog.every((candidate) => isRecord(candidate)
    && typeof candidate.project === "string"
    && typeof candidate.smt === "number" && Number.isFinite(candidate.smt)
    && typeof candidate.conversations === "number" && Number.isSafeInteger(candidate.conversations)
    && (candidate.projectRoot === undefined || typeof candidate.projectRoot === "string"));
  return filesValid && catalogValid;
}

/* The primed evidence above is only meaningful for an engine whose transcript
   the turn reader parses; background-task output logs carry no turn. */
function isTranscriptEngine(engine: Engine): engine is TranscriptEngine {
  return engine === "claude" || engine === "codex" || engine === "openclaw" || engine === "copilot" || engine === "antigravity";
}

function persistedTurnState(entry: FileEntry): TurnState | undefined {
  if (entry.activityReason === "jsonl_turn_open" || entry.activityReason === "jsonl_turn_stalled" || entry.activityReason === "pane_at_composer") {
    return { state: "busy", source: "lifecycle", terminalAt: null };
  }
  if (entry.activityReason === "jsonl_turn_completed") {
    const endedAt = entry.lastTurn?.endedAt;
    return {
      state: "terminal",
      source: "lifecycle",
      terminalAt: typeof endedAt === "number" && Number.isFinite(endedAt) ? new Date(endedAt).toISOString() : null,
    };
  }
  if (entry.activityReason === "mtime_fresh" || entry.activityReason === "mtime_recent" || entry.activityReason === "mtime_old") {
    return { state: "unknown", source: "empty", terminalAt: null };
  }
  return undefined;
}

function persistedQuestionDraft(entry: FileEntry): Omit<PendingQuestion, "pid"> | null {
  if (!entry.pendingQuestion) return null;
  /* An entry persisted by an older release still carries a pane target. */
  const { pid, paneTarget, ...draft } = entry.pendingQuestion as PendingQuestion & { paneTarget?: unknown };
  void pid;
  void paneTarget;
  return draft;
}

function primePersistedFileDerivations(snapshot: FileScanSnapshot): void {
  primePersistedLineageFacts(snapshot.files);
  for (const entry of snapshot.files) {
    if (entry.derivationComplete !== true) continue;
    let current: fs.Stats;
    try {
      current = fs.statSync(entry.path);
    } catch {
      continue;
    }
    if (current.size !== entry.size || current.mtimeMs / 1000 !== entry.mtime) continue;
    const mtimeMs = entry.mtime * 1000;
    const turnState = persistedTurnState(entry);
    if (turnState !== undefined && entry.path.endsWith(".jsonl") && isTranscriptEngine(entry.engine)) {
      const engine = entry.engine;
      primeTranscriptTurnEvidence(
        entry.path,
        entry.size,
        mtimeMs,
        engine,
        turnState,
        {
          authoritative: false,
          composerReleased: entry.activityReason === "pane_at_composer",
        },
      );
      if (entry.authoritativeTurn) {
        primeTranscriptTurnEvidence(
          entry.path,
          entry.size,
          mtimeMs,
          engine,
          entry.authoritativeTurn,
          {
            composerReleased: entry.activityReason === "pane_at_composer",
            recoveryReleased: entry.recoveryReleased,
          },
        );
      } else if (engine !== "claude" || turnState.state !== "terminal") {
        primeTranscriptTurnEvidence(
          entry.path,
          entry.size,
          mtimeMs,
          engine,
          turnState,
          { composerReleased: entry.activityReason === "pane_at_composer" },
        );
      }
    }
    if (!(entry.root === "claude-projects" && entry.path.includes(`${path.sep}subagents${path.sep}`))) {
      globalCache<[number, number, { display: string | null; launch: string | null }]>("model")
        .set(entry.path, [entry.size, mtimeMs, { display: entry.model, launch: entry.launchModel ?? null }]);
    }
    if (Object.hasOwn(entry, "effort") && !(entry.engine === "claude" && entry.proc === "running")) {
      globalCache<[number, number, string | null]>("effort").set(entry.path, [entry.size, mtimeMs, entry.effort ?? null]);
    }
    if (Object.hasOwn(entry, "plan")) globalCache<[number, number, FileEntry["plan"]]>("plan-v2").set(entry.path, [entry.size, mtimeMs, entry.plan]);
    if (Object.hasOwn(entry, "goal")) globalCache<[number, number, FileEntry["goal"]]>("goal-v2").set(entry.path, [entry.size, mtimeMs, entry.goal]);
    if (Object.hasOwn(entry, "ctx")) primeContextUsage(entry);
    if (Object.hasOwn(entry, "lastTurn")) {
      globalCache<[number, number, FileEntry["lastTurn"]]>("last-turn-v5").set(entry.path, [entry.size, mtimeMs, entry.lastTurn]);
    }
    if (Object.hasOwn(entry, "pendingWakeup")) {
      globalCache<[number, number, FileEntry["pendingWakeup"]]>("wakeup-v2").set(entry.path, [entry.size, mtimeMs, entry.pendingWakeup]);
    }
    if (entry.root === "claude-projects" && entry.path.endsWith(".jsonl")) {
      globalCache<[number, number, Omit<PendingQuestion, "pid"> | null]>(QUESTION_CACHE_NAME)
        .set(entry.path, [entry.size, mtimeMs, persistedQuestionDraft(entry)]);
    }
  }
}

function readPersistedFileScanSnapshot(): FileScanSnapshot | undefined {
  try {
    const value = readJsonCache(statePath(FILE_SCAN_SNAPSHOT_FILE));
    // The persisted snapshot carries the cache schema: a snapshot written by a
    // build with different derivation semantics (pre-#406 lastTurn boundaries
    // opened by meta records) must not warm-start this one — the first cold
    // scan after an upgrade recomputes every boundary instead.
    if (
      !isRecord(value)
      || value.version !== FILE_SCAN_SNAPSHOT_VERSION
      || value.schemaVersion !== FILE_SCAN_CACHE_SCHEMA_VERSION
      || !isFileScanSnapshot(value.snapshot)
    ) return undefined;
    return value.snapshot;
  } catch {
    return undefined;
  }
}

function persistedFileScanRefreshedAt(): number {
  try {
    return fs.statSync(statePath(FILE_SCAN_SNAPSHOT_FILE)).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Reads the last completed catalog published by the Viewer process without
 * starting another filesystem scan. Background sidecars use this cross-process
 * seam so one container owns one full-corpus scan generation.
 */
export function persistedFileScanSnapshot(): FileScanSnapshot | undefined {
  return readPersistedFileScanSnapshot();
}

/** The generation a persisted snapshot holds, written beside it (#2072): the
    files projection worker reads the file whenever its turn comes, and a
    later scan may have replaced it by then, so the worker reports this pair
    back and the projection is dated by what it actually read. */
export type PersistedFileScanGeneration = { epoch: string; generation: number };

/** A worker may consume only the inventory generation the Viewer has published. */
export function completedFileScanDescriptor(): (PersistedFileScanGeneration & { snapshotFile: string }) | null {
  const slot = fileScanCache().get("") as FileScanCacheSlot | undefined;
  if (!slot?.snapshot || slot.schemaVersion !== FILE_SCAN_CACHE_SCHEMA_VERSION) return null;
  return { epoch: slot.epoch, generation: slot.snapshotGeneration, snapshotFile: statePath(FILE_SCAN_SNAPSHOT_FILE) };
}

function writePersistedFileScanSnapshot(snapshot: FileScanSnapshot, scanned: PersistedFileScanGeneration): void {
  return performanceSpans.sync("scanner.cache-persist", () => persistFileScanSnapshot(snapshot, scanned));
}

function persistFileScanSnapshot(snapshot: FileScanSnapshot, scanned: PersistedFileScanGeneration): void {
  let temporary: string | undefined;
  let operation = "create state directory";
  let target = statePath(FILE_SCAN_SNAPSHOT_FILE);
  try {
    const filename = statePath(FILE_SCAN_SNAPSHOT_FILE);
    target = filename;
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    temporary = path.join(path.dirname(filename), `.${path.basename(filename)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    operation = "write temporary snapshot";
    target = temporary;
    fs.writeFileSync(temporary, performanceSpans.sync("scanner.cache-encode", () => JSON.stringify({
      version: FILE_SCAN_SNAPSHOT_VERSION,
      schemaVersion: FILE_SCAN_CACHE_SCHEMA_VERSION,
      epoch: scanned.epoch,
      generation: scanned.generation,
      snapshot,
    })) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    fsyncPath(temporary);
    operation = "rename temporary snapshot";
    target = filename;
    fs.renameSync(temporary, filename);
    fsyncPath(path.dirname(filename));
    if (snapshot.complete) publishInventoryCatalog(snapshot.files);
  } catch (error) {
    if (temporary !== undefined) {
      try {
        fs.unlinkSync(temporary);
      } catch {
        // The write may have failed before the temp file was created.
      }
    }
    const now = Date.now();
    if (now - lastFileScanPersistenceDiagnosticAt >= FILE_SCAN_PERSISTENCE_DIAGNOSTIC_MS) {
      lastFileScanPersistenceDiagnosticAt = now;
      const detail = error instanceof Error ? `${error.message}${"code" in error && error.code ? ` (${String(error.code)})` : ""}` : String(error);
      console.error(`[files scan cache] ${operation} failed for ${target}: ${detail}; a later refresh will retry`);
    }
  }
}

function refreshPromise(value: unknown): Promise<FileScanSnapshot> | undefined {
  if (isRecord(value) && "promise" in value) return refreshPromise(value.promise);
  if (isRecord(value) && typeof value.then === "function") {
    return Promise.resolve(value as unknown as PromiseLike<FileScanSnapshot>);
  }
  return undefined;
}

function installFileScanRefresh(
  slot: FileScanCacheSlot,
  generation: number,
  promise: Promise<FileScanSnapshot>,
  resourcePromise: Promise<FileScanSnapshot> = promise,
  controller: AbortController = new AbortController(),
): FileScanRefresh {
  const refresh: FileScanRefresh = { generation, promise, resourcePromise, controller, subscribers: 0, settled: false };
  slot.refresh = refresh;
  const clear = () => {
    refresh.settled = true;
    if (slot.refresh === refresh) slot.refresh = undefined;
  };
  void promise.then(clear, clear);
  return refresh;
}

function installStagedFileScanRefresh(
  slot: FileScanCacheSlot,
  generation: number,
  start: (publish: (snapshot: FileScanSnapshot) => void, signal: AbortSignal) => Promise<FileScanSnapshot>,
): FileScanRefresh {
  const controller = new AbortController();
  let publishResource!: (snapshot: FileScanSnapshot) => void;
  let rejectResource!: (error: unknown) => void;
  let published = false;
  const resourcePromise = new Promise<FileScanSnapshot>((resolve, reject) => {
    publishResource = resolve;
    rejectResource = reject;
  });
  void resourcePromise.catch(() => {});
  const publish = (snapshot: FileScanSnapshot) => {
    if (published) return;
    published = true;
    publishResource(snapshot);
  };
  const promise = start(publish, controller.signal);
  void promise.then(publish, (error) => {
    if (!published) rejectResource(error);
  });
  return installFileScanRefresh(slot, generation, promise, resourcePromise, controller);
}

function scanAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  return new DOMException("file scan cancelled", "AbortError");
}

function waitForFileScanRefresh(
  refresh: FileScanRefresh,
  signal?: AbortSignal | null,
): Promise<FileScanSnapshot> {
  if (signal?.aborted) return Promise.reject(scanAbortError(signal.reason));
  refresh.subscribers += 1;
  return new Promise<FileScanSnapshot>((resolve, reject) => {
    let active = true;
    const release = () => {
      if (!active) return;
      active = false;
      signal?.removeEventListener("abort", onAbort);
      refresh.subscribers -= 1;
      if (refresh.subscribers === 0 && !refresh.settled) {
        refresh.controller.abort(scanAbortError());
      }
    };
    const onAbort = () => {
      release();
      reject(scanAbortError(signal?.reason));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    refresh.promise.then(
      (snapshot) => {
        if (!active) return;
        release();
        resolve(snapshot);
      },
      (error) => {
        if (!active) return;
        release();
        reject(error);
      },
    );
  });
}

function normalizeFileScanCacheSlot(value: unknown): FileScanCacheSlot {
  if (
    isRecord(value)
    && value.schemaVersion === FILE_SCAN_CACHE_SCHEMA_VERSION
    && Number.isSafeInteger(value.snapshotGeneration)
    && Number.isSafeInteger(value.requestedGeneration)
  ) {
    const slot = value as FileScanCacheSlot;
    /* A slot a build before #2072 created counts without a named epoch. */
    if (typeof slot.epoch !== "string") slot.epoch = newFileScanEpoch();
    // A hot-reloaded older bundle retained only the raw error. Its age and
    // generation are unknown; let a new scan establish a reportable outcome.
    if (slot.lastScanError && (!Number.isSafeInteger(slot.lastScanError.generation)
      || !Number.isFinite(slot.lastScanError.failedAt))) slot.lastScanError = undefined;
    const pending = refreshPromise(slot.refresh);
    if (pending && (!slot.refresh?.controller || !Number.isSafeInteger(slot.refresh.subscribers))) {
      installFileScanRefresh(slot, slot.refresh?.generation ?? 0, pending);
    }
    return measureFileScanSlot(slot);
  }

  const legacy = isRecord(value) ? value : {};
  const slot: FileScanCacheSlot = measureFileScanSlot({
    schemaVersion: FILE_SCAN_CACHE_SCHEMA_VERSION,
    epoch: newFileScanEpoch(),
    snapshot: isFileScanSnapshot(legacy.snapshot) ? legacy.snapshot : undefined,
    snapshotGeneration: 0,
    requestedGeneration: 0,
    refreshedAt: typeof legacy.refreshedAt === "number" && Number.isFinite(legacy.refreshedAt) ? legacy.refreshedAt : 0,
    completedAt: typeof legacy.completedAt === "number" && Number.isFinite(legacy.completedAt)
      ? legacy.completedAt
      : typeof legacy.refreshedAt === "number" && Number.isFinite(legacy.refreshedAt) ? legacy.refreshedAt : 0,
  });
  const pending = refreshPromise(legacy.refresh);
  if (pending) {
    const promise = pending.then((snapshot) => {
      if (!snapshot.complete) throw new FileScanIncompleteError();
      slot.snapshot = snapshot;
      slot.refreshedAt = Date.now();
      slot.completedAt = slot.refreshedAt;
      return snapshot;
    });
    installFileScanRefresh(slot, 0, promise);
  }
  return slot;
}

async function instrumentFileScan(
  slot: FileScanCacheSlot,
  generation: number,
  reason: FileScanReason,
  task: () => Promise<FileScanSnapshot>,
): Promise<FileScanSnapshot> {
  const startedAt = performance.now();
  try {
    const snapshot = await task();
    slot.lastScanError = undefined;
    slot.lastScan = { generation, reason, status: "complete", durationMs: performance.now() - startedAt };
    return snapshot;
  } catch (error) {
    // The final subscriber intentionally aborts a shared generation. That
    // cancellation is local to its readers and must not poison later reads
    // while a replacement generation is running.
    if (!isAbortError(error)) slot.lastScanError = { error, generation, failedAt: Date.now() };
    slot.lastScan = { generation, reason, status: "failed", durationMs: performance.now() - startedAt };
    throw error;
  }
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}

function fileScanRefreshPromise(
  slot: FileScanCacheSlot,
  generation: number,
  reason: FileScanReason,
  onResourceSnapshot?: (snapshot: FileScanSnapshot) => void,
  signal?: AbortSignal,
): Promise<FileScanSnapshot> {
  const fresh = slot.freshObservationGeneration !== undefined
    && generation >= slot.freshObservationGeneration;
  /* Ordinary and cold refreshes may adopt the process-wide in-flight scan
     generation (a controller usually started it); revision-, generation- and
     freshness-fenced refreshes require a scan started after their request and
     merge into the single trailing generation instead (#287). */
  const join = reason === "ordinary" || reason === "cold";
  return instrumentFileScan(slot, generation, reason, async () => {
    // Capture before scanning: a transcript born during this pass must remain
    // detectable on the next read, even if this pass did not discover it.
    const membership = await probeFileCatalogMembership(slot);
    let scanRunnerStarted = false;
    const snapshot = await coordinatedFileScan({
      fresh,
      trigger: reason,
      join,
      signal,
      onStart: () => {
        scanRunnerStarted = true;
        if (reason === "membership") slot.membershipRefreshStartedAt = Date.now();
      },
    }, (intent, generationSignal, metrics) => {
      return configuredFileScanRunner(intent, {
        persistIndex: canPersistFileScan(),
        ...(onResourceSnapshot ? { onResourceSnapshot, resourceBaseline: slot.snapshot } : {}),
      }, generationSignal, metrics);
    });
    if (!snapshot.complete) throw new FileScanIncompleteError();
    const membershipAfterScan = await probeFileCatalogMembership(slot);
    if (canPersistFileScan()) writePersistedFileScanSnapshot(snapshot, { epoch: slot.epoch, generation });
    slot.snapshot = snapshot;
    slot.snapshotGeneration = Math.max(slot.snapshotGeneration, generation);
    slot.refreshedAt = Date.now();
    slot.completedAt = slot.refreshedAt;
    /* A scan may have joined a generation whose directory listing finished
       before the first membership probe. Only bless the membership version
       both sides observed; otherwise the next completed reader schedules the
       bounded trailing pass that captures the change. */
    if (membership !== null && !catalogMembershipMatchesOpenCode(membership, snapshot.openCodeMembership)) {
      slot.membership = undefined;
    } else if (membership !== null && scanRunnerStarted && membershipAfterScan === membership) {
      slot.membership = membership;
    }
    if (fresh && slot.freshObservationGeneration !== undefined
      && generation >= slot.freshObservationGeneration) {
      slot.freshObservationGeneration = undefined;
    }
    return snapshot;
  });
}

function beginFileScanRefresh(
  slot: FileScanCacheSlot,
  generation: number,
  reason: FileScanReason,
): FileScanRefresh {
  const controller = new AbortController();
  const promise = fileScanRefreshPromise(slot, generation, reason, undefined, controller.signal);
  return installFileScanRefresh(slot, generation, promise, promise, controller);
}

function beginResourceFileScanRefresh(
  slot: FileScanCacheSlot,
  generation: number,
  reason: FileScanReason,
): FileScanRefresh {
  return installStagedFileScanRefresh(
    slot,
    generation,
    (publish, signal) => fileScanRefreshPromise(slot, generation, reason, publish, signal),
  );
}

function beginDeferredFileScanRefresh(slot: FileScanCacheSlot, generation: number): FileScanRefresh {
  let started = false;
  let canceled = false;
  const controller = new AbortController();
  const promise = new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
    started = true;
    if (controller.signal.aborted) throw scanAbortError(controller.signal.reason);
    if (canceled) {
      if (!slot.snapshot) throw new Error("deferred file scan canceled without a completed snapshot");
      return slot.snapshot;
    }
    return fileScanRefreshPromise(slot, generation, "ordinary", undefined, controller.signal);
  });
  const refresh = installFileScanRefresh(slot, generation, promise, promise, controller);
  refresh.cancelBeforeStart = () => {
    if (started) return false;
    canceled = true;
    return true;
  };
  return refresh;
}

function beginPinnedFileScanRefresh(
  slot: FileScanCacheSlot,
  generation: number,
  pinnedPath: string,
  reason: FileScanReason,
): FileScanRefresh {
  const controller = new AbortController();
  const fresh = slot.freshObservationGeneration !== undefined
    && generation >= slot.freshObservationGeneration;
  const promise = instrumentFileScan(slot, generation, reason, async () => {
    const membership = await probeFileCatalogMembership(slot);
    /* A pin changes the scan scope, so this generation never serves joiners'
       fences, never adopts a running scan, and never merges with other pending
       callers (their runners cannot reproduce the pin overlay); it still holds
       the process-wide single-generation lease through the coordinator (#287). */
    const pinnedSnapshot = await coordinatedFileScan({
      fresh, trigger: reason, join: false, exclusive: true, signal: controller.signal,
    }, (intent, signal, metrics) => configuredFileScanRunner(intent, {
      persistIndex: canPersistFileScan(),
      pin: pinnedPath,
    }, signal, metrics));
    if (!pinnedSnapshot.complete) throw new FileScanIncompleteError();
    const pinOverlayPaths = pinnedSnapshot.pinOverlayPaths ?? [];
    const overlayPathSet = new Set(pinOverlayPaths);
    const globalSnapshot = {
      files: pinnedSnapshot.files.filter((file) => !overlayPathSet.has(file.path)),
      projectCatalog: pinnedSnapshot.projectCatalog,
      complete: true,
    };
    slot.pinnedSnapshots ??= new MeasuredCache("pinned-snapshots", "scanner/scanCache");
    slot.pinnedSnapshots.delete(pinnedPath);
    slot.pinnedSnapshots.set(pinnedPath, {
      snapshot: {
        ...globalSnapshot,
        files: pinnedSnapshot.files,
      },
      ...(pinOverlayPaths.length ? { pinOverlayPaths } : {}),
      generation,
      refreshedAt: Date.now(),
    });
    while (slot.pinnedSnapshots.size > FILE_SCAN_PIN_CACHE_MAX) {
      const oldest = slot.pinnedSnapshots.keys().next().value;
      if (oldest === undefined) break;
      slot.pinnedSnapshots.delete(oldest);
      slot.pinnedGenerations?.delete(oldest);
    }
    if (canPersistFileScan()) writePersistedFileScanSnapshot(globalSnapshot, { epoch: slot.epoch, generation });
    slot.snapshot = globalSnapshot;
    slot.snapshotGeneration = Math.max(slot.snapshotGeneration, generation);
    slot.refreshedAt = Date.now();
    slot.completedAt = slot.refreshedAt;
    if (membership !== null) {
      slot.membership = catalogMembershipMatchesOpenCode(membership, pinnedSnapshot.openCodeMembership)
        ? membership : undefined;
    }
    if (fresh && slot.freshObservationGeneration !== undefined
      && generation >= slot.freshObservationGeneration) {
      slot.freshObservationGeneration = undefined;
    }
    return globalSnapshot;
  });
  return installFileScanRefresh(slot, generation, promise, promise, controller);
}

async function refreshThroughGeneration(
  slot: FileScanCacheSlot,
  requestedGeneration: number,
  pinnedPath?: string,
  reason: FileScanReason = "generation",
  signal?: AbortSignal | null,
): Promise<FileScanSnapshot> {
  while (
    !slot.snapshot
    || slot.snapshotGeneration < requestedGeneration
    || (pinnedPath !== undefined && (slot.pinnedSnapshots?.get(pinnedPath)?.generation ?? -1) < requestedGeneration)
  ) {
    if (!slot.refresh && fileScanPaused()) throw new FileScanIncompleteError();
    const refresh = slot.refresh ?? (pinnedPath
      ? beginPinnedFileScanRefresh(slot, requestedGeneration, pinnedPath, reason)
      : beginFileScanRefresh(slot, requestedGeneration, reason));
    await waitForFileScanRefresh(refresh, signal);
  }
  return slot.snapshot;
}

function cachedPinnedSnapshot(slot: FileScanCacheSlot, pinnedPath: string): PinnedFileScanSnapshot | undefined {
  const pinned = slot.pinnedSnapshots?.get(pinnedPath);
  if (!pinned) return undefined;
  slot.pinnedSnapshots!.delete(pinnedPath);
  slot.pinnedSnapshots!.set(pinnedPath, pinned);
  return pinned;
}

function completedScan(
  slot: FileScanCacheSlot,
  pinnedPath: string | undefined,
  targetGeneration: number,
  cacheStatus?: CachedFileScan["cacheStatus"],
  copySnapshot = true,
): CachedFileScan {
  const cloneStartedAt = performance.now();
  const warning = fileScanWarning();
  const diagnostic = warning ? { warning, cacheStatus: "stale" as const } : {};
  const pinned = pinnedPath ? cachedPinnedSnapshot(slot, pinnedPath) : undefined;
  if (pinned) {
    const value = {
      snapshot: pinned.snapshot,
      pinOverlayPaths: pinned.pinOverlayPaths,
      generation: pinned.generation,
      targetGeneration,
    };
    const completed = copySnapshot ? structuredClone(value) : {
      ...value,
      pinOverlayPaths: value.pinOverlayPaths?.slice(),
    };
    return {
      ...completed,
      epoch: slot.epoch,
      cacheStatus: cacheStatus ?? (completed.generation < targetGeneration ? "stale" : "hit"),
      ...diagnostic,
      requestCount: slot.requestCount ?? 0,
      cloneDurationMs: copySnapshot ? performance.now() - cloneStartedAt : 0,
      refreshedAt: pinned.refreshedAt,
      ...(slot.lastScan ? { lastScan: { ...slot.lastScan } } : {}),
    };
  }
  const snapshot = copySnapshot ? structuredClone(slot.snapshot!) : slot.snapshot!;
  return {
    snapshot,
    epoch: slot.epoch,
    generation: slot.snapshotGeneration,
    targetGeneration,
    cacheStatus: cacheStatus ?? (slot.snapshotGeneration < targetGeneration ? "stale" : "hit"),
    ...diagnostic,
    requestCount: slot.requestCount ?? 0,
    cloneDurationMs: copySnapshot ? performance.now() - cloneStartedAt : 0,
    refreshedAt: slot.completedAt ?? slot.refreshedAt,
    ...(slot.lastScan ? { lastScan: { ...slot.lastScan } } : {}),
  };
}

function resourceScan(
  slot: FileScanCacheSlot,
  snapshot: FileScanSnapshot,
  generation: number,
  targetGeneration: number,
): CachedFileScan {
  return {
    snapshot,
    epoch: slot.epoch,
    generation,
    targetGeneration,
    cacheStatus: "miss",
    requestCount: slot.requestCount ?? 0,
    cloneDurationMs: 0,
    refreshedAt: Date.now(),
    ...(slot.lastScan ? { lastScan: { ...slot.lastScan } } : {}),
  };
}

function nextGeneration(slot: FileScanCacheSlot): number {
  slot.requestedGeneration += 1;
  return slot.requestedGeneration;
}

function continueRefreshInBackground(refresh: Promise<FileScanSnapshot>): void {
  /* The response carries an incomplete target generation. Its client retries
     until a later scan completes, including after this attempt rejects. */
  void refresh.catch(() => undefined);
}

export class RetainedFileScanError extends Error {
  readonly generation: number;
  readonly failedAt: number;
  readonly ageMs: number;
  readonly refreshingGeneration?: number;

  constructor(failure: NonNullable<FileScanCacheSlot["lastScanError"]>, refreshingGeneration?: number) {
    const ageMs = Math.max(0, Date.now() - failure.failedAt);
    const detail = failure.error instanceof Error ? failure.error.message : String(failure.error);
    super(`file scan generation ${failure.generation} failed ${ageMs} ms ago${refreshingGeneration === undefined ? "" : `; refreshing generation ${refreshingGeneration}`}: ${detail}`, { cause: failure.error });
    this.name = "RetainedFileScanError";
    this.generation = failure.generation;
    this.failedAt = failure.failedAt;
    this.ageMs = ageMs;
    this.refreshingGeneration = refreshingGeneration;
  }
}

function deferFileScan(slot: FileScanCacheSlot, refresh?: FileScanRefresh): never {
  // Keep the shared generation alive independently of this caller. The
  // instrumented scan retains unexpected errors for the next read.
  if (refresh) continueRefreshInBackground(waitForFileScanRefresh(refresh));
  if (slot.lastScanError !== undefined && !isFileScanIncompleteError(slot.lastScanError.error)) {
    throw new RetainedFileScanError(slot.lastScanError, refresh?.generation);
  }
  throw new FileScanIncompleteError();
}

function rememberPinnedGeneration(slot: FileScanCacheSlot, pinnedPath: string, generation: number): number {
  slot.pinnedGenerations ??= new Map();
  const remembered = Math.max(slot.pinnedGenerations.get(pinnedPath) ?? -1, generation);
  slot.pinnedGenerations.delete(pinnedPath);
  slot.pinnedGenerations.set(pinnedPath, remembered);
  while (slot.pinnedGenerations.size > FILE_SCAN_PIN_CACHE_MAX) {
    const oldest = slot.pinnedGenerations.keys().next().value;
    if (oldest === undefined) break;
    slot.pinnedGenerations.delete(oldest);
  }
  return remembered;
}

function pinnedRefreshGeneration(slot: FileScanCacheSlot, pinnedPath: string): number {
  const pending = slot.pinnedGenerations?.get(pinnedPath);
  const completed = slot.pinnedSnapshots?.get(pinnedPath)?.generation ?? -1;
  if (pending !== undefined && pending > completed) return pending;
  return rememberPinnedGeneration(slot, pinnedPath, nextGeneration(slot));
}

function globalFileScanSlot(): FileScanCacheSlot {
  const key = "";
  const cache = fileScanCache();
  const cachedSlot = cache.get(key);
  if (cachedSlot === undefined) {
    const snapshot = readPersistedFileScanSnapshot();
    if (snapshot) primePersistedFileDerivations(snapshot);
    const slot: FileScanCacheSlot = measureFileScanSlot({
      schemaVersion: FILE_SCAN_CACHE_SCHEMA_VERSION,
      epoch: fileScanBootstrapEpoch(),
      snapshot,
      snapshotGeneration: 0,
      requestedGeneration: 0,
      refreshedAt: 0,
      completedAt: snapshot ? persistedFileScanRefreshedAt() : 0,
    });
    cache.set(key, slot);
    return slot;
  }

  const slot = normalizeFileScanCacheSlot(cachedSlot);
  cache.delete(key);
  cache.set(key, slot);
  return slot;
}

function probeFileCatalogMembership(slot: FileScanCacheSlot): Promise<string | null> {
  if (slot.membershipProbe) return slot.membershipProbe;
  const probe = testMembershipProbe
    ? testMembershipProbe()
    : import("./catalogMembership").then(module => module.fileCatalogMembership());
  slot.membershipProbe = probe;
  const clear = () => { if (slot.membershipProbe === probe) slot.membershipProbe = undefined; };
  void probe.then(clear, clear);
  return probe;
}

async function membershipFileScanRefresh(
  slot: FileScanCacheSlot, allowStale = false,
): Promise<FileScanRefresh | undefined> {
  const membership = await probeFileCatalogMembership(slot);
  if (membership === null || membership === slot.membership) return undefined;
  if (slot.refresh) return slot.refresh;
  if (fileScanPaused()) {
    if (allowStale) return undefined;
    throw new FileScanIncompleteError();
  }
  const generation = nextGeneration(slot);
  const now = Date.now();
  const delay = Math.max(0, FILE_SCAN_MEMBERSHIP_REFRESH_MS - (now - (slot.membershipRefreshStartedAt ?? 0)));
  const controller = new AbortController();
  const promise = new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(scanAbortError(controller.signal.reason));
    };
    const timer = setTimeout(() => {
      controller.signal.removeEventListener("abort", onAbort);
      resolve();
    }, delay);
    controller.signal.addEventListener("abort", onAbort, { once: true });
  }).then(() => fileScanRefreshPromise(slot, generation, "membership", undefined, controller.signal));
  const refresh = installFileScanRefresh(slot, generation, promise, promise, controller);
  // Browser reads serve their completed generation and retry the pending one.
  continueRefreshInBackground(waitForFileScanRefresh(refresh));
  return refresh;
}

async function waitForCatalogMembership(
  slot: FileScanCacheSlot,
  signal?: AbortSignal | null,
  allowStaleOnCap = true,
): Promise<"checked" | "retained"> {
  /* A read may first join work that started before a member appeared. Recheck
     once after that generation and allow one coalesced trailing scan so this
     read can return a catalog that covers its observed membership. After a
     known cap an eligible reader serves the retained generation at once; the
     shared retry runs on without it. */
  const retains = () => allowStaleOnCap && slot.snapshot !== undefined && fileScanWarning() !== undefined;
  for (let pass = 0; pass < 2; pass += 1) {
    const refresh = await membershipFileScanRefresh(slot, retains());
    if (!refresh) return "checked";
    if (retains()) {
      if (signal?.aborted) throw scanAbortError(signal.reason);
      continueRefreshInBackground(waitForFileScanRefresh(refresh));
      return "retained";
    }
    try {
      await waitForFileScanRefresh(refresh, signal);
    } catch (error) {
      if (retains() && !signal?.aborted && slot.lastScanError?.error === error) return "retained";
      throw error;
    }
  }
  return "checked";
}

/** The HTTP conversation catalog has the same discovery fence as files and
 * MCP snapshots. A test-injected catalog may deliberately have no filesystem
 * source; a null probe leaves it alone. True when the catalog covers the
 * membership this read observed.
 *
 * A full scan can outlast its reader: with `waitMs` the caller gets false at
 * that bound and serves the last completed catalog, while the shared scan runs
 * on for the next read. */
export async function refreshFileCatalogMembership({ waitMs }: { waitMs?: number } = {}): Promise<boolean> {
  // A failure after the bound belongs to the shared scan, which records it.
  return withinWait(reconcileFileCatalogMembership(), waitMs, false);
}

/** `work`, or `late` once `waitMs` has passed. The work itself runs on. */
async function withinWait<T>(work: Promise<T>, waitMs: number | undefined, late: T): Promise<T> {
  if (waitMs === undefined) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<T>(resolve => { timer = setTimeout(() => resolve(late), Math.max(0, waitMs)); });
  try {
    return await Promise.race([work, bound]);
  } finally {
    clearTimeout(timer);
    void work.catch(() => undefined);
  }
}

async function reconcileFileCatalogMembership(): Promise<boolean> {
  const slot = globalFileScanSlot();
  try {
    if (!slot.snapshot) {
      if (await probeFileCatalogMembership(slot) !== null) await completedFileScan();
      return true;
    }
    return await waitForCatalogMembership(slot) === "checked";
  } catch (error) {
    // A source can become unavailable between the membership probe and the
    // scan. The HTTP list may still serve its last completed catalog.
    if (!isFileScanIncompleteError(error)) throw error;
    return false;
  }
}

/** Returns an owned snapshot by default. A read-only projection may borrow the
    completed snapshot; it must copy it before any in-process enrichment.
    Publication replaces snapshots, so the returned generation keeps its data.

    `membershipWaitMs` bounds the wait for the directory probe. The probe stats
    every transcript directory, so on a busy main loop it takes as many turns as
    there are batches of directories: seconds for a large history. A reader that
    stops waiting gets the last completed catalog; the shared probe runs on and
    starts the scan the next read joins. */
export async function cachedFileScan(
  _selectedProject?: string,
  pinnedPath?: string,
  now = Date.now(),
  requiredRevision?: number,
  requiredGeneration?: number,
  options: { copySnapshot?: boolean; membershipWaitMs?: number } = {},
): Promise<CachedFileScan> {
  const slot = globalFileScanSlot();
  const complete = (pin: string | undefined, generation: number, status?: CachedFileScan["cacheStatus"]) =>
    completedScan(slot, pin, generation, status, options.copySnapshot !== false);
  slot.requestCount = (slot.requestCount ?? 0) + 1;
  /* A selected conversation that already belongs to the global snapshot needs
     no private scan scope. Treating every browser hash as exclusive serializes
     one full-corpus scan per open tab for the same revision. */
  const scanPinnedPath = pinnedPath && !slot.snapshot?.files.some((file) => file.path === pinnedPath)
    ? pinnedPath
    : undefined;
  const completedPinned = scanPinnedPath ? slot.pinnedSnapshots?.get(scanPinnedPath) : undefined;
  const hasCompletedScope = scanPinnedPath === undefined || completedPinned !== undefined;
  const scopeRefreshedAt = completedPinned?.refreshedAt ?? slot.refreshedAt;

  if (slot.snapshot && !fileScanPaused()) {
    const membershipRefresh = await withinWait(membershipFileScanRefresh(slot, true), options.membershipWaitMs, undefined);
    if (membershipRefresh) return complete(scanPinnedPath, membershipRefresh.generation);
  }
  // Another caller may have failed while the membership probe was pending.
  if (fileScanPaused()) {
    if (!slot.snapshot) throw new FileScanIncompleteError();
    // Reserve a single unsatisfied fence for polling clients, including pins.
    if (slot.requestedGeneration <= slot.snapshotGeneration) nextGeneration(slot);
    return complete(scanPinnedPath, slot.requestedGeneration, "stale");
  }

  /* Transcript appends can publish many runtime revisions during one full
     inventory scan. A completed scope remains authoritative for the existing
     fallback cadence, and an active scan absorbs newer revision noise. The log
     stream carries message bytes immediately; the next bounded inventory pass
     reconciles metadata without reserving an endless chain of full scans. */
  if (
    requiredRevision !== undefined
    && slot.snapshot
    && hasCompletedScope
    && (
      (slot.refresh !== undefined && slot.refresh.generation > (completedPinned?.generation ?? slot.snapshotGeneration))
      || ((slot.lastScan?.reason === "revision" || slot.lastScan?.reason === "membership")
        && now - scopeRefreshedAt < FILE_SCAN_ORDINARY_REFRESH_MS)
    )
  ) {
    const completedGeneration = completedPinned?.generation ?? slot.snapshotGeneration;
    return complete(
      scanPinnedPath,
      completedGeneration,
      slot.refresh ? "stale" : "hit",
    );
  }

  let targetGeneration = requiredGeneration !== undefined && requiredGeneration <= slot.requestedGeneration
    ? requiredGeneration
    : undefined;
  if (targetGeneration !== undefined) {
    if (scanPinnedPath) {
      targetGeneration = rememberPinnedGeneration(slot, scanPinnedPath, targetGeneration);
    }
  } else if (requiredRevision !== undefined) {
    let requestedGeneration: number;
    if (slot.forcedRevision === requiredRevision && slot.forcedGeneration !== undefined) {
      requestedGeneration = slot.forcedGeneration;
    } else {
      requestedGeneration = nextGeneration(slot);
      slot.forcedRevision = requiredRevision;
      slot.forcedGeneration = requestedGeneration;
    }
    targetGeneration = requestedGeneration;
    if (scanPinnedPath) {
      targetGeneration = rememberPinnedGeneration(slot, scanPinnedPath, requestedGeneration);
    }
    const refresh = refreshThroughGeneration(slot, targetGeneration, scanPinnedPath, "revision");
    const clearForcedGeneration = () => {
      if (slot.forcedGeneration === requestedGeneration) {
        slot.forcedRevision = undefined;
        slot.forcedGeneration = undefined;
      }
    };
    if (!slot.snapshot) {
      try {
        await refresh;
        return complete(scanPinnedPath, targetGeneration, "miss");
      } finally {
        clearForcedGeneration();
      }
    }
    void refresh.then(clearForcedGeneration, clearForcedGeneration);
  }

  if (targetGeneration !== undefined) {
    const refresh = refreshThroughGeneration(slot, targetGeneration, scanPinnedPath, "generation");
    const missesSnapshot = !slot.snapshot;
    if (missesSnapshot) await refresh;
    else continueRefreshInBackground(refresh);
    return complete(scanPinnedPath, targetGeneration, missesSnapshot ? "miss" : undefined);
  }

  /* A pin is an overlay on one global snapshot. The scanner marks every row
     outside the global cap, letting one scan publish both views. A completed
     snapshot serves while that shared refresh runs. */
  if (scanPinnedPath) {
    slot.pinnedSnapshots ??= new Map();
    const pinned = cachedPinnedSnapshot(slot, scanPinnedPath);
    if (pinned && now - pinned.refreshedAt < FILE_SCAN_FRESH_MS) {
      return complete(scanPinnedPath, pinned.generation);
    }
    targetGeneration = pinnedRefreshGeneration(slot, scanPinnedPath);
    const refresh = refreshThroughGeneration(slot, targetGeneration, scanPinnedPath, "pinned");
    const missesSnapshot = !slot.snapshot;
    if (missesSnapshot) await refresh;
    else continueRefreshInBackground(refresh);
    return complete(scanPinnedPath, targetGeneration, missesSnapshot ? "miss" : undefined);
  }

  if (!slot.snapshot) {
    targetGeneration = slot.refresh?.generation ?? nextGeneration(slot);
    const refresh = slot.refresh ?? beginFileScanRefresh(slot, targetGeneration, "cold");
    await waitForFileScanRefresh(refresh);
    return complete(undefined, targetGeneration, "miss");
  }

  if (slot.refresh) {
    targetGeneration = slot.refresh.generation;
  } else if (now - Math.max(slot.refreshedAt, slot.ordinaryRefreshRequestedAt ?? 0) >= FILE_SCAN_ORDINARY_REFRESH_MS) {
    targetGeneration = nextGeneration(slot);
    slot.ordinaryRefreshRequestedAt = now;
    beginDeferredFileScanRefresh(slot, targetGeneration);
  } else {
    targetGeneration = slot.snapshotGeneration;
  }
  return complete(undefined, targetGeneration);
}

/** Returns the latest completed global generation. A missing snapshot joins
    or starts the shared cold generation. Non-waiting callers keep that work
    alive in the background and receive a typed incomplete-inventory refusal. */
export async function completedFileScan(
  { revalidate = true, signal, wait = true, allowStaleOnCap = true }: {
    revalidate?: boolean; signal?: AbortSignal | null; wait?: boolean; allowStaleOnCap?: boolean;
  } = {},
): Promise<CachedFileScan> {
  if (signal?.aborted) throw scanAbortError(signal.reason);
  const slot = globalFileScanSlot();
  slot.requestCount = (slot.requestCount ?? 0) + 1;
  if (fileScanPaused()) {
    // A read-only reader keeps the last completed catalog through the pause.
    if (!wait && slot.snapshot && revalidate && fileScanWarning()) {
      if (!allowStaleOnCap) throw new FileScanIncompleteError();
      return completedScan(slot, undefined, slot.requestedGeneration, "stale");
    }
    if (!wait && (revalidate || !slot.snapshot)) return deferFileScan(slot);
    if (!slot.snapshot) throw new FileScanIncompleteError();
  }
  if (slot.snapshot) {
    if (revalidate) {
      if (wait) {
        if (await waitForCatalogMembership(slot, signal, allowStaleOnCap) === "retained") {
          return completedScan(slot, undefined, slot.requestedGeneration, "stale");
        }
      } else {
        const refresh = await membershipFileScanRefresh(slot);
        if (signal?.aborted) throw scanAbortError(signal.reason);
        // A completed inventory from before a new member appeared cannot
        // establish absence in the caller's observed catalog scope.
        if (refresh) {
          if (fileScanWarning()) {
            if (!allowStaleOnCap) throw new FileScanIncompleteError();
            return completedScan(slot, undefined, refresh.generation, "stale");
          }
          return deferFileScan(slot, refresh);
        }
      }
    }
    const now = Date.now();
    if (revalidate
      && !fileScanPaused()
      && !slot.refresh
      && now - Math.max(slot.refreshedAt, slot.ordinaryRefreshRequestedAt ?? 0) >= FILE_SCAN_ORDINARY_REFRESH_MS) {
      const targetGeneration = nextGeneration(slot);
      slot.ordinaryRefreshRequestedAt = now;
      beginDeferredFileScanRefresh(slot, targetGeneration);
    }
    return completedScan(slot, undefined, slot.snapshotGeneration);
  }

  const targetGeneration = slot.refresh?.generation ?? nextGeneration(slot);
  const refresh = slot.refresh ?? beginFileScanRefresh(slot, targetGeneration, "cold");
  if (!wait) return deferFileScan(slot, refresh);
  await waitForFileScanRefresh(refresh, signal);
  if (revalidate) await waitForCatalogMembership(slot, signal, allowStaleOnCap);
  return completedScan(slot, undefined, targetGeneration, "miss");
}

export function fileScanCacheStatus(): { inFlight: boolean; subscribers: number } {
  const refresh = globalFileScanSlot().refresh;
  return { inFlight: refresh !== undefined, subscribers: refresh?.subscribers ?? 0 };
}

/** The project catalog of the last completed (or persisted) scan, without
    starting one: null until a scan has completed. For a reader that only
    needs names and must never wait on a full-corpus scan. */
export function lastScannedProjectCatalog(): FileScanSnapshot["projectCatalog"] | null {
  return globalFileScanSlot().snapshot?.projectCatalog ?? null;
}

/* A name lookup peeks: an empty slot stays empty, so no message loads the
   stored snapshot. */
registerRetainedProjectCatalog(() => (fileScanCache().get("") as FileScanCacheSlot | undefined)?.snapshot?.projectCatalog ?? null);

/** The last completed scan's rows, uncloned and never starting a scan, for a
    reader on a clock that only reads them ("Asks you"). Null until a scan has
    completed. The rows are the cache's own: never mutate them. */
export function lastScannedFiles(): readonly FileScanSnapshot["files"][number][] | null {
  return globalFileScanSlot().snapshot?.files ?? null;
}

/** Returns metadata from a completed current generation. The first fresh
    caller reserves a generation beyond existing requests; concurrent fresh
    callers join that pending fence. Older work completes before the fence. */
export async function currentFileScan(
  { fresh = false, now = Date.now() }: { fresh?: boolean; now?: number } = {},
): Promise<CachedFileScan> {
  if (fresh) {
    if (fileScanPaused()) throw new FileScanIncompleteError();
    const slot = globalFileScanSlot();
    const targetGeneration = slot.freshObservationGeneration ?? nextGeneration(slot);
    slot.freshObservationGeneration = targetGeneration;
    await refreshThroughGeneration(slot, targetGeneration, undefined, "fresh");
    return completedScan(slot, undefined, targetGeneration);
  }

  const scan = await cachedFileScan(undefined, undefined, now);
  if (scan.generation >= scan.targetGeneration) return scan;

  const slot = globalFileScanSlot();
  await refreshThroughGeneration(slot, scan.targetGeneration, undefined, "current");
  return completedScan(slot, undefined, scan.targetGeneration);
}

/** Returns the fresh resource projection as soon as its file generation has
    current filesystem scope. The worker performs fresh ownership observation;
    sidebar enrichment continues through the completed-generation seam. */
export async function currentResourceFileScan(): Promise<CachedFileScan> {
  if (fileScanPaused()) throw new FileScanIncompleteError();
  const slot = globalFileScanSlot();
  slot.requestCount = (slot.requestCount ?? 0) + 1;
  let targetGeneration = slot.freshObservationGeneration;
  let requestedRefresh: FileScanRefresh | undefined;
  if (targetGeneration === undefined) {
    const pending = slot.refresh;
    if (pending?.cancelBeforeStart?.()) {
      targetGeneration = nextGeneration(slot);
      slot.freshObservationGeneration = targetGeneration;
      requestedRefresh = beginResourceFileScanRefresh(slot, targetGeneration, "fresh");
    } else if (pending) {
      targetGeneration = pending.generation;
    } else {
      targetGeneration = nextGeneration(slot);
      slot.freshObservationGeneration = targetGeneration;
    }
  }
  while (true) {
    const refresh = requestedRefresh ?? slot.refresh ?? beginResourceFileScanRefresh(slot, targetGeneration, "fresh");
    requestedRefresh = undefined;
    const snapshot = await refresh.resourcePromise;
    if (refresh.generation >= targetGeneration) {
      return resourceScan(slot, snapshot, refresh.generation, targetGeneration);
    }
    await waitForFileScanRefresh(refresh);
  }
}

export function resetFilesRouteCacheForTests(): void {
  const cache = fileScanCache();
  for (const value of cache.values()) {
    if (isRecord(value)) {
      value.snapshot = undefined;
      (value as FileScanCacheSlot).pinnedSnapshots?.clear();
    }
    const refresh = isRecord(value) && isRecord(value.refresh)
      ? value.refresh as unknown as Partial<FileScanRefresh>
      : undefined;
    refresh?.controller?.abort(scanAbortError());
  }
  cache.clear();
  fileScanCacheStore.__llvFilesBootstrapEpoch = undefined;
  /* The coordinator's single-generation lease lives on globalThis alongside
     this cache. A test that leaves a gated scan unfinished would otherwise
     wedge every later test's generations behind it. */
  resetFileScanCoordinatorForTests();
}
