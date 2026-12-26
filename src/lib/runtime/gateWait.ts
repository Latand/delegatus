// Read-only gate completion waits, shared by the runtime host and gate CLI.
import fs from "node:fs";
import path from "node:path";
import { cpuOwnerIdentity, cpuOwnerStatus, cpuOwnerExited } from "./signalSandboxContext";
import { CUSTODY_CLEANUP_MS, digest, identitySchema, readEnvelope, physical, custodyClock } from "../recordedChecks/wire";
import { GATE_TERMINAL_FILE, gateTerminalBinding, gateTerminalExit, readGateTerminal, type GateTerminal } from "./gateTerminal";

// Leave one minute of the engines' ten-minute foreground window for startup
// and printing the final state and tail. Custom waits share this ceiling.
const MAX_WAIT_MS = 9 * 60_000;
const COMPLETION_RECHECK_MS = 1000;
const TAIL_BYTES = 16_384;
const directory = (log: string) => `${log}.gate`;
const serviceReservation = (dir: string) => path.join(dir, "gate-service.json");

export function logTail(log: string): string {
  const fd = fs.openSync(log, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || process.getuid && stat.uid !== process.getuid()) throw new Error("invalid gate log");
    const size = stat.size;
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    return buffer.toString("utf8").trimEnd().split("\n").slice(-20).join("\n");
  } finally { fs.closeSync(fd); }
}

/** The log holds the run's output and the exit file holds its verdict. A
 * stage can delete the log while the ticket and its exit stay intact. A missing log reads as an empty tail;
 * every other refusal (symlink, hard link, foreign owner) still stands. */
function tailUnlessRemoved(log: string): string {
  try { return logTail(log); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "";
  }
}

type Snapshot = { state: string; code: number; tail: string; reason?: string; evidence?: GateTerminal; outcome?: "unknown" | "interrupted" };

function readExit(dir: string): number | undefined {
  const file = path.join(dir, "exit");
  if (!fs.existsSync(file)) return undefined;
  const result = fs.readFileSync(file, "utf8");
  if (!/^\d+\n$/.test(result) || Number(result) > 255) throw new Error("invalid gate exit record");
  return Number(result);
}

function terminalBinding(dir: string, ticket: unknown) {
  return (ticket as { terminalVersion?: unknown } | null)?.terminalVersion === 1 ? gateTerminalBinding(dir, ticket) : null;
}

function optionalTerminalBinding(log: string) {
  const dir = directory(log);
  try { return terminalBinding(dir, readEnvelope(path.join(dir, "completion.json"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function gateSnapshot(log: string): Snapshot {
  log = path.join(fs.realpathSync(path.dirname(log)), path.basename(log));
  return snapshot(log, optionalTerminalBinding(log));
}

function snapshot(log: string, binding: ReturnType<typeof terminalBinding>): Snapshot {
  const dir = directory(log);
  const owner = readEnvelope(path.join(dir, "owner.json")) as ReturnType<typeof identitySchema.parse>;
  const ownerAlive = cpuOwnerStatus(owner) === "alive" && !cpuOwnerExited(owner);
  // Read the durable exit before the tail so a published verdict is never
  // hidden behind an output file that disappeared after it was written.
  const exit = readExit(dir);
  const evidence = binding ? readGateTerminal(binding) : null;
  const tail = tailUnlessRemoved(log);
  if (evidence && (exit !== undefined || !ownerAlive)) {
    // The durable runner receipt owns the result. A wrapper exit can describe
    // loss of transport while its bound command remains alive.
    const result = gateTerminalExit(evidence);
    const reason = evidence.admission === "unknown" ? `gate manager outcome unknown (${evidence.managerState ?? "unobserved"})`
      : evidence.stop ? `managed stop: ${evidence.stop}`
      : evidence.service?.status.signal ? `gate service ended by ${evidence.service.status.signal}`
      : evidence.command.signal ? `gate command ended by ${evidence.command.signal}`
      : evidence.recorderLost ? "gate recorder ended before the runner terminal receipt"
      : result === null ? `gate terminal status unknown (service result: ${evidence.service?.result ?? "unknown"})`
      : evidence.cleanup === "unknown" ? "gate cleanup unconfirmed"
      : undefined;
    const outcome = result === null || evidence.cleanup === "unknown" ? "unknown" : evidence.stop ? "interrupted" : undefined;
    return { state: result === null ? "finished outcome=unknown" : `finished exit=${result}`,
      code: result ?? 124, tail, evidence, ...(reason ? { reason } : {}), ...(outcome ? { outcome } : {}) };
  }
  if (binding && (exit !== undefined || !ownerAlive) && (fs.existsSync(serviceReservation(dir)) || fs.existsSync(path.join(dir, "gate-dispatched"))) && !evidence) {
    return { state: "awaiting terminal receipt", code: 124, tail, outcome: "unknown",
      reason: "bound gate runner has not recorded its terminal receipt" };
  }
  if (exit !== undefined) return { state: `finished exit=${exit}`, code: exit, tail };
  if (!ownerAlive) {
    if (binding) return { state: "interrupted outcome=unknown", code: 124, tail, outcome: "unknown",
      reason: "gate recorder ended or could not be verified and no terminal proof was recorded" };
    throw new Error("gate recorder ownership unavailable; no exit result recorded");
  }
  if (fs.existsSync(path.join(dir, "running"))) return { state: "running", code: 124, tail };
  const queued = path.join(dir, "queued");
  const reason = fs.existsSync(queued) ? fs.readFileSync(queued, "utf8")
    : tail.split("\n").findLast(line => line.startsWith("gate-slot: Waiting"));
  // A slot-only wait is eligible at the head of the CPU queue; the admission
  // helper prints an ordinal when pressure or another ticket holds it back.
  const position = reason?.match(/\b(\d+)(?:st|nd|rd|th)\b/)?.[1]
    ?? (reason?.startsWith("gate-slot: Waiting for a heavy command slot") ? "1" : "pending");
  return { state: `queued position=${position} reason=${reason?.slice("gate-slot: ".length) ?? "admission starting"}`, code: 124, tail };
}

/** Subscribe before checking so a completion racing the first read wakes us.
 * Recheck the exit path if filesystem notifications are lost. Only the final
 * snapshot reads the tail; log activity does not extend the bound. */
export async function waitForGate(log: string, timeoutMs = MAX_WAIT_MS): Promise<ReturnType<typeof gateSnapshot>> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_WAIT_MS) throw new Error("invalid wait deadline");
  log = path.join(fs.realpathSync(path.dirname(log)), path.basename(log));
  return observeGate(log, timeoutMs, optionalTerminalBinding(log));
}

async function observeGate(log: string, timeoutMs: number, binding: ReturnType<typeof terminalBinding>, signal?: AbortSignal): Promise<Snapshot> {
  const dir = directory(log);
  const ownerFile = path.join(dir, "owner.json");
  const exitFile = path.join(dir, "exit");
  if (!fs.existsSync(ownerFile)) throw new Error("unknown gate log (no recording ticket)");
  return await new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watcher: fs.FSWatcher | undefined;
    let settled = false;
    const cleanup = () => {
      settled = true;
      clearTimeout(timer); watcher?.close(); signal?.removeEventListener("abort", abort);
    };
    const fail = (error: unknown) => { if (!settled) { cleanup(); reject(error); } };
    const finish = () => {
      if (settled) return;
      cleanup();
      try { resolve(snapshot(log, binding)); } catch (error) { reject(error); }
    };
    const abort = () => fail(new Error("gate completion wait cancelled; command result unknown"));
    try {
      if (signal?.aborted) { abort(); return; }
      const owner = JSON.parse(fs.readFileSync(ownerFile, "utf8"));
      signal?.addEventListener("abort", abort, { once: true });
      const deadline = performance.now() + timeoutMs;
      const arm = (initial = false) => {
        if (settled) return;
        clearTimeout(timer);
        try {
          const remaining = Math.max(0, deadline - performance.now());
          const exitReady = fs.existsSync(exitFile);
          const terminalReceiptPending = binding && exitReady
            && (fs.existsSync(serviceReservation(dir)) || fs.existsSync(path.join(dir, "gate-dispatched"))) && !readGateTerminal(binding);
          if (remaining === 0 || exitReady && !terminalReceiptPending) { finish(); return; }
          const status = cpuOwnerStatus(owner);
          const ownerLost = status === "dead" || (initial && status !== "alive") || cpuOwnerExited(owner);
          if (ownerLost && (!binding || readGateTerminal(binding))) { finish(); return; }
          timer = setTimeout(arm, Math.min(remaining, COMPLETION_RECHECK_MS));
        } catch (error) { fail(error); }
      };
      watcher = fs.watch(dir, (_event, name) => {
        if (!name || name.toString() === "exit" || binding && name.toString() === GATE_TERMINAL_FILE) arm();
      });
      watcher.on("error", fail);
      arm(true);
    } catch (error) { fail(error); }
  });
}

/** One engine callback, through queueing, execution and cleanup. The recorder
 * pins the original deadline; callers cannot extend it by asking again. */
export function gateCompletionIdentity(log: string) {
  log = path.join(fs.realpathSync(path.dirname(log)), path.basename(log));
  const dir = directory(log);
  const directoryIdentity = physical(dir);
  const ticket = readEnvelope(path.join(dir, "completion.json")) as {
    deadlineUptimeMs: number; recorder: unknown; directoryIdentity: string; runId?: string; log?: string;
  };
  if (!ticket || !Number.isFinite(ticket.deadlineUptimeMs) || !identitySchema.safeParse(ticket.recorder).success
    || ticket.directoryIdentity !== directoryIdentity) throw new Error("invalid gate completion ticket");
  if (ticket.runId !== undefined && (typeof ticket.runId !== "string" || !/^[a-f0-9]{64}$/.test(ticket.runId) || ticket.log !== log))
    throw new Error("ambiguous gate completion run identity");
  const original = JSON.stringify(ticket);
  const validate = () => {
    const owner = identitySchema.parse(readEnvelope(path.join(dir, "owner.json")));
    if (JSON.stringify(owner) !== JSON.stringify(ticket.recorder)
      || physical(dir) !== directoryIdentity || JSON.stringify(readEnvelope(path.join(dir, "completion.json"))) !== original
      || owner.bootEpoch !== cpuOwnerIdentity(process.pid).bootEpoch) throw new Error("gate completion ticket identity changed");
  };
  validate();
  // Foreground recordings have no custody descriptor. Their immutable ticket
  // and physical directory identify the run across Viewer generations.
  const runId = digest({ log, ticket });
  return { runId, publishedRunId: ticket.runId, binding: terminalBinding(dir, ticket), deadlineUptimeMs: ticket.deadlineUptimeMs, validate };
}

export async function waitForGateCompletion(log: string, signal?: AbortSignal, expectedRunId?: string): Promise<ReturnType<typeof gateSnapshot> & { runId: string; reason?: string }> {
  log = path.join(fs.realpathSync(path.dirname(log)), path.basename(log));
  const { runId, publishedRunId, binding, deadlineUptimeMs, validate } = gateCompletionIdentity(log);
  if (expectedRunId !== undefined && runId !== expectedRunId) throw new Error("gate completion run identity changed");
  const remaining = Math.max(0, deadlineUptimeMs + CUSTODY_CLEANUP_MS - custodyClock());
  const result = await observeGate(log, remaining, binding, signal);
  validate();
  return { ...result, runId: publishedRunId ?? runId, ...(!result.state.startsWith("finished") && !result.reason
    ? { reason: "recorded check deadline and cleanup bound expired without a terminal verdict" } : {}) };
}
