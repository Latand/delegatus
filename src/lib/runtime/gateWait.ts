// Read-only gate completion waits, shared by the runtime host and gate CLI.
import fs from "node:fs";
import path from "node:path";
import { cpuOwnerIdentity, cpuOwnerStatus, cpuOwnerExited } from "./signalSandboxContext";
import { CUSTODY_CLEANUP_MS, digest, identitySchema, readEnvelope, physical, custodyClock } from "../recordedChecks/wire";

// Leave one minute of the engines' ten-minute foreground window for startup
// and printing the final state and tail. Custom waits share this ceiling.
const MAX_WAIT_MS = 9 * 60_000;
const COMPLETION_RECHECK_MS = 1000;
const TAIL_BYTES = 16_384;
const directory = (log: string) => `${log}.gate`;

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

function readGateMarker(file: string, limit: number): { text: string; identity: string } | null {
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== BigInt(1) || stat.size > limit || process.getuid && stat.uid !== BigInt(process.getuid()))
      throw new Error("invalid gate marker");
    const buffer = Buffer.alloc(limit + 1);
    const size = fs.readSync(fd, buffer);
    if (size > limit) throw new Error("oversized gate marker");
    const current = fs.lstatSync(file, { bigint: true });
    const identity = (value: typeof stat) => `${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`;
    if (identity(stat) !== identity(current)) throw new Error("gate marker changed during read");
    return { text: buffer.subarray(0, size).toString("utf8"), identity: identity(stat) };
  } finally { fs.closeSync(fd); }
}

export function readGateExit(log: string): { code: number; identity: string } | null {
  // Room for a malformed record, so its refusal names the exit and not the file.
  const result = readGateMarker(path.join(directory(log), "exit"), 64);
  if (result === null) return null;
  if (!/^\d+\n$/.test(result.text) || Number(result.text) > 255) throw new Error("invalid gate exit record");
  return { code: Number(result.text), identity: result.identity };
}

export function gateSnapshot(log: string): { state: string; code: number; tail: string } {
  const dir = directory(log);
  const owner = identitySchema.parse(readEnvelope(path.join(dir, "owner.json")));
  const ownerAlive = cpuOwnerStatus(owner) === "alive" && !cpuOwnerExited(owner);
  // Read the durable exit before the tail so a published verdict is never
  // hidden behind an output file that disappeared after it was written.
  const exit = readGateExit(log);
  if (exit) return { state: `finished exit=${exit.code}`, code: exit.code, tail: tailUnlessRemoved(log) };
  const tail = tailUnlessRemoved(log);
  if (!ownerAlive) {
    throw new Error("gate recorder ownership unavailable; no exit result recorded");
  }
  if (fs.existsSync(path.join(dir, "running"))) return { state: "running", code: 124, tail };
  const queued = path.join(dir, "queued");
  const reason = readGateMarker(queued, TAIL_BYTES)?.text ?? tail.split("\n").findLast(line => line.startsWith("gate-slot: Waiting"));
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
  return observeGate(log, timeoutMs);
}

async function observeGate(log: string, timeoutMs: number, signal?: AbortSignal): Promise<ReturnType<typeof gateSnapshot>> {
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
      try { resolve(gateSnapshot(log)); } catch (error) { reject(error); }
    };
    const abort = () => fail(new Error("gate completion wait cancelled; command result unknown"));
    try {
      if (signal?.aborted) { abort(); return; }
      const owner = JSON.parse(fs.readFileSync(ownerFile, "utf8"));
      signal?.addEventListener("abort", abort, { once: true });
      watcher = fs.watch(dir, (_event, name) => { if ((!name || name.toString() === "exit") && fs.existsSync(exitFile)) finish(); });
      watcher.on("error", fail);
      const deadline = performance.now() + timeoutMs;
      const arm = (initial = false) => {
        if (settled) return;
        try {
          const remaining = Math.max(0, deadline - performance.now());
          if (remaining === 0 || fs.existsSync(exitFile)) { finish(); return; }
          const status = cpuOwnerStatus(owner);
          // A recorder can die without changing any file. Use the same
          // fallback tick to detect loss of its original identity.
          if (status === "dead" || (initial && status !== "alive") || cpuOwnerExited(owner)) { finish(); return; }
          timer = setTimeout(arm, Math.min(remaining, COMPLETION_RECHECK_MS));
        } catch (error) { fail(error); }
      };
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
  const ticket = readEnvelope(path.join(dir, "completion.json")) as { deadlineUptimeMs: number; recorder: unknown; directoryIdentity: string };
  if (!ticket || !Number.isFinite(ticket.deadlineUptimeMs) || !identitySchema.safeParse(ticket.recorder).success
    || ticket.directoryIdentity !== directoryIdentity) throw new Error("invalid gate completion ticket");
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
  return { runId, deadlineUptimeMs: ticket.deadlineUptimeMs, validate };
}

export async function waitForGateCompletion(log: string, signal?: AbortSignal, expectedRunId?: string): Promise<ReturnType<typeof gateSnapshot> & { runId: string; reason?: string }> {
  const { runId, deadlineUptimeMs, validate } = gateCompletionIdentity(log);
  if (expectedRunId !== undefined && runId !== expectedRunId) throw new Error("gate completion run identity changed");
  const remaining = Math.max(0, deadlineUptimeMs + CUSTODY_CLEANUP_MS - custodyClock());
  const result = await observeGate(log, remaining, signal);
  validate();
  return { ...result, runId, ...(!result.state.startsWith("finished") ? { reason: "recorded check deadline and cleanup bound expired without a terminal verdict" } : {}) };
}
