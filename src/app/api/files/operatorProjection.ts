import { addBuildTiming, endQueueWait, type FilesTiming } from "@/lib/filesTiming";
import { runSeatSourceInWorker } from "@/lib/scanner/filesResponseWorker";
import { performanceSpans } from "@/lib/performanceSpans";
import { DeadlineExceededError } from "@/lib/deadline";
import { MeasuredCache } from "@/lib/cacheTelemetry";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { NextRequest } from "next/server";

import { agentRegistry } from "@/lib/agent/registry";
import { SEAT_DECISIONS_COLLECTION } from "@/lib/prototypeReview/seatRounds";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { ArchiveWorkerError, archiveWorkerFailure } from "@/lib/pipelines/archiveReader";
import { pipelineRegistryHealthAsync } from "@/lib/pipelines/store";
import { bridgeReportLogSignature } from "@/lib/bridge/store";
import { stateDir, statePath } from "@/lib/configDir";
import { isDiskFullError, noteStateCommit, noteStateDiskFull, stateWriteHealth, STATE_DISK_FULL_FLOOR_BYTES, type StateWriteHealth } from "@/lib/state/diskFull";
import { FILES_BUILT_HEADER, formatFilesBuilt, type FilesBuilt } from "@/lib/filesBuilt";
import { livenessWitnessHolds, newLivenessWitness, type LivenessWitness } from "@/lib/runtime/livenessWitness";
import { diffFilesBodies, FILES_DELTA_ACCEPT_HEADER, FILES_DELTA_BASE_HEADER } from "@/lib/filesDelta";
import { BOARD_PROTOCOL_HEADER, BOARD_SCOPE_HEADER } from "@/lib/boardDelta";
import { BoardEncoder, boardCursorScope } from "@/lib/boardEncoding";
import { BoardHistory } from "@/lib/boardHistory";
import { acceptsGzip, gzipBody } from "@/lib/http/gzipBody";
import { byteStream, gzipResponse, sizedJson } from "@/lib/http/gzipResponse";
import { readStateCollectionRevision, readStateCollectionRevisions, stateRevisionsOutside } from "@/lib/state/sqliteStateStore";
import { ensureEmptyTaskBoardVisibilityMigration } from "@/lib/tasks/boardVisibilityMigration";
import { markBoardViewed } from "@/lib/links/boardPresence";
import { linkedContextSignature } from "@/lib/links/linked";
import { freshness, listPresence } from "@/lib/view/presenceStore";
import { keysOwnerGate } from "@/lib/keys/access";
import { secretRequestNotices } from "@/lib/secretRequests/operatorRead";
import type { Locale } from "@/lib/i18n";
import type { SecretRequestNotice } from "@/lib/secretRequests/view";
import { buildFilesResponse, type FilesBuildTiming } from "./response";
import { cachedFileScan, completedFileScanDescriptor, fileScanBootstrapEpoch } from "@/lib/scanner/scanCache";
import { fileScanWarning } from "@/lib/scanner/fileScanPass";
import { readSummaryBootstrap, type SummaryBootstrap } from "@/lib/scanner/summaryBootstrap";
import { buildFilesResponseInWorker, filesResponseWorkerEnabled, seatAgendaInWorker } from "@/lib/scanner/filesResponseWorker";
import { createFilesProjectionQueue, FilesProjectionQueueError, type FilesProjectionBuildSample, type FilesProjectionQueue, type FilesProjectionQueueDiagnostics } from "./projectionQueue";


function generationHeader(request: Request, name: string): number | undefined {
  const value = request.headers.get(name);
  if (value === null || !/^\d+$/.test(value)) return undefined;
  const generation = Number(value);
  return Number.isSafeInteger(generation) ? generation : undefined;
}

type CachedScan = Awaited<ReturnType<typeof cachedFileScan>>;
type ProjectionRepresentation = FilesBuildTiming & {
  body: string;
  bytes?: number;
  /** The body as gzip, made once by the worker that built it and sent to every
      reader. A body made here compresses on the zlib pool at its first use. */
  gzip?: Uint8Array | Promise<Uint8Array>;
  gzipMs?: string;
  contentType: string;
  etag: string;
  timing: string;
  stateWrites?: StateWriteHealth;
  /** State-data health before this process overlays worker transport health. */
  stateDataWrites?: StateWriteHealth;
  delta?: { base: string; body: string };
  /** The state this body was built from, sent with it whenever it is served,
      a stale answer included (#2072). */
  built?: FilesBuilt;
  /** What the rows' activity was read from. */
  liveness?: LivenessWitness;
};
type ProjectionResult = {
  representation: ProjectionRepresentation;
  /** `coalesced`: the scope's body answers inside its registry rebuild floor.
      Every input but the registry's own counter matches it. */
  cacheStatus: "hit" | "joined" | "miss" | "stale" | "coalesced";
};
type CachedProjection = {
  key: string;
  representation: ProjectionRepresentation;
  /** The key without the registry revision and transaction count. */
  inputs?: string;
  /** Every input that has an identity; see `ProjectionKeys`. */
  reads?: string;
  /** When the build that produced this body settled, on the coalescing clock. */
  settledAt?: number;
};
// v3: decision notices retain their publishing source for form currency.
// v4: lane rows carry no stage prompts, specification or report provenance.
// Older bodies need rebuilding even when their stored data did not change.
const PERSISTED_PROJECTION_VERSION = 4;
type PersistedProjection = {
  version: typeof PERSISTED_PROJECTION_VERSION;
  bodyFile: string;
  contentType: string;
  etag: string;
  timing: string;
};

const PROJECTION_CACHE_MAX = 32;
/** Two full boards of the size seen on a busy install (about 84 MB each) fit,
    so a second open scope does not evict the first on every request. */
export const PROJECTION_CACHE_BYTES = 192 * 1024 * 1024;
const PROJECTION_STALE_WAIT_MS = 100;
/** How long a board read waits to learn whether a transcript appeared or left. */
const MEMBERSHIP_WAIT_MS = 100;
const PERSISTED_PROJECTION_META_FILE = "files-response-cache.json";
const PERSISTED_PROJECTION_BODY_PREFIX = "files-response-cache-";
const PERSISTED_PROJECTION_KEY_PREFIX = "persisted:";
const PROJECTION_STATE_FILES = [
  /* A state database fallback or a refused backup (#1870 slice 10) shows in
     `systemHealth.storage` on the next poll, not after some other store moves. */
  "storage-incidents.json",
] as const;
const projectionCacheStore = globalThis as typeof globalThis & {
  __llvFilesProjectionCache?: Map<string, CachedProjection>;
  __llvBoardHistory?: BoardHistory;
  __llvBoardEncoder?: BoardEncoder;
  __llvFilesProjectionInflight?: Map<string, Promise<ProjectionRepresentation>>;
  __llvFilesProjectionPersistenceTail?: Promise<void>;
  __llvFilesPersistedProjectionChecked?: boolean;
  __llvFilesProjectionSequence?: number;
  __llvFilesWriteRecovery?: { directory: string; since: string; revisions: Map<string, number | null> };
  __llvFilesWorkerWriteFailedSince?: string | null;
  __llvFilesProjectionWorkerTail?: Promise<void>;
  __llvFilesProjectionQueue?: FilesProjectionQueue;
  __llvFilesProjectionCoalescing?: FilesProjectionCoalescing | null;
};

/* Agents write the registry about 2.5 times a second, and its transaction
   count used to be part of every scope's key: each read after any write missed
   and rebuilt the whole board in the worker, back to back. An advance that
   moves only the registry is now served from the scope's body until a floor
   has passed since that body settled. Every other input (scan generation,
   stores, notices, write health) still rebuilds at once. */
export const FILES_PROJECTION_REGISTRY_FLOOR_VISIBLE_MS = 2_000;
export const FILES_PROJECTION_REGISTRY_FLOOR_IDLE_MS = 30_000;
export type FilesProjectionCoalescing = {
  now(): number;
  /** Whether the operator has a board view on screen right now. */
  viewVisible(now: number): boolean;
};
/** Who asked: a request names a browser or an agent; internal readers
    (needs-you, attention reconcile, the seat agenda) take the idle floor. */
type ProjectionReader = "request" | "internal";

const productionCoalescing: FilesProjectionCoalescing = {
  now: () => Date.now(),
  viewVisible: (now) => listPresence(now).some(session => session.visibility === "visible" && freshness(session, now) === "active"),
};

function projectionCoalescing(): FilesProjectionCoalescing | null {
  const configured = projectionCacheStore.__llvFilesProjectionCoalescing;
  if (configured !== undefined) return configured;
  /* Route tests read their own registry writes back at once; a test of the
     floor installs its clock below. */
  return process.env.NODE_ENV === "test" ? null : productionCoalescing;
}

/** Install a coalescing clock (or `null` for none); `undefined` restores the default. */
export function setFilesProjectionCoalescingForTests(coalescing: FilesProjectionCoalescing | null | undefined): void {
  projectionCacheStore.__llvFilesProjectionCoalescing = coalescing;
}

function registryRebuildFloorMs(coalescing: FilesProjectionCoalescing, reader: ProjectionReader, now: number): number {
  return reader === "request" && coalescing.viewVisible(now)
    ? FILES_PROJECTION_REGISTRY_FLOOR_VISIBLE_MS
    : FILES_PROJECTION_REGISTRY_FLOOR_IDLE_MS;
}

/** The scope's body when only the registry advanced since it settled, and the
    floor for this reader has not passed yet, or when nothing the body was
    built from moved at all.

    The second case is most registry writes: an agent's state journal and its
    metrics, and the revision every transaction rewrites. The body carries two
    of those counters, which no reader of the board uses, so while a view was
    open each one bought a rebuild of a board that had not changed. The body is
    kept only as long as the idle floor even then: a quota window that resets, a
    form whose timer runs out and an answer that turns 15 minutes old follow the
    clock, and a transcript no live host owns is probed only by a build. Those
    have no identity to compare, so the build every 30 s stays for them. */
function coalescedProjection(cached: CachedProjection | undefined, { inputs, reads }: ProjectionKeys, reader: ProjectionReader): ProjectionRepresentation | undefined {
  if (!cached || cached.inputs !== inputs || cached.settledAt === undefined) return undefined;
  if (projectionCacheStore.__llvFilesWorkerWriteFailedSince) return undefined;
  const coalescing = projectionCoalescing();
  if (!coalescing) return undefined;
  const now = coalescing.now();
  const age = now - cached.settledAt;
  if (age < registryRebuildFloorMs(coalescing, reader, now)) return cached.representation;
  return age < FILES_PROJECTION_REGISTRY_FLOOR_IDLE_MS && cached.reads === reads && livenessWitnessHolds(cached.representation.liveness)
    ? cached.representation : undefined;
}

/** The next build in this process's order, taken when a build reads the
    stores: a later build read later stores. */
function nextProjectionSequence(): number {
  projectionCacheStore.__llvFilesProjectionSequence = (projectionCacheStore.__llvFilesProjectionSequence ?? 0) + 1;
  return projectionCacheStore.__llvFilesProjectionSequence;
}

function projectionCache(): Map<string, CachedProjection> {
  projectionCacheStore.__llvFilesProjectionCache ??= new MeasuredCache("projections", "files/operatorProjection",
    value => heldBytes(value.representation), "encoded-json-and-gzip");
  return projectionCacheStore.__llvFilesProjectionCache;
}

/** What a held representation retains: its body and its gzip bytes. */
function heldBytes(representation: ProjectionRepresentation): number {
  const { gzip } = representation;
  return (representation.bytes ??= Buffer.byteLength(representation.body)) + (gzip instanceof Uint8Array ? gzip.byteLength : 0);
}

const encoder = new TextEncoder();

function gzipOf(representation: ProjectionRepresentation): Uint8Array | Promise<Uint8Array> {
  if (representation.gzip) return representation.gzip;
  const made = gzipBody(representation.body);
  representation.gzip = made;
  made.then(bytes => { representation.gzip = bytes; }, () => { representation.gzip = undefined; });
  return made;
}

function boardHistory(): BoardHistory {
  return projectionCacheStore.__llvBoardHistory ??= new BoardHistory();
}

function boardEncoder(): BoardEncoder {
  return projectionCacheStore.__llvBoardEncoder ??= new BoardEncoder();
}

function projectionInflight(): Map<string, Promise<ProjectionRepresentation>> {
  projectionCacheStore.__llvFilesProjectionInflight ??= new Map();
  return projectionCacheStore.__llvFilesProjectionInflight;
}

function stateFileSignature(filename: string): string {
  const pathname = statePath(filename);
  try {
    const stat = fs.statSync(pathname);
    return `${pathname}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return `${pathname}:missing`;
  }
}

/** Collection revisions advance only with committed data, including writes by
 * MCP/controller processes. Lease bookkeeping cannot clear a failed-write alert. */
function currentWriteHealth(observed?: StateWriteHealth): StateWriteHealth {
  const directory = stateDir();
  const dataHealth = stateWriteHealth(directory, observed);
  const transportSince = projectionCacheStore.__llvFilesWorkerWriteFailedSince;
  const health: StateWriteHealth = !dataHealth.since && transportSince
    ? { ...dataHealth, state: "disk-full", since: transportSince }
    : dataHealth;
  if (!health.since) {
    projectionCacheStore.__llvFilesWriteRecovery = undefined;
    return health;
  }
  try {
    const revisions = readStateCollectionRevisions(statePath("state.sqlite"),
      ["tasks", "flows", "pipelines", "workflows", "attention_dismissals", "reply_suggestions"]);
    const previous = projectionCacheStore.__llvFilesWriteRecovery;
    if (previous?.directory === directory && previous.since === health.since
      && [...revisions].some(([collection, revision]) => revision !== null && revision > (previous.revisions.get(collection) ?? 0))) {
      noteStateCommit();
      projectionCacheStore.__llvFilesWriteRecovery = undefined;
      projectionCacheStore.__llvFilesWorkerWriteFailedSince = undefined;
      return stateWriteHealth(directory);
    }
    projectionCacheStore.__llvFilesWriteRecovery = { directory, since: health.since, revisions };
  } catch {
    // A refused read proves no recovery. Retain the alert and cached fallback.
  }
  return health;
}

function filesystemExhausted(): boolean {
  const health = currentWriteHealth();
  return health.freeBytes !== null && health.freeBytes < STATE_DISK_FULL_FLOOR_BYTES;
}

/* A collection imports an absent legacy file as an empty collection at
   revision 0 (`importStateCollection`), and the first read that needs it is
   what imports it. Both sides of that import show the same rows, so they
   carry the same signature: otherwise the body built by the read that
   created the collection is already out of date for the identical read after
   it. A legacy file still waiting to be imported keeps its own signature. */
function hotStateSignature(collection: string, legacyFilename: string): string {
  const revision = readStateCollectionRevision(statePath("state.sqlite"), collection);
  if (revision !== null) return `${collection}:sqlite:${revision}`;
  return fs.existsSync(statePath(legacyFilename)) ? stateFileSignature(legacyFilename) : `${collection}:sqlite:0`;
}

function projectionBaseKey(
  scan: Pick<CachedScan, "generation" | "pinOverlayPaths">,
  pinnedPath: string | undefined,
): string {
  return createHash("sha1").update(JSON.stringify({
    projectionVersion: PERSISTED_PROJECTION_VERSION,
    pinnedPath: pinnedPath ?? null,
    // A full disk can change with no successful state write or scan revision.
    // Healthy free-byte fluctuations do not warrant rebuilding the projection.
    writes: (() => {
      const health = currentWriteHealth();
      return { state: health.state, since: health.since,
        freeMiB: health.state === "disk-full" && health.freeBytes !== null ? Math.floor(health.freeBytes / 1024 / 1024) : null };
    })(),
    /* `generation` is the immutable identity of the published snapshot.
       Re-stringifying every file row on every poll burns the request thread
       precisely while a new scan is being published. */
    generation: scan.generation,
    pinOverlayPaths: scan.pinOverlayPaths ?? [],
    stores: [
      ...PROJECTION_STATE_FILES.map(stateFileSignature),
      stateFileSignature("project-presentation.json"),
      hotStateSignature("project_aliases", "project-aliases.json"),
      hotStateSignature("project_curation", "project-curation.json"),
      hotStateSignature("worktree_map", "worktree-map.json"),
      hotStateSignature("session_titles", "session-titles.json"),
      hotStateSignature("tasks", "tasks.json"),
      hotStateSignature("flows", "flows.json"),
      hotStateSignature("pipelines", "pipelines.json"),
      hotStateSignature("pipelines_archive", "pipelines-archive.json"),
      hotStateSignature("workflows", "workflows.json"),
      /* A needs-you dismissal (or its undo) moves no scan and no other store,
         and the projection carries it onto its conversation's entries. */
      hotStateSignature("attention_dismissals", "attention-dismissals.json"),
      /* The orchestrator's open ask is derived from the bridge report log (issue
         #1168), so a report filed — or answered — between two identical scans
         has to invalidate the projection. Without it the ask would appear, and
         clear, only when some unrelated store happened to move. */
      bridgeReportLogSignature(),
      /* An operator message to the seat answers its open questions, and the
         moment it was admitted lives in the reply-suggestion store. */
      hotStateSignature("reply_suggestions", "reply-suggestions.json"),
      /* The orchestrators' own questions ride beside the tasks: a question
         asked or answered moves no other store. */
      `seat-decisions:${readStateCollectionRevision(statePath("state.sqlite"), SEAT_DECISIONS_COLLECTION) ?? 0}`,
      /* A tick switched off hands its project's routed asks back to the operator. */
      hotStateSignature("seat_tick_settings", "seat-tick-settings.json"),
      /* Who answers a worker's ask is the project's designated seat
         (docs/design/attention-auto-resolve.md): a rotation moves no scan. */
      hotStateSignature("orchestrator_seats", "orchestrator-seats.json"),
      /* A new ask ("Asks you") moves no scan and no other store. */
      hotStateSignature("operator_asks", "operator-asks.json"),
      /* The reaper's authorship evidence pins owner-touched workers and clears
         freshly scanned ones (#112). */
      hotStateSignature("reaper", "reaper-state.json"),
    ],
  })).digest("hex");
}

/* `agent` is a caller that presented a capability: its body leaves out what
   the board read may not show an agent (a task's prototype review), so it is
   never the operator's cached body, its ETag or a delta from either. */
function projectionScopeKey(
  pinnedPath: string | undefined,
  summary = false,
  agent = false,
  board = false,
  secrets = false,
): string {
  return JSON.stringify([pinnedPath ?? null, ...(summary ? ["summary"] : []), ...(agent ? ["agent"] : []),
    ...(board ? ["board-v2"] : []), ...(secrets ? ["owner-secret-requests"] : [])]);
}

/* Registry rows the operator expects to see at once, whatever the floor and
   whether or not the tab is visible: a held operator message and its delivery
   state (the "not confirmed" banner), a conversation appearing or changing
   (its turn, its generations, a migration), and the rows that place an agent
   under its lane. A change to any of them rebuilds at once. The churn that
   coalesces is agent state, metrics, entries' heartbeats, receipts and
   delivery owners. Decision forms, asks and reports live in the state stores
   and attention requests on /api/attention, so neither waits on this. */
export const FILES_PROJECTION_IMMEDIATE_REGISTRY_COLLECTIONS = [
  "heldDeliveries", "conversations", "conversationAliases", "migrationIntents", "memberships", "lineageEdges",
] as const;

/** Registry collections `buildFilesResponse` never reads; a test holds it to that. */
export const FILES_PROJECTION_UNREAD_REGISTRY_COLLECTIONS = ["agentStates", "agentStateJournal", "agentStateMetrics"] as const;

/** State collections the build never reads, of the ones that change while
    agents work; every other collection counts. A test holds the build to it. */
export const FILES_PROJECTION_UNREAD_STATE_COLLECTIONS = [
  "forge-app-connect", "lifecycle", "link_messages", "seat-channel", "seat-tick-v3", "seat_tick_runs", "send_failure_notices",
] as const;

/** `key` names every input of the body; `inputs` is the same without the
    registry's revision and transaction count, which coalesce (see above).
    `inputs` keeps the journal position of the immediate collections; a
    registry without a journal keeps its whole revision there and never
    coalesces. `reads` replaces the registry's own counter with the newest
    change to anything the body reads, and adds the stores the base key leaves
    out: a pull request link or a linked board joins a build, and forces none. */
type ProjectionKeys = { key: string; inputs: string; reads: string };

function projectionKeys(baseKey: string, suffix = ""): ProjectionKeys {
  const registry = agentRegistry();
  const registryDiagnostics = registry.storageDiagnostics();
  const registryPart = `${registryDiagnostics.revision ?? "json"}:${registryDiagnostics.transactionCount}`;
  const immediate = registry.latestChangeIn(FILES_PROJECTION_IMMEDIATE_REGISTRY_COLLECTIONS);
  const read = registry.latestChangeOutside(FILES_PROJECTION_UNREAD_REGISTRY_COLLECTIONS);
  const stores = [stateRevisionsOutside(statePath("state.sqlite"), FILES_PROJECTION_UNREAD_STATE_COLLECTIONS),
    linkedContextSignature(), stateFileSignature("operator-settings.json")].join("|");
  return {
    key: `${baseKey}:${registryPart}${suffix}`,
    inputs: `${baseKey}:${immediate === null ? `whole:${registryPart}` : `immediate:${immediate}`}${suffix}`,
    reads: `${baseKey}:${read === null ? `whole:${registryPart}` : `read:${read}`}:${stores}${suffix}`,
  };
}

/* Bounded and measured; see projectionQueue.ts. One queue per process, shared
   by every bundle that loads this module. */
export const FILES_PROJECTION_QUEUE_MAX_DEPTH = 16;
export const FILES_PROJECTION_QUEUE_MAX_WAIT_MS = 30_000;

function projectionQueue(): FilesProjectionQueue {
  projectionCacheStore.__llvFilesProjectionQueue ??= createFilesProjectionQueue({
    maxDepth: FILES_PROJECTION_QUEUE_MAX_DEPTH,
    maxWaitMs: FILES_PROJECTION_QUEUE_MAX_WAIT_MS,
    tail: {
      get: () => projectionCacheStore.__llvFilesProjectionWorkerTail,
      set: (tail) => { projectionCacheStore.__llvFilesProjectionWorkerTail = tail; },
    },
  });
  return projectionCacheStore.__llvFilesProjectionQueue;
}

export function filesProjectionQueueDiagnostics(): FilesProjectionQueueDiagnostics {
  return projectionQueue().diagnostics();
}

/** Every build this process finishes from now on, for the candidate gate. */
export function observeFilesProjectionBuilds(observer: (sample: FilesProjectionBuildSample) => void): () => void {
  return projectionQueue().observe(observer);
}

/** Resolves once every build queued so far, and any queued behind it while
    waiting, has finished, or after `timeoutMs`. */
export async function filesProjectionsSettled(timeoutMs = 30_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const tail = projectionCacheStore.__llvFilesProjectionWorkerTail;
    const remaining = deadline - performance.now();
    if (!tail || remaining <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([tail, new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); })]);
    if (timer) clearTimeout(timer);
    if (projectionCacheStore.__llvFilesProjectionWorkerTail === tail) return;
  }
}

function queueProjectionWorker(
  build: () => Promise<ProjectionRepresentation>,
): Promise<ProjectionRepresentation> {
  return projectionQueue().run(build);
}

async function projectionWithinBudget(
  promise: Promise<ProjectionRepresentation>,
  waitMs = PROJECTION_STALE_WAIT_MS,
): Promise<ProjectionRepresentation | undefined> {
  let timer: number | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, waitMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function rememberProjection(scopeKey: string, key: string, representation: ProjectionRepresentation, inputs?: string, reads?: string): void {
  const cache = projectionCache();
  cache.delete(scopeKey);
  // Measure the actual body at admission, including disk and worker replies.
  // The newest body is always kept, whatever its size: coalesced registry
  // advances answer from it, and a full board can exceed the whole budget.
  // Older scopes and their delta history leave first.
  representation.bytes = Buffer.byteLength(representation.body);
  let retained = heldBytes(representation);
  for (const { representation: held } of cache.values()) retained += heldBytes(held);
  const settledAt = inputs === undefined ? undefined : (projectionCoalescing() ?? productionCoalescing).now();
  cache.set(scopeKey, { key, representation, ...(inputs === undefined ? {} : { inputs, reads, settledAt }) });
  while (cache.size > PROJECTION_CACHE_MAX || (retained > PROJECTION_CACHE_BYTES && cache.size > 1)) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    retained -= heldBytes(cache.get(oldest)!.representation);
    cache.delete(oldest);
    boardHistory().forget(oldest);
  }
}

function validPersistedProjection(value: unknown): value is PersistedProjection {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return candidate.version === PERSISTED_PROJECTION_VERSION
    && typeof candidate.bodyFile === "string"
    && new RegExp(`^${PERSISTED_PROJECTION_BODY_PREFIX}[0-9a-f]{40}\\.json$`).test(candidate.bodyFile)
    && typeof candidate.contentType === "string"
    && typeof candidate.etag === "string"
    && /^"[0-9a-f]{40}"$/.test(candidate.etag)
    && typeof candidate.timing === "string";
}

function warmPersistedProjection(scopeKey: string, pinnedPath: string | undefined, epoch: string): void {
  if (pinnedPath || projectionCacheStore.__llvFilesPersistedProjectionChecked) return;
  projectionCacheStore.__llvFilesPersistedProjectionChecked = true;
  try {
    const metadata = JSON.parse(fs.readFileSync(statePath(PERSISTED_PROJECTION_META_FILE), "utf8")) as unknown;
    if (!validPersistedProjection(metadata)) return;
    const body = fs.readFileSync(statePath(metadata.bodyFile), "utf8");
    const etag = `"${createHash("sha1").update(body).digest("hex")}"`;
    if (etag !== metadata.etag) return;
    rememberProjection(scopeKey, `${PERSISTED_PROJECTION_KEY_PREFIX}${etag}`, {
      body,
      contentType: metadata.contentType,
      etag,
      timing: metadata.timing,
      /* Built by an earlier process, so before anything this one builds. */
      built: { epoch, generation: 0, sequence: 0 },
    });
  } catch {
    // A first run or interrupted cache write performs one live projection.
  }
}

async function persistProjection(representation: ProjectionRepresentation): Promise<void> {
  const digest = representation.etag.slice(1, -1);
  if (!/^[0-9a-f]{40}$/.test(digest)) return;
  const directory = statePath(".");
  const bodyFile = `${PERSISTED_PROJECTION_BODY_PREFIX}${digest}.json`;
  const bodyPath = statePath(bodyFile);
  const metaPath = statePath(PERSISTED_PROJECTION_META_FILE);
  const nonce = `${process.pid}-${Date.now()}`;
  const bodyTemporary = `${bodyPath}.${nonce}.tmp`;
  const metaTemporary = `${metaPath}.${nonce}.tmp`;
  let previousBodyFile: string | undefined;
  try {
    const previous = JSON.parse(await fs.promises.readFile(metaPath, "utf8")) as unknown;
    if (validPersistedProjection(previous)) previousBodyFile = previous.bodyFile;
  } catch {
    // The first completed projection has no predecessor.
  }
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.promises.writeFile(bodyTemporary, representation.body, { encoding: "utf8", mode: 0o600 });
  await fs.promises.rename(bodyTemporary, bodyPath);
  const metadata: PersistedProjection = {
    version: PERSISTED_PROJECTION_VERSION,
    bodyFile,
    contentType: representation.contentType,
    etag: representation.etag,
    timing: representation.timing,
  };
  await fs.promises.writeFile(metaTemporary, `${JSON.stringify(metadata)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.promises.rename(metaTemporary, metaPath);
  if (previousBodyFile && previousBodyFile !== bodyFile) {
    await fs.promises.rm(statePath(previousBodyFile), { force: true });
  }
}

function schedulePersistProjection(representation: ProjectionRepresentation): void {
  if (process.env.NODE_ENV === "test" && process.env.LLV_FILES_PROJECTION_PERSIST_FOR_TEST !== "1") return;
  const previous = projectionCacheStore.__llvFilesProjectionPersistenceTail ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(() => persistProjection(representation));
  projectionCacheStore.__llvFilesProjectionPersistenceTail = current;
  void current.catch((error) => {
    console.error("[files projection cache] persistence failed", error);
  });
}

// A joined reader waits only for the remaining part of a queued build.
type BuildWait = { queued?: number; dispatched?: number; reused?: boolean };
async function joinBuild(build: Promise<ProjectionRepresentation> & { wait?: BuildWait }, timing?: FilesTiming) {
  const job = build.wait;
  if (timing && job?.queued !== undefined) timing.wait = { job, start: performance.now() };
  try { return await build; }
  finally { if (timing) endQueueWait(timing, performance.now()); }
}

async function projectionFor(
  scopeKey: string,
  keys: ProjectionKeys,
  request: Request,
  scan: CachedScan,
  summary: boolean,
  board = false,
  notices?: SecretRequestNotice[],
  reader: ProjectionReader = "request",
  timing?: FilesTiming,
): Promise<ProjectionResult> {
  const { key, inputs } = keys;
  const cached = projectionCache().get(scopeKey);
  if (cached?.key === key && !projectionCacheStore.__llvFilesWorkerWriteFailedSince) return { representation: cached.representation, cacheStatus: "hit" };
  const coalesced = coalescedProjection(cached, keys, reader);
  if (coalesced) return { representation: coalesced, cacheStatus: "coalesced" };

  const current = projectionInflight().get(scopeKey);
  if (current) {
    if (cached) {
      return { representation: cached.representation, cacheStatus: "stale" };
    }
    return { representation: await joinBuild(current, timing), cacheStatus: "joined" };
  }

  const wait: BuildWait = {};
  const promise = (async () => {
    const headers = new Headers(request.headers);
    headers.delete("if-none-match");
    const previous = cached?.representation;
    const snapshot = { ...scan.snapshot, pinOverlayPaths: scan.pinOverlayPaths };
    const persistedSnapshot = statePath("files-scan-snapshot.json");
    const epoch = scan.epoch ?? "0";
    const inlineProjection = async (): Promise<ProjectionRepresentation> => {
      // The worker receives serialized data or reads its own file. Inline
      // enrichment instead needs an owned copy of the borrowed cache value.
      const cloneStartedAt = performance.now();
      const ownedSnapshot = performanceSpans.sync("files.clone", () => structuredClone(snapshot));
      scan.cloneDurationMs += performance.now() - cloneStartedAt;
      const built: FilesBuilt = { epoch, generation: scan.generation, sequence: nextProjectionSequence() };
      let encoded: ReturnType<BoardEncoder["encode"]> | undefined;
      const liveness = newLivenessWitness();
      const buildTiming: FilesBuildTiming = {};
      const response = await buildFilesResponse(new Request(request.url, { headers }), {
        liveness,
        buildTiming,
        listFilesWithProjectCatalog: async () => ownedSnapshot,
        secretRequestNotices: notices,
        ...(board ? { encode: (data: import("@/lib/types").FilesResponse) => {
          encoded = boardEncoder().encode(createHash("sha1").update(scopeKey).digest("hex"), epoch, data as unknown as Record<string, unknown>, Date.now(),
            previous ? { etag: previous.etag, readBody: () => previous.body } : undefined);
          return encoded;
        } } : {}),
      });
      return {
        ...buildTiming,
        body: await response.text(),
        contentType: response.headers.get("content-type") ?? "application/json",
        etag: response.headers.get("etag") ?? "",
        timing: response.headers.get("server-timing") ?? "",
        ...(encoded ? { delta: encoded.delta, stateWrites: encoded.stateWrites as StateWriteHealth, stateDataWrites: encoded.stateWrites as StateWriteHealth } : {}),
        built,
        liveness,
      };
    };
    let representation: ProjectionRepresentation;
    let cacheKey = key;
    let cacheInputs: string | undefined = inputs;
    let cacheReads: string | undefined = keys.reads;
    if (filesResponseWorkerEnabled() && !filesystemExhausted()) {
      try {
        wait.queued = performance.now();
        representation = await performanceSpans.wait("files.queue", () => queueProjectionWorker(async () => {
          wait.dispatched = performance.now();
          /* Superseded while it waited: the scope already holds a body built
             for this very input, so the queued build is discarded. */
          const settled = projectionCache().get(scopeKey);
          if (settled?.key === key && settled.representation !== cached?.representation) { wait.reused = true; return settled.representation; }
          /* The build order is taken as the build starts, where it reads the
             stores. The persisted snapshot is read by the worker when its turn
             comes, and a later scan may have replaced it by then: the file
             names its own generation and the worker reports it back, so the
             rows are dated by the scan they came from. A file this process
             never wrote holds the snapshot it warm-started from, which it
             counts as generation 0. */
          const sequence = nextProjectionSequence();
          const fromFile = !scan.pinOverlayPaths?.length && fs.existsSync(persistedSnapshot);
          const { snapshotRead, ...projected } = await performanceSpans.wait("files.worker", () => buildFilesResponseInWorker({
            type: "project",
            url: request.url,
            headers: [...headers.entries()],
            ...(notices ? { secretRequestNotices: notices } : {}),
            ...(fromFile ? { snapshotFile: persistedSnapshot } : { snapshot }),
            ...(board ? { boardEpoch: epoch } : {}),
            ...(summary ? { deltaScope: createHash("sha1").update(scopeKey).digest("hex") } : {}),
            ...(scopeKey === projectionScopeKey(undefined, true, false) ? { holdBoard: true as const } : {}),
          }, undefined, summary ? previous : undefined));
          // Result-file transport recovers independently of state-data writes.
          // The body may itself report a state write failure from the worker.
          projectionCacheStore.__llvFilesWorkerWriteFailedSince = undefined;
          const generation = !fromFile ? scan.generation : snapshotRead?.epoch === epoch ? snapshotRead.generation : 0;
          return { ...projected, built: { epoch, generation, sequence } };
        }));
      } catch (error) {
        wait.dispatched ??= error instanceof FilesProjectionQueueError && wait.queued !== undefined
          ? wait.queued + error.waitedMs : performance.now();
        if ((error instanceof FilesProjectionQueueError || error instanceof DeadlineExceededError) && cached) {
          /* The last representation stands until a build gets its turn, or
             until a build the worker could not finish is tried again. */
          wait.reused = true;
          return cached.representation;
        }
        if (!isDiskFullError(error)) throw error;
        // Classified state-store failures belong to state-data health. A raw
        // ENOSPC from result-file transport has its own recovery signal.
        if (/disk full, state writes failing|SQLITE_FULL|database or disk is full/i.test(String(error))) {
          noteStateDiskFull("files response worker state write");
        }
        projectionCacheStore.__llvFilesWorkerWriteFailedSince ??= new Date().toISOString();
        currentWriteHealth();
        // A full state filesystem cannot carry the worker result file. Use
        // the retained body, or compute it inline when this is a cold request.
        wait.reused = Boolean(cached);
        representation = cached?.representation ?? await inlineProjection();
        // A retained body still represents the input that built it.
        cacheKey = cached?.key ?? key;
        cacheInputs = cached ? cached.inputs : inputs;
        cacheReads = cached ? cached.reads : keys.reads;
      }
    } else {
      representation = await inlineProjection();
    }
    // An unchanged body comes back without a second compression.
    if (!representation.gzip && previous?.etag === representation.etag) representation.gzip = previous.gzip;
    representation = withCurrentWriteHealth(representation);
    if (summary && !board && previous && previous.etag !== representation.etag
      && representation.delta?.base !== previous.etag) representation.delta = {
      base: previous.etag,
      body: performanceSpans.sync("files.delta", () => diffFilesBodies(previous.body, representation.body, previous.etag, representation.etag)),
    };
    if (representation.delta) {
      boardHistory().record(scopeKey, representation.delta.base, representation.etag, representation.delta.body);
      /* The link holds the delta; the cached representation need not. */
      representation = { ...representation, delta: undefined };
    }
    rememberProjection(scopeKey, cacheKey, representation, cacheInputs, cacheReads);
    if (scopeKey === projectionScopeKey(undefined) && currentWriteHealth().state === "ok") {
      schedulePersistProjection(representation);
    }
    return representation;
  })();
  projectionInflight().set(scopeKey, Object.assign(promise, { wait }));
  void promise.catch(() => undefined).finally(() => {
    if (projectionInflight().get(scopeKey) === promise) projectionInflight().delete(scopeKey);
  });
  if (cached && (
    request.headers.has("if-none-match")
    || cached.key.startsWith(PERSISTED_PROJECTION_KEY_PREFIX)
  )) {
    return { representation: cached.representation, cacheStatus: "stale" };
  }
  if (timing && wait.queued !== undefined) timing.wait = { job: wait, start: wait.queued };
  try {
    const completed = cached ? await projectionWithinBudget(promise) : await promise;
    if (!completed) return { representation: cached!.representation, cacheStatus: "stale" };
    if (timing && !wait.reused) addBuildTiming(timing, completed);
    if (timing) timing.saved = !!wait.reused;
    return { representation: completed, cacheStatus: "miss" };
  } finally {
    if (timing) endQueueWait(timing, performance.now());
    if (!cached && projectionInflight().get(scopeKey) === promise) projectionInflight().delete(scopeKey);
  }
}

/** Health is an in-memory overlay, including cached/stale representations.
 * A worker result file is never a prerequisite for showing a full disk. */
function withCurrentWriteHealth(representation: ProjectionRepresentation): ProjectionRepresentation {
  let parsed: Record<string, unknown> | undefined;
  if (!representation.stateWrites) {
    parsed = JSON.parse(representation.body);
    const system = parsed!.systemHealth as { storage?: { writes?: StateWriteHealth } } | undefined;
    representation.stateWrites = system?.storage?.writes ?? { state: "ok", since: null, freeBytes: null };
    representation.stateDataWrites = representation.stateWrites;
  }
  const previous = representation.stateWrites;
  const writes = currentWriteHealth(representation.stateDataWrites);
  if (previous.state === writes.state && previous.since === writes.since
    && (writes.state === "ok" || previous.freeBytes === writes.freeBytes)) return representation;
  parsed ??= JSON.parse(representation.body);
  const system = parsed!.systemHealth as { storage?: { incidents?: unknown[] } } | undefined;
  parsed!.systemHealth = { ...system, storage: { incidents: [], ...system?.storage, writes } };
  const body = performanceSpans.sync("files.encode", () => JSON.stringify(parsed));
  return { ...representation, body, bytes: Buffer.byteLength(body), gzip: undefined, stateWrites: writes,
    etag: `"${createHash("sha1").update(body).digest("hex")}"`, delta: undefined };
}

function applyScanHeaders(response: Response, scan: CachedScan, projectionTiming?: string | null): void {
  response.headers.set("x-llv-files-generation", String(scan.generation));
  response.headers.set("x-llv-files-target-generation", String(scan.targetGeneration));
  response.headers.set("x-llv-files-cache", scan.cacheStatus);
  if (scan.warning) response.headers.set("x-llv-files-warning", scan.warning);
  response.headers.set("x-llv-files-cache-requests", String(scan.requestCount));
  const serverTiming = [`files-clone;dur=${scan.cloneDurationMs.toFixed(1)}`];
  if (scan.lastScan) {
    const failure = scan.lastScan.status === "failed" ? " failed" : "";
    serverTiming.push(`files-scan;dur=${scan.lastScan.durationMs.toFixed(1)};desc="${scan.lastScan.reason} generation ${scan.lastScan.generation}${failure}"`);
  }
  if (projectionTiming) serverTiming.push(projectionTiming);
  response.headers.set("server-timing", serverTiming.join(", "));
}

/** Visible-board heartbeat: no scanner, projection or state-store work. */
export function HEAD(request: Request): Response {
  markBoardViewed(new URL(request.url).searchParams.get("project")?.trim() || undefined);
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

export type AfterFilesResponse = (work: () => Promise<void>) => void;
const nextTurn: AfterFilesResponse = (work) => { setTimeout(() => { void work(); }, 0); };

/** A queue refusal for a scope with nothing to serve, as the HTTP answer. It
    carries no rows, ETag or build stamp, so the caller learns nothing about any
    scope; the client's own backoff asks again. Only this boundary converts it:
    `getFiles` keeps throwing for the board's internal preparation, which treats
    a throw as "not prepared yet". */
function projectionUnavailableResponse(request: Request, error: FilesProjectionQueueError | DeadlineExceededError): Response {
  const reason = error instanceof FilesProjectionQueueError ? error.reason : "build-timeout";
  const waitedMs = error instanceof FilesProjectionQueueError ? error.waitedMs : error.timeoutMs;
  const url = new URL(request.url);
  const diagnostics = filesProjectionQueueDiagnostics();
  const yesNo = (flag: boolean) => (flag ? "yes" : "no");
  /* The worker's bounded stderr tail travels only in this message. Next used to
     print it with the thrown error; the summary line below stays free of it. */
  if (error instanceof DeadlineExceededError) console.warn(`[files projection] deadline detail: ${error.message}`);
  console.warn(
    `[files projection] ${reason} for a scope with nothing to serve: waited ${Math.round(waitedMs)}ms; `
    + `waiting ${diagnostics.waiting}, expired ${diagnostics.expired}, refused ${diagnostics.refused}; `
    + `pinned ${yesNo(!!url.searchParams.get("path")?.trim())}, summary ${yesNo(url.searchParams.get("view") === "summary")}, `
    + `agent ${yesNo(request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER))}`,
  );
  const body = { error: "files projection unavailable", code: "files_projection_unavailable", reason };
  return sizedJson(Response.json(
    body,
    {
      status: 503,
      headers: {
        "cache-control": "no-store",
        "x-llv-files-projection-cache": "unavailable",
        "server-timing": `files-worker-queue;dur=${waitedMs.toFixed(1)};desc="${reason}"`,
      },
    },
  ), body);
}

export async function GET(request: Request, afterResponse: AfterFilesResponse = nextTurn, timing?: FilesTiming): Promise<Response> {
  const id = randomUUID();
  performanceSpans.request(id, new URL(request.url).searchParams.get("view") === "storage-health" ? "health" : "files");
  performanceSpans.event("http.dispatch", id);
  let failed = true;
  try {
    const response = await performanceSpans.correlate(id, () => withViewerOperation("files.get", async () => {
      try {
        return await getFiles(request, false, afterResponse, timing);
      } catch (error) {
        if (error instanceof FilesProjectionQueueError || error instanceof DeadlineExceededError) return projectionUnavailableResponse(request, error);
        throw error;
      }
    }));
    failed = false;
    return response;
  } finally {
    // This boundary means the Response is prepared. The framework owns the
    // later network write, so this record makes no claim about wire completion.
    performanceSpans.event("http.response-ready", id, 0, failed);
  }
}

type BoardBootstrap = {
  directory: string;
  read: Promise<SummaryBootstrap | null>;
  refining?: boolean;
};
const bootstrapStore = globalThis as typeof globalThis & { __llvBoardBootstrap?: BoardBootstrap };

function boardBootstrap(): BoardBootstrap {
  const directory = stateDir();
  if (bootstrapStore.__llvBoardBootstrap?.directory !== directory) {
    bootstrapStore.__llvBoardBootstrap = { directory, read: readSummaryBootstrap(directory) };
  }
  return bootstrapStore.__llvBoardBootstrap;
}

/** Read the saved bytes, or warm a missing artifact in the owning release's
 * fenced background startup. The first board request can read on demand. */
export async function prepareBoardSummary(buildIfMissing = false): Promise<void> {
  const saved = await boardBootstrap().read;
  if (!buildIfMissing) return;
  if (saved && currentWriteHealth().state === "ok") return;
  const response = await getFiles(new Request("http://localhost/api/files?view=summary"), true);
  await response.body?.cancel();
}

async function bootstrapResponse(request: Request, afterResponse: AfterFilesResponse): Promise<Response | null> {
  const scope = projectionScopeKey(undefined, true, false);
  const own = projectionScopeKey(undefined, true, false, request.headers.get(BOARD_PROTOCOL_HEADER) === "2");
  const built = () => projectionCache().has(scope) || projectionCache().has(own);
  if (built()) return null;
  const bootstrap = boardBootstrap();
  const saved = await bootstrap.read;
  // A normal read may have completed while validation was awaiting disk.
  if (!saved || built() || currentWriteHealth().state !== "ok") return null;
  if (!bootstrap.refining) {
    bootstrap.refining = true;
    afterResponse(async () => {
      try {
        const response = await getFiles(new Request("http://localhost/api/files?view=summary"), true);
        await response.body?.cancel();
        // The normal cache owns subsequent responses. Drop the extra byte copies.
        bootstrap.read = Promise.resolve(null);
      } catch {
        bootstrap.refining = false;
        console.warn("[board bootstrap] refinement failed; next read will retry");
      }
    });
  }
  const headers = {
    "content-type": "application/json",
    "cache-control": "no-store",
    etag: saved.etag,
    vary: `accept-encoding, ${FILES_DELTA_ACCEPT_HEADER}`,
    "x-llv-files-projection-cache": "bootstrap",
    "x-llv-files-cache": "stale",
    ...(fileScanWarning() ? { "x-llv-files-warning": fileScanWarning()! } : {}),
    "x-llv-files-generation": "0",
    "x-llv-files-target-generation": "1",
    [FILES_BUILT_HEADER]: formatFilesBuilt({ epoch: fileScanBootstrapEpoch(), generation: 0, sequence: 0 }),
    "server-timing": 'files-bootstrap;dur=0;desc="persisted summary; refinement pending"',
  };
  return acceptsGzip(request) ? gzipResponse(saved.gzip, () => saved.body, headers) : new Response(byteStream(() => saved.body), { headers });
}

async function getFiles(request: Request, skipBootstrap = false, afterResponse: AfterFilesResponse = nextTurn, timing?: FilesTiming): Promise<Response> {
  const requiredRevision = generationHeader(request, "x-llv-files-revision");
  const requiredGeneration = generationHeader(request, "x-llv-files-generation");
  const url = new URL(request.url);
  // This live health poll must work while writes and durable events are refused.
  // Return before presence, scans, migrations and projection-worker transport.
  if (url.searchParams.get("view") === "storage-health") {
    // A dead archive worker leaves the registry unread (null). Report it here;
    // unreadable rows still refuse the whole answer.
    const registryIssues = await withViewerOperation("files.health", pipelineRegistryHealthAsync)
      .catch(error => { if (error instanceof ArchiveWorkerError) return null; throw error; });
    const archiveWorker = archiveWorkerFailure();
    return Response.json({ ...currentWriteHealth(), registryIssues, ...(archiveWorker ? { archiveWorker } : {}) }, { headers: { "Cache-Control": "no-store" } });
  }
  const browser = request instanceof NextRequest ? request : new NextRequest(request.url, { headers: request.headers });
  const notices = skipBootstrap || keysOwnerGate(browser) ? undefined : await secretRequestNotices();
  const hasNotices = Boolean(notices?.length);
  const vary = `accept-encoding, cookie, authorization, sec-fetch-site, ${FILES_DELTA_ACCEPT_HEADER}, ${BOARD_PROTOCOL_HEADER}`;
  const selectedProject = url.searchParams.get("project")?.trim() || undefined;
  markBoardViewed(selectedProject);
  const pinnedPath = url.searchParams.get("path")?.trim() || undefined;
  if (!skipBootstrap && !hasNotices && url.searchParams.get("view") === "summary" && !pinnedPath
    && !request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)
    && requiredRevision === undefined && requiredGeneration === undefined) {
    const response = await bootstrapResponse(request, afterResponse);
    if (response) {
      if (timing) timing.saved = true;
      return response;
    }
  }
  const scanStart = performance.now();
  const scan = await performanceSpans.wait("files.scan", () => cachedFileScan(
    selectedProject,
    pinnedPath,
    Date.now(),
    requiredRevision,
    requiredGeneration,
    { copySnapshot: false, membershipWaitMs: MEMBERSHIP_WAIT_MS },
  ));

  if (timing) timing.storesMs = performance.now() - scanStart;

  /* One-time, in the long-lived server process rather than in the per-request
     response worker: the guard there would be re-armed on every spawn, and the
     board must not pay a task-file transaction per poll. It runs here, after
     the scan and before the projection that reads the tasks, because what it
     decides is membership — which task still holds a conversation THIS BOARD
     carries — and only the scan can answer that. A partial scan is not an
     answer: it would report a conversation as gone because it had not been
     reached yet, so an incomplete one defers to the next request. */
  if (scan.snapshot.complete && currentWriteHealth().state === "ok") ensureEmptyTaskBoardVisibilityMigration(scan.snapshot.files);

  /* Completion retries already hold the last successful representation. While
     its requested scan is still running, rebuilding the multi-store projection
     only delays that scan and can form a self-sustaining retry storm. */
  const previousEtag = request.headers.get("if-none-match");
  const summary = url.searchParams.get("view") === "summary";
  const agent = request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER);
  const boardAsked = summary && request.headers.get(BOARD_PROTOCOL_HEADER) === "2";
  const scopeKey = performanceSpans.sync("files.key", () => projectionScopeKey(pinnedPath, summary, agent, boardAsked, hasNotices));
  const waiting = projectionCache().get(scopeKey)?.representation;
  if (!hasNotices && requiredGeneration !== undefined && scan.generation < scan.targetGeneration && previousEtag
    && currentWriteHealth().state === "ok" && waiting && withCurrentWriteHealth(waiting).etag === previousEtag) {
    const response = new Response(null, {
      status: 304,
      headers: {
        ETag: previousEtag,
        ...(boardAsked ? { [BOARD_PROTOCOL_HEADER]: "2" } : {}),
        vary,
        "server-timing": `files-generation-wait;dur=0.0;desc="generation ${scan.generation} of ${scan.targetGeneration}"`,
      },
    });
    if (timing) timing.saved = true;
    applyScanHeaders(response, scan, response.headers.get("server-timing"));
    return response;
  }

  const baseKey = performanceSpans.sync("files.key", () => projectionBaseKey(scan, pinnedPath));
  const keys = projectionKeys(baseKey, hasNotices ? `:${JSON.stringify(notices)}` : "");
  /* The persisted body is the operator's. */
  if (!summary && !agent && !hasNotices) warmPersistedProjection(scopeKey, pinnedPath, scan.epoch ?? "0");
  const cached = projectionCache().get(scopeKey)?.representation;
  /* The startup readers build the operator's plain board first, which ends the
     saved copy's turn, and a browser's first board-protocol read then waited for
     a second whole build. It gets the plain board instead, marked stale, while
     its own is built after the answer; its completion read names a generation
     and waits for that build. A plain build still running is joined: a second
     one would only queue behind it. With none running nothing may yield here,
     or the startup build takes this read's turn in the queue. */
  const plainScope = projectionScopeKey(undefined, true, false);
  const first = scopeKey === projectionScopeKey(undefined, true, false, true) && requiredRevision === undefined && requiredGeneration === undefined;
  const ownCold = () => first && !projectionCache().has(scopeKey);
  const running = ownCold() && !projectionCache().has(plainScope) ? projectionInflight().get(plainScope) : undefined;
  if (running) await joinBuild(running, timing).catch(() => undefined);
  const meanwhile = ownCold() && currentWriteHealth().state === "ok" ? projectionCache().get(plainScope)?.representation : undefined;
  // The plain body carries no board marker, so the answer must not claim one.
  const board = boardAsked && !meanwhile;
  const projected: ProjectionResult = meanwhile || (filesystemExhausted() && cached)
    ? { representation: (meanwhile ?? cached)!, cacheStatus: "stale" }
    : await projectionFor(scopeKey, keys, request, scan, summary, board, hasNotices ? notices : undefined, "request", timing);
  if (timing && projected.cacheStatus !== "miss") timing.saved = projected.cacheStatus !== "joined";
  if (meanwhile) afterResponse(async () => {
    await projectionFor(scopeKey, keys, request, scan, true, true).catch(() => undefined);
  });
  if (hasNotices) {
    const refusal = keysOwnerGate(browser);
    if (refusal) return refusal;
  }
  const refreshed = withCurrentWriteHealth(projected.representation);
  if (refreshed.etag !== projected.representation.etag && summary && !boardAsked) boardHistory().record(scopeKey,
    projected.representation.etag, refreshed.etag,
    diffFilesBodies(projected.representation.body, refreshed.body, projected.representation.etag, refreshed.etag));
  projected.representation = refreshed;
  const notModified = request.headers.get("if-none-match") === projected.representation.etag;
  const projectionTiming = [
    projected.representation.timing,
    `files-projection-cache;dur=0.0;desc="${projected.cacheStatus}"`,
  ].filter(Boolean).join(", ");
  const headers: Record<string, string> = {
    ETag: projected.representation.etag,
    ...(notModified ? {} : { "content-type": projected.representation.contentType }),
    "x-llv-files-projection-cache": projected.cacheStatus,
    vary,
    ...(board ? { [BOARD_PROTOCOL_HEADER]: "2" } : {}),
    /* The live scan's generation goes out as `x-llv-files-generation`; this
       is the one the body was built from, older when the answer is stale. */
    ...(projected.representation.built ? { [FILES_BUILT_HEADER]: formatFilesBuilt(projected.representation.built) } : {}),
  };
  let body: string | null = null;
  let gzip: Uint8Array | undefined;
  const fullBytes = projected.representation.bytes ??= Buffer.byteLength(projected.representation.body);
  if (!notModified) {
    /* A client that certified an earlier representation of this scope, and
       says it can apply a delta, gets the rows that changed since (#1994). */
    const base = request.headers.get("if-none-match");
    const result = base && summary && request.headers.get(FILES_DELTA_ACCEPT_HEADER) === "1"
      ? boardHistory().answer(scopeKey, base, projected.representation.etag, fullBytes, Date.now(), board ? 0.1 : 0.25)
      : undefined;
    const delta = result?.answer;
    if (delta && base) {
      headers[FILES_DELTA_BASE_HEADER] = base;
      body = delta.body;
    } else {
      body = projected.representation.body;
      if (board) {
        const cursorScope = request.headers.get(BOARD_SCOPE_HEADER);
        const currentScope = boardCursorScope(scan.epoch ?? "0", createHash("sha1").update(scopeKey).digest("hex"));
        headers["x-llv-board-reset"] = cursorScope && cursorScope !== currentScope
          ? cursorScope.split(".")[0] !== currentScope.split(".")[0] ? "epoch" : "scope"
          : result?.reason ?? (base ? "unsupported" : "cold");
      }
      if (acceptsGzip(request) && fullBytes >= 1024) {
        const compressing = performance.now();
        const compressed = gzipOf(projected.representation);
        gzip = await compressed;
        if (timing && compressed instanceof Promise) timing.gzipMs = (timing.gzipMs ?? 0) + performance.now() - compressing;
        const refusal = hasNotices ? keysOwnerGate(browser) : null;
        if (refusal) return refusal;
      }
    }
    headers["cache-control"] = "no-store";
  }
  headers["x-llv-files-bytes"] = String(body === null ? 0 : body === projected.representation.body ? fullBytes : Buffer.byteLength(body));
  const response = gzip ? gzipResponse(gzip, () => encoder.encode(projected.representation.body), headers) : new Response(body as BodyInit | null, {
    status: notModified ? 304 : 200,
    headers,
  });
  applyScanHeaders(response, scan, projectionTiming);
  return response;
}

/** The operator's summary representation, sharing the poll's scan and cache.
    Internal reads neither mark presence nor run the board migration. */
async function operatorBoardBody(signal?: AbortSignal): Promise<{ body: string; etag: string }> {
  signal?.throwIfAborted();
  const request = new Request("http://localhost/api/files?view=summary");
  const scan = await cachedFileScan(undefined, undefined, Date.now(), undefined, undefined, { copySnapshot: false });
  signal?.throwIfAborted();
  const scope = projectionScopeKey(undefined, true, false);
  const cached = projectionCache().get(scope)?.representation;
  const projected = filesystemExhausted() && cached ? { representation: cached } : await projectionFor(scope, projectionKeys(projectionBaseKey(scan, undefined)), request, scan, true, false, undefined, "internal");
  return { body: projected.representation.body, etag: projected.representation.etag };
}


export async function operatorBoardRepresentation(signal?: AbortSignal): Promise<import("@/lib/attention/needsYouRead").NeedsYouBody> {
  const { body } = await operatorBoardBody(signal);
  signal?.throwIfAborted();
  return JSON.parse(body);
}

/** The exact panel representation, decoded and reduced outside the Viewer. */
export async function operatorSeatAgenda(project: string, seatConversationId?: string, pauses?: import("@/lib/attention/seatAgenda").SeatAgendaPauses): Promise<import("@/lib/monitor/types").SeatTickAgendaInput> {
  const { body, etag } = await operatorBoardBody();
  return seatAgendaInWorker(body, project, Date.now() / 1000, undefined, seatConversationId, pauses,
    { scope: createHash("sha1").update(projectionScopeKey(undefined, true, false)).digest("hex"), etag });
}

/** Only a prepared global operator board can answer this optional read.
    No scan, new catalog build or per-project cache on the request path. */
export async function operatorPhoneCards(project: string, status: string, lang: Locale, projects?: readonly string[]): Promise<string | null> {
  if (!project || project.length > 1024 || (status !== "inbox" && status !== "assigned" && status !== "blocked" && status !== "done")) return null;
  const scope = projectionScopeKey(undefined, true, false);
  const cached = projectionCache().get(scope);
  if (!cached) return null;
  // A v2 refresh doesn't rebuild the plain scope. Check its scan and store
  // revisions directly, including writes while the worker was answering.
  const current = () => {
    const scan = completedFileScanDescriptor();
    const built = cached.representation.built;
    return scan && built && scan.epoch === built.epoch && scan.generation === built.generation
      && projectionCache().get(scope) === cached && cached.key.startsWith(projectionBaseKey(scan, undefined) + ":");
  };
  if (!current()) return null;
  const boardScope = createHash("sha1").update(scope).digest("hex");
  try {
    const response = await performanceSpans.wait("files.phone-cards", () => runSeatSourceInWorker({ type: "phone-cards", boardScope, etag: cached.representation.etag, project, projects, status, lang }));
    return response.body === "null" || !current() ? null : response.body;
  } catch { return null; }
}
