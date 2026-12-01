/*
 * Background maintenance (the disk cleanup worker, the file scanner, the
 * account-migration inventory and release retention) runs below the Viewer's
 * CPU and disk priority and outside its cgroup
 * (docs/design/background-maintenance.md).
 *
 * Every Linux launch begins with a shell step that moves its own process into a
 * transient scope of the maintenance slice, then execs the command niced and at
 * the lowest best-effort IO level. The step runs in the process it moves, so the
 * first launch is placed like every later one and each child is born inside the
 * scope. The scope carries the slice's low CPU weight and a kernel memory limit
 * over the whole process tree.
 *
 * The user's systemd manager can move a process of the same user out of any
 * cgroup, a Viewer container's included. In a container the call enters the
 * host the way the agent shims do. Where no manager answers, the process keeps
 * nice and ionice, shares its starter's cgroup, and only the parent's memory
 * sampling bounds it.
 */
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";

import { delegatusSetting } from "@/lib/runtime/cpuPlacement";

export const BACKGROUND_NICE = 10;
/** A slice of its own directly under the user manager (underscores make no
 * systemd hierarchy), so its weight competes with the desktop's own slices. */
export const MAINTENANCE_SLICE = "delegatus_maintenance.slice";
export const MAINTENANCE_CPU_WEIGHT = 10;
export const MAINTENANCE_IO_WEIGHT = 10;
export const MAINTENANCE_UNIT_PREFIX = "delegatus-maintenance-";
/** What a scope holds beside its helper's cap: the lease guardian and the
 * kernel memory charged to a walk. */
export const MAINTENANCE_SCOPE_ALLOWANCE_BYTES = 128 * 1024 ** 2;
const NICE = "/usr/bin/nice";
const IONICE = "/usr/bin/ionice";

/* $1 uid, $2 pid, $3 unit, $4 memory limit in bytes. Runs in the host's PID
   namespace. The command line proves that the pid names the launching process
   itself: a container without the host's PIDs would otherwise move a stranger.
   `OOMPolicy` keeps the guardian alive to report a kernel kill; a manager too
   old to know it on a scope is asked again without it. */
const MANAGER_CALL = `grep -qa -- "$3" "/proc/$2/cmdline" || exit 1
export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$1}"
export DBUS_SESSION_BUS_ADDRESS="\${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"
manager() { busctl --user --timeout=5 call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager "$@"; }
manager SetUnitProperties 'sba(sv)' ${MAINTENANCE_SLICE} true 2 CPUWeight t ${MAINTENANCE_CPU_WEIGHT} IOWeight t ${MAINTENANCE_IO_WEIGHT}
unit=$3 pid=$2 limit=$4
scope() { count=$1; shift; manager StartTransientUnit 'ssa(sv)a(sa(sv))' "$unit" fail "$count" PIDs au 1 "$pid" Slice s ${MAINTENANCE_SLICE} MemoryMax t "$limit" MemorySwapMax t 0 CollectMode s inactive-or-failed Description s 'Delegatus maintenance' "$@" 0; }
scope 7 OOMPolicy s continue || scope 6`;

/* $1 host|container, $2 unit, $3 memory limit, $4 the manager call; the rest
   is the command. The lease and input descriptors stay out of every placement
   call. The command runs wherever the placement ends. */
const PLACE_AND_EXEC = `mode=$1 unit=$2 limit=$3 call=$4
shift 4
uid=$(id -u)
place() {
  if [ "$mode" = container ]; then
    nsenter -t 1 -m -p -C --no-fork -- /usr/bin/setpriv --reuid="$uid" --regid="$(id -g)" --groups="$(id -G | tr ' ' ',')" -- /usr/bin/env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS /bin/sh -c "$call" delegatus-manager "$uid" "$$" "$unit" "$limit"
  else
    /bin/sh -c "$call" delegatus-manager "$uid" "$$" "$unit" "$limit"
  fi
}
if place </dev/null >/dev/null 2>&1 3<&-; then
  tries=0
  while [ $tries -lt 200 ] && ! grep -q -- "$unit" "/proc/$$/cgroup"; do sleep 0.01; tries=$((tries + 1)); done
fi
grep -q -- "$unit" "/proc/$$/cgroup" || echo "[maintenance] no systemd scope for this launch; it shares its starter's cgroup" >&2
exec "$@"`;

export type BackgroundCommandPorts = {
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  exists?: (file: string) => boolean;
  /** The kernel limit of the scope this launch moves into. */
  memoryMaxBytes?: number;
  /** `auto` places production launches; a test run places only on request. */
  placement?: "auto" | "host" | "container" | "off";
  /** The caller's own cgroup membership, as `/proc/self/cgroup` reads. */
  cgroup?: () => string;
};

/** Whether this process already runs in a maintenance scope: what it starts is
 * born there, under the same cap. */
function insideMaintenanceScope(read: () => string): boolean {
  try { return read().includes(MAINTENANCE_UNIT_PREFIX); }
  catch { return false; }
}

/** Where this launch asks for its scope, or null to keep the starter's cgroup. */
function placementMode(env: Readonly<Record<string, string | undefined>>, exists: (file: string) => boolean,
  requested: NonNullable<BackgroundCommandPorts["placement"]>, cgroup: () => string): "host" | "container" | null {
  if (requested === "off") return null;
  if (requested !== "auto") return requested;
  if (env.NODE_ENV === "test" || delegatusSetting(env, "AGENT_CPU") === "off" || insideMaintenanceScope(cgroup)) return null;
  if (!exists("/.dockerenv")) return "host";
  // The image's shims enter the host through a setuid nsenter with shared PIDs.
  return env.LLV_DOCKER_NSENTER_SHIMS === "1" ? "container" : null;
}

/** `command` as a background maintenance process. The wrappers execute the
 * command in place, so its pid, process group and descriptors stay the
 * caller's. */
export function backgroundCommand(command: string, args: string[], ports: BackgroundCommandPorts = {}): { command: string; args: string[] } {
  const platform = ports.platform ?? process.platform;
  if (platform === "win32") return { command, args };
  const exists = ports.exists ?? fs.existsSync;
  let wrapped = [command, ...args];
  if (exists(NICE)) wrapped = [NICE, "-n", String(BACKGROUND_NICE), ...wrapped];
  // `-t` keeps the command running where a sandbox refuses the IO class.
  if (platform === "linux" && exists(IONICE)) wrapped = [IONICE, "-t", "-c", "2", "-n", "7", ...wrapped];
  const mode = platform === "linux" ? placementMode(ports.env ?? process.env, exists, ports.placement ?? "auto",
    ports.cgroup ?? (() => fs.readFileSync("/proc/self/cgroup", "utf8"))) : null;
  if (!mode) return { command: wrapped[0]!, args: wrapped.slice(1) };
  const unit = `${MAINTENANCE_UNIT_PREFIX}${randomUUID().slice(0, 12)}.scope`;
  const limit = ports.memoryMaxBytes ? String(Math.ceil(ports.memoryMaxBytes)) : "18446744073709551615";
  return { command: "/bin/sh", args: ["-c", PLACE_AND_EXEC, "delegatus-maintenance", mode, unit, limit, MANAGER_CALL, ...wrapped] };
}

/** Windows has no nice wrapper: lower the started process, whose children
 * inherit a below-normal class. */
export function lowerSpawnedPriority(child: ChildProcess, platform: NodeJS.Platform = process.platform): void {
  if (platform !== "win32" || child.pid === undefined) return;
  try { os.setPriority(child.pid, BACKGROUND_NICE); } catch { /* Best effort; the work still runs. */ }
}

/** A helper the kernel ended for memory: its guardian reports 128 + SIGKILL,
 * and a process the Viewer holds directly reports the signal. The Viewer asks
 * its helpers to end with SIGTERM, so neither is its own doing. */
export function endedByKernel(code: number | null, signal: NodeJS.Signals | null): boolean {
  return code === 137 || signal === "SIGKILL";
}
