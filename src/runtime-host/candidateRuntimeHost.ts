/* #2761: the runtime host the candidate gate's Viewers talk to.

   A Viewer release reaches the runtime host only through its production RPC
   client (`UnixRuntimeHostClient`) over a Unix socket, under deadlines, and
   that path is where a loaded release timed out in production. The gate
   therefore starts a real runtime host from the candidate's own
   `src/runtime-host/main.ts`, under the candidate's interpreter, in the gate's
   private state directory: its own journal, its own fence, a socket in the
   sandbox, no deployments and no stable listener. Every Viewer release, the
   browser half's production server and the board driver point
   `LLV_RUNTIME_HOST_SOCKET` at it.

   With `faults`, the Viewers reach the host through a pass-through socket the
   gate controls, so its own tests can stall calls on reused connections.
   The proxy reads those requests without answering or closing the client
   socket, so the Viewer's own RPC deadlines still apply.

   Run directly with `--owner <pid>`, this file is that host: it runs
   `main.ts` unchanged in this process and leaves when its owner does, so a
   gate that is killed leaves no runtime host behind. */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";

import { redactMonitorText } from "@/lib/monitor/redact";
import { redactStructuredText } from "@/lib/reviewHistory/redaction";
import { startupStderrExcerpt, STDERR_READ_BYTES, withoutUnterminatedSecret } from "@/lib/runtime/startupStderr";
import { hasViewerDeploymentCapability, viewerDeploymentStructuredHostStartup } from "./deploymentHealth";

const READY_TIMEOUT_MS = 60_000;
const LOG_LINES = 20;

/** Read the host's own diagnostics, including its heartbeat on a quiet loop.
 * Retain scalar readings only; never keep full diagnostic payloads. */
export function candidateHostLoopRecords() {
  const rows: Array<{ at: number; gap: number }> = [];
  let malformed = 0;
  return {
    reject() { malformed++; },
    read(line: string, pid: number) {
      const prefix = ["[viewer loop-gap] ", "[performance summary] "].find(p => line.startsWith(p));
      if (!prefix) return;
      try {
        const row = JSON.parse(line.slice(prefix.length));
        if (typeof row.role !== "string" || !row.role.trim() || !Number.isSafeInteger(row.pid) || row.pid <= 0) { malformed++; return; }
        if (row.role !== "runtime-host" || row.pid !== pid) return;
        const at = Date.parse(row.utc);
        const gap = prefix === "[viewer loop-gap] " ? row.gapMs : 0;
        if (!Number.isFinite(at) || !Number.isFinite(gap) || gap < 0 || row.logDropped !== 0) { malformed++; return; }
        if (rows.length >= 4096) { malformed++; return; }
        rows.push({ at, gap });
      } catch { malformed++; }
    },
    window(fromUtcMs: number, toUtcMs: number) {
      const selected = rows.filter(row => row.at - row.gap >= fromUtcMs && row.at <= toUtcMs);
      return { records: selected.length, malformed, maxMs: Math.max(0, ...selected.map(row => row.gap)) };
    },
  };
}

export interface CandidateRuntimeHost {
  /** The socket the Viewers are given: the fault proxy when there is one. */
  socket: string;
  pid: number;
  /** Hold the next request on each previously answered connection while on. */
  stall(on: boolean): void;
  holdLoop(ms: number): Promise<void>;
  /** Reused connections the proxy held unanswered. */
  stalled(): number;
  exited(): boolean;
  log(): string[];
  loopReading(fromUtcMs: number, toUtcMs: number): { records: number; malformed: number; maxMs: number };
  stop(): Promise<void>;
}

export function candidateRuntimeHostEnvironment(env: Record<string, string>, directory: string): Record<string, string> {
  return {
    ...env,
    LLV_RUNTIME_HOST_SOCKET: path.join(directory, "rt.sock"),
    LLV_RUNTIME_JOURNAL: path.join(directory, "runtime-events.sqlite"),
    LLV_RUNTIME_HOST_FENCE: path.join(directory, "rt.lock"),
    LLV_RUNTIME_HOST_STARTUP_TARGET: path.join(directory, "runtime-host-startup.json"),
  };
}

/** Ask the host for its identity once; true when it answered in time. */
async function answers(socketPath: string): Promise<boolean> {
  const { UnixRuntimeHostClient } = await import("@/lib/runtime/client");
  try {
    await new UnixRuntimeHostClient(socketPath).runtimeHostHealth();
    return true;
  } catch {
    return false;
  }
}

/**
 * Start the candidate's runtime host and wait until it answers on its socket.
 * `env` is the gate's sandbox environment; `directory` holds the socket, the
 * journal and the fence, and must be short enough for a Unix socket path.
 */
export async function startCandidateRuntimeHost(options: {
  runtimeBin: string;
  cwd: string;
  env: Record<string, string>;
  directory: string;
  faults?: boolean;
}): Promise<CandidateRuntimeHost> {
  fs.mkdirSync(options.directory, { recursive: true, mode: 0o700 });
  const env = candidateRuntimeHostEnvironment(options.env, options.directory);
  const hostSocket = env.LLV_RUNTIME_HOST_SOCKET!;
  const lines: string[] = [];
  const loopRecords = candidateHostLoopRecords();
  const child: ChildProcess = spawn(options.runtimeBin, [path.join(options.cwd, "src", "runtime-host", "candidateRuntimeHost.ts"), "--owner", String(process.pid)], {
    cwd: options.cwd,
    env: env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const collect = () => {
    let pending = "";
    return (chunk: unknown) => {
      pending += String(chunk);
      const complete = pending.split("\n");
      pending = complete.pop()!;
      if (pending.length > 128 * 1024) { loopRecords.reject(); pending = ""; }
      for (const line of complete) {
        if (!line.trim()) continue;
        loopRecords.read(line, child.pid!);
        lines.push(line.slice(0, 300));
        if (lines.length > LOG_LINES) lines.shift();
      }
    };
  };
  child.stdout?.on("data", collect());
  child.stderr?.on("data", collect());
  let gone = false;
  const exited = new Promise<void>((resolve) => child.once("exit", () => { gone = true; resolve(); }));

  let proxy: net.Server | null = null;
  let stalling = false;
  let stalledCount = 0;
  const open = new Set<net.Socket>();
  const proxySocket = path.join(options.directory, "rt-proxy.sock");
  const stop = async () => {
    for (const socket of open) socket.destroy();
    if (proxy) await new Promise<void>((resolve) => proxy!.close(() => resolve()));
    if (!gone) {
      if (child.connected) child.disconnect();
      child.kill("SIGTERM");
      const forced = setTimeout(() => child.kill("SIGKILL"), 10_000);
      await exited;
      clearTimeout(forced);
    }
  };
  try {
    for (const until = performance.now() + READY_TIMEOUT_MS; ; await Bun.sleep(100)) {
      if (gone) throw new Error(`the runtime host exited before it answered: ${lines.slice(-3).join(" | ")}`);
      if (performance.now() > until) throw new Error(`the runtime host did not answer within ${READY_TIMEOUT_MS}ms`);
      if (fs.existsSync(hostSocket) && await answers(hostSocket)) break;
    }
    if (options.faults) {
      fs.rmSync(proxySocket, { force: true });
      proxy = net.createServer((client) => {
        open.add(client);
        client.on("error", () => {});
        client.once("close", () => open.delete(client));
        const upstream = net.createConnection(hostSocket);
        open.add(upstream);
        let held = false;
        upstream.on("error", () => { if (!held) client.destroy(); });
        upstream.once("close", () => {
          open.delete(upstream);
          if (!held) client.end();
        });
        client.once("close", () => upstream.destroy());
        client.on("data", (chunk) => {
          if (held) return;
          // Stall the next request the measured production client sends. Some
          // runtime operations use one socket per request, so waiting for a
          // second request on a reused connection never exercised its timeout.
          if (stalling) {
            held = true;
            stalledCount += 1;
            // Retire the upstream side. The client's real deadline owns its side.
            upstream.destroy();
            return;
          }
          if (!upstream.write(chunk)) client.pause();
        });
        upstream.on("drain", () => client.resume());
        upstream.pipe(client, { end: false });
      });
      await new Promise<void>((resolve, reject) => { proxy!.once("error", reject); proxy!.listen(proxySocket, resolve); });
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    socket: options.faults ? proxySocket : hostSocket,
    pid: child.pid!,
    stall(on) {
      if (!options.faults) throw new Error("the runtime host was started without a fault proxy");
      stalling = on;
    },
    stalled: () => stalledCount,
    holdLoop(ms) {
      return new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => { child.off("message", done); reject(new Error("runtime-host loop stall did not recover")); }, 10_000);
        const done = (message: unknown) => {
          if (message !== "candidate-loop-recovered") return;
          clearTimeout(timeout); child.off("message", done); resolve();
        };
        child.on("message", done);
        child.send({ candidateLoopStallMs: ms });
      });
    },
    exited: () => gone,
    log: () => [...lines],
    loopReading: loopRecords.window,
    stop,
  };
}

type StartupRefusal = {
  state: "pending" | "failed" | "disabled" | "unanswered";
  reason: "deadline" | "terminal" | "server-exit";
  failurePhase: string | null;
  failureCategory: string | null;
  nextRetryAt: string | null;
};

export type CandidateBrowserStartupFailure = StartupRefusal & { stderr: string };

export class CandidateBrowserStartupError extends Error {
  constructor(readonly failure: CandidateBrowserStartupFailure) {
    const { state, reason, failurePhase, failureCategory, nextRetryAt } = failure;
    const details = [`state ${state}`, failurePhase && `phase ${failurePhase}`,
      failureCategory && `category ${failureCategory}`, nextRetryAt && `next retry ${nextRetryAt}`];
    super(`browser startup ${reason} (${details.filter(Boolean).join(", ")})`);
  }
}

/** Keep a small prefix from a known credential boundary. Continue draining
 * the pipe after the buffer fills so logging cannot block the server. */
export function captureBrowserStartupStderr(stderr: Readable): () => string {
  const bytes = Buffer.alloc(STDERR_READ_BYTES);
  let used = 0;
  let clipped = false;
  stderr.on("data", (chunk: Buffer) => {
    const copied = chunk.copy(bytes, used);
    used += copied;
    clipped ||= copied < chunk.length;
  });
  return () => {
    try {
      return startupStderrExcerpt(bytes.subarray(0, used), clipped, 2048, text =>
        redactStructuredText(stripVTControlCharacters(text), prose =>
          redactMonitorText(withoutUnterminatedSecret(stripVTControlCharacters(prose))
            .replace(/https?:\/\/[^\s<>"'\\]+/gi, "[redacted-url]"))));
    } catch {
      return "[stderr redacted]";
    }
  };
}

/** The capability reports the retry timetable without a runtime-host snapshot. */
export async function waitForServerStartup(
  baseUrl: string, timeoutMs = 120_000, serverExit?: AbortSignal,
): Promise<{ state: "ready" } | StartupRefusal> {
  const until = performance.now() + timeoutMs;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = serverExit ? AbortSignal.any([timeout, serverExit]) : timeout;
  let last: StartupRefusal = { state: "unanswered", reason: "deadline", failurePhase: null, failureCategory: null, nextRetryAt: null };
  while (!signal.aborted && performance.now() < until) {
    try {
      const response = await fetch(`${baseUrl}/api/runtime/deployments/capabilities/v1`, { signal });
      const body = await response.text();
      if (signal.aborted || performance.now() >= until) break;
      const progress = viewerDeploymentStructuredHostStartup(response.status, body);
      if (progress) {
        if (response.ok && progress.state === "ready") return { state: "ready" };
        if (progress.state !== "ready") {
          const { state, phase, failurePhase, failureCategory, nextRetryAt, retryDisposition } = progress;
          last = { state, reason: "deadline", failurePhase: failurePhase ?? phase, failureCategory: failureCategory ?? null, nextRetryAt: nextRetryAt ?? null };
          // Older Viewers report retries through their category and timetable.
          const terminal = failureCategory === "configuration" || failureCategory === "data-corruption";
          const stopped = retryDisposition === "stopped"
            || (retryDisposition === undefined && !nextRetryAt && (terminal || !failureCategory));
          if (state === "failed" && stopped) return { ...last, reason: "terminal" };
        }
      } else if (hasViewerDeploymentCapability(response.status, body) && JSON.parse(body).structuredHostStartup === null) {
        return { state: "disabled", reason: "terminal", failurePhase: null, failureCategory: null, nextRetryAt: null };
      }
    } catch { /* The server is still booting or stopped answering. */ }
    if (!signal.aborted) await delay(Math.min(500, Math.max(0, until - performance.now())), undefined, { signal }).catch(() => {});
  }
  return serverExit?.aborted ? { ...last, reason: "server-exit" } : last;
}

if (import.meta.main) {
  /* PID 1 is a real owner: a gate run as a container's entrypoint is PID 1 of
     its namespace, and refusing it failed every in-container gate before it
     measured anything. */
  const owner = Number(process.argv[process.argv.indexOf("--owner") + 1]);
  if (!Number.isSafeInteger(owner) || owner < 1) throw new Error("the candidate runtime host needs --owner <pid>");
  setInterval(() => {
    try { process.kill(owner, 0); } catch { process.exit(86); }
  }, 500).unref();
  await import("./main");
  process.on("message", (message: { candidateLoopStallMs?: number }) => {
    const ms = message?.candidateLoopStallMs;
    if (typeof ms !== "number" || ms < 0 || ms > 2000) return;
    const until = performance.now() + ms;
    while (performance.now() < until) { /* the gate's deliberate host-loop fault */ }
    setTimeout(() => process.send?.("candidate-loop-recovered"), 100);
  });
}
