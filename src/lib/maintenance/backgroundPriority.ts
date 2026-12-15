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
 * host the way the agent shims do. Where placement is disabled or unavailable,
 * nice, ionice and the caller's RSS watchdog still apply. A capped launch that
 * uses a scope requires procfs and cgroupfs to confirm its placement and limit.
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
const UNLIMITED = "18446744073709551615";

const USER_BUS_ENV = `export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$uid}"
export DBUS_SESSION_BUS_ADDRESS="\${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"`;

/* $1 uid, $2 pid, $3 unit, $4 memory limit in bytes, $5 place|inherit. Runs in the host's PID
   namespace. The command line proves that the pid names the launching process
   itself: a container without the host's PIDs would otherwise move a stranger.
   `OOMPolicy` keeps the guardian alive to report a kernel kill; a manager too
   old to know it on a scope is asked again without it. */
const MANAGER_CALL = `grep -qa -- "$3" "/proc/$2/cmdline" || exit 1
uid=$1 unit=$3 pid=$2 limit=$4
${USER_BUS_ENV}
verify() {
  group=$(sed -n 's/^0:://p' "/proc/$pid/cgroup") || return 1
  case "$group" in */${MAINTENANCE_SLICE}/${MAINTENANCE_UNIT_PREFIX}*.scope) ;; *) return 1 ;; esac
  if [ "$operation" = place ] && [ "\${group##*/}" != "$unit" ]; then return 1; fi
  IFS= read -r cap < "/sys/fs/cgroup$group/memory.max" || return 1
  IFS= read -r swap < "/sys/fs/cgroup$group/memory.swap.max" || return 1
  case "$cap" in ""|*[!0-9]*) return 1 ;; esac
  [ "$cap" -gt 0 ] && [ "$cap" -le "$limit" ] && [ "$swap" = 0 ]
}
operation=$5
if [ "$operation" = inherit ]; then verify; exit $?; fi
manager() { busctl --user --timeout=5 call org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager "$@"; }
manager SetUnitProperties 'sba(sv)' ${MAINTENANCE_SLICE} true 2 CPUWeight t ${MAINTENANCE_CPU_WEIGHT} IOWeight t ${MAINTENANCE_IO_WEIGHT}
scope() { count=$1; shift; manager StartTransientUnit 'ssa(sv)a(sa(sv))' "$unit" fail "$count" PIDs au 1 "$pid" Slice s ${MAINTENANCE_SLICE} MemoryMax t "$limit" MemorySwapMax t 0 CollectMode s inactive-or-failed Description s 'Delegatus maintenance' "$@" 0; }
scope 7 OOMPolicy s continue || scope 6 || exit 1
if [ "$limit" = ${UNLIMITED} ]; then exit 0; fi
tries=0
while [ "$tries" -lt 200 ]; do
  if verify; then exit 0; fi
  sleep 0.01
  tries=$((tries + 1))
done
exit 1`;

/* $1 placement mode, $2 unit, $3 memory limit, $4 the manager call; the rest
   is the command. The lifetime slot, lease and input stay out of placement calls. */
const PLACE_AND_EXEC = `mode=$1 unit=$2 limit=$3 call=$4
shift 4
uid=$(id -u)
place() {
  operation=place
  case "$mode" in inherit-*) operation=inherit ;; esac
  if [ "\${mode##*-}" = container ]; then
    nsenter -t 1 -m -p -C --no-fork -- /usr/bin/setpriv --reuid="$uid" --regid="$(id -g)" --groups="$(id -G | tr ' ' ',')" -- /usr/bin/env -u XDG_RUNTIME_DIR -u DBUS_SESSION_BUS_ADDRESS /bin/sh -c "$call" delegatus-manager "$uid" "$$" "$unit" "$limit" "$operation"
  else
    /bin/sh -c "$call" delegatus-manager "$uid" "$$" "$unit" "$limit" "$operation"
  fi
}
if [ "$mode" = auto-host ] && ! (
  ${USER_BUS_ENV}
  busctl --user --timeout=5 call org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus GetNameOwner s org.freedesktop.systemd1
) </dev/null >/dev/null 2>&1 3<&- 4<&-; then
  exec "$@"
fi
if [ "$limit" != ${UNLIMITED} ]; then
  if ! place </dev/null >/dev/null 2>&1 3<&- 4<&-; then
    echo "[maintenance] worker launch refused without a verified maintenance memory limit" >&2
    exit 78
  fi
else
  if place </dev/null >/dev/null 2>&1 3<&- 4<&-; then
    tries=0
    while [ $tries -lt 200 ] && ! grep -q -- "$unit" "/proc/$$/cgroup"; do sleep 0.01; tries=$((tries + 1)); done
  fi
  grep -q -- "$unit" "/proc/$$/cgroup" || echo "[maintenance] no systemd scope for this launch; it shares its starter's cgroup" >&2
fi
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
  requested: NonNullable<BackgroundCommandPorts["placement"]>, cgroup: () => string): "auto-host" | "host" | "container" | null {
  if (requested === "off") return null;
  if (requested !== "auto") return requested;
  if (env.NODE_ENV === "test" || delegatusSetting(env, "AGENT_CPU") === "off" || insideMaintenanceScope(cgroup)) return null;
  if (exists("/.dockerenv")) {
    // The image's shims enter the host through a setuid nsenter with shared PIDs.
    return env.LLV_DOCKER_NSENTER_SHIMS === "1" ? "container" : null;
  }
  const uid = process.getuid?.();
  const runtimeDir = env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  // The launcher checks for the manager on the session bus, keeping that
  // probe off the Viewer and falling back before a placement request.
  return env.DBUS_SESSION_BUS_ADDRESS || exists(`${runtimeDir}/bus`) ? "auto-host" : null;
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
  const env = ports.env ?? process.env;
  const requested = ports.placement ?? "auto";
  const cgroup = ports.cgroup ?? (() => fs.readFileSync("/proc/self/cgroup", "utf8"));
  let mode: string | null = platform === "linux" ? placementMode(env, exists, requested, cgroup) : null;
  const requireLimit = platform === "linux" && ports.memoryMaxBytes !== undefined
    && (env.NODE_ENV !== "test" || requested === "host" || requested === "container");
  if (!mode && requireLimit && insideMaintenanceScope(cgroup)) {
    mode = env.LLV_DOCKER_NSENTER_SHIMS === "1" ? "inherit-container" : "inherit-host";
  }
  if (!mode) return { command: wrapped[0]!, args: wrapped.slice(1) };
  const unit = `${MAINTENANCE_UNIT_PREFIX}${randomUUID().slice(0, 12)}.scope`;
  const limit = ports.memoryMaxBytes === undefined ? UNLIMITED : String(Math.ceil(ports.memoryMaxBytes));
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
