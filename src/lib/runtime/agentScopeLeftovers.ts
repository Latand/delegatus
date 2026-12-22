import fs from "node:fs";
import path from "node:path";
import { userServiceCgroup } from "../../../bin/service-priority.mjs";
import type { ProcessIdentity } from "@/lib/processIdentity";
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
