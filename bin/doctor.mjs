// @ts-check
import { constants } from "node:fs";
import { access, lstat, stat } from "node:fs/promises";
import { request } from "node:http";
import { homedir } from "node:os";
import path from "node:path";

import { agentBinaryCandidates } from "./agent-binaries.mjs";
import { inspectLoginService } from "./login-service-status.mjs";
import { serviceContainer } from "./service-manager.mjs";
import { detectWslKind } from "./wsl-environment.mjs";
import { inspectLinger, windowsKeepalive } from "./wsl-service.mjs";

/** @typedef {import('../src/lib/doctor/contracts').DoctorHost} DoctorHost */
/** @typedef {import('../src/lib/doctor/contracts').CapabilityStatus} CapabilityStatus */
/** @typedef {import('../src/lib/doctor/contracts').CapabilityReport} CapabilityReport */
/** @typedef {import('../src/lib/doctor/contracts').Inspection} Inspection */
/** @typedef {(signal: AbortSignal) => Promise<[CapabilityStatus['state'], CapabilityStatus['reason']]>} Probe */

export const DOCTOR_PROBE_TIMEOUT_MS = 1500;

/** No file contents, executable output, paths or environment values enter a report.
 * @param {string} file
 * @param {'directory' | 'real-directory' | 'credential' | 'executable' | 'file'} kind
 * @param {AbortSignal} [signal]
 * @returns {Promise<Inspection>}
 */
async function inspect(file, kind, signal) {
  try {
    signal?.throwIfAborted();
    const info = await (kind === "real-directory" ? lstat(file) : stat(file));
    signal?.throwIfAborted();
    if (kind === "real-directory" && info.isSymbolicLink()) return "absent";
    if (kind === "directory" || kind === "real-directory" ? !info.isDirectory() : !info.isFile()) return "unreadable";
    if (kind === "credential" && info.size === 0) return "absent";
    await access(file, kind === "executable" && process.platform !== "win32" ? constants.X_OK : constants.R_OK);
    return "present";
  } catch (error) {
    return ["ENOENT", "ENOTDIR"].includes(/** @type {NodeJS.ErrnoException} */ (error).code ?? "") ? "absent" : "unreadable";
  }
}

/** @returns {DoctorHost} */
export function doctorHost() {
  const { platform, env } = process;
  const uid = process.getuid?.();
  const wsl = !serviceContainer(env) && detectWslKind({ platform, env });
  const wslService = uid !== undefined && wsl ? { uid, wsl1: wsl === "wsl1" } : undefined;
  return {
    home: homedir(), platform, arch: process.arch, env,
    now: Date.now, inspect, wslService,
    loginService(signal) { return inspectLoginService(this, signal); },
    async viewer(port, signal) {
      // node:http connects directly, ignoring ambient proxies. HEAD runs no probes.
      try {
        const response = await new Promise((resolve, reject) => {
          const call = request({
            hostname: "127.0.0.1", port, path: "/api/onboarding/diagnostics",
            method: "HEAD", agent: false, signal,
          }, incoming => {
            incoming.once("error", reject);
            resolve({ status: incoming.statusCode, marker: incoming.headers["x-delegatus-diagnostics"] });
            incoming.destroy();
          });
          call.once("error", reject);
          call.end();
        });
        if (response.status === 204 && response.marker === "1") return "reachable";
        if ([401, 403].includes(response.status)) return "auth-required";
        return "unrecognized";
      } catch {
        if (signal.aborted) throw signal.reason;
        return "unreachable";
      }
    },
  };
}

/** Matches the local transcription reader's app-directory and former-cache fallback.
 * Does no migration, directory creation or warning output.
 * @param {DoctorHost} host
 * @param {AbortSignal} [signal]
 */
export async function doctorWhisperPython(host, signal) {
  signal?.throwIfAborted();
  if (host.env.LLV_WHISPER_VENV) return path.join(host.env.LLV_WHISPER_VENV, "bin", "python");
  const root = host.env.XDG_CACHE_HOME || path.join(host.home, ".cache");
  const current = path.join(root, "delegatus");
  const legacy = path.join(root, "agent-log-viewer");
  const currentState = await host.inspect(current, "real-directory", signal);
  signal?.throwIfAborted();
  if (currentState === "unreadable") throw new Error("cache unreadable");
  const legacyState = currentState === "present" ? "absent" : await host.inspect(legacy, "directory", signal);
  signal?.throwIfAborted();
  if (legacyState === "unreadable") throw new Error("cache unreadable");
  const preferred = currentState === "present" ? current : legacyState === "present" ? legacy : current;
  for (const dir of [preferred, path.join(root, "live-log-viewer")]) {
    const entry = path.join(dir, "whisper-venv");
    const result = await host.inspect(entry, "directory", signal);
    signal?.throwIfAborted();
    if (result === "unreadable") throw new Error("cache unreadable");
    if (result === "present") return path.join(entry, "bin", "python");
  }
  return path.join(preferred, "whisper-venv", "bin", "python");
}

/** @param {DoctorHost} host @param {'claude' | 'codex'} engine @param {AbortSignal} signal */
async function binaryPresence(host, engine, signal) {
  if ((host.env.PATH?.length ?? 0) > 32768) throw new Error("search path exceeds diagnostic bound");
  const candidates = agentBinaryCandidates(engine, { home: host.home, platform: host.platform, envPath: host.env.PATH ?? "" });
  if (host.env.LLV_DOCKER_NSENTER_SHIMS === "1") candidates.unshift(`/usr/local/bin/${engine}`);
  if (engine === "codex" && host.env.LLV_CODEX_BINARY?.trim()) {
    const binary = host.env.LLV_CODEX_BINARY.trim();
    const absolute = path.isAbsolute(binary) || binary.includes("/") || binary.includes("\\");
    candidates.splice(0, candidates.length, ...(absolute ? [binary]
      : (host.env.PATH ?? "").split(host.platform === "win32" ? ";" : ":").filter(Boolean).map(dir => path.join(dir, binary))));
  }
  if (candidates.length > 256) throw new Error("binary candidates exceed diagnostic bound");
  let unreadable = false;
  for (const candidate of new Set(candidates)) {
    signal.throwIfAborted();
    const result = await host.inspect(candidate, "executable", signal);
    signal.throwIfAborted();
    if (result === "present") return "present";
    if (result === "unreadable") unreadable = true;
  }
  if (unreadable) throw new Error("binary unreadable");
  return "absent";
}

/** @param {number} port */
export function validDoctorPort(port) { return Number.isInteger(port) && port >= 1 && port <= 65535; }

/** The same bounded, read-only registry serves a standalone CLI and onboarding.
 * Every probe runs asynchronously under its own deadline. There is no cache or background loop.
 * @param {import('../src/lib/doctor/contracts').DoctorOptions} [options]
 * @returns {Promise<CapabilityReport>}
 */
export async function runDoctor({ host = doctorHost(), port = 8898, standalone } = {}) {
  if (!validDoctorPort(port)) throw new Error("invalid diagnostic port");
  const generatedAt = new Date(host.now()).toISOString();
  /** @param {'claude' | 'codex'} engine @returns {Probe} */
  const engineProbe = engine => async signal => await binaryPresence(host, engine, signal) === "present"
    ? ["available", null] : ["blocked", "CLI_MISSING"];
  /** @param {'claude' | 'codex'} engine @returns {Probe} */
  const transcriptProbe = engine => async signal => {
    const result = await host.inspect(path.join(host.home, `.${engine}`, engine === "claude" ? "projects" : "sessions"), "directory", signal);
    if (result === "unreadable") throw new Error("transcript source unreadable");
    return result === "present" ? ["available", null] : ["degraded", "TRANSCRIPT_ROOT_MISSING"];
  };
  /** @type {Array<[CapabilityStatus['id'], Probe, number?]>} */
  const probes = [
    ["engine.claude", engineProbe("claude")],
    ["engine.codex", engineProbe("codex")],
    ["auth.codex", async signal => {
      // Deliberately use the same fixed source as readCodexAuth, without reading it.
      const result = await host.inspect(path.join(host.home, ".codex", "auth.json"), "credential", signal);
      if (result === "unreadable") throw new Error("credential source unreadable");
      return result === "present" ? ["available", null] : ["blocked", "AUTH_ABSENT"];
    }],
    ["transcripts.claude", transcriptProbe("claude")],
    ["transcripts.codex", transcriptProbe("codex")],
    ["transcription.local", async signal => {
      const python = await doctorWhisperPython(host, signal);
      signal.throwIfAborted();
      const result = await host.inspect(python, "executable", signal);
      if (result === "unreadable") throw new Error("interpreter unreadable");
      // A Python executable alone proves neither faster-whisper nor a downloaded model.
      return result === "present" ? ["degraded", "WHISPER_RUNTIME_UNCHECKED"] : ["blocked", "WHISPER_VENV_MISSING"];
    }],
    ["viewer.server", async signal => {
      const result = await host.viewer(port, signal);
      if (result === "reachable") return ["available", null];
      if (result === "auth-required") return ["degraded", "VIEWER_AUTH_REQUIRED"];
      if (result === "unrecognized") return ["unknown", "VIEWER_UNRECOGNIZED"];
      return ["blocked", "VIEWER_UNREACHABLE"];
    }],
    ["service.login", async signal => {
      if (host.wslService?.wsl1) return ["blocked", "WSL_1_UNSUPPORTED"];
      return host.loginService ? host.loginService(signal) : ["unknown", "SERVICE_UNAVAILABLE"];
    }],
  ];
  // Only the installed CLI requests this. The web diagnostics endpoint
  // must never start another process on every request.
  if (standalone) {
    probes.push(["worker.mcp", async () => {
      const { taskWorkerReady } = await import("./worker-health.mjs");
      return await taskWorkerReady(standalone) ? ["available", null] : ["blocked", "MCP_WORKER_FAILED"];
    }, 12000], ["update.node", async signal => {
      const name = host.platform === "win32" ? "node.exe" : "node";
      for (const dir of (host.env.PATH ?? "").split(path.delimiter).filter(Boolean).slice(0, 256)) {
        signal.throwIfAborted();
        if (path.basename(dir).startsWith("bun-node-")) continue;
        if (await host.inspect(path.join(dir, name), "executable", signal) === "present") return ["available", null];
      }
      return ["degraded", "NODE_MISSING"];
    }]);
  }
  if (host.wslService && !host.wslService.wsl1) {
    const wsl = { ...host.wslService, env: host.env };
    probes.push(["service.wsl.linger", async signal => {
      const state = await inspectLinger(wsl, signal);
      if (state === "yes") return ["available", null];
      if (state === "no") return ["degraded", "WSL_LINGER_OFF"];
      return ["unknown", "WSL_LINGER_UNKNOWN"];
    }], ["service.wsl.keepalive", async signal => {
      const state = await windowsKeepalive("inspect", wsl, signal);
      if (state === "ready") return ["available", null];
      if (state === "absent") return ["degraded", "WSL_KEEPALIVE_MISSING"];
      if (state === "inactive") return ["degraded", "WSL_KEEPALIVE_INACTIVE"];
      if (state === "drifted") return ["degraded", "WSL_KEEPALIVE_DRIFTED"];
      return ["unknown", "WSL_KEEPALIVE_UNKNOWN"];
    }, 8000]);
  }
  const capabilities = await Promise.all(probes.map(async ([id, probe, deadlineMs = DOCTOR_PROBE_TIMEOUT_MS]) => {
    const start = host.now();
    const controller = new AbortController();
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    /** @type {Promise<never>} */
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("probe deadline")); }, deadlineMs);
    });
    /** @type {CapabilityStatus['state']} */
    let state;
    /** @type {CapabilityStatus['reason']} */
    let reason;
    try { [state, reason] = await Promise.race([Promise.resolve().then(() => probe(controller.signal)), timeout]); }
    catch { state = "unknown"; reason = controller.signal.aborted ? "PROBE_TIMEOUT" : "PROBE_ERROR"; }
    finally { clearTimeout(timer); }
    return { id, state, reason, probedAt: new Date(start).toISOString(), durationMs: Math.max(0, host.now() - start), timedOut: reason === "PROBE_TIMEOUT" };
  }));
  return { schemaVersion: 1, generatedAt, platform: { os: host.platform, arch: host.arch }, capabilities };
}
