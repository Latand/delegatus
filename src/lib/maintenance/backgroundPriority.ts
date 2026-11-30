/*
 * Background maintenance (the disk cleanup worker, the file scanner, the
 * account-migration inventory and release retention) runs below the Viewer's
 * CPU and disk priority (docs/design/background-maintenance.md).
 *
 * Every Linux launch is niced and put in the lowest best-effort IO level, which
 * a process may always do to itself and which its children inherit. Where the
 * systemd user manager can start scopes (a checkout install), the process also
 * leaves the Viewer's cgroup for a low-weight maintenance slice. A container
 * owns its own cgroup, so there nice and ionice carry the priority alone.
 */
import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { randomUUID } from "node:crypto";

import { CPU_QUOTA_PERIOD_MS, cpuScopeCommand, delegatusSetting } from "@/lib/runtime/cpuPlacement";

export const BACKGROUND_NICE = 10;
export const MAINTENANCE_SLICE = "delegatus-maintenance.slice";
export const MAINTENANCE_CPU_WEIGHT = 10;
export const MAINTENANCE_IO_WEIGHT = 10;
const NICE = "/usr/bin/nice";
const IONICE = "/usr/bin/ionice";
/** A user manager that was unreachable is asked again after this long. */
const SCOPE_RETRY_MS = 10 * 60_000;

export type MaintenanceScope = { systemdVersion: number };
type ScopeRunner = (command: string, args: string[]) => Promise<string>;

const run: ScopeRunner = (command, args) => new Promise((resolve, reject) => {
  execFile(command, args, { timeout: 5_000, encoding: "utf8" }, (error, stdout) => error ? reject(error) : resolve(stdout));
});

const shared = globalThis as typeof globalThis & {
  __delegatusMaintenanceScope?: { value: MaintenanceScope | null; checkedAt: number; probing?: Promise<void> };
};

function scopeArgs(scope: MaintenanceScope, command: string, args: string[]) {
  const wrapped = cpuScopeCommand({ workload: "work", slice: MAINTENANCE_SLICE, weight: MAINTENANCE_CPU_WEIGHT, quotaPercent: null,
    periodMs: CPU_QUOTA_PERIOD_MS, systemdVersion: scope.systemdVersion }, `delegatus-maintenance-${randomUUID().slice(0, 12)}.scope`,
  "Delegatus maintenance", command, args);
  wrapped.args.splice(wrapped.args.indexOf("--"), 0, "-p", `IOWeight=${MAINTENANCE_IO_WEIGHT}`);
  return wrapped;
}

/** Asks the user manager, off the caller's loop, whether it can start a
 * maintenance scope. The first launches run without one. */
export async function probeMaintenanceScope(env: Readonly<Record<string, string | undefined>>, options: {
  platform?: NodeJS.Platform; container?: boolean; runner?: ScopeRunner;
} = {}): Promise<MaintenanceScope | null> {
  if ((options.platform ?? process.platform) !== "linux" || delegatusSetting(env, "AGENT_CPU") === "off"
    || (options.container ?? (fs.existsSync("/.dockerenv") || env.LLV_DOCKER_NSENTER_SHIMS === "1"))) return null;
  const runner = options.runner ?? run;
  try {
    const systemdVersion = Number(/systemd\s+(\d+)/.exec(await runner("systemd-run", ["--version"]))?.[1]);
    if (!(systemdVersion >= 242)) return null;
    const probe = scopeArgs({ systemdVersion }, "/bin/true", []);
    await runner(probe.command, probe.args);
    return { systemdVersion };
  } catch { return null; }
}

/** The scope the next launch may use, from the last completed probe. */
function knownScope(env: Readonly<Record<string, string | undefined>>): MaintenanceScope | null {
  if (env.NODE_ENV === "test") return null;
  const cached = shared.__delegatusMaintenanceScope ??= { value: null, checkedAt: 0 };
  if (!cached.value && !cached.probing && Date.now() - cached.checkedAt >= SCOPE_RETRY_MS) {
    cached.probing = probeMaintenanceScope(env).then(value => { cached.value = value; })
      .finally(() => { cached.checkedAt = Date.now(); delete cached.probing; });
  }
  return cached.value;
}

export type BackgroundCommandPorts = {
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  exists?: (file: string) => boolean;
  scope?: MaintenanceScope | null;
};

/** `command` as a background maintenance process: niced, at low IO priority and,
 * where available, in the maintenance scope. The wrappers execute the command in
 * place, so its pid, process group and descriptors stay the caller's. */
export function backgroundCommand(command: string, args: string[], ports: BackgroundCommandPorts = {}): { command: string; args: string[] } {
  const platform = ports.platform ?? process.platform;
  if (platform === "win32") return { command, args };
  const exists = ports.exists ?? fs.existsSync;
  let wrapped = [command, ...args];
  if (exists(NICE)) wrapped = [NICE, "-n", String(BACKGROUND_NICE), ...wrapped];
  // `-t` keeps the command running where a sandbox refuses the IO class.
  if (platform === "linux" && exists(IONICE)) wrapped = [IONICE, "-t", "-c", "2", "-n", "7", ...wrapped];
  const scope = ports.scope !== undefined ? ports.scope : knownScope(ports.env ?? process.env);
  return scope && platform === "linux" ? scopeArgs(scope, wrapped[0]!, wrapped.slice(1))
    : { command: wrapped[0]!, args: wrapped.slice(1) };
}

/** Windows has no nice wrapper: lower the started process, whose children
 * inherit a below-normal class. */
export function lowerSpawnedPriority(child: ChildProcess, platform: NodeJS.Platform = process.platform): void {
  if (platform !== "win32" || child.pid === undefined) return;
  try { os.setPriority(child.pid, BACKGROUND_NICE); } catch { /* Best effort; the work still runs. */ }
}
