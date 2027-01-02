import { bindHostExitWriter, discardHostExitWriter, hostExitText, hostExitWriterPending, hostExitWriterRegistered, readHostExit, readHostExitSpool, reclaimHostExit, recordHostExit, recordHostStop } from "./hostExit";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { execFile, spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import type WebSocket from "ws";
import { procBackend } from "@/lib/proc";
import { redactBounded } from "@/lib/monitor/redact";
import { captureProcessIdentity, processIdentityStatus } from "@/lib/processIdentity";
import { beforeStructuredSetupExecOffLoop, recordStructuredSetupStartWithheld, retainStructuredSetupWaiterOffLoop, structuredSetupCustodyActive, structuredSetupWaiter } from "./structuredSetupCustody";
import { captureProcessTree, signalProcessGroup } from "@/lib/processGroup";
import type { ProcessIdentity, StructuredSetupCleanupEvidence } from "@/lib/agent/registry";
import { startupStderrText } from "./startupStderr";
import { bindSignalDomain, guardedFallbackCleanupVerified, nativeProcessId, normalizeSignalBoundaryOff, recordSignalBoundaryOff, signalAgentDomain, signalBoundaryOff, signalDomain, type AgentSignalDomain, type SignalBoundaryOff } from "./agentSignalSandbox";

// Keep socket initialization behind the vacuum worker dispatch in the Bun bundle.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const CallbackWebSocket = require("ws") as typeof WebSocket;

export interface CodexSocketOwner {
  endpoint: string;
  process: ProcessIdentity;
  signalDomain?: AgentSignalDomain;
  signalBoundary?: SignalBoundaryOff;
  supportProcesses?: readonly ProcessIdentity[];
}
export type CodexTransport = Pick<ChildProcessWithoutNullStreams, "pid" | "stdin" | "stdout" | "stderr" | "kill"> & EventEmitter;
const prefix = "codex-unix:";

/** A process-group kill can orphan descendants before outer setup cleanup.
 * Capture what is visible now and retain uncertainty across the later write. */
export function captureCodexSocketSetupCleanupEvidence(rootPid: number): StructuredSetupCleanupEvidence {
  const evidence: StructuredSetupCleanupEvidence = {};
  try {
    const root = captureProcessIdentity(rootPid);
    if (processIdentityStatus(root) !== "alive") {
      evidence.cleanupUnresolvedPids = [rootPid];
      evidence.cleanupIncomplete = true;
      evidence.cleanupTreeUnverified = true;
      return evidence;
    }
    const tree = captureProcessTree(rootPid);
    if (tree.identities.length) evidence.cleanupSurvivors = tree.identities;
    if (tree.unresolved.length) {
      evidence.cleanupUnresolvedPids = tree.unresolved;
      evidence.cleanupIncomplete = true;
      evidence.cleanupTreeUnverified = true;
    }
    // A Codex root that exits during either tree walk can reparent a detached
    // descendant before it appears in the captured tree. Keep the setup fenced.
    if (processIdentityStatus(root) !== "alive") {
      (evidence.cleanupUnresolvedPids ??= []).push(rootPid);
      evidence.cleanupIncomplete = true;
      evidence.cleanupTreeUnverified = true;
    } else evidence.cleanupCovered = [root];
  } catch {
    evidence.cleanupIncomplete = true;
    evidence.cleanupTreeUnverified = true;
  }
  return evidence;
}

import { nativeWaitOwnerRuntimeFlags, nativeWaitOwnerSource as socketWaitOwnerSource } from "./nativeWaitOwner";
export { nativeWaitOwnerSource as socketWaitOwnerSource } from "./nativeWaitOwner";

export function codexSocketPath(endpoint: string): string | null {
  if (!endpoint.startsWith(prefix)) return null;
  const file = endpoint.slice(prefix.length);
  return path.isAbsolute(file) && path.basename(file) === "rpc.sock" ? file : null;
}

function verifiedSocket(owner: CodexSocketOwner): string | null {
  const file = codexSocketPath(owner.endpoint);
  if (!file || !owner.process.startIdentity || processIdentityStatus(owner.process) !== "alive") return null;
  try {
    const directory = fs.lstatSync(path.dirname(file));
    if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 || process.getuid && directory.uid !== process.getuid()) return null;
    let physical = file;
    if (fs.lstatSync(file).isSymbolicLink()) {
      // 0.162.1 advertises an alias to a SHA-256-named socket in its protected
      // daemon directory. Resolve it in the recorded process's mount namespace:
      // the container Viewer and its host CLI can have different /tmp roots.
      const target = fs.readlinkSync(file);
      const digest = createHash("sha256").update(path.join(fs.realpathSync(path.dirname(file)), path.basename(file))).digest("hex");
      if (!path.isAbsolute(target) || path.basename(target) !== digest || path.basename(path.dirname(target)) !== `codex-daemon-${directory.uid}`) return null;
      physical = process.platform === "linux" ? `/proc/${owner.process.pid}/root${target}` : target;
    }
    const parent = fs.lstatSync(path.dirname(physical));
    const socket = fs.lstatSync(physical);
    return parent.isDirectory() && (parent.mode & 0o077) === 0
      && socket.isSocket() && (socket.mode & 0o077) === 0
      && (process.getuid === undefined || parent.uid === process.getuid() && socket.uid === process.getuid()) ? physical : null;
  } catch { return null; }
}

export function verifiedCodexSocketOwner(owner: CodexSocketOwner): boolean { return verifiedSocket(owner) !== null; }

/** Bytes of native stderr kept for a startup diagnostic. Everything after is discarded. */
const STDERR_KEEP_BYTES = 16 * 1024;

interface StderrDrain { writer: number; finished: Promise<void>; identity: ProcessIdentity }

/** Native stderr goes to a FIFO read by a detached drain that keeps the first
 * STDERR_KEEP_BYTES in `file` and discards the rest, so a listener that outlives
 * its Viewer never fills the disk and never sees a closed stderr. `finished`
 * settles when every writer closed. Resolves to null when the drain could not
 * start; the caller then discards native stderr. */
async function startStderrDrain(fifo: string, file: string): Promise<StderrDrain | null> {
  const made = await new Promise<boolean>(resolve => {
    execFile("mkfifo", ["-m", "600", fifo], { timeout: 5_000 }, error => resolve(!error));
  });
  if (!made) return null;
  let writer: number | undefined;
  try {
    // A writer must exist before the drain opens the read end.
    writer = fs.openSync(fifo, fs.constants.O_RDWR);
    // The shell creates the empty sink before launch. Do not let dd truncate a
    // wrapper's diagnostic through its alias when the FIFO ends without bytes.
    // dd copies one block at a time so short FIFO reads stay visible to the
    // startup diagnostic; cat then discards everything after the retained cap.
    // Count bytes in each dd output stream. wc sees a pipe on both BSD and GNU,
    // so its count is independent of regular-file offset and unlink semantics.
    // Limit each read to the remaining storage capacity.
    const script = `umask 077; exec 3<"$1" 4>"$2" || exit 1; echo ready; exec >/dev/null
trap '' HUP
size=0
while [ "$size" -lt "$3" ]; do
  previous=$size
  block=$(($3 - size))
  [ "$block" -le 4096 ] || block=4096
  copied=$(dd bs="$block" count=1 <&3 2>/dev/null | tee -a /dev/fd/4 | wc -c)
  size=$((size + copied))
  [ "$size" -gt "$previous" ] || break
done
cat <&3 >/dev/null`;
    const drain = spawn("sh", ["-c", script, "sh", fifo, file, String(STDERR_KEEP_BYTES)], { stdio: ["ignore", "pipe", "ignore"], detached: true });
    const finished = new Promise<void>(resolve => { drain.once("close", () => resolve()); drain.once("error", () => resolve()); });
    drain.unref();
    const ready = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => resolve(false), 5_000);
      drain.stdout!.once("data", () => { clearTimeout(timer); resolve(true); });
      drain.once("close", () => { clearTimeout(timer); resolve(false); });
    });
    drain.stdout!.destroy();
    if (ready) return { writer, finished, identity: captureProcessIdentity(drain.pid!) };
    drain.kill("SIGKILL");
  } catch { /* fall through to discarding */ }
  if (writer !== undefined) fs.closeSync(writer);
  return null;
}

/** A private native app-server listener outlives its Viewer connection. The
 * registry's process identity and writer claim fence admission to this socket. */
export class CodexSocketTransport extends EventEmitter implements CodexTransport {
  readonly stdin: Writable;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid: number;
  readonly endpoint: string;
  readonly startIdentity: string;
  readonly bootEpoch: string;
  readonly supportProcesses: readonly ProcessIdentity[];
  /** Settles once every writer of the startup stderr drain closed, which is
   * a moment after the native process ended. Resolved for a reconnected owner. */
  stderrDrained: Promise<void> = Promise.resolve();
  private socket: WebSocket | null = null;
  private poll: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private readonly durableExitExpected: boolean;
  private readonly directoryIdentity: { ino: number; dev: number };

  private constructor(owner: CodexSocketOwner) {
    super();
    this.pid = owner.process.pid;
    this.startIdentity = owner.process.startIdentity!;
    this.bootEpoch = owner.process.bootEpoch!;
    this.endpoint = owner.endpoint;
    this.supportProcesses = owner.supportProcesses ?? [];
    this.durableExitExpected = hostExitWriterPending(owner.process) || Boolean(readHostExit(owner.process)?.exit);
    this.directoryIdentity = fs.lstatSync(path.dirname(codexSocketPath(owner.endpoint)!));
    this.stdin = new Writable({ write: (chunk, _encoding, callback) => {
      if (this.socket?.readyState !== CallbackWebSocket.OPEN) { callback(new Error("Codex callback connection is closed")); return; }
      this.socket.send(String(chunk).trimEnd(), callback);
    }, final: callback => { this.socket?.close(); callback(); } });
    // Install connection error handlers before a caller can send any bytes.
    this.stdin.on("error", () => {});
    this.stdout.on("error", () => {});
    this.stderr.on("error", () => {});
    this.on("error", () => {});
  }

  static async reconnect(owner: CodexSocketOwner): Promise<CodexSocketTransport> {
    if (!verifiedCodexSocketOwner(owner)) throw new Error("Codex callback owner cannot be verified");
    const transport = new CodexSocketTransport(owner);
    if (owner.signalDomain) {
      if (owner.signalDomain.native.startIdentity !== owner.process.startIdentity || owner.signalDomain.native.bootEpoch !== owner.process.bootEpoch) throw new Error("Codex callback signal identity changed");
      bindSignalDomain(transport, owner.signalDomain);
    } else if (normalizeSignalBoundaryOff(owner.signalBoundary)) recordSignalBoundaryOff(transport, owner.signalBoundary!);
    try { await transport.connect(); }
    catch (error) { transport.disconnect(); throw error; }
    if (!verifiedCodexSocketOwner(owner)) { transport.disconnect(); throw new Error("Codex callback owner changed while connecting"); }
    transport.poll = setInterval(() => {
      if (procBackend.processIdentity(transport.pid) !== transport.startIdentity) transport.processEnded();
    }, 100);
    transport.poll.unref();
    return transport;
  }

  static async launch(command: string, args: string[], options: SpawnOptionsWithoutStdio,
    wrap?: (base: (command: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams) => (command: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams,
    launch?: (command: string, args: string[], options: SpawnOptionsWithoutStdio,
      base: (command: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams) => Promise<ChildProcessWithoutNullStreams>,
  ): Promise<CodexSocketTransport> {
    const root = path.join(process.env.HOME ?? os.homedir(), ".cache", "delegatus", "s");
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (Buffer.byteLength(root) > 72) throw new Error("Codex callback socket directory exceeds the native socket path limit");
    const directory = fs.mkdtempSync(path.join(root, "dlg-codex-"));
    fs.chmodSync(directory, 0o700);
    const file = path.join(directory, "rpc.sock");
    const diagnosticFile = path.join(directory, "startup.stderr");
    const fifo = path.join(directory, "startup.fifo");
    let supervisedProcess: ProcessIdentity | undefined;
    let launchHandle: ChildProcessWithoutNullStreams | undefined;
    let supervisionReady: Promise<void> = Promise.resolve();
    const drain = await startStderrDrain(fifo, diagnosticFile);
    let writer: number | null = drain?.writer ?? null;
    fs.rmSync(fifo, { force: true });
    let diagnosticFd = drain ? fs.openSync(diagnosticFile, "r") : undefined;
    const diagnostic = async (ended: boolean) => {
      if (diagnosticFd === undefined) return "";
      const fd = diagnosticFd;
      // The drain copies short blocks on its own schedule. Once the process ended its
      // last bytes are in flight until the drain finishes; a live one is read when steady.
      let size = fs.fstatSync(fd).size;
      if (ended) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([drain!.finished, new Promise<void>(resolve => { timer = setTimeout(resolve, 1_000); })]);
        if (timer) clearTimeout(timer);
        size = fs.fstatSync(fd).size;
      } else {
        for (let still = 0, waited = 0; (still < 2 || size === 0) && waited < 500; waited += 10) {
          await new Promise(resolve => setTimeout(resolve, 10));
          const next = fs.fstatSync(fd).size;
          still = next === size ? still + 1 : 0;
          size = next;
        }
      }
      return startupStderrText(fd, size);
    };
    const startupFailure = (reason: string, ownership = false) => new Error(ownership
      ? `Codex callback listener ownership could not be verified (${reason})`
      : `Codex callback listener failed before dispatch: ${reason}`);
    const closeDiagnostic = () => {
      if (diagnosticFd !== undefined) fs.closeSync(diagnosticFd);
      diagnosticFd = undefined;
      if (writer !== null) fs.closeSync(writer);
      writer = null;
      fs.rmSync(diagnosticFile, { force: true });
    };
    const failureMessage = (reason: string, detail: string, handle = launchHandle, stoppedDuringCleanup = false): string => {
      let native = supervisedProcess;
      let domain: AgentSignalDomain | undefined;
      try { domain = handle && signalDomain(handle); native = domain?.native ?? native; } catch { /* The launch refusal already names an invalid receipt. */ }
      const recorded = readHostExit(native);
      const evidence = recorded?.exit ? recorded : domain ? recorded : readHostExitSpool(directory);
      // No host was admitted. Keep its terminal evidence in the returned
      // failure, retained by the launch attempt, rather than orphaned slots.
      let cleanupRefused = false;
      for (const identity of [native, supervisedProcess]) {
        try { if (identity?.startIdentity && !hostExitWriterPending(identity)) reclaimHostExit(identity); }
        catch { cleanupRefused = true; }
      }
      const retained = evidence?.exit && !stoppedDuringCleanup ? `; ${hostExitText(evidence)} at ${evidence.exit.at}` : "";
      return redactBounded(`${redactBounded(reason, 1600)}${retained}${cleanupRefused ? "; exit receipt cleanup refused" : ""}${detail && !reason.includes(detail) ? `; stderr: ${detail}` : ""}`, 2400);
    };
    const base = (binary: string, argv: string[], env: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams => {
      // Keep native stdio independent of the Viewer: a bounded drain outlives it.
      // A wrapper reads its own diagnostic name back after its setup fails.
      if (writer !== null && env.env?.LLV_SIGNAL_DIAGNOSTIC) fs.symlinkSync(diagnosticFile, env.env.LLV_SIGNAL_DIAGNOSTIC);
      let child: ReturnType<typeof spawn>;
      const awaitAdmission = structuredSetupCustodyActive();
      engineExecPermitted = !awaitAdmission;
      try {
        child = spawn(process.execPath, [...nativeWaitOwnerRuntimeFlags(), "-e", socketWaitOwnerSource, "--", JSON.stringify({ command: [directory, binary, ...argv], awaitAdmission })], { ...env, stdio: ["ignore", "ignore", writer ?? "ignore"] });
      }
      finally {
        if (writer !== null) fs.closeSync(writer);
        writer = null;
      }
      {
        const waiter = captureProcessIdentity(child.pid!);
        launchWaiter = waiter;
        const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
        let permitted = !awaitAdmission;
        supervisionReady = (async () => {
          await retainStructuredSetupWaiterOffLoop(child.pid);
          if (awaitAdmission) {
            await beforeStructuredSetupExecOffLoop();
            permitted = true;
            engineExecPermitted = true;
            fs.writeFileSync(path.join(directory, "start.json"), "true", { mode: 0o600 });
          }
          const ready = path.join(directory, "native.json");
          const deadline = performance.now() + 10_000;
          while (!fs.existsSync(ready) && child.exitCode === null && child.signalCode === null && performance.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          if (!fs.existsSync(ready)) throw startupFailure("native wait owner did not become ready");
          const pid = JSON.parse(fs.readFileSync(ready, "utf8")).pid;
          if (!Number.isSafeInteger(pid) || pid <= 1) throw startupFailure("native wait owner returned an invalid pid");
          supervisedProcess = captureProcessIdentity(pid);
          if (supervisedProcess.startIdentity) bindHostExitWriter(directory, supervisedProcess, captureProcessIdentity(child.pid!));
        })().catch(async error => {
          // Before the permit there is only our waiter. Its proxy deliberately
          // cannot signal a missing engine; reap the original helper instead.
          if (!permitted) {
            if (processIdentityStatus(waiter) === "alive") child.kill("SIGKILL");
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([closed, new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error("Codex unadmitted waiter cleanup did not settle", { cause: error })), 3_000);
              })]);
              recordStructuredSetupStartWithheld(waiter);
            } finally { if (timer) clearTimeout(timer); }
          }
          throw error;
        });
        // A launch adapter may wait for native output before returning its
        // handle. Discover its pid independently of that adapter.
        void supervisionReady.catch(() => {});
      }
      const streams = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
      // Bun exposes read-only stream properties. The memory-cell adapter needs
      // stream handles, while the native process itself keeps no Viewer pipes.
      return launchHandle = new Proxy(child, { get(target, key) {
        if (key === structuredSetupWaiter) return launchWaiter;
        if (key === "spawnReady") return supervisionReady;
        if (key === "pid") return supervisedProcess?.pid ?? target.pid;
        if (key === "kill") return (signal: NodeJS.Signals = "SIGTERM") => {
          if (!supervisedProcess || processIdentityStatus(supervisedProcess) !== "alive") return false;
          try { process.kill(supervisedProcess.pid, signal); return true; } catch { return false; }
        };
        if (key === "stdin" || key === "stdout" || key === "stderr") return streams[key];
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      } }) as ChildProcessWithoutNullStreams;
    };
    let child: ChildProcessWithoutNullStreams;
    let launchFailure: { error: unknown } | undefined;
    let engineExecPermitted = false;
    let launchWaiter: ProcessIdentity | undefined;
    try { child = launch ? await launch(command, [...args, "--listen", `unix://${file}`],
      { ...options, env: { ...(options.env ?? process.env), LLV_SIGNAL_IGNORE_NATIVE_STDIO: "1", LLV_SIGNAL_KEEP_NATIVE_STDERR: "1" } }, base)
      : (wrap ? wrap(base) : base)(command, [...args, "--listen", `unix://${file}`], options); }
    catch (error) {
      if (!launchHandle) {
        const detail = await diagnostic(true);
        closeDiagnostic();
        const reason = error instanceof Error ? error.message : String(error);
        const message = failureMessage(reason, detail);
        fs.rmSync(directory, { recursive: true, force: true });
        throw new Error(message);
      }
      // A custody refusal can arrive after the wrapper started the engine.
      // The socket transport still owns its waiter and native process.
      child = launchHandle;
      launchFailure = { error };
    }
    let failure: Error | undefined;
    let nativeExitObserved = false;
    child.on("error", error => { failure = error; });
    // spawn reports errors such as ENOENT on the next turn, without a pid.
    if (!child.pid) await new Promise<void>(resolve => setImmediate(resolve));
    let monitorIdentity = child.pid ? procBackend.processIdentity(child.pid) : null;
    let pid = nativeProcessId(child);
    let identity: string | null = null;
    const deadline = Date.now() + 10_000;
    try {
      await supervisionReady;
      monitorIdentity = supervisedProcess?.startIdentity ?? monitorIdentity;
      pid = nativeProcessId(child);
      identity = pid ? procBackend.processIdentity(pid) : null;
      if (launchFailure) throw launchFailure.error;
      if (supervisedProcess && pid !== supervisedProcess.pid) {
        // The namespace's waiter owns the native record. This outer waiter
        // observed only the launch handle and must leave no receipt for it.
        discardHostExitWriter(directory);
        reclaimHostExit(supervisedProcess);
      }
      const nativeExit = () => {
        const retained = readHostExit(signalDomain(child)?.native ?? supervisedProcess)?.exit;
        if (retained) { nativeExitObserved = true; return retained; }
        try {
          const exit = JSON.parse(fs.readFileSync(path.join(directory, "native-exit.json"), "utf8")) as NonNullable<ReturnType<typeof readHostExit>>["exit"];
          if (exit) nativeExitObserved = true;
          return exit;
        }
        catch { return null; }
      };
      const endedReason = () => {
        const exited = nativeExit();
        return exited?.signal ? `exited on signal ${exited.signal}` : exited?.code !== null && exited?.code !== undefined
          ? `exited with code ${exited.code}` : child.signalCode ? `exited on signal ${child.signalCode}` : `exited with code ${child.exitCode}`;
      };
      if (!identity && !failure && child.exitCode === null && child.signalCode === null && !nativeExit()) {
        const until = Date.now() + 1_000;
        while (!nativeExit() && child.exitCode === null && child.signalCode === null && Date.now() < until) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }
      if (!pid || !identity) throw startupFailure(failure ? redactBounded(failure.message, 300)
        : child.exitCode !== null || child.signalCode !== null || nativeExit() ? endedReason() : "process identity is unavailable",
      !failure && !nativeExit() && child.exitCode === null && child.signalCode === null);
      const owner = {
        endpoint: prefix + file, process: captureProcessIdentity(pid, undefined, identity),
        signalDomain: signalDomain(child), signalBoundary: signalBoundaryOff(child),
        supportProcesses: [launchWaiter, drain?.identity].filter((helper): helper is ProcessIdentity => !!helper),
      };
      while (!verifiedCodexSocketOwner(owner)) {
        if (failure || child.exitCode !== null || child.signalCode !== null || Date.now() >= deadline) {
          const reason = failure ? redactBounded(failure.message, 300)
            : child.exitCode !== null || child.signalCode !== null ? endedReason() : "timed out after 10000ms";
          throw startupFailure(reason, fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined);
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const transport = await this.reconnect(owner);
      if (failure) { transport.disconnect(); throw failure; }
      fs.writeFileSync(path.join(directory, "attached"), "", { mode: 0o600 });
      if (drain) transport.stderrDrained = drain.finished;
      child.on("exit", () => transport.processEnded());
      child.on("close", () => transport.processEnded());
      child.unref();
      return transport;
    } catch (error) {
      const detail = await diagnostic(nativeExitObserved || child.exitCode !== null || child.signalCode !== null);
      const reason = error instanceof Error ? error.message : String(error);
      const message = redactBounded(`${reason}${detail ? `; stderr: ${detail}` : ""}`, 2400);
      let setupCleanupEvidence: StructuredSetupCleanupEvidence | undefined;
      // The un-sandboxed cleanup below sends a process-group signal, which can
      // orphan children before structuredSpawn gets to inspect the root. Take
      // the available snapshot first so detached descendants remain addressable
      // after the process-group signal kills or reparents their root.
      // A guarded fallback may already have captured and reaped this tree.
      if (launchFailure && engineExecPermitted && !signalDomain(child) && !guardedFallbackCleanupVerified(child)) {
        setupCleanupEvidence = pid && identity && procBackend.processIdentity(pid) === identity
          ? captureCodexSocketSetupCleanupEvidence(pid)
          : { cleanupIncomplete: true, cleanupTreeUnverified: true };
      }
      const failureError = (text: string, cause: unknown) => {
        const wrapped = new Error(text, { cause }) as Error & { structuredSetupCleanupEvidence?: StructuredSetupCleanupEvidence };
        if (setupCleanupEvidence) wrapped.structuredSetupCleanupEvidence = setupCleanupEvidence;
        return wrapped;
      };
      let stoppedDuringCleanup = false;
      if (child.pid && child.exitCode === null && child.signalCode === null
        && monitorIdentity && procBackend.processIdentity(child.pid) !== null && procBackend.processIdentity(child.pid) !== monitorIdentity) {
        throw failureError(`Codex callback setup cleanup identity changed; ${message}`, error);
      }
      if (child.pid && child.exitCode === null && child.signalCode === null && (!monitorIdentity || procBackend.processIdentity(child.pid) === null || procBackend.processIdentity(child.pid) === monitorIdentity)) {
        const stopped = new Promise<void>(resolve => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once("close", () => resolve()); });
        const record = () => pid && identity ? recordHostStop(captureProcessIdentity(pid, undefined, identity), "SIGKILL", "codex-socket-startup-cleanup") : undefined;
        const domainRoot = launchFailure && engineExecPermitted && signalDomain(child) && pid && identity
          && procBackend.processIdentity(pid) === identity ? captureProcessIdentity(pid, undefined, identity) : undefined;
        const signalled = signalAgentDomain(child, "SIGKILL", record);
        if (signalled === undefined) {
          const withdraw = record();
          stoppedDuringCleanup = signalProcessGroup(child.pid, "SIGKILL", process.kill);
          if (!stoppedDuringCleanup) withdraw?.();
        } else if (!signalled) throw failureError(`Codex callback setup cleanup identity could not be verified; ${message}`, error);
        else {
          stoppedDuringCleanup = true;
          // Ending the PID namespace ends every descendant in it.
          if (domainRoot) (setupCleanupEvidence ??= {}).cleanupCovered = [domainRoot];
        }
        // A snapshot proves the tree only when our own stop followed it.
        if (!stoppedDuringCleanup && setupCleanupEvidence) delete setupCleanupEvidence.cleanupCovered;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([stopped, new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`Codex callback setup cleanup did not settle; ${message}`, { cause: error })), 3_000);
          })]);
        } finally { if (timer) clearTimeout(timer); }
        // The waiter's only child was the covered engine, and it has closed.
        if (setupCleanupEvidence?.cleanupCovered?.length && launchWaiter) setupCleanupEvidence.cleanupCovered.push(launchWaiter);
      } else if (setupCleanupEvidence) delete setupCleanupEvidence.cleanupCovered;
      // When the wrapper already refused admission, our own cleanup signal
      // does not describe how that earlier refusal happened.
      const complete = failureMessage(reason, detail, child, !!launchFailure && stoppedDuringCleanup);
      fs.rmSync(directory, { recursive: true, force: true });
      throw failureError(complete, error);
    } finally {
      closeDiagnostic();
    }
  }

  kill(signal: NodeJS.Signals | number = "SIGTERM", recordIntent?: () => (() => void) | undefined): boolean {
    if (procBackend.processIdentity(this.pid) !== this.startIdentity || procBackend.processExited(this.pid)) return false;
    const withdraw = recordIntent ? recordIntent()
      : recordHostStop({ pid: this.pid, startIdentity: this.startIdentity, bootEpoch: this.bootEpoch }, String(signal), "codex-socket-kill");
    if (procBackend.processIdentity(this.pid) !== this.startIdentity) { withdraw?.(); return false; }
    try { process.kill(this.pid, signal); return true; } catch { withdraw?.(); return false; }
  }

  private async connect(): Promise<void> {
    const physical = verifiedSocket({ endpoint: this.endpoint, process: { pid: this.pid, startIdentity: this.startIdentity, bootEpoch: this.bootEpoch } });
    if (!physical) throw new Error("Codex callback socket changed before connection");
    // Older reviewed servers reject compression extension negotiation.
    const socket = new CallbackWebSocket(`ws+unix://${physical}:/`, { perMessageDeflate: false, handshakeTimeout: 5_000, maxPayload: 64 * 1024 * 1024 });
    this.socket = socket;
    socket.on("error", error => this.emit("error", error));
    socket.on("message", data => this.stdout.write(`${data.toString()}\n`));
    socket.on("close", () => {
      if (!this.closed) this.emit("error", new Error("Codex callback connection closed"));
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
      socket.once("close", () => reject(new Error("Codex callback connection closed before initialization")));
    });
  }

  /** Drops only this connection, used after the owning Viewer has relinquished
   * its claim. Process retirement remains the host's identity-fenced action. */
  disconnect(): void {
    this.closed = true;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    this.socket?.terminate();
  }

  private processEnded(): void {
    if (this.closed) return;
    const process = { pid: this.pid, startIdentity: this.startIdentity, bootEpoch: this.bootEpoch };
    if (processIdentityStatus(process) === "alive") return;
    if (hostExitWriterPending(process)) return;
    // A detached native waiter persists before its launcher exits. Polling
    // can notice the native death first; keep polling until that write lands.
    let retained = readHostExit(process)?.exit;
    if (!retained) {
      // A pre-upgrade or externally launched listener has no retained waiter.
      if (!this.durableExitExpected || hostExitWriterRegistered(process)) {
        recordHostExit(process, null, null);
        retained = readHostExit(process)?.exit;
      }
    }
    // Replacing the owning row can already have transferred this receipt
    // into launch history. A late local callback must not recreate its files.
    const { code, signal } = retained ?? { code: null, signal: null };
    // Remove only the private directory this connection originally verified.
    const file = codexSocketPath(this.endpoint)!;
    if (procBackend.processIdentity(this.pid) !== this.startIdentity) {
      try {
        const directory = fs.lstatSync(path.dirname(file));
        if (directory.ino === this.directoryIdentity.ino && directory.dev === this.directoryIdentity.dev) {
          const entry = fs.lstatSync(file, { throwIfNoEntry: false });
          if (entry?.isSocket() || entry?.isSymbolicLink()) fs.unlinkSync(file);
          fs.rmdirSync(path.dirname(file));
        }
      } catch { /* A replaced directory or retained foreign file stays in place. */ }
    }
    if (this.closed) return;
    this.disconnect();
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
}
