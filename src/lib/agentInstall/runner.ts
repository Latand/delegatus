import { spawn } from "node:child_process";
import fs from "node:fs";

import { procBackend } from "@/lib/proc";
import { signalProcessGroup } from "@/lib/processGroup";
import { bootEpochProvesExit, captureProcessIdentity, processIdentityStatus, systemBootEpoch, type ProcessIdentity } from "@/lib/processIdentity";

/**
 * The process-group runner of the install job (docs/design/onboarding-v2.md
 * §4.3, items 4 and 5). An installer runs as the user the Viewer runs as, with
 * standard input closed, so a script that asks for a password fails at once;
 * in its own process group, so a stop reaches what it started; and its output
 * goes straight to the job's log file, so the log outlives the Viewer process
 * that started it. A stop names the group by the identity recorded at the
 * start and never by a name or a pattern.
 */

export type InstallerOutcome = { exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean };

export interface InstallerRun {
  /** The group leader, as recorded: its pid, its start token and the boot it belongs to. */
  identity: ProcessIdentity;
  done: Promise<InstallerOutcome>;
}

/** Whether the group a recorded leader started may be signalled, and whether anything of it still runs. */
function recordedGroup(identity: Readonly<ProcessIdentity>): "leader" | "members" | "gone" | "unknown" {
  const status = processIdentityStatus(identity);
  if (status === "alive") return "leader";
  if (status === "unverified") return "unknown";
  /* A record from before a reboot names nothing that still runs: its group id may belong to anybody now. */
  if (bootEpochProvesExit(identity.bootEpoch, systemBootEpoch())) return "gone";
  /* The leader is gone. Its group id is free for reuse only once the group is empty, so while no process holds the
     pid the id can only name what the installer left behind. A process that holds the pid now is somebody else's. */
  return procBackend.pidAlive(identity.pid) ? "gone" : "members";
}

/** Signals the recorded group. Nothing is signalled when the leader's identity cannot be confirmed. */
export function signalRecordedGroup(identity: Readonly<ProcessIdentity>, signal: NodeJS.Signals): boolean {
  const group = recordedGroup(identity);
  if (group !== "leader" && group !== "members") return false;
  return signalProcessGroup(identity.pid, signal);
}

/** Whether the recorded installer still runs, as far as the kernel says. */
export function recordedInstallerRuns(identity: Readonly<ProcessIdentity>): boolean {
  const status = processIdentityStatus(identity);
  return status === "alive" ? !procBackend.processExited(identity.pid) : status === "unverified";
}

/** Asks the recorded group to stop, and ends it after `graceMs` if it has not. */
export async function stopRecordedGroup(identity: Readonly<ProcessIdentity>, graceMs = 2_000): Promise<void> {
  if (!signalRecordedGroup(identity, "SIGTERM")) return;
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!recordedInstallerRuns(identity)) break;
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  signalRecordedGroup(identity, "SIGKILL");
}

/**
 * The shell that becomes the installer. Before it replaces itself with
 * `bash <script>` (so the group leader stays the process that runs the script,
 * and the identity on record is the installer's own) it leaves a guard in the
 * group: a loop that ends the whole group once `limit` seconds have passed
 * while the leader still runs. The guard belongs to the group and not to the
 * Viewer, so the limit holds when the Viewer that started the installer is
 * gone and no other Viewer has read the record yet. It leaves quietly when the
 * leader ends first.
 */
const GUARDED_START = 'leader=$$; script=$1; limit=$2; ( while kill -0 "$leader" 2>/dev/null; do if [ "$limit" -le 0 ]; then kill -KILL 0; fi; sleep 1; limit=$((limit - 1)); done ) >/dev/null 2>&1 & exec bash "$script"';

/** Seconds the group's own guard waits beyond the Viewer's timer, so the Viewer's timer names the timeout when it is alive. */
export const GUARD_GRACE_MS = 2_000;

/**
 * Starts `bash <script>` and answers once it is running, or null when it could
 * not be started. The script is a file the job downloaded: nothing is piped
 * into the shell.
 */
export function startInstallerScript(options: { script: string; cwd: string; env: Record<string, string>; logFile: string; timeoutMs: number; guardGraceMs?: number; shell?: string }): Promise<InstallerRun | null> {
  return new Promise((resolve) => {
    let log: number;
    try { log = fs.openSync(options.logFile, "a", 0o600); } catch { resolve(null); return; }
    let child: ReturnType<typeof spawn>;
    try {
      /* The installer's whole environment is the map it is handed: nothing is added from the Viewer's own. */
      const guardSeconds = Math.max(1, Math.ceil((options.timeoutMs + (options.guardGraceMs ?? GUARD_GRACE_MS)) / 1000));
      child = spawn(options.shell ?? "bash", ["-c", GUARDED_START, "installer-guard", options.script, String(guardSeconds)], { cwd: options.cwd, env: options.env as NodeJS.ProcessEnv, detached: true, stdio: ["ignore", log, log] });
    } catch {
      fs.closeSync(log);
      resolve(null);
      return;
    }
    /* The child holds its own copy of the descriptor. */
    fs.closeSync(log);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = new Promise<InstallerOutcome>((settle) => {
      child.once("error", () => { if (timer) clearTimeout(timer); settle({ exitCode: null, signal: null, timedOut }); });
      child.once("exit", (exitCode, signal) => { if (timer) clearTimeout(timer); settle({ exitCode, signal, timedOut }); });
    });
    child.once("error", () => resolve(null));
    child.once("spawn", () => {
      const pid = child.pid;
      if (!pid) { resolve(null); return; }
      const identity = captureProcessIdentity(pid);
      timer = setTimeout(() => {
        timedOut = true;
        if (!signalRecordedGroup(identity, "SIGKILL")) child.kill("SIGKILL");
      }, options.timeoutMs);
      resolve({ identity, done });
    });
  });
}
