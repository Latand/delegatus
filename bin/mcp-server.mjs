#!/usr/bin/env bun

/* FIRST: fold DELEGATUS_* into LLV_* before anything below reads the
   environment (docs/design/rename-delegatus.md §5). */
import "./envAlias.mjs";

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, fstatSync, readFileSync, mkdirSync, renameSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

import { viewerMcpStateContext } from "./mcp-state-paths.mjs";
import { mcpProcessIdentity, watchMcpOwner } from "./mcp-lifetime.mjs";
import { installMcpLifecycle, logMcpLifecycle } from "./mcp-lifecycle.mjs";
import {
  cliRuntimeHostConfig,
  discardUnsupportedApiCredentials,
  viewerChildProcessOptions,
  viewerServerBunRuntime,
} from "./server-runtime.mjs";

installMcpLifecycle("mcp-launcher");
discardUnsupportedApiCredentials();
import { installedRelease, isGitCheckout, selfUpdatePaths } from "./self-update-supervisor.mjs";

process.env.LLV_STATE_OWNER = "mcp";

const nativeHookMode = process.argv.includes("--native-caller-hook");
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
// A direct launcher invocation from the agent shell has no per-server env
// overlay. Use its host stamp only for that sandbox layout; explicit isolated
// roots remain authoritative for tests, builds and standalone clients.
const { configRoot, stateDirectory: stateDir } = viewerMcpStateContext(process.env, join(homedir(), ".config"));
process.env.XDG_CONFIG_HOME = configRoot;
process.env.LLV_STATE_DIR = stateDir;
const targetFile = process.env.LLV_VIEWER_DEPLOY_TARGET || join(stateDir, "viewer-release.json");
const selfUpdateConfig = isGitCheckout(packageRoot) ? cliRuntimeHostConfig(packageRoot) : null;
const selfUpdatePointer = selfUpdateConfig
  ? selfUpdatePaths({
      stateDirectory: selfUpdateConfig.stateDirectory,
      cacheDirectory: process.env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache"),
      installId: selfUpdateConfig.installId,
    }).releasePointer
  : null;
const capability = process.env.LLV_SPAWN_CAPABILITY;
const heartbeatPath = !nativeHookMode && /^[A-Za-z0-9_-]{43}$/.test(capability || "")
  ? join(stateDir, "mcp-runtime", "sessions", `${createHash("sha256").update(capability).digest("hex")}.json`)
  : null;
const startedAt = new Date().toISOString();
let lastSuccessfulCallAt = null;
let failedCalls = 0;
let ready = false;
let unreadySince = startedAt;
let activeReleaseId = null;
let transportUnverified = false;

function heartbeat() {
  if (!heartbeatPath) return;
  try {
    mkdirSync(dirname(heartbeatPath), { recursive: true, mode: 0o700 });
    const temporary = `${heartbeatPath}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ pid: process.pid, startedAt, checkedAt: new Date().toISOString(), ready, unreadySince, releaseId: activeReleaseId, lastSuccessfulCallAt, failedCalls }), { mode: 0o600 });
    renameSync(temporary, heartbeatPath);
  } catch (error) {
    console.error(`Viewer MCP liveness write failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
const heartbeatTimer = setInterval(heartbeat, 30_000);
heartbeatTimer.unref();
heartbeat();

function deployedPackageRoot() {
  /* `os.homedir()` rather than `$HOME` with a Linux-shaped default: on Windows
     HOME is not a Windows variable at all, and the fallback named a directory
     that exists on no machine running this. */
  let target;
  try {
    target = JSON.parse(readFileSync(targetFile, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      if (process.env.LLV_VIEWER_DEPLOY_TARGET?.trim()) throw new Error(`Viewer release target is missing: ${targetFile}`);
      return null;
    }
    throw new Error(`Could not read the Viewer release target: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!target
    || typeof target !== "object"
    || Array.isArray(target)
    || typeof target.image !== "string"
    || typeof target.container !== "string"
    || typeof target.endpoint !== "string"
    || typeof target.revision !== "string"
    || !/^[0-9a-f]{40}$/.test(target.revision)) {
    throw new Error("The active Viewer release target is invalid.");
  }
  const runtime = target.mcpRuntime;
  if (runtime === undefined) return { root: packageRoot, revision: target.revision, releaseId: null };
  if (!runtime
    || typeof runtime !== "object"
    || runtime.source !== "managed"
    || typeof runtime.releaseId !== "string"
    || !/^[a-z0-9-]+$/.test(runtime.releaseId)
    || typeof runtime.revision !== "string"
    || runtime.revision !== target.revision
    || !/^[0-9a-f]{40}$/.test(runtime.revision)
    || typeof runtime.artifactDigest !== "string"
    || !/^[0-9a-f]{64}$/.test(runtime.artifactDigest)
    || typeof runtime.stagedAt !== "string") {
    throw new Error("The active Viewer release has an invalid MCP runtime identity.");
  }
  const releasesRoot = join(stateDir, "mcp-runtime", "releases");
  const releaseRoot = join(releasesRoot, runtime.releaseId);
  const bundle = join(releaseRoot, "dist", "mcp-server.mjs");
  let bundled;
  try {
    bundled = readFileSync(bundle);
  } catch (error) {
    /* A published target with no bundle is a temporary release gap. Keep the
       session's stdio pipe and ask the caller to retry. */
    if (error?.code === "ENOENT") {
      const gap = new Error("The published MCP runtime is temporarily unavailable; retry the call.");
      gap.recoverable = true;
      throw gap;
    }
    throw new Error(`Could not read the published MCP runtime bundle: ${error instanceof Error ? error.message : String(error)}`);
  }
  const artifactDigest = createHash("sha256").update(bundled).digest("hex");
  if (artifactDigest !== runtime.artifactDigest) {
    throw new Error("MCP runtime bundle digest does not match the active release.");
  }
  return { root: releaseRoot, revision: target.revision, releaseId: runtime.releaseId };
}

let cachedTargetSignature = null;
let cachedRuntime = null;
function fileSignature(file) {
  if (!file) return "absent";
  try {
    const stat = statSync(file);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return "absent";
  }
}
function selectedRuntime() {
  const signature = `${fileSignature(targetFile)}\0${fileSignature(selfUpdatePointer)}`;
  /* Recheck the bundle digest before every new child. A cached selection is
     safe only while its already-verified child is still the one running. */
  if (child && signature === cachedTargetSignature && cachedRuntime && existsSync(cachedRuntime.entry)) return cachedRuntime;
  const selected = deployedPackageRoot() ?? {
    root: selfUpdatePointer ? installedRelease(selfUpdatePointer, packageRoot).dir : packageRoot,
    revision: null,
    releaseId: null,
  };
  const root = selected.root;
  const bundled = join(root, "dist", "mcp-server.mjs");
  const source = join(root, "src", "lib", "mcp", "entry.ts");
  const runtime = {
    root,
    revision: selected.revision,
    releaseId: selected.releaseId,
    entry: existsSync(bundled) ? bundled : source,
  };
  if (!existsSync(runtime.entry)) throw new Error(`Viewer MCP runtime entry is missing: ${runtime.entry}; release target ${targetFile}`);
  cachedTargetSignature = signature;
  cachedRuntime = runtime;
  return runtime;
}

function admissionStdio() {
  let admissionChannel = false;
  try {
    admissionChannel = fstatSync(3).isSocket();
  } catch {
    admissionChannel = false;
  }
  return admissionChannel ? ["pipe", "pipe", 2, 3] : ["pipe", "pipe", 2, "ignore"];
}

const bunRuntime = viewerServerBunRuntime();
let child = null;
let childKey = null;
let nextStartAt = 0;
let retryDelayMs = 200;
let restartTimer = null;
let initialization = null;
let initializationComplete = false;
let initialized = null;
let replayId = null;
let toolsList = null;
const pending = new Map();
let closing = false;
let protocolProbe = null;
let protocolProbeTimer = null;
let initializationTimer = null;
const PROTOCOL_PROBE_INTERVAL_MS = 30_000;
const PROTOCOL_PROBE_TIMEOUT_MS = 10_000;
const CHILD_SHUTDOWN_GRACE_MS = 1_000;
const CALL_DRAIN_GRACE_MS = 35_000;
let drainTimer = null;
const stageReportRetries = new Map();
const STAGE_REPORT_RETRY_LIMIT = 16;
const STAGE_REPORT_RETRY_BUDGET_MS = 15_000;
const STAGE_REPORT_RETRY_PREFIX = `llv-stage-report-${randomUUID()}-`;
let stageReportDispatchId = 0;
// Keep ownership until exit, including children displaced by a release change.
const ownedChildren = new Map();

function stopChild(current, signal = null) {
  const owned = ownedChildren.get(current);
  if (!owned || current.exitCode !== null || current.signalCode !== null) return;
  if (signal) current.kill(signal);
  else current.stdin.end();
  if (owned.timer) return;
  if (signal) {
    owned.timer = setTimeout(() => {
      if (ownedChildren.has(current)) current.kill("SIGKILL");
    }, CHILD_SHUTDOWN_GRACE_MS);
  } else {
    owned.timer = setTimeout(() => {
      owned.timer = null;
      stopChild(current, "SIGTERM");
    }, CHILD_SHUTDOWN_GRACE_MS);
  }
}

function pendingClaimDiagnostics() {
  return [...pending.values()].filter(request => request.method === "tools/call").map(request => {
    const tool = typeof request.params?.name === "string" ? request.params.name : "unknown";
    const key = typeof request.params?.arguments?.clientRequestId === "string" ? request.params.arguments.clientRequestId : "unkeyed";
    return { claim: createHash("sha256").update(`${tool}:${key}`).digest("hex") };
  });
}

function shutdown(signal = null) {
  if (closing) {
    if (signal) for (const current of ownedChildren.keys()) stopChild(current, signal);
    return;
  }
  logMcpLifecycle(signal ? "signal" : "stdio-eof", { signal, pendingCalls: pending.size, pendingClaims: pendingClaimDiagnostics() });
  closing = true;
  stopWatchingOwner?.();
  clearInterval(heartbeatTimer);
  if (protocolProbeTimer) clearInterval(protocolProbeTimer);
  if (restartTimer) clearTimeout(restartTimer);
  if (initializationTimer) clearTimeout(initializationTimer);
  if (protocolProbe) clearTimeout(protocolProbe.timer);
  for (const retry of stageReportRetries.values()) {
    if (retry.childId === null) finishStageReportRetry(retry, retry.detail);
  }
  // Let admitted calls answer before EOF reaches the child. Its own deadlines
  // bound work; owner death still enforces containment through the preload.
  if (!pending.size) for (const current of ownedChildren.keys()) stopChild(current, signal);
  else drainTimer = setTimeout(() => {
    logMcpLifecycle("drain-deadline", { pendingCalls: pending.size, pendingClaims: pendingClaimDiagnostics() });
    if (child) disconnect(child, "Viewer MCP calls did not drain before shutdown deadline");
  }, CALL_DRAIN_GRACE_MS);
  finishShutdown();
}

function toolVerdict(result) {
  if (result?.structuredContent) return result.structuredContent;
  if (result?.isError !== true || !Array.isArray(result.content)) return null;
  const text = result.content.find((item) => item?.type === "text")?.text;
  try { return typeof text === "string" ? JSON.parse(text) : null; }
  catch { return null; }
}

function transportFailure(result, protocolError) {
  const verdict = toolVerdict(result);
  if (verdict?.ok === false && (verdict.code === "tool_failed" || verdict.code === "outcome_unknown")) {
    const reason = typeof verdict.error === "string" ? verdict.error : "";
    if (/^Viewer MCP request (?:failed|refused|returned a malformed)/.test(reason)
      || /^Viewer control (?:is unreachable|did not reconnect|dispatch timed out)/.test(reason)
      || (verdict.code === "outcome_unknown" && /(?:connection was refused|connection failed|Viewer did not answer)/.test(reason))) return true;
  }
  const text = [protocolError?.message, ...(Array.isArray(result?.content) ? result.content.map((item) => item?.text) : [])]
    .filter((part) => typeof part === "string").join(" ");
  return (result?.isError === true || protocolError)
    && /(?:ECONNREFUSED|Viewer control (?:is unreachable|did not reconnect|dispatch timed out)|MCP server viewer is not connected)/.test(text);
}

function probeProtocol(current) {
  if (child !== current || !ready || protocolProbe || closing) return;
  const id = `llv-probe-${process.pid}-${Date.now()}`;
  const timer = setTimeout(() => {
    disconnect(current, "Viewer MCP child stopped responding");
  }, PROTOCOL_PROBE_TIMEOUT_MS);
  protocolProbe = { id, timer };
  writeChild(current, `${JSON.stringify({ jsonrpc: "2.0", id, method: "ping" })}\n`);
}

function writeChild(current, line) {
  if (child !== current) return;
  try {
    current.stdin.write(line);
  } catch (error) {
    disconnect(current, `Viewer MCP child pipe failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function reply(value) { process.stdout.write(`${JSON.stringify(value)}\n`); }
function startupError(detail) {
  return `Viewer MCP: ${detail}; state directory ${stateDir}`;
}
function unavailable(request, detail = "Viewer MCP is reconnecting after a release change") {
  if (request.id === undefined || request.id === null) return;
  if (request.method === "tools/list" && toolsList) {
    reply({ jsonrpc: "2.0", id: request.id, result: toolsList });
  } else if (request.method === "tools/call") {
    reply({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: `${detail}; retry this tool call shortly.` }], isError: true } });
  } else {
    reply({ jsonrpc: "2.0", id: request.id, error: { code: -32002, message: `${detail}; retry shortly.` } });
  }
}

function removeStageReportRetry(retry) {
  clearTimeout(retry.timer);
  clearTimeout(retry.deadline);
  stageReportRetries.delete(JSON.stringify(retry.request.id));
  if (retry.childId !== null) pending.delete(JSON.stringify(retry.childId));
  if (closing && !pending.size) for (const owned of ownedChildren.keys()) stopChild(owned);
}

function finishStageReportRetry(retry, detail, response) {
  removeStageReportRetry(retry);
  if (response) reply({ ...response, id: retry.request.id });
  else if (retry.sent) {
    const verdict = { ok: false, code: "outcome_unknown", toolName: "stage_report",
      clientRequestId: retry.request.params.arguments.clientRequestId, retryable: false, replayed: false,
      details: { outcome: "unknown", nextAction: "original-key-lookup" },
      error: "Viewer MCP report acknowledgement was interrupted. Check or retry the original clientRequestId." };
    reply({ jsonrpc: "2.0", id: retry.request.id, result: { isError: true,
      structuredContent: verdict, content: [{ type: "text", text: JSON.stringify(verdict) }] } });
  } else unavailable(retry.request, detail);
}

/** Reuse the Viewer's durable receipt key. Child or HTTP transport loss
 * cannot determine whether the Viewer already accepted this report. */
function retryStageReport(request, detail, sent = true) {
  const key = JSON.stringify(request.id);
  const clientKey = request.params?.arguments?.clientRequestId;
  if (request.method !== "tools/call" || request.params?.name !== "stage_report"
    || typeof clientKey !== "string" || !clientKey.trim() || request.id == null) return false;
  let retry = stageReportRetries.get(key);
  // An unmanaged Claude hook proof is consumed by one admission. It can
  // wait for startup, but only a fresh hook can prove a second invocation.
  if (closing || (sent && request.params.arguments.nativeCallerProof !== undefined)
    || (!retry && stageReportRetries.size >= STAGE_REPORT_RETRY_LIMIT)) {
    finishStageReportRetry(retry ?? { request, sent, childId: null }, detail);
    return true;
  }
  if (!retry) {
    retry = { request, detail, sent, delay: 200, childId: null, timer: null, deadline: null };
    stageReportRetries.set(key, retry);
    retry.deadline = setTimeout(() => finishStageReportRetry(retry, retry.detail), STAGE_REPORT_RETRY_BUDGET_MS);
  }
  retry.childId = null;
  retry.detail = detail;
  const dispatch = () => {
    if (closing || stageReportRetries.get(key) !== retry) return;
    if (ensureChild() || !child || !ready) { arm(); return; }
    retry.sent = true;
    retry.childId = `${STAGE_REPORT_RETRY_PREFIX}${++stageReportDispatchId}`;
    pending.set(JSON.stringify(retry.childId), request);
    writeChild(child, `${JSON.stringify({ ...request, id: retry.childId })}\n`);
  };
  const arm = () => {
    retry.timer = setTimeout(dispatch, retry.delay);
    retry.delay = Math.min(retry.delay * 2, 2_000);
  };
  arm();
  return true;
}
function scheduleRestart() {
  if (closing) return;
  if (restartTimer) clearTimeout(restartTimer);
  const delay = retryDelayMs;
  nextStartAt = Date.now() + delay;
  retryDelayMs = Math.min(delay * 2, 5_000);
  const arm = (waitMs) => {
    const timer = setTimeout(() => {
      if (restartTimer !== timer) return;
      restartTimer = null;
      if (closing) return;
      const error = ensureChild();
      if (error) scheduleRestart();
      else if (!child && !restartTimer && !closing) {
        // A timer can wake before the wall-clock admission deadline. Retain
        // that deadline without spending another backoff or losing the wake.
        arm(Math.max(1, nextStartAt - Date.now()));
      }
    }, waitMs);
    restartTimer = timer;
  };
  arm(delay);
}
function finishShutdown() {
  if (!closing || ownedChildren.size) return;
  if (drainTimer) clearTimeout(drainTimer);
  input.close();
  process.stdin.destroy();
  process.stdout.end();
}
function disconnect(current, detail, planned = false) {
  if (child !== current) return;
  logMcpLifecycle("child-disconnect", { childPid: current.pid, childRole: "mcp-stdio", detail, planned, pendingCalls: pending.size, pendingClaims: pendingClaimDiagnostics() });
  stopChild(current, "SIGTERM");
  if (protocolProbe) clearTimeout(protocolProbe.timer);
  protocolProbe = null;
  if (initializationTimer) clearTimeout(initializationTimer);
  initializationTimer = null;
  child = null;
  childKey = null;
  ready = false;
  if (!planned) transportUnverified = true;
  unreadySince ??= new Date().toISOString();
  const interrupted = [...pending.values()];
  for (const request of interrupted) {
    if (request.method === "tools/call") {
      failedCalls += 1;
      transportUnverified = true;
    }
  }
  pending.clear();
  scheduleRestart();
  heartbeat();
  for (const request of interrupted) {
    if (request.method === "initialize" || retryStageReport(request, detail)) continue;
    unavailable(request, detail);
  }
  finishShutdown();
}
function sendInitialization(current) {
  if (!initialization || replayId !== null) return;
  replayId = initializationComplete ? `llv-reinitialize-${process.pid}-${Date.now()}` : initialization.id;
  writeChild(current, `${JSON.stringify({ ...initialization, id: replayId })}\n`);
  if (child !== current) return;
  initializationTimer = setTimeout(() => {
    disconnect(current, "Viewer MCP initialization timed out");
  }, 30_000);
}
function start(selected) {
  const env = { ...process.env };
  // Release succession on an established pipe uses its own discovery window.
  if (initializationComplete) delete env.LLV_MCP_INITIALIZE_DEADLINE_MS;
  if (selected.revision) env.LLV_HOT_STATE_RELEASE_REVISION = selected.revision;
  env.LLV_MCP_PARENT_IDENTITY = mcpProcessIdentity(process.pid) ?? String(process.pid);
  const current = spawn(bunRuntime, ["--preload", lifetimePreload(selected), selected.entry], viewerChildProcessOptions({ cwd: selected.root, env, stdio: admissionStdio() }));
  const owned = { timer: null };
  ownedChildren.set(current, owned);
  const forget = () => {
    if (owned.timer) clearTimeout(owned.timer);
    ownedChildren.delete(current);
  };
  child = current;
  childKey = `${selected.root}\0${selected.revision}`;
  activeReleaseId = selected.releaseId;
  ready = false;
  replayId = null;
  current.once("error", (error) => {
    if (!current.pid) forget();
    disconnect(current, `Viewer MCP child could not start: ${error.message}`);
    finishShutdown();
  });
  current.once("exit", (code, signal) => {
    logMcpLifecycle("child-exit", { childPid: current.pid, childRole: "mcp-stdio", code, signal,
      pendingCalls: child === current ? pending.size : 0,
      pendingClaims: child === current ? pendingClaimDiagnostics() : [] });
    forget();
    disconnect(current, "Viewer MCP child exited");
    finishShutdown();
  });
  current.stdin.on("error", (error) => {
    if (child !== current) return;
    disconnect(current, `Viewer MCP child pipe failed: ${error.message}`);
  });
  sendInitialization(current);
  createInterface({ input: current.stdout }).on("line", (line) => {
    if (child !== current) return;
    let message;
    try { message = JSON.parse(line); } catch { process.stdout.write(`${line}\n`); return; }
    if (protocolProbe && message.id === protocolProbe.id) {
      clearTimeout(protocolProbe.timer);
      protocolProbe = null;
      if (message.error) {
        disconnect(current, "Viewer MCP child rejected its protocol probe");
      }
      return;
    }
    if (message.id === replayId) {
      replayId = null;
      if (initializationTimer) clearTimeout(initializationTimer);
      initializationTimer = null;
      if (message.result) {
        if (!initializationComplete) {
          initializationComplete = true;
          reply(message);
        }
        ready = true;
        if (!transportUnverified) unreadySince = null;
        retryDelayMs = 200;
        if (initialized) writeChild(current, `${JSON.stringify(initialized)}\n`);
        if (child !== current) return;
        reply({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      } else {
        if (!initializationComplete) {
          reply({ jsonrpc: "2.0", id: message.id,
            error: { code: -32002, message: startupError(message.error?.message || "initialization failed") } });
          initialization = null;
        }
        disconnect(current, "Viewer MCP initialization failed");
      }
      heartbeat();
      return;
    }
    const request = pending.get(JSON.stringify(message.id));
    if (request) {
      pending.delete(JSON.stringify(message.id));
      const retry = stageReportRetries.get(JSON.stringify(request.id));
      let reportInterrupted = false;
      if (request.method === "tools/list" && message.result) {
        if (!Array.isArray(message.result.tools) || (message.result.tools.length === 0 && !request.params?.cursor)) {
          transportUnverified = true;
          unreadySince ??= new Date().toISOString();
          heartbeat();
          line = JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32002,
            message: startupError(`empty tools/list from ${current.spawnargs.at(-1)}; check the release target ${targetFile} and spawn capability`) } });
        } else if (!request.params?.cursor) toolsList = message.result;
      }
      if (request.method === "tools/call") {
        const verdict = toolVerdict(message.result);
        if (transportFailure(message.result, message.error)) {
          failedCalls += 1;
          reportInterrupted = true;
        }
        // A same-key lookup can reach the Viewer before the original call
        // settles. Permanent uncertainty is surfaced at the retry deadline.
        else if (request.params?.name === "stage_report" && verdict?.code === "outcome_unknown" && verdict.details?.evidence === "mcp-receipt") reportInterrupted = true;
        else if (message.result && !message.result.isError) {
          lastSuccessfulCallAt = new Date().toISOString();
          failedCalls = 0;
          transportUnverified = false;
          unreadySince = null;
        } else if (toolVerdict(message.result)?.ok === false) {
          failedCalls = 0;
          transportUnverified = false;
          unreadySince = null;
        }
        heartbeat();
      }
      if (reportInterrupted && retryStageReport(request, "Viewer MCP report interrupted")) return;
      if (retry) {
        finishStageReportRetry(retry, retry.detail, message);
        return;
      }
    }
    if (typeof message.id === "string" && message.id.startsWith(STAGE_REPORT_RETRY_PREFIX)) return;
    process.stdout.write(`${line}\n`);
    if (closing && !pending.size) for (const owned of ownedChildren.keys()) stopChild(owned);
  });
  if (!protocolProbeTimer) {
    protocolProbeTimer = setInterval(() => { if (child) probeProtocol(child); }, PROTOCOL_PROBE_INTERVAL_MS);
    protocolProbeTimer.unref();
  }
  heartbeat();
}
function ensureChild() {
  if (closing) return { message: "Viewer MCP launcher is shutting down" };
  let selected;
  try { selected = selectedRuntime(); }
  catch (error) {
    if (child && pending.size) return { message: "Viewer MCP release target is unreadable; admitted calls are draining" };
    if (child) {
      const old = child;
      disconnect(old, "Viewer MCP release target is unreadable");
    }
    return { message: error instanceof Error ? error.message : String(error), recoverable: error?.recoverable === true };
  }
  const key = `${selected.root}\0${selected.revision}`;
  if (child && childKey !== key) {
    if (pending.size) return { message: "Viewer MCP release changed; admitted calls are draining" };
    const old = child;
    disconnect(old, "Viewer MCP release changed", true);
    nextStartAt = 0;
  }
  if (!child && Date.now() >= nextStartAt) {
    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = null;
    start(selected);
  }
  return null;
}
function lifetimePreload(selected) {
  const current = join(selected.root, "bin", "mcp-lifetime.mjs");
  return existsSync(current) ? current : join(packageRoot, "bin", "mcp-lifetime.mjs");
}

if (nativeHookMode) {
  const selected = selectedRuntime();
  const env = { ...process.env };
  if (selected.revision) env.LLV_HOT_STATE_RELEASE_REVISION = selected.revision;
  env.LLV_MCP_PARENT_IDENTITY = mcpProcessIdentity(process.pid) ?? String(process.pid);
  const hook = spawn(bunRuntime, ["--preload", lifetimePreload(selected), selected.entry, "--native-caller-hook"], viewerChildProcessOptions({ cwd: selected.root, env, stdio: "inherit" }));
  const owned = { timer: null }; ownedChildren.set(hook, owned);
  const stopWatchingHookOwner = watchMcpOwner(() => stopChild(hook, "SIGTERM"));
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stopChild(hook, signal));
  const code = await new Promise(resolve => { hook.once("error", () => resolve(1)); hook.once("exit", code => resolve(code ?? 1)); });
  stopWatchingHookOwner();
  if (owned.timer) clearTimeout(owned.timer); ownedChildren.delete(hook);
  process.exit(code);
}
const input = createInterface({ input: process.stdin }).on("line", (line) => {
  if (closing) return;
  let request;
  try { request = JSON.parse(line); } catch { request = null; }
  if (request?.id != null && stageReportRetries.has(JSON.stringify(request.id))) return;
  if (request?.method === "initialize") initialization = request;
  if (request?.method === "notifications/initialized") initialized = request;
  if (request?.method === "notifications/cancelled") {
    const retry = stageReportRetries.get(JSON.stringify(request.params?.requestId));
    if (retry) {
      if (retry.childId !== null && child) writeChild(child, `${JSON.stringify({ ...request, params: { ...request.params, requestId: retry.childId } })}\n`);
      removeStageReportRetry(retry);
      return;
    }
  }
  const error = ensureChild();
  if (request?.method === "initialize") {
    if (error && !error.recoverable) unavailable(request, startupError(error.message));
    if (!error && child) {
      if (!ready) sendInitialization(child);
      else {
        pending.set(JSON.stringify(request.id), request);
        writeChild(child, `${line}\n`);
      }
    }
    return;
  }
  /* Installed launcher consumers that do not speak MCP still get their
     original byte stream. This does not claim protocol readiness. */
  if (!initialization && !error && child) {
    writeChild(child, `${line}\n`);
    return;
  }
  if (error || !child || !ready) {
    const detail = error ? startupError(error.message) : "Viewer MCP child is starting";
    if (request && ((error && !error.recoverable) || !retryStageReport(request, detail, false))) unavailable(request, detail);
    return;
  }
  if (request?.id !== undefined && request?.id !== null) pending.set(JSON.stringify(request.id), request);
  writeChild(child, `${line}\n`);
}).on("close", () => {
  shutdown();
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => shutdown(signal));
let stopWatchingOwner;
stopWatchingOwner = watchMcpOwner(() => { logMcpLifecycle("parent-exit", { pendingCalls: pending.size }); shutdown("SIGTERM"); });
process.on("beforeExit", () => {
  if (!heartbeatPath) return;
  try {
    const current = JSON.parse(readFileSync(heartbeatPath, "utf8"));
    if (current.pid === process.pid && current.startedAt === startedAt) unlinkSync(heartbeatPath);
  } catch { /* A newer process owns this record or it was already removed. */ }
});
const initialError = ensureChild();
if (initialError) {
  console.error(startupError(initialError.message));
  if (initialError.recoverable) scheduleRestart();
  else {
    process.exitCode = 1;
    // Keep the pipe until initialize can receive the diagnostic. Destroying
    // stdin here makes a Node launcher exit before the client can ask.
  }
}
