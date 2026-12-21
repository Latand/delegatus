import { DeadlineExceededError } from "@/lib/deadline";
import { stateLockDeferral } from "@/lib/state/lockWait";
import { FileTransactionBusyError } from "@/lib/state/fileTransaction";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { buildFilesResponse } from "@/app/api/files/response";
import { writeSummaryBootstrap } from "@/lib/scanner/summaryBootstrap";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { stateDir, statePath } from "@/lib/configDir";
import { projectAliasSnapshot, withProjectAliasSnapshot } from "@/lib/projects/aliases";
import { diffFilesBodies } from "@/lib/filesDelta";
import { BoardEncoder } from "@/lib/boardEncoding";
import type { FilesResponseWorkerRequest, SeatSourceWorkerRequest } from "@/lib/scanner/filesResponseWorker";
import type { StateWriteHealth } from "@/lib/state/diskFull";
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
  if (record(value) && value.type === "seat-liveness" && record(value.query)
    && record(value.scan) && typeof value.scan.snapshotFile === "string" && typeof value.scan.epoch === "string" && Number.isInteger(value.scan.generation)
    && typeof value.query.stallAfterMs === "number" && Number.isFinite(value.query.stallAfterMs)
    && Number.isInteger(value.query.limit) && (value.query.limit as number) >= 1 && (value.query.limit as number) <= 200
    && (value.query.reconcileStructuredIdle === undefined || typeof value.query.reconcileStructuredIdle === "boolean")
    && (value.query.project === undefined || typeof value.query.project === "string")
    && (value.query.conversationId === undefined || typeof value.query.conversationId === "string")) return value as unknown as SeatSourceWorkerRequest;
  if (record(value) && typeof value.project === "string") {
    if (value.type === "seat-reports") return value as unknown as SeatSourceWorkerRequest;
    if (value.type === "seat-agenda" && typeof value.bodyFile === "string" && typeof value.now === "number" && Number.isFinite(value.now)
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

/** Base representations kept for deltas: one per board scope in use. */
const DELTA_BASES_KEPT = 4;

/* The last v1 body this worker built for each delta scope, by its ETag. The
   parent used to write its copy of that body to a file before every build
   (84 MB on the installed board) only for this process to read it back. The
   parent now names the base by ETag when it knows this worker built it. A v2
   scope keeps no body here: the board encoder already holds its base as
   structured data, and a second copy as text only grew this process. */
const deltaBases = new Map<string, { etag: string; body: string }>();

function rememberDeltaBase(scope: string, etag: string, body: string): void {
  deltaBases.delete(scope);
  deltaBases.set(scope, { etag, body });
  while (deltaBases.size > DELTA_BASES_KEPT) deltaBases.delete(deltaBases.keys().next().value!);
}

/** A base the parent names by ETag alone that this worker no longer holds. */
class DeltaBaseMissingError extends Error {}

/* The startup copy of the board and the on-disk delta base each cost a full
   write of the body (and the bootstrap a parse and a gzip of it). They serve a
   restarted Viewer or worker, so writing them at most this often per scope is
   enough; the first of each in this worker always writes. */
const FILES_RESPONSE_PERSIST_INTERVAL_MS = 5 * 60_000;
const persisted = new Map<string, { at: number; etag: string }>();

function persistIntervalMs(): number {
  const configured = process.env.LLV_FILES_RESPONSE_PERSIST_INTERVAL_MS;
  return configured !== undefined && /^\d+$/.test(configured) ? Number(configured) : FILES_RESPONSE_PERSIST_INTERVAL_MS;
}

function persistDue(copy: string, etag: string, now: number): boolean {
  const last = persisted.get(copy);
  return !last || (last.etag !== etag && now - last.at >= persistIntervalMs());
}

function certifiedBody(resultDirectory: string, scope: string, certified: NonNullable<FilesResponseWorkerRequest["deltaFrom"]>): string {
  if (certified.bodyFile === undefined) {
    const held = deltaBases.get(scope);
    if (held?.etag !== certified.etag) throw new DeltaBaseMissingError("files response worker no longer holds the named delta base");
    return held.body;
  }
  if (path.dirname(path.resolve(certified.bodyFile)) !== path.resolve(resultDirectory)) {
    throw new Error("files response worker received an invalid delta base path");
  }
  return fs.readFileSync(certified.bodyFile, "utf8");
}

async function build(request: FilesResponseWorkerRequest): Promise<Record<string, string>> {
  const resultDirectory = statePath("files-response-results");
  const certified = request.deltaFrom;
  /* Refuse before the build, not after it: a base named by ETag that this
     worker does not hold sends the parent back with the file. */
  if (certified && certified.bodyFile === undefined && request.deltaScope) {
    const held = request.boardEpoch
      ? boardEncoder.holds(request.deltaScope, request.boardEpoch, certified.etag)
      : deltaBases.get(request.deltaScope)?.etag === certified.etag;
    if (!held) throw new DeltaBaseMissingError("files response worker no longer holds the named delta base");
  }
  const { snapshot, read } = snapshotFor(request);
  let encoded: ReturnType<BoardEncoder["encode"]> | undefined;
  /* The body and its write health come from the data as it is serialised;
     parsing the serialised body back for them was a second full pass. */
  let plain: { body: string; etag: string; stateWrites: unknown } | undefined;
  const response = await buildFilesResponse(new Request(request.url, {
    headers: new Headers(request.headers),
  }), {
    listFilesWithProjectCatalog: async () => snapshot,
    secretRequestNotices: request.secretRequestNotices,
    encode: request.boardEpoch && request.deltaScope ? (data: import("@/lib/types").FilesResponse) => {
      encoded = boardEncoder.encode(request.deltaScope!, request.boardEpoch!, data as unknown as Record<string, unknown>, Date.now(),
        certified ? { etag: certified.etag, readBody: () => certifiedBody(resultDirectory, request.deltaScope!, certified) } : undefined);
      return encoded;
    } : (data: import("@/lib/types").FilesResponse) => {
      const body = JSON.stringify(data);
      plain = { body, etag: `"${crypto.createHash("sha1").update(body).digest("hex")}"`, stateWrites: data.systemHealth?.storage?.writes };
      return plain;
    },
  });
  fs.mkdirSync(resultDirectory, { recursive: true, mode: 0o700 });
  const bodyFile = path.join(resultDirectory, `${process.pid}-${crypto.randomUUID()}.json`);
  const body = encoded?.body ?? plain?.body ?? await response.text();
  const etag = response.headers.get("etag") ?? "";
  fs.writeFileSync(bodyFile, body, { encoding: "utf8", mode: 0o600 });
  let boardDelta: Record<string, string> = {};
  if (encoded?.delta) {
    const deltaFile = path.join(resultDirectory, `${process.pid}-${crypto.randomUUID()}.delta.json`);
    fs.writeFileSync(deltaFile, encoded.delta.body, { encoding: "utf8", mode: 0o600 });
    boardDelta = { deltaFile, deltaBase: encoded.delta.base };
  }
  const url = new URL(request.url);
  const stateWrites = ((encoded ? encoded.stateWrites : plain ? plain.stateWrites : JSON.parse(body).systemHealth?.storage?.writes) as StateWriteHealth | undefined)
    ?? { state: "ok", since: null, freeBytes: null };
  const bootstrapCopy = `bootstrap:${request.deltaScope ?? ""}`;
  if (url.searchParams.get("view") === "summary" && !url.searchParams.get("path")?.trim()
    && !new Headers(request.headers).has(VIEWER_SPAWN_CAPABILITY_HEADER)
    && !request.secretRequestNotices?.length
    && stateWrites.state === "ok"
    && persistDue(bootstrapCopy, etag, Date.now())) {
    try {
      await writeSummaryBootstrap(stateDir(), body, etag, encoded ? { scope: request.deltaScope!, epoch: request.boardEpoch! } : undefined);
      persisted.set(bootstrapCopy, { at: Date.now(), etag });
    } catch { console.warn("[board bootstrap] cache write failed; live response remains available"); }
  }
  const baseCopy = `delta-base:${request.deltaScope ?? ""}`;
  const persistBase = !request.boardEpoch && !!request.deltaScope && persistDue(baseCopy, etag, Date.now());
  const delta = request.boardEpoch ? boardDelta
    : request.deltaScope ? deltaFromBase(resultDirectory, request.deltaScope, body, etag, persistBase, request.deltaFrom) : {};
  if (persistBase) persisted.set(baseCopy, { at: Date.now(), etag });
  if (!request.boardEpoch && request.deltaScope && /^"[0-9a-f]{40}"$/.test(etag)) rememberDeltaBase(request.deltaScope, etag, body);
  return {
    bodyFile,
    stateWritesJson: JSON.stringify(stateWrites),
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
  let heldChars = 0;
  for (const base of deltaBases.values()) heldChars += base.body.length;
  const census = {
    at: new Date().toISOString(), pid: process.pid, memoryUsage: process.memoryUsage(),
    heap: { heapSize: heap.heapSize, heapCapacity: heap.heapCapacity, extraMemorySize: heap.extraMemorySize, objectCount: heap.objectCount, objectTypes: Object.fromEntries(types) },
    caches: cacheSizes().caches.sort((a, b) => b.bytes - a.bytes).slice(0, 16),
    deltaBases: { count: deltaBases.size, chars: heldChars },
  };
  const target = statePath("files-worker-census.json");
  await fs.promises.writeFile(`${target}.${process.pid}.tmp`, JSON.stringify(census), { mode: 0o600 });
  await fs.promises.rename(`${target}.${process.pid}.tmp`, target);
}

async function seatSource(request: SeatSourceWorkerRequest): Promise<Record<string, string>> {
  let value: unknown = null;
  if (request.type === "seat-liveness") {
    if (path.dirname(path.resolve(request.scan.snapshotFile)) !== path.resolve(stateDir())) throw new Error("seat liveness inventory is outside its state directory");
    const persisted = JSON.parse(await fs.promises.readFile(request.scan.snapshotFile, "utf8"));
    if (persisted.epoch !== request.scan.epoch || persisted.generation !== request.scan.generation
      || !Array.isArray(persisted.snapshot?.files) || !Array.isArray(persisted.snapshot?.projectCatalog)) throw new Error("seat liveness inventory changed or is incomplete");
    const { agentLivenessSnapshot, productionLivenessSources } = await import("@/lib/lifecycle/liveness");
    const completed = async () => ({ snapshot: persisted.snapshot, epoch: persisted.epoch, generation: persisted.generation,
      targetGeneration: persisted.generation, cacheStatus: "hit" as const, requestCount: 1, cloneDurationMs: 0 });
    value = (await agentLivenessSnapshot({ ...request.query, ...(request.query.project ? { liveOnly: true } : {}) },
      productionLivenessSources({ completedFileScan: completed }))).conversations;
  } else if (request.type === "seat-agenda") {
    if (path.dirname(path.resolve(request.bodyFile)) !== path.resolve(statePath("files-response-results"))) throw new Error("seat agenda body path is outside the worker result directory");
    const { seatAgendaAsks } = await import("@/lib/attention/seatAgenda");
    const body = { tasks: [], ...JSON.parse(await fs.promises.readFile(request.bodyFile, "utf8")) } as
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
      const retained = loadPipelinesForTasks([...taskIds], [...laneIds], { hideArchived: true })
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
  const directory = statePath("files-response-results");
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  const bodyFile = path.join(directory, `${process.pid}-${crypto.randomUUID()}.json`);
  await fs.promises.writeFile(bodyFile, JSON.stringify(value), { mode: 0o600 });
  return { bodyFile, contentType: "application/json", etag: "", timing: "" };
}

/**
 * The delta from the representation this scope last built to `body` (#1994).
 * The base this worker built last is held in memory. A copy also lives on
 * disk beside the result files, written when `persist` says so, so a worker
 * retired for idleness or size still answers the next revision with a delta
 * instead of making every client download the board again.
 */
function deltaFromBase(resultDirectory: string, scope: string, body: string, etag: string, persist: boolean, certified?: FilesResponseWorkerRequest["deltaFrom"]): Record<string, string> {
  if (!/^"[0-9a-f]{40}"$/.test(etag)) return {};
  const basePath = path.join(resultDirectory, `delta-base-${scope}.json`);
  let result: Record<string, string> = {};
  if (certified?.bodyFile !== undefined && path.dirname(path.resolve(certified.bodyFile)) !== path.resolve(resultDirectory)) {
    throw new Error("files response worker received an invalid delta base path");
  }
  try {
    const held = deltaBases.get(scope);
    const stored = certified ? `${certified.etag}\n${certifiedBody(resultDirectory, scope, certified)}`
      : held ? `${held.etag}\n${held.body}` : fs.readFileSync(basePath, "utf8");
    const newline = stored.indexOf("\n");
    const baseEtag = stored.slice(0, newline);
    if (newline > 0 && baseEtag === etag) return {};
    if (newline > 0 && /^"[0-9a-f]{40}"$/.test(baseEtag)) {
      const deltaFile = path.join(resultDirectory, `${process.pid}-${crypto.randomUUID()}.delta.json`);
      fs.writeFileSync(deltaFile, diffFilesBodies(stored.slice(newline + 1), body, baseEtag, etag), { encoding: "utf8", mode: 0o600 });
      result = { deltaFile, deltaBase: baseEtag };
    }
  } catch (error) {
    if (certified) throw error;
    // No base yet, or an unreadable one: this build becomes the base.
  }
  if (!persist) return result;
  const temporary = `${basePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${etag}\n${body}`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, basePath);
  const bases = fs.readdirSync(resultDirectory)
    .filter((name) => /^delta-base-[0-9a-f]{40}\.json$/.test(name))
    .map((name) => ({ name, mtimeMs: fs.statSync(path.join(resultDirectory, name)).mtimeMs }))
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
  for (const stale of bases.slice(DELTA_BASES_KEPT)) fs.rmSync(path.join(resultDirectory, stale.name), { force: true });
  return result;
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
    reply({ id, ok: true, result: await (request.type === "project" ? build(request) : seatSource(request)), rssBytes: residentBytes() });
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
  void queue.then(() => { if (ended) process.exit(0); });
});
