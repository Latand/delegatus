/**
 * The launcher's half of self-update (#2007), for an install that is a git
 * checkout started by `bin/cli.mjs`.
 *
 * The Viewer builds an update in a release directory of its own and publishes
 * it to a pointer file; it cannot restart itself, because the web process IS
 * the page the operator is looking at, and the CLI stops everything when that
 * child exits. So the CLI stays the supervisor, and this module gives it the
 * three things the Viewer's Update surface needs from it:
 *
 * - **A record of what runs.** Each child's PID and `/proc` start identity,
 *   the short SHA of the release it was started from, and its state, written
 *   atomically to `<state>/self-update/launcher-<installId>.json`. The Viewer
 *   reads it to show both processes; it never signals a process itself.
 * - **The installed release, read at every start.** The pointer the Viewer
 *   publishes (`release-<installId>.json`) is honoured only when its directory
 *   still holds a built checkout of the named commit; anything else falls back
 *   to the package root, so a half-written or deleted release never stops the
 *   Viewer from starting.
 * - **Restart requests.** The Viewer writes `request-<installId>.json`
 *   (`{ requestId, role }`); the CLI picks it up on its next poll and restarts
 *   that one child from the installed release.
 *
 * Plain JS beside `server-runtime.mjs`: `bin/` is outside the TS build, and the
 * Viewer's reader (`src/lib/selfUpdate/launcher.ts`) agrees with this writer on
 * the JSON shape alone.
 */
/* FIRST: fold DELEGATUS_* into LLV_* before anything below reads the
   environment (docs/design/rename-delegatus.md §5). */
import "./envAlias.mjs";
import { darwinKernelIdentity } from "./darwin-process-identity.mjs";
import { windowsStartIdentity } from "./windows-process-identity.mjs";

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { get as httpGet } from "node:http";
import { basename, dirname, join } from "node:path";

import { appDirIn } from "./appDir.mjs";
import { VIEWER_PAGE_CHECK_TIMEOUT_MS, waitForStartupProgress } from "./launcher-deadline.mjs";
export { RUNTIME_HOST_STARTUP_CEILING_MS, TERMINAL_BOOTSTRAP_TIMEOUT_MS } from "./launcher-deadline.mjs";

export const RECORD_VERSION = 1;
export const GIT_PROBE_TIMEOUT_MS = 2_000;
const REQUEST_ROLES = new Set(["web", "runtime-host", "relaunch"]);

/**
 * @param {{ stateDirectory: string, cacheDirectory: string, installId: string }} input
 */
export function selfUpdatePaths({ stateDirectory, cacheDirectory, installId }) {
  const base = join(stateDirectory, "self-update");
  return {
    record: join(base, `launcher-${installId}.json`),
    request: join(base, `request-${installId}.json`),
    releasePointer: join(base, `release-${installId}.json`),
    trial: join(base, `trial-${installId}.json`),
    adopt: join(base, `adopt-${installId}.json`),
    readiness: join(base, `readiness-${installId}.json`),
    startupOutput: join(base, `startup-output-${installId}.json`),
    /* Each release holds its own node_modules and .next (well over a
       gigabyte), so they live in the cache, not in the state directory. */
    releasesDir: join(appDirIn(cacheDirectory), "self-update", installId, "releases"),
  };
}

/** Field 22 of /proc/<pid>/stat: the start time in clock ticks. Null where
    there is no /proc (the record then carries no identity, and the Viewer
    treats the process as unverifiable rather than as the same process). */
/** The identity written by the runtime-host fence, distinct from old
    launcher records which retain bare Linux ticks or macOS ps start time. */
export function runtimeHostStartIdentity(pid) {
  if (process.platform === "darwin") return darwinKernelIdentity(pid);
  const identity = readStartIdentity(pid);
  return process.platform === "win32" ? identity : identity === null ? null : `${pid}:${identity}`;
}

/** The boot and pid namespace a recorded pid belongs to, in the format
    src/lib/processIdentity.ts records for agent hosts. Linux start ticks
    count from boot, so a pid and start identity prove nothing without it. */
export function currentBootEpoch(platform = process.platform, run = spawnSync) {
  if (platform === "linux") {
    try {
      const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      const namespace = readlinkSync("/proc/self/ns/pid");
      return bootId && namespace ? `linux:${bootId}:pidns:${namespace}` : null;
    } catch {
      return null;
    }
  }
  if (platform === "darwin") {
    const result = run("sysctl", ["-n", "kern.boottime"], { encoding: "utf8", timeout: 2_000 });
    const match = typeof result.stdout === "string" ? /sec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)/.exec(result.stdout) : null;
    return match ? `darwin:${match[1]}:${match[2]}` : null;
  }
  return null;
}

export function readStartIdentity(pid, platform = process.platform, run = spawnSync) {
  if (platform === "win32") return windowsStartIdentity(pid, run);
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    if (platform === "darwin") {
      const result = run("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", timeout: 2_000 });
      return result.status === 0 && result.stdout.trim() ? `ps:${result.stdout.trim()}` : null;
    }
    return null;
  }
}

export function headRevision(dir, timeout = GIT_PROBE_TIMEOUT_MS) {
  const result = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8",
    timeout, killSignal: "SIGKILL" });
  // An unverifiable pointer is never selected. Callers that own an in-flight
  // apply can durably refuse it; ordinary starts use the package root.
  if (result.error?.code === "ETIMEDOUT") return null;
  return result.status === 0 ? result.stdout.trim() : null;
}

export function isGitCheckout(dir) {
  return existsSync(join(dir, ".git"));
}

function packageRevision(packageRoot) {
  try {
    const revision = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).gitHead;
    return typeof revision === "string" && /^[0-9a-f]{40}$/.test(revision) ? revision : null;
  } catch {
    return null;
  }
}

/**
 * The release the next start runs: the published pointer when its directory
 * is a built checkout of the named commit, else the package root.
 *
 * The pointer also names the package root's HEAD when it was published. A
 * package root that moved since was updated by hand (`git pull`, a build), and
 * that newer choice wins over an older self-update release.
 *
 * @returns {{ dir: string, sha: string | null, published: boolean, kind?: "package" }}
 */
export function installedRelease(pointerFile, packageRoot) {
  const rootHead = isGitCheckout(packageRoot) ? headRevision(packageRoot) : null;
  try {
    const parsed = JSON.parse(readFileSync(pointerFile, "utf8"));
    if (parsed.kind === "package" && typeof parsed.dir === "string" && /^[0-9a-f]{40}$/.test(parsed.sha)) {
      const base = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
      const next = JSON.parse(readFileSync(join(parsed.dir, "package.json"), "utf8"));
      if (base.version === parsed.baseVersion && next.version === parsed.version
        && existsSync(join(parsed.dir, "dist", "standalone", "server.js")) && existsSync(join(parsed.dir, "dist", "runtime-host.mjs")))
        return { dir: parsed.dir, sha: parsed.sha, published: true, kind: "package" };
    }
    const sha = typeof parsed?.sha === "string" && /^[0-9a-f]{40}$/.test(parsed.sha) ? parsed.sha : null;
    const dir = typeof parsed?.dir === "string" ? parsed.dir : null;
    const rootUnmoved = typeof parsed?.checkoutHead !== "string" || parsed.checkoutHead === rootHead;
    if (sha && dir && rootUnmoved && existsSync(join(dir, ".next", "BUILD_ID")) && headRevision(dir) === sha) {
      return { dir, sha, published: true };
    }
  } catch {
    /* No pointer yet, or an unreadable one: the package root is the release. */
  }
  return { dir: packageRoot, sha: rootHead ?? packageRevision(packageRoot), published: false };
}

/** The runtime host's entry inside one release, chosen the way
    `cliRuntimeHostConfig` chooses it for the package root. */
export function hostEntrypoint(root) {
  const bundled = join(root, "dist", "runtime-host.mjs");
  return existsSync(bundled) ? bundled : join(root, "src", "runtime-host", "main.ts");
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  try {
    for (let attempt = 0; ; attempt++) {
      try { renameSync(temporary, file); break; }
      catch (error) {
        // A concurrent reader or NTFS scanner can briefly deny replacement.
        // The final healthy/requestId write may have no later flush, so
        // dropping it leaves terminal custody waiting on "starting" forever.
        // Retain the prior atomic record throughout this bounded retry.
        if (process.platform !== "win32" || attempt === 100 || !["EPERM", "EBUSY"].includes(error.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  } finally { rmSync(temporary, { force: true }); }
}

function emptyProcess() {
  return { state: "stopped", pid: null, startIdentity: null, startedAt: null, revision: null, error: null, requestId: null };
}

/**
 * @param {string} file
 * @param {{ checkout: string | null, releasesDir: string, releasePointer: string, requestFile: string, port: number, socket: string }} base
 */
export function createLauncherRecord(file, base, clock = () => Date.now()) {
  const bootEpoch = currentBootEpoch();
  const record = {
    version: RECORD_VERSION,
    launcher: { pid: process.pid, startIdentity: readStartIdentity(process.pid), ...(bootEpoch ? { bootEpoch } : {}), autoAdmission: 1,
      ...(process.platform !== "win32" && typeof process.execve === "function" ? { relaunch: 1 } : {}),
      revision: null, requestId: null, state: "starting", error: null },
    ...base,
    web: emptyProcess(),
    runtimeHost: emptyProcess(),
    updatedAt: new Date(clock()).toISOString(),
  };
  const flush = () => {
    record.updatedAt = new Date(clock()).toISOString();
    try {
      writeJsonAtomic(file, record);
    } catch (error) {
      /* The record serves the Update surface; failing to write it must never
         take the Viewer down. */
      console.error(`[self-update] could not write ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  return {
    file,
    read: () => record,
    /** @param {"web" | "runtimeHost" | "launcher"} role */
    set(role, patch) {
      record[role] = { ...record[role], ...patch };
      flush();
    },
    /** A child was spawned from `release`: its PID and identity are recorded
        before anything waits on it. */
    started(role, child, release) {
      record[role] = {
        ...record[role],
        state: "starting",
        pid: child.pid ?? null,
        startIdentity: child.pid ? readStartIdentity(child.pid) : null,
        startedAt: new Date(clock()).toISOString(),
        revision: release.sha ? release.sha.slice(0, 7) : null,
        error: null,
      };
      flush();
    },
    remove() {
      try {
        const current = JSON.parse(readFileSync(file, "utf8"));
        if (current?.launcher?.pid !== record.launcher.pid
          || current?.launcher?.startIdentity !== record.launcher.startIdentity) return;
        // Graceful shutdown can land after the Viewer published an apply but
        // before its request became a durable trial. Keep the original owner
        // fence until the apply settles; cold recovery must verify that owner.
        let apply;
        try { apply = JSON.parse(readFileSync(join(dirname(file), "apply.json"), "utf8")); }
        catch (error) {
          if (error.code !== "ENOENT") return; // Unreadable custody is retained.
        }
        if (apply && apply.releasePointer === record.releasePointer
          && (apply.launcherPid === record.launcher.pid && apply.launcherIdentity === record.launcher.startIdentity
            || current.launcher.requestId === apply.requestId)) {
          if (["building", "ready", "switching"].includes(apply.state)) return;
          // Terminal persistence and hold release are separate writes. Retain
          // the original owner across a signal between those two boundaries.
          let drain, gate;
          try { drain = JSON.parse(readFileSync(join(dirname(file), "auto-drain.json"), "utf8")); }
          catch (error) { if (error.code !== "ENOENT") return; }
          try { gate = JSON.parse(readFileSync(join(dirname(file), "auto-admission.json"), "utf8")); }
          catch (error) { if (error.code !== "ENOENT") return; }
          if (drain?.id === apply.requestId || apply.autoGateId && gate?.id === apply.autoGateId) return;
        }
        rmSync(file, { force: true });
      } catch (error) {
        if (error.code !== "ENOENT") console.error("[self-update] could not remove the owned launcher record.");
      }
    },
  };
}

/**
 * Polls for a restart request and hands each one to `handle`, one at a time.
 * A request that arrives while another is handled waits in its file. A
 * Ordinary restarts consume before handling. Relaunch consumes only after
 * its controller has persisted the trial that owns crash recovery.
 *
 * Work the installation admits is known to the Viewer alone: the registry and
 * the pipelines live in its database, and the files of an open turn move with
 * every event. The launcher therefore reads no work evidence of its own. An
 * automatic request is admitted by the Viewer before the handler runs, and a
 * handler that waits on anything afterwards asks again through `readmit`, so
 * the Viewer's read is the last awaited step before anything is stopped.
 *
 * @param {string} requestFile
 * @param {(request: { requestId: string, role: "web" | "runtime-host" | "relaunch", target?: string, rollbackPointer?: string | null }, dispatchFence: (consumed?: boolean) => boolean, readmit: () => Promise<boolean>) => Promise<void | false>} handle
 * @param {{ intervalMs?: number, admitAuto?: (request: { requestId: string, role: "web" | "runtime-host" | "relaunch", autoGateId: string }) => Promise<boolean>, isStopping?: () => boolean }} options
 */
export function watchRestartRequests(requestFile, handle, { intervalMs = 500, admitAuto = async () => false, isStopping = () => false } = {}) {
  let busy = false;
  const gateFile = join(dirname(requestFile), "auto-admission.json");
  const poll = async () => {
    if (busy || isStopping() || !existsSync(requestFile)) return;
    let request = null;
    try {
      request = JSON.parse(readFileSync(requestFile, "utf8"));
    } catch {
      request = null;
    }
    if (!request || typeof request.requestId !== "string" || !REQUEST_ROLES.has(request.role)) {
      rmSync(requestFile, { force: true });
      return;
    }
    busy = true;
    let admitted = request.autoGateId === undefined;
    let retain = false;
    const original = readFileSync(requestFile, "utf8");
    const recordFile = join(dirname(requestFile), basename(requestFile).replace(/^request/, "launcher"));
    const owner = () => { try { return JSON.stringify(JSON.parse(readFileSync(recordFile, "utf8"))?.launcher); } catch { return null; } };
    const originalOwner = owner();
    const originalGate = request.autoGateId ? (() => { try { return readFileSync(gateFile, "utf8"); } catch { return null; } })() : null;
    const dispatchFence = (consumed = false) => {
      try {
        let pending = null;
        try { pending = readFileSync(requestFile, "utf8"); } catch (error) { if (error.code !== "ENOENT") return false; }
        if (pending !== original) {
          if (!consumed || pending !== null) return false;
          const trial = JSON.parse(readFileSync(join(dirname(requestFile), basename(requestFile).replace(/^request/, "trial")), "utf8"));
          if (trial.requestId !== request.requestId || trial.target !== request.target) return false;
        }
        if (owner() !== originalOwner) return false;
        if (request.autoGateId) {
          const bytes = readFileSync(gateFile, "utf8"), gate = JSON.parse(bytes);
          if (bytes !== originalGate || gate.id !== request.autoGateId || gate.until <= Date.now()) return false;
          if (gate.issuerPid !== undefined && (!gate.issuerIdentity || readStartIdentity(gate.issuerPid) !== gate.issuerIdentity)) return false;
        }
        return true;
      } catch { return false; }
    };
    const rejected = (detail) => {
      const file = `${requestFile}.result.json`;
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, JSON.stringify({ requestId: request.requestId, state: "rejected", detail }), { mode: 0o600 });
      renameSync(temporary, file);
    };
    try {
      if (request.autoGateId !== undefined) {
        let gate = null;
        try { gate = JSON.parse(readFileSync(gateFile, "utf8")); } catch { /* no valid admission */ }
        if (typeof request.autoGateId !== "string" || gate?.id !== request.autoGateId || typeof gate.until !== "number" || gate.until <= Date.now()
          || !await admitAuto(request)) {
          if (isStopping()) return;
          retain = request.role === "relaunch";
          rejected("Final automatic admission was refused or expired");
          return;
        }
      }
      if (isStopping()) return;
      // The admission HTTP read may outlive its gate or its issuer. This is
      // synchronous with dispatch and never consumes a stale relaunch request.
      if (request.autoGateId) {
        let gate;
        try { gate = JSON.parse(readFileSync(gateFile, "utf8")); } catch { /* stale */ }
        if (!gate || gate.id !== request.autoGateId || gate.until <= Date.now()
          || readFileSync(gateFile, "utf8") !== originalGate) {
          retain = request.role === "relaunch";
          rejected("Final automatic dispatch has stale gate or issuer custody"); return;
        }
      }
      if (!dispatchFence()) {
        retain = true; rejected("Final dispatch has stale launcher custody"); return;
      }
      admitted = true;
      // Do not remove a newer request that arrived while admission was read.
      try {
        if (JSON.parse(readFileSync(requestFile, "utf8")).requestId !== request.requestId) return;
      } catch { return; }
      if (request.role !== "relaunch") rmSync(requestFile, { force: true });
      if (await handle(request, dispatchFence, () => admitAuto(request)) === false) retain = true;
    } catch (error) {
      if (!isStopping() && !admitted) rejected("Final automatic admission could not be verified");
      console.error(`[self-update] restart of ${request.role} failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (!retain && !isStopping() && (request.autoGateId || request.role === "relaunch")) {
        try {
          if (JSON.parse(readFileSync(requestFile, "utf8")).requestId === request.requestId) rmSync(requestFile, { force: true });
        } catch { /* already consumed */ }
      }
      if (!retain && !isStopping() && request.autoGateId && request.role !== "relaunch") {
        try {
          if (JSON.parse(readFileSync(gateFile, "utf8")).id === request.autoGateId) rmSync(gateFile, { force: true });
        } catch { /* already removed */ }
      }
      busy = false;
    }
  };
  const timer = setInterval(() => { void poll(); }, intervalMs);
  timer.unref?.();
  return {
    poll,
    stop() { clearInterval(timer); },
  };
}

// Only a code/class is safe here: fetch errors can echo authentication headers.
function readinessError(error) {
  const kind = [error?.code, error?.name].find((value) => typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(value));
  return kind ? `Viewer readiness probe failed (${kind})` : "Viewer readiness probe failed";
}

/** @typedef {{ phase: "files" | "page" | "chunk", status: "running" | "ready" | "failed", elapsedMs?: number, detail?: string | null, httpStatus?: number, error?: string, endpoint?: string }} ReadinessPhase */

export const MCP_WORKER_FAILURE = "The MCP task worker could not start. Reinstall Delegatus.";

const READY_ROUTE = "/api/ready";
const LEGACY_READY_ROUTE = "/api/files";
const readinessSleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

/** A package update target is selected by a revision-bearing pointer. Its
 * executable might be stale, so the route files cannot grant legacy fallback. */
export function releaseHasRevisionReadiness(release) {
  if (release?.kind === "package") return true;
  if (!release?.dir) return false;
  // Source proves the selected checkout's protocol even when its retained
  // build output predates that source. Compiled route output covers packaged
  // releases that omit the source tree.
  return existsSync(join(release.dir, "src/app/api/ready/route.ts"))
    || existsSync(join(release.dir, ".next/server/app/api/ready/route.js"))
    // npm packages execute from dist/standalone. Its compiled route tree is
    // the protocol declaration for that selected artifact.
    || existsSync(join(release.dir, "dist/standalone/.next/server/app/api/ready/route.js"));
}

/** Authorization values must survive both header construction and parsing
 * byte-for-byte, since the Viewer compares against the stored key verbatim. */
export function accessKeyCanRoundTrip(value) {
  return typeof value === "string" && value.length > 0
    && value.trim() === value && !/[^\t\x20-\x7e]/.test(value);
}

/**
 * @param {number} port
 * @param {string} endpoint
 * @param {string | null} revision
 * @param {number} timeoutMs
 * @param {Record<string, string>} headers
 * @param {AbortSignal} [signal]
 */
function probeViewer(port, endpoint, revision, timeoutMs, headers, signal) {
  return new Promise(resolve => {
    const suffix = endpoint === READY_ROUTE ? `?revision=${encodeURIComponent(revision ?? "")}` : "";
    const request = httpGet(`http://127.0.0.1:${port}${endpoint}${suffix}`, { headers, signal }, response => {
      response.resume();
      resolve({
        httpStatus: response.statusCode,
        revision: response.headers["x-delegatus-viewer-revision"],
        startupFailure: response.headers["x-delegatus-startup-failure"],
      });
    });
    request.on("error", error => resolve({ error: readinessError(error) }));
    const timer = setTimeout(() => {
      resolve({ error: "deadline" });
      request.destroy();
    }, timeoutMs);
    request.once("close", () => clearTimeout(timer));
  }).catch(error => ({ error: readinessError(error) }));
}

/** @typedef {{ phase: string | null, lastProgress: string }} StartupProgress */
/** @typedef {[sequence: number, detail: StartupProgress, observedAt: number]} StartupMarker */

/** The release is fixed for this child's lifetime. A legacy-eligible release
 * may use the fallback probe within the same budget.
 * @param {number} port
 * @param {{ revision: string | null, silenceMs: number, deadline?: number, allowLegacyFallback?: boolean, signal?: AbortSignal, assertChildRunning?: () => void, probeAccess?: () => { headers: Record<string, string>, accessKeyUnsendable?: boolean }, onPhase?: (event: ReadinessPhase) => void, startupProgress?: () => StartupMarker[], onTimeout?: (detail: { reason: "silence" | "ceiling", phase: string | null, lastProgress: string | null }) => void, now?: () => number, sleep?: (ms: number, signal?: AbortSignal) => Promise<void>, probe?: typeof probeViewer }} options
 */
export async function waitForViewerReadiness(port, {
  revision, silenceMs, deadline = Infinity, allowLegacyFallback = !revision, signal, assertChildRunning = () => {},
  probeAccess = () => ({ headers: {}, accessKeyUnsendable: false }), onPhase = () => {},
  startupProgress = () => [], onTimeout = () => {},
  now = () => performance.now(), sleep, probe = probeViewer,
}) {
  if (!revision && !allowLegacyFallback) return false;
  let endpoint = revision ? READY_ROUTE : LEGACY_READY_ROUTE;
  return waitForStartupProgress({
    deadline, silenceMs, intervalMs: 200, signal, now, sleep,
    onTimeout: ({ ceiling, lastProgress }) => onTimeout({
      reason: ceiling ? "ceiling" : "silence",
      phase: lastProgress?.phase ?? null,
      lastProgress: lastProgress?.lastProgress ?? null,
    }),
    check: async (remaining, record) => {
      const collectProgress = () => {
        for (const marker of startupProgress()) record("viewer", ...marker);
      };
      while (true) {
        assertChildRunning();
        collectProgress();
        if (remaining() <= 0) return false;
        // The legacy probe goes through the same release access perimeter.
        const { headers, accessKeyUnsendable } = probeAccess();
        if (remaining() <= 0) return false;
        onPhase({ phase: "files", status: "running", endpoint });
        const started = now();
        const budget = remaining();
        const result = budget > 0
          ? await probe(port, endpoint, revision, Math.ceil(Math.min(5_000, budget)), headers, signal)
          : { error: "deadline" };
        const observedAt = now();
        assertChildRunning();
        collectProgress();
        const { httpStatus } = result;
        const error = result.error ?? (observedAt >= deadline || remaining(observedAt) < 0 ? "deadline"
          : endpoint === READY_ROUTE && httpStatus === 200 && result.revision !== revision ? "revision-mismatch" : undefined);
        const accessRefused = httpStatus === 401 || httpStatus === 403;
        // An unsendable key can prove a legacy listener. The separate page
        // probe still refuses the replacement and drives rollback.
        const ready = !error && (endpoint === READY_ROUTE
          ? httpStatus === 200
          : (httpStatus >= 200 && httpStatus < 400) || (accessKeyUnsendable && accessRefused));
        onPhase({ phase: "files", status: ready ? "ready" : "failed", endpoint, httpStatus, error, elapsedMs: now() - started,
          detail: error ?? (ready ? null : "http-status") });
        // Only the explicit terminal signal ends startup. Never echo probe text.
        if (!error && endpoint === READY_ROUTE && httpStatus === 503 && result.startupFailure === "mcp-worker") {
          throw new Error(MCP_WORKER_FAILURE);
        }
        // A legacy build's perimeter can deny the unknown route before Next
        // returns 404. Both statuses still require legacy eligibility.
        if (endpoint === READY_ROUTE && allowLegacyFallback && (httpStatus === 404 || accessRefused)) {
          endpoint = LEGACY_READY_ROUTE;
        } else return ready ? { ready: true, observedAt } : false;
      }
    },
  });
}


/**
 * A restarted web process is ready when `GET /` answers 200 and so does the
 * first script chunk that page references. `/` alone can answer 200 from a
 * server whose chunks are missing (the self-update prototype's first build
 * found exactly that), and the operator's next click needs those chunks.
 * Resolves with null when both answer, else with what did not.
 *
 * `headers` carries the `probe` service tag (`probeHeadersFrom`): on a team
 * install the page is shown only to a member, and the tag is how the
 * launcher's own probe reads it (sign-in-and-team §4.2).
 * @param {number} port
 * @param {number} [timeoutMs]
 * @param {Record<string, string>} [headers]
 * @param {(event: ReadinessPhase) => void} [onPhase]
 */
export async function probePageAndChunk(port, timeoutMs = 5_000, headers = {}, onPhase = () => {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  let phase = "page";
  let started = performance.now();
  let failure = null;
  let httpStatus;
  let probeError;
  const finish = () => onPhase({ phase, status: failure ? "failed" : "ready", elapsedMs: performance.now() - started,
    detail: failure, httpStatus, error: probeError });
  onPhase({ phase, status: "running" });
  try {
    const page = await fetch(`http://127.0.0.1:${port}/`, { signal, redirect: "manual", headers });
    httpStatus = page.status;
    const html = page.status === 200 ? await page.text() : (await page.body?.cancel(), "");
    if (page.status !== 200) return failure = `GET / answered ${page.status}`;
    const chunk = /["'](\/_next\/static\/[^"'?#]+\.js)["']/.exec(html)?.[1];
    if (!chunk) return null;
    finish();
    phase = "chunk";
    httpStatus = undefined;
    started = performance.now();
    onPhase({ phase, status: "running" });
    const asset = await fetch(`http://127.0.0.1:${port}${chunk}`, { signal, redirect: "manual" });
    httpStatus = asset.status;
    await asset.body?.cancel();
    return failure = asset.status === 200 ? null : `GET ${chunk} answered ${asset.status}`;
  } catch (error) {
    return failure = probeError = readinessError(error);
  } finally {
    finish();
  }
}

// One budget for the complete page+chunk sequence, including retry backoff.
// A refused member credential cannot improve by waiting; preserve its receipt.
/** @param {number} port
 * @param {{ timeoutMs?: number, attemptTimeoutMs?: number, intervalMs?: number, headers?: Record<string, string>, onPhase?: (event: ReadinessPhase) => void, now?: () => number, sleep?: (milliseconds: number) => Promise<void>, probe?: (port: number, timeoutMs: number, headers: Record<string, string>, onPhase: (event: ReadinessPhase) => void) => Promise<string | null> }} [options]
 */
export async function waitForPageAndChunk(port, {
  timeoutMs = VIEWER_PAGE_CHECK_TIMEOUT_MS, attemptTimeoutMs = 5_000, intervalMs = 200,
  headers = {}, onPhase = () => {}, now = () => performance.now(),
  sleep = readinessSleep,
  probe = probePageAndChunk,
} = {}) {
  const deadline = now() + timeoutMs;
  let failure = "Viewer readiness deadline expired";
  while (now() < deadline) {
    failure = await probe(port, Math.max(1, Math.ceil(Math.min(attemptTimeoutMs, deadline - now()))), headers, onPhase);
    if (!failure || /^GET \/ answered 40[13]$/.test(failure)) return failure;
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, remaining));
  }
  return failure;
}

function readinessReason(detail) {
  if (detail === null || detail === undefined) return null;
  if (["http-status", "probe-error", "deadline", "revision-mismatch", "startup-budget", "startup-silence"].includes(detail)) return detail;
  if (detail === "Viewer readiness deadline expired") return "deadline";
  if (/^(?:The server didn't respond within \d+ seconds|Сервер не відповів за \d+ секунд)\. \[[a-z -]+\]$/i.test(detail)) return "deadline";
  if (/^(?:The server made no startup progress for \d+ seconds?|Запуск сервера не просувався протягом \d+ с)\. \[/.test(detail)) return "startup-silence";
  if (/^(?:The server reached its startup deadline|Сервер вичерпав час на запуск)\. \[/.test(detail)) return "startup-budget";
  if (/^GET \/ answered [1-5]\d\d$/.test(detail)
    || /^GET \/_next\/static\/[^\s]+\.js answered [1-5]\d\d$/.test(detail)) return "http-status";
  if (/^Viewer readiness probe failed(?: \([A-Za-z][A-Za-z0-9_]{0,39}\))?$/.test(detail)) return "probe-error";
  return "probe-failed";
}

const startupPhases = ["http-ingress", "access", "release-authority", "state-compatibility", "registry", "activation"];
const startupReceipt = /^\[viewer startup phase\] ([a-z-]+) (?:(running|ready) (\d{1,10})|progress (\d{1,10}) (\d{1,10}))\r?$/;
const recordLimit = 451; // Keep roughly the last 90 s of immediate answers at a 200 ms cadence.

/** A bounded record survives launcher exec, including a rollback's own boot.
 * Each start retains four runs. The files phase also covers the new probe,
 * so an older launcher can preserve its observations when it rolls back.
 */
export function createReadinessJournal(file, { revision, pid }, clock = () => performance.now()) {
  let runs;
  try { runs = JSON.parse(readFileSync(file, "utf8")).runs; } catch { /* first boot */ }
  if (!Array.isArray(runs)) runs = [];
  runs = runs.slice(-3).map(previous => {
    if (!previous || typeof previous !== "object") return previous;
    return {
      ...previous,
      detail: readinessReason(previous.detail),
      phases: Object.fromEntries(["files", "page", "chunk"].map(phase => [phase, {
        ...(previous.phases?.[phase] ?? {}),
        detail: readinessReason(previous.phases?.[phase]?.detail),
      }])),
    };
  });
  const started = clock();
  const run = { revision, pid, startedAt: new Date().toISOString(), status: "running", elapsedMs: 0, startup: {},
    phases: Object.fromEntries(["files", "page", "chunk"].map(phase => [phase, { attempts: 0, elapsedMs: 0, status: "pending" }])) };
  runs.push(run);
  const phaseStarts = new Map();
  const attemptStarts = new Map();
  let startupLine = "";
  let phaseIndex = -1;
  let activeStartup = null;
  let sequence = 0;
  /** @type {StartupMarker[]} */
  const markers = [];
  let finished = false;
  const save = () => {
    run.elapsedMs = Math.max(0, Math.round(clock() - started));
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(temporary, JSON.stringify({ version: 1, runs }) + "\n", { mode: 0o600 });
      renameSync(temporary, file);
    } catch {
      try { rmSync(temporary, { force: true }); } catch { /* cleanup is best effort too */ }
      /* diagnostics never own candidate cleanup or rollback */
    }
  };
  save();
  return {
    /** @param {ReadinessPhase} event */
    observe({ phase, status, detail = null, elapsedMs, httpStatus, error, endpoint }) {
      const entry = run.phases[phase];
      const now = clock();
      if (status === "running") {
        entry.attempts += 1;
        if (!phaseStarts.has(phase)) phaseStarts.set(phase, now);
        attemptStarts.set(phase, now);
      } else {
        const observation = { status, elapsedMs: Math.max(0, Math.round(elapsedMs ?? (now - attemptStarts.get(phase)))) };
        if (endpoint) observation.endpoint = endpoint;
        if (httpStatus !== undefined) observation.httpStatus = httpStatus;
        if (error) observation.error = readinessReason(error) === "probe-error" ? error : readinessReason(error);
        entry.observations ??= [];
        if (entry.observations.length >= recordLimit) entry.observations.shift();
        entry.observations.push(observation);
      }
      entry.status = status;
      entry.elapsedMs = Math.max(0, Math.round(now - phaseStarts.get(phase)));
      entry.detail = readinessReason(detail);
      save();
    },
    observeStartupOutput(chunk) {
      if (finished) return;
      const lines = (startupLine + String(chunk)).split("\n");
      // A long diagnostic line cannot be a receipt. Retain only a sentinel
      // until its newline so an arbitrary suffix cannot become a receipt.
      startupLine = lines.pop() ?? "";
      if (startupLine.length > 120 || startupLine.startsWith("!")) startupLine = "!";
      for (const line of lines) {
        const match = line.length <= 120 && startupReceipt.exec(line);
        if (!match) continue;
        const [, name, status, elapsed, doneText, totalText] = match;
        const index = startupPhases.indexOf(name);
        if (index < 0 || index < phaseIndex) continue;
        const previous = run.startup[name];
        const observedAt = clock();
        if (status === "running") {
          if (index === phaseIndex) continue;
          activeStartup = { name, started: observedAt };
          run.startup[name] = { status, elapsedMs: Number(elapsed) };
        } else if (status === "ready") {
          if (previous?.status === "ready") continue;
          activeStartup = null;
          run.startup[name] = { ...previous, status, elapsedMs: Number(elapsed) };
        } else {
          if (activeStartup?.name !== name) continue;
          const done = Number(doneText), total = Number(totalText);
          if (done <= (previous.done ?? 0) || (total !== 0 && done > total)) continue;
          Object.assign(previous, { done, total, progressAtMs: Math.max(0, Math.round(observedAt - started)) });
        }
        phaseIndex = index;
        const { done, total } = run.startup[name];
        // Keep recent receipts in arrival order across one in-flight probe.
        if (markers.length >= 32) markers.shift();
        markers.push([++sequence, {
          phase: activeStartup?.name ?? null,
          lastProgress: done === undefined ? `${name} ${status}` : `${name} ${done}/${total || "?"}`,
        }, observedAt]);
        save();
      }
    },
    startupProgress() {
      return markers.splice(0);
    },
    /** @param {string | null} [detail] */
    finish(detail = null) {
      finished = true;
      if (activeStartup) {
        const { name, started } = activeStartup;
        run.startup[name] = { ...run.startup[name], status: detail ? "failed" : "running", elapsedMs: Math.max(0, Math.round(clock() - started)) };
      }
      run.status = detail ? "failed" : "ready";
      run.detail = readinessReason(detail);
      save();
    },
  };
}

/** How a child ended, as the record's error facts. */
export function exitError(child, startedAt, clock = () => Date.now()) {
  return {
    kind: "exit",
    code: child.exitCode ?? null,
    signal: child.signalCode ?? null,
    afterMs: Math.max(0, clock() - startedAt),
  };
}

/** The registry records an admission saw, by launch: each record's key, the
    epoch of its host claim and its pending launch, plus the spawn receipts.
    A record's status and timestamps move with every event of a turn that is
    already running, so they are not evidence of newly admitted work. The
    Viewer builds its work evidence from this over its own registry; the
    launcher has no registry to read. */
export function admittedRecords(file) {
  if (!file || typeof file.entries !== "object" || file.entries === null || Array.isArray(file.entries)) return null;
  const receipts = file.receipts && typeof file.receipts === "object" ? Object.keys(file.receipts).sort() : [];
  return [Object.keys(file.entries).sort().map(id => [id, file.entries[id]?.claimEpoch ?? null, file.entries[id]?.pendingAction ?? null]), receipts];
}
