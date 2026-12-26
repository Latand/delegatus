import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { userServiceCgroup } from "../../../bin/service-priority.mjs";
import { procBackend } from "@/lib/proc";
import type { ProcessIdentity } from "@/lib/processIdentity";
import { argvEngine, structuredHostEngine } from "@/lib/scanner/process";
import { hardenedRedact } from "@/lib/view/compactText";
import { normalizeAgentScope, stopAgentScope, type AgentScopeIdentity } from "./agentScope";
import { WORK_SLICE } from "./cpuPlacement";

/**
 * A cheap census of agent scopes for the host retirement sweep.
 *
 * Each structured agent runs in its own transient scope
 * (`delegatus-agent-<engine>-<12 hex>.scope`). Processes the agent started stay
 * in that scope after the agent exits, and the kernel keeps the scope loaded
 * while any of them runs. On 2026-12-19 one finished lane's scope held 2,515
 * spinning children for an hour with nobody told. The census reads one
 * directory listing per agent slice and one `pids.current` file per scope; it
 * signals nothing and stops nothing.
 */

export interface AgentScopeObservation {
  unit: string;
  /** Kernel pids.current: tasks (threads included) in the scope. */
  tasks: number;
}

/** What the retirement sweep reports for one scope. */
export interface AgentScopeLeftover {
  unit: string;
  tasks: number;
  /**
   * - `agent-ended`: the row that records this scope records a root that has exited.
   * - `unrecorded`: no row records this scope, on two consecutive sweeps.
   * - `task-count`: the scope holds at least {@link AGENT_SCOPE_TASK_ALARM} tasks.
   */
  reason: "agent-ended" | "unrecorded" | "task-count";
  key: string | null;
  conversationId: string | null;
}

/** Half the per-scope TasksMax: no agent seen on 2026-12-19 held more than 230. */
export const AGENT_SCOPE_TASK_ALARM = 512;
/** More scopes than any machine runs agents; the census stops reading there. */
const SCOPE_SCAN_LIMIT = 256;
const SCOPE_UNIT = /^delegatus-agent-(?:claude|codex|copilot|antigravity)-[0-9a-f]{12}\.scope$/;

function readSelfCgroup(): string {
  try { return fs.readFileSync("/proc/self/cgroup", "utf8"); } catch { return ""; }
}

/** The agent slice directories, relative to the cgroup root, derived from this
    process's own cgroup. Empty when this process is not a user service. */
export function agentSliceDirectories(memberships = readSelfCgroup()): string[] {
  const agents = userServiceCgroup(memberships)?.agents;
  return agents ? [agents, `${agents}/${WORK_SLICE}`] : [];
}

function tasksOf(directory: string): number | null {
  try {
    const text = fs.readFileSync(path.join(directory, "pids.current"), "utf8").trim();
    return /^\d+$/.test(text) ? Number(text) : null;
  } catch { return null; }
}

/** Every structured-agent scope under the agent slices, with its task count. */
export function scanAgentScopes(options: { cgroupRoot?: string; memberships?: string } = {}): AgentScopeObservation[] {
  const root = options.cgroupRoot ?? "/sys/fs/cgroup";
  const found: AgentScopeObservation[] = [];
  for (const slice of agentSliceDirectories(options.memberships)) {
    let names: string[];
    try { names = fs.readdirSync(path.join(root, slice)); } catch { continue; }
    for (const unit of names) {
      if (found.length >= SCOPE_SCAN_LIMIT) return found;
      if (!SCOPE_UNIT.test(unit)) continue;
      const tasks = tasksOf(path.join(root, slice, unit));
      if (tasks !== null) found.push({ unit, tasks });
    }
  }
  return found;
}

/** pids.current of one agent scope, or null when it is not loaded or unreadable. */
export function agentScopeTaskCount(unit: string, options: { cgroupRoot?: string; memberships?: string } = {}): number | null {
  if (!/^delegatus-agent-[\w.-]+\.scope$/.test(unit)) return null;
  const root = options.cgroupRoot ?? "/sys/fs/cgroup";
  for (const slice of agentSliceDirectories(options.memberships)) {
    const tasks = tasksOf(path.join(root, slice, unit));
    if (tasks !== null) return tasks;
  }
  return null;
}

export interface RecordedAgentScope {
  key: string;
  unit: string;
  /** The root the row records, live or exited. */
  root: ProcessIdentity | null;
}

/**
 * Classifies one census against the rows that record scopes. `unrecordedBefore`
 * holds the units the previous sweep saw unrecorded: a scope is created before
 * its row records it, so one sighting is a launch in progress and two are a
 * scope nobody owns. The returned set is the next sweep's `unrecordedBefore`.
 */
export function classifyAgentScopes(observations: readonly AgentScopeObservation[], recorded: readonly RecordedAgentScope[], options: {
  rootExited: (root: ProcessIdentity) => boolean;
  unrecordedBefore: ReadonlySet<string>;
  taskAlarm?: number;
}): { leftovers: Omit<AgentScopeLeftover, "conversationId">[]; unrecorded: Set<string> } {
  const byUnit = new Map(recorded.map(row => [row.unit, row]));
  const alarm = options.taskAlarm ?? AGENT_SCOPE_TASK_ALARM;
  const leftovers: Omit<AgentScopeLeftover, "conversationId">[] = [];
  const unrecorded = new Set<string>();
  for (const { unit, tasks } of observations) {
    const row = byUnit.get(unit);
    if (!row) {
      if (tasks > 0) unrecorded.add(unit);
      if (tasks > 0 && options.unrecordedBefore.has(unit)) leftovers.push({ unit, tasks, reason: "unrecorded", key: null });
      else if (tasks >= alarm) leftovers.push({ unit, tasks, reason: "task-count", key: null });
      continue;
    }
    if (tasks > 0 && row.root && options.rootExited(row.root)) leftovers.push({ unit, tasks, reason: "agent-ended", key: row.key });
    else if (tasks >= alarm) leftovers.push({ unit, tasks, reason: "task-count", key: row.key });
  }
  return { leftovers, unrecorded };
}

/**
 * A scope whose agent engine exited while processes it had started kept
 * running, and which its row released so the conversation could resume in a
 * scope of its own. The record keeps those processes accounted for: the
 * retirement sweep reports them under their conversation, stops them once that
 * conversation is finished, and drops the record when the scope is collected.
 * An explicit stop of the conversation ends them too, and a stage's host is
 * not proven gone while one of them runs.
 */
export interface ReleasedAgentScope {
  key: string;
  scope: AgentScopeIdentity;
  /** The engine the scope was started for, proven gone at the release. */
  root: ProcessIdentity;
  releasedAt: string;
}

function releasedScopeDirectory(registryFile: string): string {
  return `${registryFile}.released-scopes`;
}

function parseReleasedScope(text: string): ReleasedAgentScope | null {
  try {
    const record = JSON.parse(text) as Partial<ReleasedAgentScope>;
    const scope = normalizeAgentScope(record.scope);
    return scope && typeof record.key === "string" && typeof record.releasedAt === "string"
      && Number.isSafeInteger(record.root?.pid) && typeof record.root?.startIdentity === "string"
      ? { key: record.key, scope, root: record.root, releasedAt: record.releasedAt } : null;
  } catch { return null; }
}

/** Durably records a scope before its row releases it. One file per unit,
    whose name is unique per launch, so a repeated release rewrites its own. */
export async function recordReleasedAgentScope(registryFile: string, record: ReleasedAgentScope): Promise<void> {
  if (!normalizeAgentScope(record.scope)) throw new Error("released agent scope identity is malformed");
  const directory = releasedScopeDirectory(registryFile);
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${record.scope.unit}.json`);
  const temporary = `${file}.${crypto.randomUUID()}`;
  try {
    const handle = await fs.promises.open(temporary, "wx", 0o600);
    try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); }
    finally { await handle.close(); }
    await fs.promises.rename(temporary, file);
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}

/** Every record file: the unit its name gives, and its record unless it cannot
    be read. A file removed meanwhile is a scope already forgotten. */
async function readReleasedScopes(registryFile: string): Promise<Array<{ unit: string; record: ReleasedAgentScope | null }>> {
  const directory = releasedScopeDirectory(registryFile);
  let names: string[];
  try { names = await fs.promises.readdir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const found: Array<{ unit: string; record: ReleasedAgentScope | null }> = [];
  for (const name of names.filter(name => name.endsWith(".scope.json")).sort()) {
    let record: ReleasedAgentScope | null = null;
    try { record = parseReleasedScope(await fs.promises.readFile(path.join(directory, name), "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; }
    found.push({ unit: name.slice(0, -".json".length), record });
  }
  return found;
}

export async function releasedAgentScopes(registryFile: string): Promise<ReleasedAgentScope[]> {
  return (await readReleasedScopes(registryFile)).flatMap(({ unit, record }) => {
    if (!record) console.error(`[structured hosts] released scope record ${unit}.json cannot be read`);
    return record ? [record] : [];
  });
}

/** The scopes the rows in `keys` released, for a proof that nothing of theirs
    still runs. An unreadable record names no row, so its unit counts for every
    caller until that unit is gone. */
export async function releasedAgentScopesOf(registryFile: string, keys: ReadonlySet<string>): Promise<AgentScopeIdentity[]> {
  return (await readReleasedScopes(registryFile)).flatMap(({ unit, record }) =>
    !record ? [{ unit, bootEpoch: null }] : keys.has(record.key) ? [record.scope] : []);
}

export async function forgetReleasedAgentScope(registryFile: string, unit: string): Promise<void> {
  await fs.promises.rm(path.join(releasedScopeDirectory(registryFile), `${unit}.json`), { force: true });
}

/**
 * Ends what a conversation's exited engines left running, for an explicit stop
 * of that conversation. `owns` tells whether a row belongs to it. Each scope is
 * stopped under `stopAgentScope`'s boot and authority checks and forgotten once
 * collected; a scope that could not be stopped keeps its record, and the first
 * such refusal is thrown after the others were tried. Returns the units ended.
 */
export async function stopReleasedAgentScopes(registryFile: string, owns: (key: string) => boolean,
  options: Pick<Parameters<typeof stopAgentScope>[1], "authorize" | "authorizeAsync" | "bootEpoch"> & { stopScope?: typeof stopAgentScope }): Promise<string[]> {
  const { stopScope = stopAgentScope, ...authority } = options;
  const stopped: string[] = [];
  let refusal: Error | null = null;
  for (const { key, scope } of await releasedAgentScopes(registryFile)) {
    if (!owns(key)) continue;
    try {
      await stopScope(scope, authority);
      await forgetReleasedAgentScope(registryFile, scope.unit);
      stopped.push(scope.unit);
    } catch (error) {
      refusal ??= new Error(`what the exited agent left running in ${scope.unit} could not be stopped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (refusal) throw refusal;
  return stopped;
}

const runs = (pid: number) => procBackend.pidAlive(pid) && !procBackend.processExited(pid);

/**
 * The scope members that may still be this session's engine, each with the
 * reason it keeps the scope from being released; empty when every member is
 * work the agent left behind. The recorded pid can be a wrapper that died
 * before the engine it started, so its exit alone does not prove the scope free
 * of a second writer, and a member nobody can identify proves nothing either.
 */
export function agentScopeBlockers(pids: readonly number[], sessionId: string): Map<number, string> {
  const blockers = new Map<number, string>();
  for (const pid of pids) {
    const argv = procBackend.readArgv(pid);
    if (argv.length === 0 && runs(pid)) blockers.set(pid, "it cannot be identified");
    else if (structuredHostEngine(argv) !== null || argvEngine(argv) !== null && argv.includes(sessionId)) blockers.set(pid, "it is an engine process");
  }
  return blockers;
}

const NAMED_PROCESSES = 5;
const NAMED_COMMAND_CHARS = 80;
const INTERPRETER = /^(?:(?:ba|da|z|k)?sh|node|bun|deno|python[\d.]*|ruby|perl)$/;
const SCRIPT = /^[\w./+@-]+\.(?:sh|bash|zsh|py|rb|pl|[cm]?[jt]sx?)$/;

/** The executable's name, and the script's when an interpreter runs one. No
    other argument is ever shown: a command line carries credentials in more
    forms than a redactor can know (a header, a flag's next word, a URL). */
function processCommand(argv: readonly string[]): string {
  // A process can rewrite its title into argv[0], arguments included.
  const executable = /^-?([\w.+-]+)/.exec(path.basename(argv[0]?.trim().split(/\s/)[0] ?? ""))?.[1] ?? "";
  const script = INTERPRETER.test(executable) ? argv.slice(1).find(argument => !argument.startsWith("-")) : undefined;
  const command = script && SCRIPT.test(script) ? `${executable} ${path.basename(script)}` : executable;
  return hardenedRedact(command).slice(0, NAMED_COMMAND_CHARS) || "command unknown";
}

function processAge(pid: number): string {
  // Linux start identities are `<pid>:<start ticks since boot>`, at 100 per second.
  const ticks = process.platform === "linux" ? /^\d+:(\d+)$/.exec(procBackend.processIdentity(pid) ?? "")?.[1] : undefined;
  let uptime = NaN;
  try { uptime = Number(fs.readFileSync("/proc/uptime", "utf8").split(" ")[0]); } catch { /* reported as unknown */ }
  if (!ticks || !Number.isFinite(uptime)) return "age unknown";
  const seconds = Math.max(0, Math.floor(uptime - Number(ticks) / 100));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

/** Names running processes for a refusal: pid, age and command, those in
    `blockers` first and with the reason each one blocks. */
export function describeProcesses(pids: readonly number[], blockers: ReadonlyMap<number, string> = new Map()): string {
  const running = pids.filter(runs).sort((left, right) => Number(blockers.has(right)) - Number(blockers.has(left)));
  const named = running.slice(0, NAMED_PROCESSES).map(pid => {
    const why = blockers.get(pid);
    return `pid ${pid} (${processAge(pid)}) ${processCommand(procBackend.readArgv(pid))}${why ? ` [blocks: ${why}]` : ""}`;
  });
  const more = running.length > NAMED_PROCESSES ? `; and ${running.length - NAMED_PROCESSES} more` : "";
  return `${running.length} process${running.length === 1 ? "" : "es"}${named.length ? `: ${named.join("; ")}${more}` : ""}`;
}

/** What a scope still holds, for the log line and the reason of a refusal.
    With `sessionId`, the members that keep it from being released come first. */
export async function describeAgentScope(scope: AgentScopeIdentity,
  processes: (scope: AgentScopeIdentity) => Promise<number[]>, sessionId?: string): Promise<string> {
  try {
    const pids = await processes(scope);
    return `${scope.unit} holds ${describeProcesses(pids, sessionId === undefined ? undefined : agentScopeBlockers(pids, sessionId))}`;
  } catch (error) { return `${scope.unit} cannot be read: ${error instanceof Error ? error.message : String(error)}`; }
}
