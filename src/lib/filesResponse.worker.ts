import { DeadlineExceededError } from "@/lib/deadline";
import { stateLockDeferral } from "@/lib/state/lockWait";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { buildFilesResponse, type FilesBuildTiming } from "@/app/api/files/response";
import { writeSummaryBootstrap } from "@/lib/scanner/summaryBootstrap";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { stateDir, statePath } from "@/lib/configDir";
import { projectAliasSnapshot, withProjectAliasSnapshot } from "@/lib/projects/aliases";
import { DELTA_BASE_LIMITS, DeltaBases, HeldBoard, deltaBaseOfBody, encodeFilesBody, parseDeltaBase, type DeltaBase } from "@/lib/filesDeltaBase";
import { BoardEncoder } from "@/lib/boardEncoding";
import { gzipBody } from "@/lib/http/gzipBody";
import { dropHandover, isHandoverFile, writeHandover, writeHandoverSync } from "@/lib/scanner/filesResponseHandover";
import type { FilesResponseWorkerRequest, SeatSourceWorkerRequest } from "@/lib/scanner/filesResponseWorker";
import type { StateWriteHealth } from "@/lib/state/diskFull";
import type { FilesResponse } from "@/lib/types";
import { newLivenessWitness } from "@/lib/runtime/livenessWitness";
import { cacheSizes } from "@/lib/cacheTelemetry";

/** One request frame. A whole snapshot can ride inline, so the bound is large. */
const FRAME_MAX_BYTES = 8 * 1024 * 1024;

/* stdout is the protocol channel now that this process answers many requests
   instead of exiting after one, so a stray `console.log` from anything the
   projection loads would land in the middle of a frame. Ordinary logging goes
   to stderr, which the parent already keeps as failure detail. */
const logToStderr = (...values: unknown[]): void => {
  process.stderr.write(`${values.map((value) => (typeof value === "string" ? value : String(value))).join(" ")}\n`);
};
console.log = logToStderr;
console.info = logToStderr;
console.debug = logToStderr;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function workerRequest(value: unknown): FilesResponseWorkerRequest | SeatSourceWorkerRequest | null {
  if (record(value) && value.type === "lifecycle" && record(value.read) && Array.isArray(value.read.deployments)
    && (value.read.mode === "refresh" || (value.read.mode === "query" && record(value.read.query))
      || (value.read.mode === "digest" && record(value.read.request) && typeof value.read.request.subscriberId === "string"))) {
    return value as unknown as SeatSourceWorkerRequest;
  }
  if (record(value) && value.type === "seat-liveness" && record(value.query)
    && record(value.scan) && typeof value.scan.snapshotFile === "string" && typeof value.scan.epoch === "string" && Number.isInteger(value.scan.generation)
    && typeof value.query.stallAfterMs === "number" && Number.isFinite(value.query.stallAfterMs)
    && Number.isInteger(value.query.limit) && (value.query.limit as number) >= 1 && (value.query.limit as number) <= 200
    && (value.query.reconcileStructuredIdle === undefined || typeof value.query.reconcileStructuredIdle === "boolean")
    && (value.query.project === undefined || typeof value.query.project === "string")
    && (value.query.conversationId === undefined || typeof value.query.conversationId === "string")) return value as unknown as SeatSourceWorkerRequest;
  if (record(value) && typeof value.project === "string") {
    if (value.type === "phone-cards" && typeof value.etag === "string"
      && (value.projects === undefined || Array.isArray(value.projects) && value.projects.every(project => typeof project === "string"))
      && typeof value.boardScope === "string" && typeof value.status === "string"
      && ["inbox", "assigned", "blocked", "done"].includes(value.status) && (value.lang === "en" || value.lang === "uk")) return value as unknown as SeatSourceWorkerRequest;
    if (value.type === "seat-reports") return value as unknown as SeatSourceWorkerRequest;
    if (value.type === "seat-agenda" && (typeof value.bodyFile === "string" || typeof value.boardScope === "string" && value.bodyFile === undefined) && typeof value.now === "number" && Number.isFinite(value.now)
      && (value.pauses === undefined || record(value.pauses) && [value.pauses.quotaReadyLaneIds, value.pauses.deployLaneIds].every(
        ids => ids === undefined || Array.isArray(ids) && ids.every(id => typeof id === "string")))) return value as unknown as SeatSourceWorkerRequest;
    if (value.type === "seat-rule-reports" && typeof value.at === "string" && Number.isFinite(Date.parse(value.at))
      && (value.deadlineAt === undefined || typeof value.deadlineAt === "number" && Number.isFinite(value.deadlineAt))) return value as unknown as SeatSourceWorkerRequest;
  }
  if (!record(value)
    || value.type !== "project"
    || typeof value.url !== "string"
    || !Array.isArray(value.headers)
    || (value.snapshotFile !== undefined && typeof value.snapshotFile !== "string")
    || (value.deltaScope !== undefined && (typeof value.deltaScope !== "string" || !/^[0-9a-f]{40}$/.test(value.deltaScope)))
    || (value.holdBoard !== undefined && (value.holdBoard !== true || !value.deltaScope || value.boardEpoch !== undefined))
    || (value.boardEpoch !== undefined && (typeof value.boardEpoch !== "string" || !value.boardEpoch || !value.deltaScope))
    || (value.deltaFrom !== undefined && (!record(value.deltaFrom)
      || (value.deltaFrom.bodyFile !== undefined && typeof value.deltaFrom.bodyFile !== "string") || typeof value.deltaFrom.etag !== "string"
      || !/^"[0-9a-f]{40}"$/.test(value.deltaFrom.etag)))
    || (value.snapshot === undefined && value.snapshotFile === undefined)
    || (value.snapshot !== undefined && (
      !record(value.snapshot)
      || !Array.isArray(value.snapshot.files)
      || !Array.isArray(value.snapshot.projectCatalog)
    ))) return null;
  return value as unknown as FilesResponseWorkerRequest;
}

/** The snapshot to project, and — read from the file — the scan generation
    the file holds (#2072). A later scan can replace the file between the
    request and this read, so the parent dates the projection by this. */
function snapshotFor(request: FilesResponseWorkerRequest): {
  snapshot: NonNullable<FilesResponseWorkerRequest["snapshot"]>;
  read?: Record<string, string>;
} {
  if (request.snapshot) return { snapshot: request.snapshot };
  const persisted = JSON.parse(fs.readFileSync(request.snapshotFile!, "utf8")) as unknown;
  if (!record(persisted)
    || !record(persisted.snapshot)
    || !Array.isArray(persisted.snapshot.files)
    || !Array.isArray(persisted.snapshot.projectCatalog)) {
    throw new Error("files response worker snapshot file is invalid");
  }
  const snapshot = persisted.snapshot as unknown as NonNullable<FilesResponseWorkerRequest["snapshot"]>;
  return typeof persisted.epoch === "string" && Number.isSafeInteger(persisted.generation)
    ? { snapshot, read: { snapshotEpoch: persisted.epoch, snapshotGeneration: String(persisted.generation) } }
    : { snapshot };
}

const boardEncoder = new BoardEncoder();

/* The digests of the last v1 body this worker built for each delta scope. The
   parent names a base by ETag; this worker finds it here or in the scope's file
   and needs no copy of the body. A v2 scope keeps no entry: the board encoder
   holds its base as structured data. */
const deltaBases = new DeltaBases();

/* The operator's v1 board as objects, for the seat agenda reads that come
   between its builds. */
const heldBoard = new HeldBoard();

/** A base the parent names by ETag alone, or a board it names by scope, that
 * this worker no longer holds. */
class DeltaBaseMissingError extends Error {}

/* The startup copy of the board costs a parse, a gzip and a write of the whole
   body. It serves a restarted Viewer, so writing it at most this often per scope
   is enough; the first in this worker always writes. */
const FILES_RESPONSE_PERSIST_INTERVAL_MS = 5 * 60_000;
const persisted = new Map<string, { at: number; etag: string; board: string }>();

/** What a restarted Viewer would show of this body. Free disk bytes and the
    registry's own counters move the ETag of a board nobody changed; a build after
    the restart replaces them, so they alone never cost a new copy. */
function bootstrapBoard(body: string, health: FilesResponse["systemHealth"] | undefined): string {
  const field = health ? `"systemHealth":${JSON.stringify(health)}` : "";
  const at = field ? body.indexOf(field) : -1;
  const hash = crypto.createHash("sha1");
  if (at < 0) return hash.update(body).digest("hex");
  return hash.update(body.slice(0, at)).update(JSON.stringify([health?.storage?.incidents ?? null]))
    .update(body.slice(at + field.length)).digest("hex");
}

function persistIntervalMs(): number {
  const configured = process.env.LLV_FILES_RESPONSE_PERSIST_INTERVAL_MS;
  return configured !== undefined && /^\d+$/.test(configured) ? Number(configured) : FILES_RESPONSE_PERSIST_INTERVAL_MS;
}

function persistDue(copy: string, etag: string, now: number): boolean {
  const last = persisted.get(copy);
  return !last || (last.etag !== etag && now - last.at >= persistIntervalMs());
}

function certifiedBody(resultDirectory: string, certified: { bodyFile: string }): string {
  if (!isHandoverFile(resultDirectory, certified.bodyFile)) {
    throw new Error("files response worker received an invalid delta base path");
  }
  return fs.readFileSync(certified.bodyFile, "utf8");
}

const deltaBaseFile = (resultDirectory: string, scope: string) => path.join(resultDirectory, `delta-base-${scope}.digests.json`);

/** The base this scope built last: held here, or left on disk by a worker that
 * has since been retired for idleness or size. */
function lastDeltaBase(resultDirectory: string, scope: string): DeltaBase | undefined {
  const held = deltaBases.get(scope);
  if (held) return held;
  try {
    const file = deltaBaseFile(resultDirectory, scope);
    if (fs.statSync(file).size > DELTA_BASE_LIMITS.bytes) return undefined;
    return parseDeltaBase(fs.readFileSync(file, "utf8")) ?? undefined;
  } catch { return undefined; }
}

/** The base to answer a v1 build against. A certified base is that exact
 * representation or an error; without one the scope's last build serves. */
function v1DeltaBase(resultDirectory: string, scope: string, certified: FilesResponseWorkerRequest["deltaFrom"]): DeltaBase | undefined {
  const last = lastDeltaBase(resultDirectory, scope);
  if (!certified || last?.etag === certified.etag) return last;
  if (certified.bodyFile === undefined) throw new DeltaBaseMissingError("files response worker no longer holds the named delta base");
  return deltaBaseOfBody(certifiedBody(resultDirectory, { bodyFile: certified.bodyFile }), certified.etag);
}

async function build(request: FilesResponseWorkerRequest): Promise<Record<string, string>> {
  const resultDirectory = statePath("files-response-results");
  const certified = request.deltaFrom;
  /* Refuse before the build, not after it: a base named by ETag that this
     worker does not hold sends the parent back with the file. */
  if (certified && certified.bodyFile === undefined && request.deltaScope && request.boardEpoch
    && !boardEncoder.holds(request.deltaScope, request.boardEpoch, certified.etag)) {
    throw new DeltaBaseMissingError("files response worker no longer holds the named delta base");
  }
  const v1Base = request.deltaScope && !request.boardEpoch ? v1DeltaBase(resultDirectory, request.deltaScope, certified) : undefined;
  const { snapshot, read } = snapshotFor(request);
  let encoded: ReturnType<BoardEncoder["encode"]> | undefined;
  /* The body and its write health come from the data as it is serialised;
     parsing the serialised body back for them was a second full pass. */
  let plain: ({ body: string; etag: string; stateWrites: unknown } & Partial<ReturnType<typeof encodeFilesBody>>) | undefined;
  const liveness = newLivenessWitness();
  let health: FilesResponse["systemHealth"] | undefined;
  const buildTiming: FilesBuildTiming = {};
  const response = await buildFilesResponse(new Request(request.url, {
    headers: new Headers(request.headers),
  }), {
    buildTiming,
    listFilesWithProjectCatalog: async () => snapshot,
    secretRequestNotices: request.secretRequestNotices,
    liveness,
    encode: request.boardEpoch && request.deltaScope ? (data: FilesResponse) => {
      health = data.systemHealth;
      encoded = boardEncoder.encode(request.deltaScope!, request.boardEpoch!, data as unknown as Record<string, unknown>, Date.now(),
        certified?.bodyFile !== undefined ? { etag: certified.etag, readBody: () => certifiedBody(resultDirectory, { bodyFile: certified.bodyFile! }) }
          : certified ? { etag: certified.etag, readBody: () => { throw new DeltaBaseMissingError("files response worker no longer holds the named delta base"); } } : undefined);
      return encoded;
    } : (data: FilesResponse) => {
      health = data.systemHealth;
      const stateWrites = data.systemHealth?.storage?.writes;
      if (request.deltaScope) return plain = { ...encodeFilesBody(data as unknown as Record<string, unknown>, v1Base), stateWrites };
      const body = JSON.stringify(data);
      return plain = { body, etag: `"${crypto.createHash("sha1").update(body).digest("hex")}"`, stateWrites };
    },
  });
  const body = encoded?.body ?? plain?.body ?? await response.text();
  const etag = response.headers.get("etag") ?? "";
  const url = new URL(request.url);
  const summary = url.searchParams.get("view") === "summary";
  /* Every reader of this body gets these bytes, so the Viewer compresses no
     board. They are made on the zlib pool while the files below are written.
     A body the parent already holds keeps the bytes made for it. */
  const compressionStart = performance.now();
  let gzipMs: string | undefined;
  const compressing = summary && certified?.etag !== etag ? gzipBody(body).then(bytes => {
    gzipMs = (performance.now() - compressionStart).toFixed(1);
    return bytes;
  }) : undefined;
  compressing?.catch(() => undefined); // awaited below, after work that may throw first
  const bodyFile = writeHandoverSync(resultDirectory, `${process.pid}-${crypto.randomUUID()}.json`, body);
  let delta: Record<string, string> = {};
  const changes = encoded?.delta ?? plain?.delta;
  if (changes) {
    const deltaFile = writeHandoverSync(resultDirectory, `${process.pid}-${crypto.randomUUID()}.delta.json`, changes.body);
    delta = { deltaFile, deltaBase: changes.base };
  }
  const stateWrites = ((encoded ? encoded.stateWrites : plain ? plain.stateWrites : JSON.parse(body).systemHealth?.storage?.writes) as StateWriteHealth | undefined)
    ?? { state: "ok", since: null, freeBytes: null };
  const bootstrapCopy = `bootstrap:${request.deltaScope ?? ""}`;
  if (summary && !url.searchParams.get("path")?.trim()
    && !new Headers(request.headers).has(VIEWER_SPAWN_CAPABILITY_HEADER)
    && !request.secretRequestNotices?.length
    && stateWrites.state === "ok"
    && persistDue(bootstrapCopy, etag, Date.now())) {
    try {
      const board = bootstrapBoard(body, health);
      if (persisted.get(bootstrapCopy)?.board !== board) {
        await writeSummaryBootstrap(stateDir(), body, etag, encoded ? { scope: request.deltaScope!, epoch: request.boardEpoch! } : undefined, compressing);
      }
      persisted.set(bootstrapCopy, { at: Date.now(), etag, board });
    } catch { console.warn("[board bootstrap] cache write failed; live response remains available"); }
  }
  if (plain?.base && request.deltaScope) {
    keepDeltaBase(resultDirectory, request.deltaScope, plain.base);
    if (request.holdBoard) heldBoard.hold(request.deltaScope, plain.base, plain.pieces!, fs.statSync(bodyFile).size);
  }
  // The Viewer compresses a body that arrives without its gzip, so losing these bytes loses no answer.
  const gzipFile = await compressing?.then(bytes => writeHandoverSync(resultDirectory, `${process.pid}-${crypto.randomUUID()}.json`, bytes)).catch(() => undefined);
  return {
    bodyFile,
    ...(gzipFile ? { gzipFile } : {}),
    ...buildTiming,
    ...(gzipMs ? { gzipMs } : {}),
    stateWritesJson: JSON.stringify(stateWrites),
    livenessJson: JSON.stringify(liveness),
    contentType: response.headers.get("content-type") ?? "application/json",
    etag,
    timing: response.headers.get("server-timing") ?? "",
    ...read,
    ...delta,
  };
}

/* With LLV_FILES_WORKER_CENSUS=1 this process writes what holds its memory
   after each build to `files-worker-census.json` in its state directory: the
   JavaScriptCore heap and its largest object types, the named caches and the
   bodies it keeps for deltas. A diagnostic for a measurement; off otherwise. */
async function writeCensus(): Promise<void> {
  if (process.env.LLV_FILES_WORKER_CENSUS !== "1" || !process.versions.bun) return;
  const { heapStats } = await import("bun:jsc");
  const heap = heapStats();
  const types = Object.entries(heap.objectTypeCounts as Record<string, number>).sort((a, b) => b[1] - a[1]).slice(0, 16);
  const census = {
    at: new Date().toISOString(), pid: process.pid, memoryUsage: process.memoryUsage(),
    heap: { heapSize: heap.heapSize, heapCapacity: heap.heapCapacity, extraMemorySize: heap.extraMemorySize, objectCount: heap.objectCount, objectTypes: Object.fromEntries(types) },
    caches: cacheSizes().caches.sort((a, b) => b.bytes - a.bytes).slice(0, 16),
    deltaBases: deltaBases.size(), heldBoardBytes: heldBoard.bytes(),
  };
  const target = statePath("files-worker-census.json");
  await fs.promises.writeFile(`${target}.${process.pid}.tmp`, JSON.stringify(census), { mode: 0o600 });
  await fs.promises.rename(`${target}.${process.pid}.tmp`, target);
}

async function seatSource(request: SeatSourceWorkerRequest, id: string): Promise<Record<string, string>> {
  let value: unknown = null;
  if (request.type === "lifecycle") {
    const { refreshLifecycleSources } = await import("@/lib/lifecycle/sourceProjection");
    const { pollLifecycleDigest } = await import("@/lib/lifecycle/digest");
    const { queryLifecycleEvents } = await import("@/lib/lifecycle/journal");
    const { waitForStateLock } = await import("@/lib/state/lockWait");
    const { read } = request;
    const journaled = await waitForStateLock("lifecycle.project", () => refreshLifecycleSources(read.deployments, {
      completeLedger: read.completeLedger,
      diagnostic: lifecycleDiagnostic => reply({ id, lifecycleDiagnostic }),
    }));
    const page = await waitForStateLock("lifecycle.read", () => read.mode === "digest" ? pollLifecycleDigest(read.request)
      : read.mode === "query" ? queryLifecycleEvents(read.query) : {});
    value = { journaled, ...page };
  } else if (request.type === "seat-liveness") {
    if (path.dirname(path.resolve(request.scan.snapshotFile)) !== path.resolve(stateDir())) throw new Error("seat liveness inventory is outside its state directory");
    const persisted = JSON.parse(await fs.promises.readFile(request.scan.snapshotFile, "utf8"));
    if (persisted.epoch !== request.scan.epoch || persisted.generation !== request.scan.generation
      || !Array.isArray(persisted.snapshot?.files) || !Array.isArray(persisted.snapshot?.projectCatalog)) throw new Error("seat liveness inventory changed or is incomplete");
    const { agentLivenessSnapshot, productionLivenessSources } = await import("@/lib/lifecycle/liveness");
    const completed = async () => ({ snapshot: persisted.snapshot, epoch: persisted.epoch, generation: persisted.generation,
      targetGeneration: persisted.generation, cacheStatus: "hit" as const, requestCount: 1, cloneDurationMs: 0 });
    value = (await agentLivenessSnapshot({ ...request.query, ...(request.query.project ? { liveOnly: true } : {}) },
      productionLivenessSources({ completedFileScan: completed }))).conversations;
  } else if (request.type === "phone-cards") {
    const board = heldBoard.get(request.boardScope, request.etag);
    if (board) {
      const { firstPhoneCards } = await import("@/components/mobile/firstPhoneCards");
      const { boardSeatRefs } = await import("@/lib/boardSummaryInputs");
      value = firstPhoneCards(board as unknown as FilesResponse, request.project, request.status, boardSeatRefs(), Math.floor(Date.now() / 15000) * 15, request.lang, request.projects);
    }
  } else if (request.type === "seat-agenda") {
    if (request.bodyFile !== undefined && !isHandoverFile(statePath("files-response-results"), request.bodyFile)) throw new Error("seat agenda body path is outside the worker result directory");
    const { seatAgendaAsks } = await import("@/lib/attention/seatAgenda");
    const board = request.bodyFile === undefined ? heldBoard.get(request.boardScope!) : JSON.parse(await fs.promises.readFile(request.bodyFile, "utf8"));
    if (!board) throw new DeltaBaseMissingError("files response worker holds no board of the named scope");
    const body = { tasks: [], ...board } as
      import("@/lib/attention/needsYouRead").NeedsYouBody & { tasks: import("@/lib/tasks/types").BoardTask[] };
    const { needsYouAnswer } = await import("@/lib/attention/needsYouProjection");
    const { canonicalOrchestratorProject } = await import("@/lib/orchestrator/seats");
    const { loadPipelinesForTasks } = await import("@/lib/pipelines/store");
    const { holdPullRequestState, seatRoundLookup } = await import("@/lib/tasks/holdEvidence");
    const { overlayAttentionRoutes } = await import("@/lib/attention/routeOverlay");
    const { waitingRoundIds } = await import("@/lib/attention/routing");
    // Imports and asynchronous file reads finish before this projection. The scope
    // ends before result persistence or another request can observe it.
    value = withProjectAliasSnapshot(projectAliasSnapshot(), (): import("@/lib/monitor/types").SeatTickAgendaInput => {
      const project = canonicalOrchestratorProject(request.project);
      const tasks = body.tasks.filter(task => canonicalOrchestratorProject(task.project) === project);
      const held = tasks.filter(task => task.status !== "done" && (task.status === "blocked" || task.hold));
      const prerequisites = held.flatMap(task => {
        const hold = task.hold;
        return (hold?.kind === "task" || hold?.kind === "external") && hold.ref && hold.ref !== task.id ? [hold.ref] : [];
      });
      const knownTasks = new Set(body.tasks.map(task => task.id));
      const taskIds = new Set([...held.map(task => task.id), ...prerequisites.filter(id => knownTasks.has(id))]);
      const laneIds = new Set(prerequisites.filter(id => !knownTasks.has(id)));
      const projected = new Set(body.pipelines.map(lane => lane.id));
      const retained = loadPipelinesForTasks([...taskIds], [...laneIds])
        .filter(lane => !projected.has(lane.id) && canonicalOrchestratorProject(lane.project) === project);
      if (retained.some(lane => !lane.hiddenAt)) {
        overlayAttentionRoutes([], retained, waitingRoundIds(tasks, body.seatDecisions), request.now);
      }
      const forms = needsYouAnswer({ ...body, files: [] }, null, request.now, request.project, {
        tasks: body.tasks ?? [], pipelines: body.pipelines ?? [], dismissals: [], reports: null, admissions: [], unavailable: [], workLinks: body.workLinks, seatConversationId: request.seatConversationId,
      }, { kinds: ["prototype", "lane-decision", "lane-review"], full: true }, "stale-first", { rows: Number.MAX_SAFE_INTEGER, bytes: Infinity });
      const pauses = new Map<string, string[]>();
      const lanes = [...body.pipelines, ...retained];
      const asks = seatAgendaAsks({
        ...body,
        pipelines: lanes,
        pullRequestState: holdPullRequestState(body.tasks, lanes, taskId => body.workLinks?.tasks[taskId]?.repository),
        seatRound: seatRoundLookup(body.seatDecisions),
      }, request.now, project, pauses, request.pauses);
      return { asks, ...(pauses.size ? { pauseWaitingTasks: Object.fromEntries([...pauses].map(([id, tasks]) => [id, tasks.sort()])) } : {}),
        forms: { rows: forms.rows, count: forms.count, routedToSeat: forms.routedToSeat } };
    });
  } else if (request.type === "seat-reports") {
    const { seatTickReportRows } = await import("@/lib/monitor/seatTickReports");
    value = seatTickReportRows(request.project);
  } else {
    const { recordSeatRuleReports } = await import("@/lib/monitor/seatTickReports");
    await recordSeatRuleReports(request.project, request.at, request.deadlineAt);
  }
  /* A write that records and answers nothing has no JSON; the file is empty then. */
  const bodyFile = await writeHandover(statePath("files-response-results"), `${process.pid}-${crypto.randomUUID()}.json`, JSON.stringify(value) ?? "");
  return { bodyFile, contentType: "application/json", etag: "", timing: "" };
}

const DELTA_BASE_NAME = /^delta-base-[0-9a-f]{40}\.digests\.json$/;
/** The whole bodies earlier versions kept as bases, up to four board sizes. */
const LEGACY_DELTA_BASE_NAME = /^delta-base-[0-9a-f]{40}\.json$/;

/**
 * Remember the digests of the body this build answered with, here and in the
 * scope's file (#1994). The file is about a hundredth of the body, so every
 * changed build can write it, and the worker that replaces a retired one still
 * answers the next revision with a delta. The answer is already complete when
 * this runs: a base that cannot be stored costs the next build one body file.
 */
function keepDeltaBase(resultDirectory: string, scope: string, base: DeltaBase): void {
  if (deltaBases.get(scope)?.etag === base.etag) return;
  const text = deltaBases.remember(scope, base);
  const file = deltaBaseFile(resultDirectory, scope);
  try {
    fs.mkdirSync(resultDirectory, { recursive: true, mode: 0o700 });
    if (text === null) { fs.rmSync(file, { force: true }); return; }
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporary, file);
    const names = fs.readdirSync(resultDirectory);
    const bases = names.filter(name => DELTA_BASE_NAME.test(name))
      .map(name => ({ name, mtimeMs: fs.statSync(path.join(resultDirectory, name)).mtimeMs }))
      .sort((left, right) => right.mtimeMs - left.mtimeMs);
    for (const stale of [...bases.slice(DELTA_BASE_LIMITS.scopes).map(row => row.name), ...names.filter(name => LEGACY_DELTA_BASE_NAME.test(name))]) {
      fs.rmSync(path.join(resultDirectory, stale), { force: true });
    }
  } catch (error) {
    console.warn("[board delta] base not stored; the next worker takes one body from the Viewer", error instanceof Error ? error.message : String(error));
  }
}

function reply(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/** Diagnostic RSS, reported with every answer, success or not. */
function residentBytes(): number {
  try {
    return process.memoryUsage().rss;
  } catch {
    return 0;
  }
}

async function handle(frame: string): Promise<void> {
  let id = "";
  try {
    const envelope = JSON.parse(frame) as unknown;
    if (!record(envelope) || typeof envelope.id !== "string") {
      throw new Error("files response worker received an unaddressed request");
    }
    id = envelope.id;
    const request = workerRequest(envelope.request);
    if (!request) throw new Error("files response worker received an invalid request");
    reply({ id, ok: true, result: await (request.type === "project" ? build(request) : seatSource(request, id)), rssBytes: residentBytes() });
    if (request.type === "project") await writeCensus().catch(() => undefined);
  } catch (error) {
    reply({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ...(stateLockDeferral(error) || error instanceof FileTransactionBusyError ? { errorCode: "STATE_ADMISSION_BUSY" }
        : error instanceof DeadlineExceededError ? { errorCode: "DEADLINE_EXCEEDED" }
          : error instanceof DeltaBaseMissingError ? { errorCode: "DELTA_BASE_MISSING" } : {}),
      rssBytes: residentBytes(),
    });
  }
}

/* One build at a time: each one holds a whole projection in memory, and the
   point of keeping this process alive is that the next build reuses that heap
   rather than a second copy of it. */
let queue: Promise<void> = Promise.resolve();
let buffer = "";
let ended = false;
const viewer = process.ppid;

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\n");
    if (newline < 0) break;
    const frame = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!frame.trim()) continue;
    queue = queue.then(() => handle(frame));
  }
  if (Buffer.byteLength(buffer) > FRAME_MAX_BYTES) {
    process.stderr.write("files response worker input exceeded limit\n");
    process.exit(1);
  }
});
process.stdin.on("end", () => {
  /* The parent retired this worker. Finish what it already asked for, then go
     — an answer written after the pipe closed would be lost anyway. */
  ended = true;
  void queue.then(() => {
    if (!ended) return;
    /* A Viewer that died reads nothing more, and memory is not cleared like a
       disk is swept. One that only retired this worker still reads its answer. */
    if (process.ppid !== viewer) for (const pid of [process.pid, viewer]) dropHandover(statePath("files-response-results"), pid);
    process.exit(0);
  });
});
