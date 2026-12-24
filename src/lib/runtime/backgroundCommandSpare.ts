import fs from "node:fs";
import path from "node:path";

import { verifiedBackgroundWork } from "@/lib/pipelines/backgroundTasks";
import { agentScopeCommand, type AgentScopeIdentity } from "./agentScope";

/**
 * The background commands a Claude host's own transcript still holds open,
 * which automatic recovery leaves running when it ends that host.
 *
 * A release that replaces the Viewer orphans a busy Claude engine: its stdio
 * pipes reach nobody, so recovery stops it and resumes the conversation. A
 * command the agent ran in the background (a remote test-runner client an
 * hour into its job) was part of that engine's process tree and died with it,
 * and the remote job ended with no confirmed exit. The agent's resumed turn
 * is the same agent continuing beside its own work, so recovery spares it.
 *
 * Claude starts each command in its own session and points the command
 * shell's standard output at `<tmp>/claude-<uid>/<cwd>/<session id>/tasks/<task
 * id>.output`. A process is spared only when that descriptor names this
 * session and a task id the transcript's ledger still holds running, or when
 * its parent chain reaches such a process. Nothing is spared by name, command
 * line or working directory. An explicit stop (an operator kill, a stage stop)
 * never consults this and keeps ending the whole scope.
 */
export interface BackgroundCommandSpare {
  /** The task ids this host's transcript holds running. */
  readonly taskIds: readonly string[];
  /** The pids among `candidates` that run one of those commands, together
      with every descendant `parents` shows for them. */
  spared(candidates: Iterable<number>, parents: ReadonlyMap<number, number>): Set<number>;
  /** True when every pid in `members` is such a command or descends from one
      along `parents`. A member whose chain leaves the set (a daemon that
      reparented itself) is not proven to be this host's work. */
  covers(members: readonly number[], parents: ReadonlyMap<number, number>): boolean;
}

/** Reads the target of one standard descriptor, or null. */
export type DescriptorReader = (pid: number, fd: 1 | 2) => string | null;

const defaultDescriptor: DescriptorReader = (pid, fd) => {
  try { return fs.readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { return null; }
};

const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The background task a process runs for this session, by the output file its
    standard output or error is open on. */
function taskOf(pid: number, sessionId: string, ids: ReadonlySet<string>, descriptor: DescriptorReader): string | null {
  for (const fd of [1, 2] as const) {
    const target = descriptor(pid, fd)?.replace(/ \(deleted\)$/, "");
    if (!target || !path.isAbsolute(target)) continue;
    const tasks = path.dirname(target);
    if (path.basename(tasks) !== "tasks" || path.basename(path.dirname(tasks)) !== sessionId) continue;
    const file = path.basename(target);
    const id = file.endsWith(".output") ? file.slice(0, -".output".length) : null;
    if (id && ids.has(id)) return id;
  }
  return null;
}

function everyPid(): number[] {
  try { return fs.readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(Number); }
  catch { return []; }
}

/**
 * Which of these background tasks still have a process, with one pid each.
 *
 * Recovery leaves a command running when it ends the command's host, and a
 * host that dies on its own leaves it too, so a dead host says nothing about
 * its commands. The rule is the one recovery spares them by. A platform
 * without /proc answers none: recovery spares nothing there either.
 */
export function runningBackgroundCommands(
  sessionId: string,
  taskIds: readonly string[],
  pids: () => Iterable<number> = everyPid,
  descriptor: DescriptorReader = defaultDescriptor,
): Map<string, number> {
  const ids = new Set(taskIds.filter(id => TASK_ID.test(id)));
  const running = new Map<string, number>();
  if (ids.size === 0 || !SESSION_ID.test(sessionId)) return running;
  for (const pid of pids()) {
    const id = taskOf(pid, sessionId, ids, descriptor);
    if (id && !running.has(id)) running.set(id, pid);
    if (running.size === ids.size) break;
  }
  return running;
}

export function backgroundCommandSpare(
  sessionId: string,
  taskIds: readonly string[],
  descriptor: DescriptorReader = defaultDescriptor,
): BackgroundCommandSpare | null {
  const ids = new Set(taskIds.filter(id => TASK_ID.test(id)));
  if (ids.size === 0 || !SESSION_ID.test(sessionId)) return null;
  const commandOf = (pid: number): boolean => taskOf(pid, sessionId, ids, descriptor) !== null;
  const childrenOf = (parents: ReadonlyMap<number, number>) => {
    const children = new Map<number, number[]>();
    for (const [child, parent] of parents) {
      const list = children.get(parent);
      if (list) list.push(child); else children.set(parent, [child]);
    }
    return children;
  };
  return {
    taskIds: [...ids],
    spared(candidates, parents) {
      const children = childrenOf(parents);
      const spared = new Set<number>();
      const pending = [...candidates].filter(commandOf);
      while (pending.length > 0) {
        const pid = pending.pop()!;
        if (spared.has(pid)) continue;
        spared.add(pid);
        pending.push(...children.get(pid) ?? []);
      }
      return spared;
    },
    covers(members, parents) {
      if (members.length === 0) return false;
      const memberSet = new Set(members);
      const proven = new Map<number, boolean>();
      const provenFor = (pid: number): boolean => {
        const chain: number[] = [];
        let current: number | undefined = pid;
        let result = false;
        while (current !== undefined && memberSet.has(current) && chain.length <= memberSet.size) {
          const known = proven.get(current);
          if (known !== undefined) { result = known; break; }
          chain.push(current);
          if (commandOf(current)) { result = true; break; }
          current = parents.get(current);
        }
        for (const link of chain) proven.set(link, result);
        return result;
      };
      return members.every(provenFor);
    },
  };
}

/** The spare for a Claude row whose transcript is `artifactPath`, or null when
    it holds no running background command or cannot be read completely. An
    unreadable ledger spares nothing: recovery then ends the tree as before. */
export async function backgroundCommandSpareFor(
  engine: string,
  sessionId: string,
  artifactPath: string | null | undefined,
  now: number,
  descriptor?: DescriptorReader,
): Promise<BackgroundCommandSpare | null> {
  if (engine !== "claude" || !artifactPath) return null;
  /* A long transcript is folded in bounded slices; finish the fold here so a
     stop never decides on a partial ledger. */
  for (let slice = 0; slice < 64; slice++) {
    const work = await verifiedBackgroundWork(artifactPath, now);
    if (work.state === "read") {
      const ids = work.names.flatMap(name => /^background task (\S+)$/.exec(name)?.[1] ?? []);
      return backgroundCommandSpare(sessionId, ids, descriptor);
    }
    if (work.reason !== "background transcript recovery is pending") return null;
  }
  return null;
}

/** Every pid the scope's cgroup and its sub-groups hold. Throws when the
    scope's control group cannot be read. */
export async function agentScopeProcesses(
  scope: AgentScopeIdentity,
  command: (args: string[]) => Promise<string> = agentScopeCommand,
  root = "/sys/fs/cgroup",
): Promise<number[]> {
  const group = await command(["show", "--value", "-p", "ControlGroup", scope.unit]);
  if (!group.startsWith("/") || group.split("/").includes("..")) throw new Error("agent scope control group is unavailable");
  const pids: number[] = [];
  const walk = (directory: string, depth: number) => {
    if (depth > 8) throw new Error("agent scope control group is too deep");
    for (const line of fs.readFileSync(path.join(directory, "cgroup.procs"), "utf8").split("\n")) {
      const pid = Number(line);
      if (Number.isSafeInteger(pid) && pid > 0) pids.push(pid);
    }
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(directory, entry.name), depth + 1);
    }
  };
  walk(path.join(root, group), 0);
  return pids;
}
