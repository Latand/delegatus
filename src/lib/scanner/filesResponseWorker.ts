import { StateLockDeferredError } from "@/lib/state/lockWait";
import { withoutUnsupportedApiCredentials } from "@/lib/environmentIsolation";
import { assertSeatTickWork, seatTickQueueSpan, seatTickSourceOwed, seatTickWorkRemainingMs } from "@/lib/monitor/seatTickWork";
import { DeadlineExceededError } from "@/lib/deadline";
import { spawn, type ChildProcess } from "node:child_process";
import crypto, { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { StateWriteHealth } from "@/lib/state/diskFull";
import { parseLivenessWitness, type LivenessWitness } from "@/lib/runtime/livenessWitness";
import { startupDiagnostic } from "@/lib/startupDiagnostics";
import { statePath } from "@/lib/configDir";

import type { FileCatalogScan } from "./index";
import { dropHandover, isHandoverFile, writeHandover } from "./filesResponseHandover";
import { FILES_RESPONSE_WORKER_TIMEOUT_MS } from "./filesResponseResults";

/** A cold pinned scope builds the whole catalog (about 50 MB for a member).
    On the installed Viewer the 60 s cap cut four cold builds: four retirements
    with `timed out` at that cap, and the client saw its 500 51 to 108 s after
    the request. The cap stopped the worker mid-build, threw the work away, and
    each retry started the same build again. Later cold builds of the same
    scopes finished inside 60 s (the four reruns reached the transcript in 9.9
    to 23.1 s), so how long the four cut builds would have run is unmeasured,
    and 180 s is headroom to be confirmed by the installed re-acceptance. Seat
    source reads keep the shorter cap. */
export const FILES_PROJECTION_BUILD_TIMEOUT_MS = 180_000;
const FILES_RESPONSE_WORKER_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;
const FILES_RESPONSE_WORKER_STDERR_MAX_BYTES = 4 * 1024;
// Keep one warm projection process for this Viewer generation. RSS after a
// build includes allocator headroom; cache hits can legitimately avoid builds
// for minutes. Neither observation is evidence that the worker failed.

export type FilesResponseRepresentation = import("@/app/api/files/response").FilesBuildTiming & {
  stateWrites?: StateWriteHealth;
  stateDataWrites?: StateWriteHealth;
  body: string;
  /** The same body as gzip. Absent when the build repeated the parent's base. */
  gzip?: Uint8Array;
  gzipMs?: string;
  contentType: string;
  etag: string;
  timing: string;
  /** Serialised delta from the scope's previous representation (#1994). */
  delta?: { base: string; body: string };
  /** The scan the worker read from `snapshotFile`, when the file names one
      (#2072). Absent for an inline snapshot, which the caller already knows. */
  snapshotRead?: { epoch: string; generation: number };
  /** What the rows' activity was read from; absent when the worker did not say. */
  liveness?: LivenessWitness;
};

export type FilesResponseWorkerRequest = {
  type: "project";
  url: string;
  headers: Array<[string, string]>;
  snapshot?: FileCatalogScan;
  snapshotFile?: string;
  secretRequestNotices?: import("@/lib/secretRequests/view").SecretRequestNotice[];
  /** Hash of the board scope; asks for a delta from its previous build. */
  deltaScope?: string;
  /** The parent's certified base, which may differ from a discarded build.
      Without `bodyFile` it names the base this worker built last for the
      scope; a worker that no longer holds it refuses with DELTA_BASE_MISSING. */
  deltaFrom?: { bodyFile?: string; etag: string };
  /** Keep this v1 board as objects for `seat-agenda` requests that name its scope. */
  holdBoard?: true;
  /** v2 structured base belongs to this Viewer epoch and deltaScope. */
  boardEpoch?: string;
};

export type LifecycleRead = { completeLedger?: boolean; deployments: import("@/lib/runtime/contracts").ViewerDeploymentStatus[] } & (
  | { mode: "refresh" }
  | { mode: "query"; query: import("@/lib/lifecycle/journal").LifecycleEventQuery }
  | { mode: "digest"; request: import("@/lib/lifecycle/digest").LifecycleDigestRequest }
);

export async function readLifecycleInWorker(read: LifecycleRead) {
  const result = await runSeatSourceInWorker({ type: "lifecycle", read });
  return JSON.parse(result.body) as { journaled: number };
}

export type SeatSourceWorkerRequest =
  | { type: "lifecycle"; read: LifecycleRead }
  | { type: "phone-cards"; boardScope: string; etag: string; projects?: readonly string[]; project: string; status: import("@/lib/tasks/types").TaskStatus; lang: import("@/lib/i18n").Locale }
  | { type: "seat-liveness"; query: Parameters<import("@/lib/monitor/seatTickSources").SeatTickSources["liveness"]>[0]; scan: import("./scanCache").PersistedFileScanGeneration & { snapshotFile: string } }
  /** The board is the one this worker built last for `boardScope`, or the body in `bodyFile`.
      A worker that holds no such board refuses with DELTA_BASE_MISSING. */
  | { type: "seat-agenda"; bodyFile?: string; boardScope?: string; project: string; now: number; seatConversationId?: string; pauses?: import("@/lib/attention/seatAgenda").SeatAgendaPauses }
  | { type: "seat-reports"; project: string }
  | { type: "seat-rule-reports"; project: string; at: string; deadlineAt?: number };
type WorkerRequest = FilesResponseWorkerRequest | SeatSourceWorkerRequest;

export interface FilesResponseWorkerRuntime {
  launch?: { executable: string; workerPath: string };
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/** What the pool has done since this process started, for tests and diagnosis. */
export interface FilesResponseWorkerPoolDiagnostics {
  /** Worker processes forked. The number #1814 is about. */
  spawns: number;
  /** Projections built, however many workers built them. */
  builds: number;
  /** The resident worker's pid, or null when none is held. */
  pid: number | null;
  /** Its resident set after its last build, in bytes. */
  rssBytes: number;
  /** Why the last retirement happened, for the record. */
  lastRetirement: string | null;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type FilesResponseWorkerWireRepresentation = Omit<FilesResponseRepresentation, "body" | "gzip" | "delta" | "snapshotRead" | "liveness"> & {
  bodyFile: string;
  gzipFile?: string;
  stateWritesJson?: string;
  livenessJson?: string;
  deltaFile?: string;
  deltaBase?: string;
  snapshotEpoch?: string;
  snapshotGeneration?: string;
};

function representation(value: unknown): FilesResponseWorkerWireRepresentation | null {
  if (!record(value)
    || typeof value.bodyFile !== "string"
    || (value.gzipFile !== undefined && typeof value.gzipFile !== "string")
    || ["storesMs", "assembleMs", "jsonMs", "gzipMs"].some(key => value[key] !== undefined && typeof value[key] !== "string")
    || typeof value.contentType !== "string"
    || typeof value.etag !== "string"
    || typeof value.timing !== "string"
    || (value.stateWritesJson !== undefined && typeof value.stateWritesJson !== "string")
    || (value.livenessJson !== undefined && typeof value.livenessJson !== "string")
    || (value.deltaFile !== undefined && typeof value.deltaFile !== "string")
    || (value.deltaBase !== undefined && typeof value.deltaBase !== "string")
    || (value.snapshotEpoch !== undefined && typeof value.snapshotEpoch !== "string")
    || (value.snapshotGeneration !== undefined && typeof value.snapshotGeneration !== "string")) return null;
  return value as unknown as FilesResponseWorkerWireRepresentation;
}

function workerLaunch(cwd = process.cwd()): { executable: string; workerPath: string } {
  const source = path.join(cwd, "src/lib/filesResponse.worker.ts");
  const bundled = path.join(cwd, ".next/server/files-response-worker.js");
  /* The candidate performance gate runs the Viewer from source and measures
     the worker the same way; a bundle left by an earlier build is other code. */
  if (fs.existsSync(source) && process.env.LLV_FILES_RESPONSE_WORKER_LAUNCH === "source") {
    return { executable: process.versions.bun ? process.execPath : (process.env.LLV_BUN_EXECUTABLE || "bun"), workerPath: source };
  }
  if (fs.existsSync(source) && fs.existsSync("/usr/local/bin/bun-container")) {
    return { executable: "/usr/local/bin/bun-container", workerPath: source };
  }
  if (fs.existsSync(bundled)) {
    const bun = process.versions.bun ? process.execPath : (process.env.LLV_BUN_EXECUTABLE || "bun");
    return { executable: bun, workerPath: bundled };
  }
  return { executable: process.execPath, workerPath: source };
}

/* A test that drives the files route through a real worker names the worker
   it launches; while one is named, the route projects through it. */
let testRuntime: FilesResponseWorkerRuntime | null = null;
export function setFilesResponseWorkerRuntimeForTests(runtime: FilesResponseWorkerRuntime | null): void {
  testRuntime = runtime;
}

export function filesResponseWorkerEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (testRuntime) return true;
  return env.NODE_ENV !== "test"
    && env.LLV_FILES_RESPONSE_WORKER !== "1"
    && env.LLV_FILES_RESPONSE_WORKER_DISABLED !== "1";
}

type PendingBuild = {
  id: string;
  resolve: (value: FilesResponseWorkerWireRepresentation) => void;
  reject: (error: Error) => void;
  rejectResponse: (code: unknown, description: string) => void;
  timer: ReturnType<typeof setTimeout>;
};

type ResidentWorker = {
  child: ChildProcess;
  /** Launch identity and storage roots a reused worker must match. */
  signature: string;
  /** Where its body files are allowed to be, checked on every answer: here, or
      in the memory directory paired with it for `env`. */
  resultDirectory: string;
  env: NodeJS.ProcessEnv;
  /** Files this worker answered with that this process has not read yet. They
      outlive the worker; everything else it left in memory goes with it. */
  answered: Set<string>;
  buffer: string;
  bufferBytes: number;
  stderr: string;
  pending: PendingBuild | null;
  /** Requests whose caller stopped waiting, by id, each with the timer of the
      worker's own cap. The worker still owes these answers; they are dropped. */
  abandoned: Map<string, ReturnType<typeof setTimeout>>;
  rssBytes: number;
  nextId: number;
  retired: boolean;
  drainReason?: string;
  /** The ETag of the last body this worker answered for each delta scope. A
      parent base with that ETag is named, not written to a file. */
  deltaBases: Map<string, string>;
};

/** The worker no longer holds the delta base the parent named by ETag. */
export class FilesDeltaBaseMissingError extends Error {}

/* The Viewer loads this module through more than one bundle, and two pools
   would be two resident workers. */
const pool = globalThis as typeof globalThis & {
  __llvFilesResponseWorker?: ResidentWorker | null;
  __llvFilesResponseWorkerTail?: Promise<unknown>;
  __llvFilesResponseWorkerSpawns?: number;
  __llvFilesResponseWorkerBuilds?: number;
  __llvFilesResponseWorkerLastRetirement?: string | null;
  __llvFilesResponseWorkerExitHook?: boolean;
};

export function filesResponseWorkerPoolDiagnostics(): FilesResponseWorkerPoolDiagnostics {
  const worker = pool.__llvFilesResponseWorker ?? null;
  return {
    spawns: pool.__llvFilesResponseWorkerSpawns ?? 0,
    builds: pool.__llvFilesResponseWorkerBuilds ?? 0,
    pid: worker?.child.pid ?? null,
    rssBytes: worker?.rssBytes ?? 0,
    lastRetirement: pool.__llvFilesResponseWorkerLastRetirement ?? null,
  };
}

function workerSignature(
  launch: { executable: string; workerPath: string },
  useNice: boolean,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string {
  return createHash("sha1").update(JSON.stringify({
    launch,
    useNice,
    cwd,
    // Ambient request/monitoring variables may change between builds. Storage
    // roots define which installation the worker serves and must never mix.
    roots: [env.LLV_STATE_DIR, env.HOME, env.XDG_CONFIG_HOME, env.CODEX_HOME,
      env.LLV_CODEX_HOME, env.CLAUDE_CONFIG_DIR, env.LLV_CLAUDE_HOME, env.OPENCLAW_STATE_DIR, env.COPILOT_HOME],
  })).digest("hex");
}

function retire(worker: ResidentWorker, reason: string): void {
  if (worker.retired) return;
  worker.retired = true;
  pool.__llvFilesResponseWorkerLastRetirement = reason;
  const log = reason === "viewer exit" ? (...args: unknown[]) => startupDiagnostic("info", ...args) : console.warn;
  log(`[files response worker] retired: ${reason}`, {
    pid: worker.child.pid ?? null, rssBytes: worker.rssBytes,
  });
  if (pool.__llvFilesResponseWorker === worker) pool.__llvFilesResponseWorker = null;
  const pending = worker.pending;
  worker.pending = null;
  for (const timer of worker.abandoned.values()) clearTimeout(timer);
  worker.abandoned.clear();
  if (pending) {
    clearTimeout(pending.timer);
    const detail = worker.stderr.trim();
    pending.reject(new Error(`files response worker was retired mid-build (${reason})${detail ? `: ${detail}` : ""}`));
  }
  try { worker.child.stdin?.end(); } catch { /* the pipe is already gone */ }
  try { worker.child.kill("SIGKILL"); } catch { /* the child already exited */ }
  dropUnread(worker);
}

function dropUnread(worker: ResidentWorker): void {
  if (worker.child.pid) dropHandover(worker.resultDirectory, worker.child.pid, worker.env, worker.answered);
}

/** Stop and forget the resident worker. Exported for tests and shutdown. */
export function shutdownFilesResponseWorker(reason = "shutdown"): void {
  const worker = pool.__llvFilesResponseWorker ?? null;
  if (worker) retire(worker, reason);
  pool.__llvFilesResponseWorkerTail = undefined;
}

/** Let the resident worker finish what it was asked and exit on its own, then
    forget it; one that outlives `timeoutMs` is stopped as `shutdown` stops it. */
export async function drainFilesResponseWorker(reason = "drained", timeoutMs = 5_000): Promise<void> {
  const worker = pool.__llvFilesResponseWorker ?? null;
  if (!worker || worker.retired) return;
  const exited = new Promise<void>((resolve) => {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) resolve();
    else worker.child.once("exit", () => resolve());
  });
  worker.drainReason = reason;
  try { worker.child.stdin?.end(); } catch { /* the pipe is already gone */ }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
  if (timer) clearTimeout(timer);
  retire(worker, reason);
  pool.__llvFilesResponseWorkerTail = undefined;
  /* A worker stopped at the deadline is gone once its exit is observed. */
  await Promise.race([exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_000); })]);
  if (timer) clearTimeout(timer);
}

/**
 * A child's stdio pipes hold the event loop open on their own, so unrefing the
 * child alone would not let a Viewer — or a test runner — exit while a worker
 * waits idle. The handles carry `ref`/`unref` at runtime; the stream types
 * they are declared as do not.
 */
function holdEventLoop(worker: ResidentWorker, hold: boolean): void {
  const handles: Array<{ ref?: () => void; unref?: () => void } | null | undefined> = [
    worker.child.stdin as unknown as { ref?: () => void; unref?: () => void } | null,
    worker.child.stdout as unknown as { ref?: () => void; unref?: () => void } | null,
    worker.child.stderr as unknown as { ref?: () => void; unref?: () => void } | null,
  ];
  if (hold) worker.child.ref();
  else worker.child.unref();
  for (const handle of handles) {
    if (hold) handle?.ref?.();
    else handle?.unref?.();
  }
}

function answer(worker: ResidentWorker, frame: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame);
  } catch {
    retire(worker, "unreadable answer");
    return;
  }
  if (!record(parsed) || typeof parsed.id !== "string") {
    retire(worker, "unaddressed answer");
    return;
  }
  // Forward adoption immediately, even when the subsequent page read
  // fails or the caller has already abandoned its answer.
  if (typeof parsed.lifecycleDiagnostic === "string" && (worker.pending?.id === parsed.id || worker.abandoned.has(parsed.id))) {
    console.warn(parsed.lifecycleDiagnostic);
    return;
  }
  if (typeof parsed.rssBytes === "number") worker.rssBytes = parsed.rssBytes;
  const abandoned = worker.abandoned.get(parsed.id);
  if (abandoned !== undefined) {
    /* The caller's deadline passed while the worker was still healthy. Its
       late answer is dropped, together with the files it points at. */
    clearTimeout(abandoned);
    worker.abandoned.delete(parsed.id);
    worker.stderr = "";
    const late = parsed.ok === true ? representation(parsed.result) : null;
    for (const file of [late?.bodyFile, late?.gzipFile, late?.deltaFile]) {
      if (file && isHandoverFile(worker.resultDirectory, file, worker.env)) fs.rm(file, { force: true }, () => undefined);
    }
    return;
  }
  const pending = worker.pending;
  if (!pending || pending.id !== parsed.id) {
    /* An answer to a build nobody is waiting for means the two sides disagree
       about what has been asked, and the next answer cannot be trusted either. */
    retire(worker, "unexpected answer");
    return;
  }
  worker.pending = null;
  clearTimeout(pending.timer);
  const detail = worker.stderr.trim();
  worker.stderr = "";
  if (parsed.ok !== true) {
    const message = typeof parsed.error === "string" ? parsed.error : "files response worker failed";
    const description = `${message}${detail ? `: ${detail}` : ""}`;
    pending.rejectResponse(parsed.errorCode, description);
    return;
  }
  const result = representation(parsed.result);
  if (!result) {
    pending.reject(new Error(`files response worker emitted an invalid representation${detail ? `: ${detail}` : ""}`));
    return;
  }
  for (const file of [result.bodyFile, result.gzipFile, result.deltaFile]) if (file) worker.answered.add(path.resolve(file));
  pending.resolve(result);
}

function startWorker(
  signature: string,
  launch: { executable: string; workerPath: string },
  useNice: boolean,
  cwd: string,
  env: NodeJS.ProcessEnv,
  resultDirectory: string,
): ResidentWorker {
  const child = spawn(useNice ? "/usr/bin/nice" : launch.executable, [
    ...(useNice ? ["-n", "10", launch.executable] : []),
    launch.workerPath,
  ], {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...env, LLV_FILES_RESPONSE_WORKER: "1" },
  });
  pool.__llvFilesResponseWorkerSpawns = (pool.__llvFilesResponseWorkerSpawns ?? 0) + 1;
  const worker: ResidentWorker = {
    child,
    signature,
    resultDirectory,
    env,
    answered: new Set(),
    buffer: "",
    bufferBytes: 0,
    stderr: "",
    pending: null,
    abandoned: new Map(),
    rssBytes: 0,
    nextId: 0,
    retired: false,
    deltaBases: new Map(),
  };
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    worker.buffer += chunk;
    worker.bufferBytes += Buffer.byteLength(chunk);
    for (;;) {
      const newline = worker.buffer.indexOf("\n");
      if (newline < 0) break;
      const frame = worker.buffer.slice(0, newline);
      worker.buffer = worker.buffer.slice(newline + 1);
      worker.bufferBytes = Buffer.byteLength(worker.buffer);
      if (frame.trim()) answer(worker, frame);
      if (worker.retired) return;
    }
    if (worker.bufferBytes > FILES_RESPONSE_WORKER_OUTPUT_MAX_BYTES) {
      retire(worker, "output limit");
    }
  });
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => {
    worker.stderr = `${worker.stderr}${chunk}`;
    if (Buffer.byteLength(worker.stderr) > FILES_RESPONSE_WORKER_STDERR_MAX_BYTES) {
      worker.stderr = Buffer.from(worker.stderr).subarray(-FILES_RESPONSE_WORKER_STDERR_MAX_BYTES).toString("utf8");
    }
  });
  /* A failing write to the worker's stdin is a connection event, not a process
     event: unhandled, it takes the Viewer down with it. */
  child.stdin!.on("error", () => retire(worker, "stdin closed"));
  child.once("error", (error) => retire(worker, `launch failed: ${error.message}`));
  child.once("close", (code, signal) => {
    retire(worker, worker.drainReason ?? `exited (${signal ?? code ?? "unknown"})`);
    // A worker stopped mid-write leaves its file after `retire` looked.
    dropUnread(worker);
  });
  if (!pool.__llvFilesResponseWorkerExitHook) {
    pool.__llvFilesResponseWorkerExitHook = true;
    process.once("exit", () => shutdownFilesResponseWorker("viewer exit"));
  }
  return worker;
}

function residentWorker(runtime: FilesResponseWorkerRuntime): ResidentWorker {
  const launch = runtime.launch ?? workerLaunch(runtime.cwd);
  const useNice = runtime.launch === undefined && fs.existsSync("/usr/bin/nice");
  const cwd = runtime.cwd ?? process.cwd();
  const env = withoutUnsupportedApiCredentials(runtime.env ?? process.env);
  const signature = workerSignature(launch, useNice, cwd, env);
  const resultDirectory = runtime.env?.LLV_STATE_DIR
    ? path.resolve(runtime.env.LLV_STATE_DIR, "files-response-results")
    : path.resolve(statePath("files-response-results"));
  const existing = pool.__llvFilesResponseWorker ?? null;
  if (existing && !existing.retired && existing.signature === signature) {
    holdEventLoop(existing, true);
    return existing;
  }
  if (existing) retire(existing, existing.signature === signature ? "replaced" : "different launch");
  const worker = startWorker(signature, launch, useNice, cwd, env, resultDirectory);
  pool.__llvFilesResponseWorker = worker;
  return worker;
}

/** The cap that stops a worker silent for too long on this request. A runtime
    that names its own cap (tests) keeps it for every kind of request. */
export function filesResponseWorkerTimeoutMs(request: WorkerRequest, runtime: FilesResponseWorkerRuntime): number {
  return runtime.timeoutMs ?? (request.type === "project" ? FILES_PROJECTION_BUILD_TIMEOUT_MS : FILES_RESPONSE_WORKER_TIMEOUT_MS);
}

function askWorker(
  worker: ResidentWorker,
  request: WorkerRequest,
  timeoutMs: number,
  callerDeadlineMs?: number,
): Promise<FilesResponseWorkerWireRepresentation> {
  return new Promise<FilesResponseWorkerWireRepresentation>((resolve, reject) => {
    if (worker.retired) {
      reject(new Error("files response worker is unavailable"));
      return;
    }
    const id = String(worker.nextId++);
    /* The worker's own cap: a worker silent for this long is stopped. */
    const timer = setTimeout(() => {
      const detail = worker.stderr.trim();
      if (worker.pending?.id === id) worker.pending = null;
      retire(worker, "timed out");
      reject(new DeadlineExceededError(`files response worker timed out${detail ? `: ${detail}` : ""}`, timeoutMs));
    }, timeoutMs);
    /* The caller's shorter deadline ends the wait and leaves the shared worker
       running: it also serves `/api/files`, and a replacement starts cold. */
    const callerTimer = callerDeadlineMs !== undefined && callerDeadlineMs < timeoutMs ? setTimeout(() => {
      if (worker.pending?.id !== id) return;
      worker.pending = null;
      worker.abandoned.set(id, timer);
      timer.unref?.();
      reject(new DeadlineExceededError("seat source worker deadline exceeded", callerDeadlineMs));
    }, callerDeadlineMs) : undefined;
    const fail = (error: Error) => { clearTimeout(callerTimer); reject(error); };
    worker.pending = {
      id, timer,
      resolve: value => { clearTimeout(callerTimer); resolve(value); },
      reject: fail,
      // The worker's stdout listener belongs to the bundle that launched it.
      // Construct errors in the requesting bundle so its instanceof guards
      // recognize the reply even when another route warmed the shared pool.
      rejectResponse: (code, description) => fail(
        code === "STATE_ADMISSION_BUSY" ? new StateLockDeferredError(description)
          : code === "DEADLINE_EXCEEDED" ? new DeadlineExceededError(description, 0)
            : code === "DELTA_BASE_MISSING" ? new FilesDeltaBaseMissingError(description) : new Error(description),
      ),
    };
    try {
      worker.child.stdin!.write(`${JSON.stringify({ id, request })}\n`);
    } catch (error) {
      retire(worker, "stdin write failed");
      reject(error instanceof Error ? error : new Error("files response worker could not be reached"));
    }
  });
}

function answeredFile(worker: ResidentWorker, file: string): string {
  if (!isHandoverFile(worker.resultDirectory, file, worker.env)) {
    throw new Error("files response worker returned an invalid body path");
  }
  return file;
}

async function readBody(worker: ResidentWorker, file: string): Promise<string> {
  return fs.promises.readFile(answeredFile(worker, file), "utf8");
}

async function readGzip(worker: ResidentWorker, file: string): Promise<Uint8Array> {
  return fs.promises.readFile(answeredFile(worker, file));
}

/** Read or not, a file the worker answered with is finished with here. */
async function releaseAnswer(worker: ResidentWorker, files: readonly (string | undefined)[]): Promise<void> {
  for (const file of files) {
    if (!file) continue;
    if (isHandoverFile(worker.resultDirectory, file, worker.env)) await fs.promises.rm(file, { force: true }).catch(() => undefined);
    worker.answered.delete(path.resolve(file));
  }
}

async function dispatch(
  request: WorkerRequest,
  runtime: FilesResponseWorkerRuntime,
  previous?: { body: string; etag: string },
  callerDeadlineMs?: number,
): Promise<FilesResponseRepresentation> {
  const worker = residentWorker(runtime);
  let previousFile: string | undefined;
  let answered: FilesResponseWorkerWireRepresentation | undefined;
  const deltaScope = request.type === "project" ? request.deltaScope : undefined;
  const withBaseFile = async (): Promise<WorkerRequest> => {
    previousFile = await writeHandover(worker.resultDirectory, `${process.pid}-${crypto.randomUUID()}.base.json`, previous!.body, worker.env);
    return { ...request as FilesResponseWorkerRequest, deltaFrom: { bodyFile: previousFile, etag: previous!.etag } };
  };
  try {
    if (previous && deltaScope) {
      /* The worker that built this base still holds it, and a v1 base outlives
         its worker on disk: name it. A base this process knows only itself (one
         it re-encoded, a v2 base of another worker) rides in a file. */
      const v1 = !(request as FilesResponseWorkerRequest).boardEpoch;
      request = worker.deltaBases.get(deltaScope) === previous.etag || v1 && !worker.deltaBases.has(deltaScope)
        ? { ...request as FilesResponseWorkerRequest, deltaFrom: { etag: previous.etag } }
        : await withBaseFile();
    }
    let result: FilesResponseWorkerWireRepresentation;
    try {
      result = await askWorker(worker, request, filesResponseWorkerTimeoutMs(request, runtime), callerDeadlineMs);
    } catch (error) {
      if (!(error instanceof FilesDeltaBaseMissingError) || !previous || !deltaScope || previousFile || worker.retired) throw error;
      /* It refused before building: ask once more with the base in a file. */
      worker.deltaBases.delete(deltaScope);
      request = await withBaseFile();
      result = await askWorker(worker, request, filesResponseWorkerTimeoutMs(request, runtime), callerDeadlineMs);
    }
    answered = result;
    const { bodyFile, gzipFile, deltaFile, deltaBase, snapshotEpoch, snapshotGeneration, stateWritesJson, livenessJson, ...metadata } = result;
    const stateWrites = stateWritesJson ? JSON.parse(stateWritesJson) as StateWriteHealth : undefined;
    if (stateWrites && (!record(stateWrites)
      || !["ok", "disk-full"].includes(stateWrites.state)
      || (stateWrites.since !== null && typeof stateWrites.since !== "string")
      || (stateWrites.freeBytes !== null && (typeof stateWrites.freeBytes !== "number" || !Number.isFinite(stateWrites.freeBytes))))) {
      throw new Error("files response worker emitted invalid write health");
    }
    const body = await readBody(worker, bodyFile);
    const gzip = gzipFile ? await readGzip(worker, gzipFile) : undefined;
    const delta = deltaFile && deltaBase ? { base: deltaBase, body: await readBody(worker, deltaFile) } : undefined;
    const generation = snapshotGeneration !== undefined && /^\d+$/.test(snapshotGeneration) ? Number(snapshotGeneration) : undefined;
    const snapshotRead = snapshotEpoch && generation !== undefined && Number.isSafeInteger(generation)
      ? { epoch: snapshotEpoch, generation }
      : undefined;
    const liveness = livenessJson === undefined ? undefined : parseLivenessWitness(livenessJson);
    pool.__llvFilesResponseWorkerBuilds = (pool.__llvFilesResponseWorkerBuilds ?? 0) + 1;
    if (deltaScope) {
      if (/^"[0-9a-f]{40}"$/.test(metadata.etag)) worker.deltaBases.set(deltaScope, metadata.etag);
      else worker.deltaBases.delete(deltaScope);
    }
    return { ...metadata, body, ...(gzip ? { gzip } : {}), ...(stateWrites ? { stateWrites, stateDataWrites: stateWrites } : {}), ...(delta ? { delta } : {}), ...(liveness ? { liveness } : {}), ...(snapshotRead ? { snapshotRead } : {}) };
  } finally {
    if (answered) await releaseAnswer(worker, [answered.bodyFile, answered.gzipFile, answered.deltaFile]);
    if (previousFile) await fs.promises.rm(previousFile, { force: true }).catch(() => undefined);
    if (!worker.retired) holdEventLoop(worker, false);
  }
}

/**
 * Build the `/api/files` representation off the request thread (#1157), in one
 * resident worker rather than one worker per request (#1814). Builds are
 * serialised: the worker holds a whole projection while it builds one, and
 * a burst of polls is what this exists to serve from a single process.
 */
export function buildFilesResponseInWorker(
  request: FilesResponseWorkerRequest,
  runtime: FilesResponseWorkerRuntime = testRuntime ?? {},
  previous?: { body: string; etag: string },
): Promise<FilesResponseRepresentation> {
  const previousBuild = pool.__llvFilesResponseWorkerTail ?? Promise.resolve();
  const endQueue = seatTickQueueSpan("files.project.queue");
  const current = previousBuild.catch(() => undefined).then(async () => {
    endQueue();
    const endService = seatTickQueueSpan("files.project.service");
    try { return await dispatch(request, runtime, previous); }
    finally { endService(); }
  });
  pool.__llvFilesResponseWorkerTail = current.then(() => undefined, () => undefined);
  return current;
}


/** Use the existing bounded worker queue and lifetime for seat source reads. */
export function runSeatSourceInWorker(request: SeatSourceWorkerRequest, runtime: FilesResponseWorkerRuntime = testRuntime ?? {}): Promise<FilesResponseRepresentation> {
  assertSeatTickWork();
  /* The deadline bounds this one request. The worker's cap, which stops the
     worker, stays `runtime.timeoutMs`. */
  const budget = seatTickWorkRemainingMs();
  /* While the worker still owes an answer nobody waits for, a seat check
     would spend its time behind that work, so it retries on the next check.
     A source already cut on the previous check is that retry: it waits in the
     queue within its own deadline, or it would be deferred again every check. */
  const owed = seatTickSourceOwed();
  const deferred = () => budget !== undefined && !owed && (pool.__llvFilesResponseWorker?.abandoned.size ?? 0) > 0;
  if (deferred()) return Promise.reject(new DeadlineExceededError("seat source worker deferred to the next check", 0));
  const deadline = Date.now() + Math.min(runtime.timeoutMs ?? FILES_RESPONSE_WORKER_TIMEOUT_MS, budget ?? Infinity,
    request.type === "phone-cards" ? 3000 : Infinity);
  const previous = pool.__llvFilesResponseWorkerTail ?? Promise.resolve();
  const endQueue = seatTickQueueSpan(`files.${request.type}.queue`);
  let expired = false;
  let timer: ReturnType<typeof setTimeout>;
  const current = previous.catch(() => undefined).then(async () => {
    endQueue();
    assertSeatTickWork();
    const remaining = deadline - Date.now();
    if (expired || remaining <= 0) throw new DeadlineExceededError("seat source worker deadline exceeded in queue", 0);
    if (deferred()) throw new DeadlineExceededError("seat source worker deferred to the next check", 0);
    const endService = seatTickQueueSpan(`files.${request.type}.service`);
    try { return await dispatch(request.type === "seat-rule-reports" ? { ...request, deadlineAt: deadline } : request, runtime, undefined, remaining); }
    finally { endService(); }
  });
  pool.__llvFilesResponseWorkerTail = current.then(() => undefined, () => undefined);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(new DeadlineExceededError("seat source worker deadline exceeded", 0)); }, Math.max(1, deadline - Date.now()));
  });
  return Promise.race([current, timeout]).finally(() => { endQueue(); clearTimeout(timer); });
}

/** `board` names a representation the resident worker may have built itself.
 * When it was its last build of the scope, the answer comes from the board the
 * worker holds, which by its turn is this one or a newer one. */
export async function seatAgendaInWorker(body: string, project: string, now: number, runtime: FilesResponseWorkerRuntime = testRuntime ?? {}, seatConversationId?: string, pauses?: import("@/lib/attention/seatAgenda").SeatAgendaPauses,
  board?: { scope: string; etag: string }): Promise<import("@/lib/monitor/types").SeatTickAgendaInput> {
  const ask = { type: "seat-agenda" as const, project, now, seatConversationId, pauses };
  if (board && pool.__llvFilesResponseWorker?.deltaBases.get(board.scope) === board.etag) {
    try { return JSON.parse((await runSeatSourceInWorker({ ...ask, boardScope: board.scope }, runtime)).body); }
    catch (error) { if (!(error instanceof FilesDeltaBaseMissingError)) throw error; }
  }
  // The frame carries a filename. Serialising the whole board into the pipe
  // would recreate the large synchronous encode on the Viewer.
  const directory = runtime.env?.LLV_STATE_DIR ? path.resolve(runtime.env.LLV_STATE_DIR, "files-response-results") : statePath("files-response-results");
  const file = await writeHandover(directory, `seat-agenda-${crypto.randomUUID()}.json`, body, runtime.env);
  try {
    const result = await runSeatSourceInWorker({ ...ask, bodyFile: file }, runtime);
    return JSON.parse(result.body);
  } finally { await fs.promises.rm(file, { force: true }); }
}
