import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { custodyClock, digest, identitySchema, physical, readEnvelope, writeEnvelope, type RecordedSupervisorObligation } from "../recordedChecks/wire";
import { commandStatus } from "./ownedCommandProcess";
import { cpuOwnerIdentity, cpuOwnerStatus, cpuOwnerExited } from "./signalSandboxContext";

export const GATE_TERMINAL_ENV = "LLV_GATE_TERMINAL_BINDING";
export const GATE_TERMINAL_FILE = "gate-terminal.json";
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const unitName = z.string().regex(/^delegatus-gate-[a-f0-9-]{36}\.service$/);
const serviceBindingSchema = z.object({ runId: hash, ticketDigest: hash, unit: unitName }).strict();
const invocationSchema = serviceBindingSchema.extend({
  invocation: z.string().regex(/^[a-f0-9]{32}$/), cgroup: z.string().min(1).max(2048),
}).strict();
const code = z.number().int().min(0).max(255).nullable();
const status = z.object({ exit: code, signal: z.string().max(64).nullable() }).strict();
const stopSource = z.enum(["owner", "deadline", "SIGTERM", "SIGINT", "task-limit", "task-observation", "watchdog", "timeout", "oom-kill"]);
type StopSource = z.infer<typeof stopSource>;
const commandRecord = z.object({ status, stop: stopSource.nullable() }).strict();
const terminalSchema = z.object({
  version: z.literal(1), runId: hash, ticketDigest: hash,
  service: invocationSchema.extend({ result: z.string().max(64).nullable(), status }).strict().nullable(),
  command: status, stop: stopSource.nullable(), cleanup: z.enum(["confirmed", "unknown"]),
  runnerExit: code, recorderLost: z.boolean(), admission: z.enum(["rejected", "unknown"]).optional(),
  managerState: z.enum(["absent", "present", "unknown"]).optional(),
}).strict();
export type GateTerminal = z.infer<typeof terminalSchema>;
export type GateTerminalBinding = { dir: string; ticketDigest: string };
const bindingSchema = z.object({ dir: z.string(), ticketDigest: hash }).strict();
const ticketSchema = z.object({
  runId: hash, log: z.string(), recorder: identitySchema, directoryIdentity: z.string(),
  deadlineUptimeMs: z.number().finite(), terminalVersion: z.literal(1),
});

function optionalEnvelope(filename: string): unknown {
  try { return readEnvelope(filename); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function readTicket(binding: GateTerminalBinding) {
  const raw = readEnvelope(path.join(binding.dir, "completion.json"));
  const ticket = ticketSchema.parse(raw);
  if (digest(raw) !== binding.ticketDigest || physical(binding.dir) !== ticket.directoryIdentity
    || binding.dir !== `${ticket.log}.gate` || !path.isAbsolute(ticket.log)
    || digest(readEnvelope(path.join(binding.dir, "owner.json"))) !== digest(ticket.recorder)
    || ticket.recorder.bootEpoch !== cpuOwnerIdentity(process.pid).bootEpoch)
    throw new Error("gate terminal ticket identity changed");
  return ticket;
}

export function gateTerminalBinding(dir: string, ticket: unknown): GateTerminalBinding {
  return { dir, ticketDigest: digest(ticket) };
}

export function loadGateTerminalBinding(value: string | undefined) {
  if (value === undefined) return null;
  const binding = bindingSchema.parse(JSON.parse(value));
  readTicket(binding);
  return binding;
}

export function gateTerminalObligation(binding: GateTerminalBinding | null): RecordedSupervisorObligation | null {
  if (!binding) return null;
  const { recorder, deadlineUptimeMs } = readTicket(binding);
  return { recorder, deadlineUptimeMs };
}

const serviceFile = (dir: string) => path.join(dir, "gate-service.json");
const invocationFile = (dir: string) => path.join(dir, "gate-invocation.json");
const terminalFile = (dir: string) => path.join(dir, GATE_TERMINAL_FILE);
const terminalRecordFile = (dir: string) => path.join(terminalFile(dir), "record.json");
const phaseFile = (dir: string) => path.join(dir, "gate-phase");

/** The launcher reserves the unit name before asking the manager to start it. */
export function reserveGateService(binding: GateTerminalBinding, unit: string, executable: string, entry: string): string {
  const { runId } = readTicket(binding);
  const filename = serviceFile(binding.dir);
  if (fs.existsSync(filename)) throw new Error("gate service was already reserved");
  writeEnvelope(filename, serviceBindingSchema.parse({ runId, ticketDigest: binding.ticketDigest, unit }));
  // The transient D-Bus property takes a quoted argv. The ':' prefix disables
  // environment expansion. Paths and the binding are passed as literal words.
  return "ExecStopPost=:" + [executable, entry, "--gate-stop-post", JSON.stringify(binding), unit]
    .map(word => JSON.stringify(word)).join(" ");
}

function serviceBinding(binding: GateTerminalBinding, unit: string) {
  const { runId } = readTicket(binding);
  const reserved = serviceBindingSchema.parse(readEnvelope(serviceFile(binding.dir)));
  if (reserved.runId !== runId || reserved.ticketDigest !== binding.ticketDigest || reserved.unit !== unit)
    throw new Error("gate service binding changed");
  return reserved;
}

/** The systemd invocation ID exists only after admission. Bind it before the
 * main process can dispatch work. StopPost can also bind a failed start. */
export function bindGateInvocation(binding: GateTerminalBinding, unit: string) {
  const { runId } = readTicket(binding);
  const reserved = serviceBinding(binding, unit);
  const member = ownCgroup();
  // With Delegate=yes, systemd puts the stop hook in its .control child.
  const cgroup = path.basename(member) === ".control" ? path.dirname(member) : member;
  const invocation = invocationSchema.parse({ ...reserved, invocation: process.env.INVOCATION_ID, cgroup });
  if (reserved.runId !== runId || path.basename(invocation.cgroup) !== unit || path.posix.normalize(member) !== member
    || !path.isAbsolute(invocation.cgroup)) throw new Error("gate service cgroup does not match the reservation");
  const filename = invocationFile(binding.dir);
  const previous = optionalEnvelope(filename);
  if (previous === undefined) writeEnvelope(filename, invocation);
  else if (digest(previous) !== digest(invocation)) throw new Error("gate service invocation changed");
  return invocation;
}

export function recordGateServiceCommand(binding: GateTerminalBinding, unit: string, command: z.infer<typeof status>, stop: StopSource | null) {
  const invocation = bindGateInvocation(binding, unit);
  writeEnvelope(path.join(binding.dir, "gate-command.json"), { invocation, ...commandRecord.parse({ status: command, stop }) });
}

export function recordGateClientStop(binding: GateTerminalBinding, unit: string, stop: StopSource) {
  readTicket(binding);
  const reserved = serviceBinding(binding, unit);
  writeEnvelope(path.join(binding.dir, "gate-client-stop.json"), { ...reserved, stop: stopSource.parse(stop) });
}

function ownCgroup(): string {
  const group = fs.readFileSync("/proc/self/cgroup", "utf8").split("\n").find(line => line.startsWith("0::"))?.slice(3);
  if (!group) throw new Error("gate service cgroup is unavailable");
  return group;
}

function cleanupInService(cgroup: string, member: string): GateTerminal["cleanup"] {
  // StopPost runs after the manager's control-group kill. The only process
  // allowed to remain in the entire subtree is this finalizer.
  const own = path.join("/sys/fs/cgroup", member);
  const root = path.join("/sys/fs/cgroup", cgroup);
  const onlyFinalizer = (directory: string) => {
    const members = fs.readFileSync(path.join(directory, "cgroup.procs"), "utf8").trim().split(/\s+/).filter(Boolean);
    return members.every(pid => directory === own && Number(pid) === process.pid);
  };
  const emptyChildren = (directory: string, exclude?: string) => fs.readdirSync(directory, { withFileTypes: true })
    .every(entry => !entry.isDirectory() || path.join(directory, entry.name) === exclude
      || /^populated 0$/m.test(fs.readFileSync(path.join(directory, entry.name, "cgroup.events"), "utf8")));
  try {
    return onlyFinalizer(root) && emptyChildren(root, own)
      && (own === root || (onlyFinalizer(own) && emptyChildren(own))) ? "confirmed" : "unknown";
  }
  catch { return "unknown"; }
}

function publishTerminal(binding: GateTerminalBinding, evidence: Omit<GateTerminal, "version" | "runId" | "ticketDigest" | "recorderLost">) {
  const { runId, recorder } = readTicket(binding);
  const recorderLost = cpuOwnerStatus(recorder) === "dead" || cpuOwnerExited(recorder);
  const filename = terminalFile(binding.dir);
  // The terminal path is immutable. A late producer cannot replace the first
  // durable result, even if a foreground fallback races its owner.
  const record = terminalSchema.parse({ version: 1, runId, ticketDigest: binding.ticketDigest, recorderLost, ...evidence });
  const temporary = `${filename}.${randomUUID()}.tmp`;
  fs.mkdirSync(temporary, { mode: 0o700 });
  try {
    const fd = fs.openSync(path.join(temporary, "record.json"), "wx", 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(record)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const staged = fs.openSync(temporary, "r");
    try { fs.fsyncSync(staged); } finally { fs.closeSync(staged); }
    // A directory rename publishes the complete single-link envelope atomically.
    try { fs.renameSync(temporary, filename); }
    catch (error) {
      if (!fs.existsSync(filename) || !readGateTerminal(binding)) throw error;
    }
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
  const directory = fs.openSync(path.dirname(filename), "r");
  try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
}

function recorderStop(binding: GateTerminalBinding, source: StopSource | null): StopSource | null {
  try {
    const observed = optionalEnvelope(path.join(binding.dir, "cancellation.json")) as { reason?: unknown } | undefined;
    if (source === null && stopSource.safeParse(observed?.reason).success) return observed!.reason as StopSource;
    if ((source === "SIGTERM" || source === "SIGINT") && observed?.reason === "deadline" && source === "SIGTERM") return "deadline";
    return source;
  } catch { return source; }
}

export function recordGatePortableExit(binding: GateTerminalBinding, evidence: Pick<GateTerminal, "command" | "stop" | "cleanup" | "runnerExit">) {
  publishTerminal(binding, { ...evidence, stop: recorderStop(binding, evidence.stop), service: null });
}

/** A definitive pre-admission refusal proves that no service command ran. */
export function recordGateAdmissionRefusal(binding: GateTerminalBinding, runnerExit: number) {
  const reserved = serviceBindingSchema.parse(readEnvelope(serviceFile(binding.dir)));
  serviceBinding(binding, reserved.unit);
  if (optionalEnvelope(invocationFile(binding.dir)) !== undefined)
    throw new Error("cannot record admission refusal after service invocation");
  publishTerminal(binding, { service: null, command: { exit: null, signal: null }, stop: null,
    cleanup: "confirmed", runnerExit: code.parse(runnerExit), admission: "rejected" });
}

/** Record an incomplete manager response as uncertainty, never as proof that
 * systemd rejected the reservation. */
export function recordGateAdmissionUnknown(binding: GateTerminalBinding, runnerExit: number) {
  recordGateManagerFailure(binding, runnerExit, "unknown");
}

export function recordGateManagerFailure(binding: GateTerminalBinding, runnerExit: number,
  managerState: "absent" | "present" | "unknown"): boolean {
  if (managerState === "present") return false;
  const reserved = serviceBindingSchema.parse(readEnvelope(serviceFile(binding.dir)));
  serviceBinding(binding, reserved.unit);
  const observedState = managerState === "absent" && optionalEnvelope(invocationFile(binding.dir)) !== undefined
    ? "unknown" : managerState;
  publishTerminal(binding, { service: null, command: { exit: null, signal: null }, stop: null,
    cleanup: "unknown", runnerExit: code.parse(runnerExit), admission: "unknown", managerState: observedState });
  return true;
}

export function recordGateUnknownExit(binding: GateTerminalBinding, runnerExit: number) {
  const reserved = serviceBindingSchema.safeParse(optionalEnvelope(serviceFile(binding.dir)));
  if (reserved.success) serviceBinding(binding, reserved.data.unit);
  publishTerminal(binding, { service: null, command: { exit: null, signal: null }, stop: null,
    cleanup: "unknown", runnerExit: code.parse(runnerExit), admission: "unknown" });
}

/** The wrapper and queued custodian atomically choose who owns this run. */
export function claimGatePhase(binding: GateTerminalBinding, phase: "dispatch" | "closed"): boolean {
  readTicket(binding);
  const filename = phaseFile(binding.dir);
  const temporary = `${filename}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try { fs.writeFileSync(fd, `${phase}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try {
    fs.linkSync(temporary, filename);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return fs.readFileSync(filename, "utf8") === `${phase}\n`;
  } finally { fs.rmSync(temporary, { force: true }); }
}

/** Detached before a run ID is announced; closes the queued owner-loss gap. */
export async function finalizeQueuedGateLoss(binding: GateTerminalBinding) {
  const ticket = readTicket(binding);
  const recorder = ticket.recorder;
  const deadline = ticket.deadlineUptimeMs;
  while (custodyClock() < deadline) {
    if (readGateTerminal(binding)) return;
    const phase = phaseFile(binding.dir);
    if (fs.existsSync(phase) && fs.readFileSync(phase, "utf8") === "dispatch\n") {
      await Bun.sleep(100);
      continue;
    }
    const owner = cpuOwnerStatus(recorder);
    if (owner === "dead" || cpuOwnerExited(recorder)) {
      // The slot wrapper marks dispatch only after admission. In the queued
      // state no command owner exists, so this custodian can close the run.
      if (claimGatePhase(binding, "closed")
        && optionalEnvelope(serviceFile(binding.dir)) === undefined) {
        try { recordGatePortableExit(binding, { command: { exit: null, signal: null }, stop: "owner",
          cleanup: "confirmed", runnerExit: 137 }); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        return;
      }
    }
    await Bun.sleep(100);
  }
  if (!readGateTerminal(binding)) {
    try {
      if (fs.existsSync(serviceFile(binding.dir))) recordGateAdmissionUnknown(binding, 124);
      else if (claimGatePhase(binding, "closed")) recordGatePortableExit(binding, {
        command: { exit: null, signal: null }, stop: "deadline", cleanup: "unknown", runnerExit: 124,
      });
      else recordGateUnknownExit(binding, 124);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** This is invoked by systemd even when the foreground transport is gone. */
export function finishGateService(binding: GateTerminalBinding, unit: string) {
  const invocation = bindGateInvocation(binding, unit);
  let command: z.infer<typeof commandRecord> | undefined;
  let clientStop: StopSource | undefined;
  try {
    const row = commandRecord.extend({ invocation: invocationSchema }).safeParse(optionalEnvelope(path.join(binding.dir, "gate-command.json")));
    if (row.success && digest(row.data.invocation) === digest(invocation)) command = row.data;
  } catch { /* The manager status remains available without the command observation. */ }
  try {
    const row = serviceBindingSchema.extend({ stop: stopSource }).safeParse(optionalEnvelope(path.join(binding.dir, "gate-client-stop.json")));
    if (row.success && row.data.unit === unit && row.data.runId === invocation.runId && row.data.ticketDigest === binding.ticketDigest)
      clientStop = row.data.stop;
  } catch { /* An unreadable request cannot attribute the stop. */ }
  const { SERVICE_RESULT, EXIT_CODE, EXIT_STATUS } = process.env;
  const result = SERVICE_RESULT ?? null;
  const exit = EXIT_CODE === "exited" && /^\d{1,3}$/.test(EXIT_STATUS ?? "") ? code.parse(Number(EXIT_STATUS)) : null;
  const signal = (EXIT_CODE === "killed" || EXIT_CODE === "dumped") && EXIT_STATUS ? `SIG${EXIT_STATUS}` : null;
  const managerStop = result === "watchdog" || result === "timeout" || result === "oom-kill" ? result : null;
  publishTerminal(binding, {
    service: { ...invocation, result, status: { exit, signal } },
    command: command?.status ?? { exit: null, signal: null },
    stop: recorderStop(binding, command?.stop ?? clientStop ?? managerStop),
    cleanup: cleanupInService(invocation.cgroup, ownCgroup()), runnerExit: null,
  });
}

export function readGateTerminal(binding: GateTerminalBinding): GateTerminal | null {
  const terminalPath = terminalFile(binding.dir);
  const value = fs.existsSync(terminalPath) && fs.statSync(terminalPath).isDirectory()
    ? optionalEnvelope(terminalRecordFile(binding.dir)) : optionalEnvelope(terminalPath);
  if (value === undefined) return null;
  const ticket = readTicket(binding);
  const terminal = terminalSchema.parse(value);
  if (terminal.runId !== ticket.runId || terminal.ticketDigest !== binding.ticketDigest)
    throw new Error("gate terminal record belongs to a different run");
  if (terminal.service) {
    const reserved = serviceBinding(binding, terminal.service.unit);
    const invocation = invocationSchema.parse(readEnvelope(invocationFile(binding.dir)));
    if (reserved.runId !== ticket.runId || terminal.service.runId !== ticket.runId || terminal.service.ticketDigest !== binding.ticketDigest
      || digest(invocation) !== digest({ ...reserved, invocation: terminal.service.invocation, cgroup: terminal.service.cgroup }))
      throw new Error("gate terminal record belongs to a different invocation");
  } else if (terminal.admission === "rejected" || terminal.admission === "unknown") {
    const reserved = serviceBindingSchema.safeParse(optionalEnvelope(serviceFile(binding.dir)));
    if (terminal.admission === "rejected" && (!reserved.success || reserved.data.runId !== ticket.runId
      || reserved.data.ticketDigest !== binding.ticketDigest || terminal.cleanup !== "confirmed"
      || optionalEnvelope(invocationFile(binding.dir)) !== undefined)
      || terminal.admission === "unknown" && (terminal.cleanup !== "unknown" || reserved.success &&
        (reserved.data.runId !== ticket.runId || reserved.data.ticketDigest !== binding.ticketDigest))
      || terminal.runnerExit === null || terminal.command.exit !== null || terminal.command.signal !== null)
      throw new Error("invalid gate admission receipt");
    if (terminal.admission === "unknown" && reserved.success) {
      const invocation = invocationSchema.safeParse(optionalEnvelope(invocationFile(binding.dir)));
      if (invocation.success && digest(invocation.data) !== digest({ ...reserved.data, invocation: invocation.data.invocation, cgroup: invocation.data.cgroup }))
        throw new Error("unknown gate admission receipt has a different invocation");
    }
  } else if (optionalEnvelope(serviceFile(binding.dir)) !== undefined) {
    throw new Error("gate terminal record leaves out its reserved service");
  }
  return terminal;
}

export function gateTerminalExit(terminal: GateTerminal): number | null {
  if (terminal.admission === "rejected") return terminal.runnerExit;
  if (terminal.admission === "unknown") return null;
  const unit = terminal.service;
  const exit = unit ? unit.status.exit : terminal.runnerExit;
  if (unit && terminal.command.exit === null && terminal.command.signal === null && !terminal.stop
    && unit.result !== "timeout" && unit.result !== "watchdog" && unit.result !== "oom-kill") return null;
  if (exit === 0 && (terminal.cleanup !== "confirmed" || terminal.command.exit !== 0 || terminal.stop
    || unit && unit.result !== "success")) return null;
  if (!unit) return exit;
  if (unit.status.signal) {
    const value = commandStatus(null, unit.status.signal, -1);
    return value < 0 || value > 255 ? null : value;
  }
  return exit;
}
