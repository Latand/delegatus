import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Writable } from "node:stream";

import { stateDir } from "@/lib/configDir";
import { backgroundCommand, lowerSpawnedPriority, MAINTENANCE_SCOPE_ALLOWANCE_BYTES } from "@/lib/maintenance/backgroundPriority";

/* Where the process started: a caller may change directory later. */
const STARTED_IN = process.cwd();

/** The guardian program: beside the Viewer's working directory in a checkout,
    two levels up from a standalone server. */
export function helperLeaseEntry(cwd = process.cwd()): string {
  const override = process.env.LLV_HELPER_LEASE_ENTRY;
  if (override) return override;
  const candidates = [cwd, STARTED_IN].flatMap((root) => [
    path.join(root, "bin", "helper-lease.mjs"),
    path.join(root, "..", "..", "bin", "helper-lease.mjs"),
  ]);
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0]!;
}

export type LeasedHelperSpec = { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv };

export type LeasedHelperOptions = {
  /** The helper reads a request on its standard input: write it to
      `leasedHelperInput(child)`, never to the lease. */
  input?: boolean;
  stdout?: "pipe" | "ignore";
  stderr?: "pipe" | "ignore" | "inherit";
  /** Also end the helper once this Viewer stops owning release traffic. A
      worker the candidate's own requests wait on keeps running until its
      Viewer exits instead. */
  followRelease?: boolean;
  /** A maintenance helper: the guardian, and with it the whole helper tree,
      starts niced inside a maintenance scope the kernel holds to this memory
      cap (backgroundPriority.ts). The guardian moves too, so it still ends its
      helper when the Viewer's own cgroup is torn down around it. */
  background?: { memoryCapBytes: number; placement?: "auto" | "host" | "container" | "off" };
  /** A POSIX flock passed to the guardian and helper for their full lifetime. */
  lifetimeLockFd?: number;
};

/* A process that owns no state directory still leases its helpers; they are
   then only unrecorded. */
function leaseStateDirectory(): string {
  try {
    return stateDir();
  } catch {
    return "";
  }
}

/**
 * Starts a non-agent helper that lives no longer than this Viewer process:
 * under bin/helper-lease.mjs, holding the guardian's stdin as its lease. The
 * guardian runs the helper in a process group of its own and ends that whole
 * group when the lease closes (the Viewer exited, however it exited), when
 * this Viewer stops owning release traffic, or when its own owner is gone; it
 * records itself for the launcher that stops this Viewer. The pipe is
 * close-on-exec, so no agent started later inherits the lease. The returned
 * child is the guardian, which exits with the helper's status; its stdout and
 * stderr are the helper's. Agents are never started this way: they outlive
 * their Viewer by design.
 */
export function spawnLeasedHelper(
  name: string,
  spec: LeasedHelperSpec,
  stateDirectory = leaseStateDirectory(),
  options: LeasedHelperOptions = {},
): ChildProcess {
  const port = process.env.PORT?.trim();
  const guardian = [helperLeaseEntry(), name, "--", spec.command, ...spec.args];
  const launch = options.background ? backgroundCommand(process.execPath, guardian, { env: spec.env,
    placement: options.background.placement, memoryMaxBytes: options.background.memoryCapBytes + MAINTENANCE_SCOPE_ALLOWANCE_BYTES })
    : { command: process.execPath, args: guardian };
  const child = spawn(launch.command, launch.args, {
    cwd: spec.cwd,
    env: {
      ...spec.env,
      LLV_HELPER_LEASE_STATE: stateDirectory,
      ...(stateDirectory ? { LLV_HELPER_LEASE_TARGET: path.join(stateDirectory, "viewer-release.json") } : {}),
      ...(port && options.followRelease !== false ? { LLV_HELPER_LEASE_PORT: port } : {}),
      ...(options.input ? { LLV_HELPER_LEASE_INPUT: "3" } : {}),
      LLV_HELPER_LEASE_SLOT: options.lifetimeLockFd === undefined ? undefined : "4",
    },
    stdio: ["pipe", options.stdout ?? "ignore", options.stderr ?? "ignore",
      ...(options.input || options.lifetimeLockFd !== undefined ? [options.input ? "pipe" as const : "ignore" as const] : []),
      ...(options.lifetimeLockFd === undefined ? [] : [options.lifetimeLockFd])],
  });
  child.stdin?.on("error", () => { /* the guardian's exit reports the failure */ });
  if (options.background) lowerSpawnedPriority(child);
  return child;
}

/** The helper's standard input, for a helper started with `input: true`. */
export function leasedHelperInput(child: ChildProcess): Writable {
  const input = child.stdio[3] as Writable | null | undefined;
  if (!input) throw new Error("this helper was started without an input pipe");
  return input;
}

/** Ends the helper's whole process group through its guardian, which then
    exits; a SIGKILL to the guardian would leave the group running. */
export function endLeasedHelper(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill("SIGTERM"); } catch { /* already gone */ }
}

/** Lets this process exit while a helper it does not wait for still runs; the
    helper then ends with it, by its lease. */
export function unrefLeasedHelper(child: ChildProcess): void {
  child.unref();
  for (const stream of child.stdio) (stream as unknown as { unref?: () => void } | null)?.unref?.();
}

/* `[state, parent, group, …, start ticks]` of a live Linux process, or null. */
function linuxStat(pid: number): { group: number; identity: string } | null {
  if (process.platform !== "linux") return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z" || fields[0] === "X") return null;
    return { group: Number(fields[2]), identity: `${pid}:${fields[19]}` };
  } catch {
    return null;
  }
}

/**
 * Records a helper this Viewer started detached, leading a process group of
 * its own that its own code signals (a step of a self-update, the resource
 * collector), the way bin/helper-lease.mjs records a guardian: under
 * `<state>/helpers`, with this process's identity and the process group it
 * runs in. When this Viewer exits, however it exits, the launcher ends the
 * helper's group (bin/viewer-helpers-retire.mjs). The record goes when the
 * helper exits with its group empty; else the next retirement prunes it. Linux only: elsewhere there is no /proc to prove the group by.
 */
export function recordHelperGroup(name: string, child: ChildProcess, stateDirectory = leaseStateDirectory()): void {
  const pid = child.pid;
  if (!stateDirectory || pid === undefined || process.platform !== "linux") return;
  const helper = linuxStat(pid);
  const owner = linuxStat(process.pid);
  if (!helper || !owner || helper.group !== pid) return;
  const directory = path.join(stateDirectory, "helpers");
  const file = path.join(directory, `${pid}.json`);
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      version: 1, name, pid, identity: helper.identity, ownerPid: process.pid, ownerIdentity: owner.identity,
      group: pid, groupIdentity: helper.identity, leaseGroup: owner.group,
    }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    return;
  }
  /* Kept while anything the helper forked is still in its group: that is
     what the launcher would have to end. */
  child.once("exit", () => {
    try {
      process.kill(-pid, 0);
      return;
    } catch { /* the group is empty */ }
    try {
      const recorded = JSON.parse(fs.readFileSync(file, "utf8")) as { identity?: unknown };
      if (recorded.identity === helper.identity) fs.rmSync(file, { force: true });
    } catch { /* already gone */ }
  });
}
