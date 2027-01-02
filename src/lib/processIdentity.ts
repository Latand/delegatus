import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";

import { procBackend } from "@/lib/proc";

/** Durable process authority. The boot epoch disambiguates a repeated
    pid/start-token pair after a reboot. Older records omit it and remain
    fail-closed until a current writer republishes them. */
export interface ProcessIdentity {
  pid: number;
  startIdentity: string | null;
  bootEpoch?: string | null;
}

export interface ProcessIdentityProbe {
  pidAlive(pid: number): boolean;
  processIdentity(pid: number): string | null;
  bootEpoch(): string | null;
  /** Exited and not yet reaped (Linux state Z or X). Only `processIdentityMayRun`
      asks it; a probe without it reports no such state. */
  processExited?(pid: number): boolean;
}

export type ProcessIdentityStatus = "alive" | "dead" | "unverified";

let cachedBootEpoch: string | null | undefined;
let darwinBootEpochFlight: Promise<string | null> | undefined;

function parseDarwinBootEpoch(stdout: string): string | null {
  const match = /sec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)/.exec(stdout);
  return match ? `darwin:${match[1]}:${match[2]}` : null;
}

export function cachedSystemBootEpoch(): string | null {
  return cachedBootEpoch ?? null;
}

/** Resource discovery can join a cold Darwin identity read from its collector. */
export async function systemBootEpochAsync(): Promise<string | null> {
  if (process.platform !== "darwin" || cachedBootEpoch !== undefined) return systemBootEpoch();
  darwinBootEpochFlight ??= new Promise<string | null>((resolve) => {
    execFile("sysctl", ["-n", "kern.boottime"], { timeout: 2_000 }, (error, stdout) => {
      if (cachedBootEpoch === undefined) cachedBootEpoch = error ? null : parseDarwinBootEpoch(stdout);
      resolve(cachedBootEpoch);
    });
  }).finally(() => { darwinBootEpochFlight = undefined; });
  return darwinBootEpochFlight;
}

/** Stable boot identity, or an equivalent process-token domain, for the Viewer
    and its engine children. Unsupported probes remain unverified. */
export function systemBootEpoch(): string | null {
  if (cachedBootEpoch !== undefined) return cachedBootEpoch;
  if (process.platform === "linux") {
    try {
      const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      const pidNamespace = fs.readlinkSync("/proc/self/ns/pid");
      cachedBootEpoch = bootId && pidNamespace
        ? `linux:${bootId}:pidns:${pidNamespace}`
        : null;
    } catch {
      cachedBootEpoch = null;
    }
    return cachedBootEpoch;
  }
  if (process.platform === "darwin") {
    // eslint-disable-next-line no-restricted-syntax -- Legacy macOS boot-epoch probe on first identity read while serving; cached thereafter.
    const result = spawnSync("sysctl", ["-n", "kern.boottime"], { encoding: "utf8", timeout: 2_000 });
    cachedBootEpoch = parseDarwinBootEpoch(result.stdout ?? "");
    return cachedBootEpoch;
  }
  if (process.platform === "win32") {
    /* Windows startIdentity is an absolute process-creation FILETIME from the
       kernel, so it already disambiguates reboots. This domain marker records
       that equivalent proof beside the token. */
    cachedBootEpoch = "windows:absolute-process-creation-filetime";
    return cachedBootEpoch;
  }
  cachedBootEpoch = null;
  return cachedBootEpoch;
}

/** A Linux PID-namespace change alone does not prove that the host booted. */
export function bootEpochProvesExit(previous: string | null | undefined, current: string | null | undefined): boolean {
  if (!previous || !current || previous === current) return false;
  const priorLinux = /^linux:([^:]+):pidns:(.+)$/.exec(previous);
  const currentLinux = /^linux:([^:]+):pidns:(.+)$/.exec(current);
  if (priorLinux && currentLinux && priorLinux[1] === currentLinux[1]) return false;
  return true;
}

/** Whether the running Linux kernel booted after a recorded time. The kernel
    reports its own boot time even where a container masks the boot ID. */
export function kernelBootedAfter(recordedAt: string | undefined): boolean {
  try {
    const seconds = /^btime (\d+)$/m.exec(fs.readFileSync("/proc/stat", "utf8"))?.[1];
    return !!recordedAt && !!seconds && Date.parse(recordedAt) < Number(seconds) * 1_000;
  } catch { return false; }
}

const defaultProbe: ProcessIdentityProbe = {
  pidAlive: (pid) => procBackend.pidAlive(pid),
  processIdentity: (pid) => procBackend.processIdentity(pid),
  bootEpoch: systemBootEpoch,
  processExited: (pid) => procBackend.processExited(pid),
};

export function captureProcessIdentity(
  pid: number,
  probe: ProcessIdentityProbe = defaultProbe,
  knownStartIdentity?: string | null,
): ProcessIdentity {
  return {
    pid,
    startIdentity: knownStartIdentity === undefined ? probe.processIdentity(pid) : knownStartIdentity,
    bootEpoch: probe.bootEpoch(),
  };
}

/** Classifies one recorded identity from current kernel evidence. `dead` is
    proof: the pid vanished, its start token changed, or its boot epoch changed.
    Missing evidence stays `unverified` and cannot authorize a signal or a
    replacement claim. */
export function processIdentityStatus(
  identity: Readonly<ProcessIdentity>,
  probe: ProcessIdentityProbe = defaultProbe,
): ProcessIdentityStatus {
  if (!Number.isSafeInteger(identity.pid) || identity.pid <= 0) return "dead";
  if (!probe.pidAlive(identity.pid)) return "dead";
  const currentStartIdentity = probe.processIdentity(identity.pid);
  if (identity.startIdentity === null || currentStartIdentity === null) return "unverified";
  if (currentStartIdentity !== identity.startIdentity) return "dead";
  const currentBootEpoch = probe.bootEpoch();
  if (typeof identity.bootEpoch !== "string" || !identity.bootEpoch || currentBootEpoch === null) {
    return "unverified";
  }
  if (currentBootEpoch === identity.bootEpoch) return "alive";
  return bootEpochProvesExit(identity.bootEpoch, currentBootEpoch) ? "dead" : "unverified";
}

/** Whether an identity can still own a fence. Unknown evidence blocks takeover;
    ownership expires only from a `dead` verdict. */
export function processIdentityMayOwn(
  identity: Readonly<ProcessIdentity>,
  probe: ProcessIdentityProbe = defaultProbe,
): boolean {
  return processIdentityStatus(identity, probe) !== "dead";
}

/** Whether a recorded process may still do work, such as writing in a
    worktree a stage gate guards (#2967). A zombie keeps its pid and start
    token until its parent reaps it, so `processIdentityStatus` still reads it
    `alive`; it can do nothing more, and neither can a process recorded at a
    pid a zombie holds. A process whose main thread exited while another
    thread runs still may run: the Linux backend reads every task, not only
    the leader. Unknown state and unverifiable identities still may
    run. The identity verdict itself is unchanged: a termination ladder that
    signals a zombie's group still needs to see it as the recorded process. */
export function processIdentityMayRun(
  identity: Readonly<ProcessIdentity>,
  probe: ProcessIdentityProbe = defaultProbe,
): boolean {
  if (processIdentityStatus(identity, probe) === "dead") return false;
  return !probe.processExited?.(identity.pid);
}

/** `processIdentityMayRun` for a caller that replaces the recorded process.
    A pid read here says nothing about one recorded in another PID namespace:
    a missing or reused local pid proves an exit only inside the domain that
    recorded it, or after a proven reboot. */
export function recordedProcessMayRun(
  identity: Readonly<ProcessIdentity>,
  probe: ProcessIdentityProbe = defaultProbe,
): boolean {
  const current = probe.bootEpoch();
  if (!identity.bootEpoch || !current) return true;
  if (identity.bootEpoch !== current) return !bootEpochProvesExit(identity.bootEpoch, current);
  return processIdentityMayRun(identity, probe);
}

export function processIdentityProvenDead(
  identity: Readonly<ProcessIdentity>,
  probe: ProcessIdentityProbe = defaultProbe,
): boolean {
  return processIdentityStatus(identity, probe) === "dead";
}

/** CAS comparison for a recorded process. A boot-aware expectation also pins
    the boot epoch; a legacy expectation retains its historical pid/start fence. */
export function sameRecordedProcessIdentity(
  current: Readonly<ProcessIdentity>,
  expected: Readonly<ProcessIdentity>,
): boolean {
  return current.pid === expected.pid
    && current.startIdentity === expected.startIdentity
    && (expected.bootEpoch === undefined || current.bootEpoch === expected.bootEpoch);
}
