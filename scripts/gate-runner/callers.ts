// Who started this client, and which of them will stop it. A caller with a
// deadline (an owned runner, a `timeout` command) ends the whole command when
// its time is up; the privacy scan has to fit inside what that caller leaves,
// and a stop that arrives anyway is reported with the caller that sent it.
// Linux /proc only; everything here reads and never signals.
import fs from "node:fs";
import path from "node:path";

export interface Caller { pid: number; ppid: number; argv: string[]; comm: string; startedAt: number }
export interface Bound { label: string; pid: number; allowanceMs: number; startedAt: number; endsAt: number }

/** USER_HZ is 100 on every Linux architecture Bun supports. */
const TICKS_PER_SECOND = 100;
const OWNED_RUN_DEFAULT_MS = 900_000;
const MAX_DEPTH = 16;

const read = (file: string): string | null => { try { return fs.readFileSync(file, "latin1"); } catch { return null; } };

function bootTime(procRoot: string): number | null {
  const match = /^btime (\d+)$/m.exec(read(path.join(procRoot, "stat")) ?? "");
  return match ? Number(match[1]) * 1000 : null;
}

export function readCaller(procRoot: string, pid: number, boot = bootTime(procRoot)): Caller | null {
  const stat = read(path.join(procRoot, String(pid), "stat"));
  if (!stat || boot === null) return null;
  const open = stat.indexOf("("), close = stat.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const fields = stat.slice(close + 2).split(" ");
  const ppid = Number(fields[1]), ticks = Number(fields[19]);
  if (!Number.isSafeInteger(ppid) || !Number.isFinite(ticks)) return null;
  const argv = (read(path.join(procRoot, String(pid), "cmdline")) ?? "").split("\0").filter(Boolean);
  return { pid, ppid, argv, comm: stat.slice(open + 1, close), startedAt: boot + Math.round(ticks * 1000 / TICKS_PER_SECOND) };
}

/** The chain from `pid` upward, nearest first, stopping at pid 1. */
export function callers(procRoot = "/proc", pid = process.ppid): Caller[] {
  const boot = bootTime(procRoot);
  const chain: Caller[] = [];
  for (let next = pid; next > 1 && chain.length < MAX_DEPTH; ) {
    const caller = readCaller(procRoot, next, boot);
    if (!caller || chain.some(seen => seen.pid === caller.pid)) break;
    chain.push(caller);
    next = caller.ppid;
  }
  return chain;
}

const SECONDS: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86_400 };
/** GNU timeout's own duration, or null when argv is not a timeout command. */
export function timeoutDuration(argv: string[]): number | null {
  if (path.basename(argv[0] ?? "") !== "timeout") return null;
  const valued = new Set(["-s", "--signal", "-k", "--kill-after"]);
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index]!;
    if (valued.has(arg)) { index++; continue; }
    if (arg.startsWith("-") && arg !== "-") continue;
    const match = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(arg);
    return match ? Number(match[1]) * SECONDS[match[2]!]! * 1000 : null;
  }
  return null;
}

const isOwnedRunner = (caller: Caller) => caller.argv.some(arg => path.basename(arg) === "owned-runner.ts");
/** The owned runner's execution allowance: the service reads it from its
 * launch record, the launcher from its environment. Its timer excludes CPU
 * queue waits, so start plus allowance is the earliest it can fire. */
function ownedAllowance(procRoot: string, caller: Caller): number {
  const service = caller.argv.indexOf("--service");
  if (service >= 0 && caller.argv[service + 1]) {
    try {
      const value = (JSON.parse(fs.readFileSync(caller.argv[service + 1]!, "utf8")) as { timeoutMs?: unknown }).timeoutMs;
      if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
    } catch { /* fall back to the environment */ }
  }
  const environ = (read(path.join(procRoot, String(caller.pid), "environ")) ?? "").split("\0");
  const value = Number(environ.find(entry => entry.startsWith("LLV_OWNED_RUN_TIMEOUT_MS="))?.slice("LLV_OWNED_RUN_TIMEOUT_MS=".length));
  return Number.isSafeInteger(value) && value > 0 ? value : OWNED_RUN_DEFAULT_MS;
}

/** Every caller that ends this command at a time of its own choosing. */
export function bounds(chain: Caller[], procRoot = "/proc"): Bound[] {
  const found: Bound[] = [];
  for (const caller of chain) {
    let label: string | null = null, allowanceMs = 0;
    const duration = timeoutDuration(caller.argv);
    if (duration !== null) { label = `timeout ${Math.round(duration / 1000)} s`; allowanceMs = duration; }
    else if (isOwnedRunner(caller)) { allowanceMs = ownedAllowance(procRoot, caller); label = `owned run ${Math.round(allowanceMs / 1000)} s`; }
    if (label) found.push({ label, pid: caller.pid, allowanceMs, startedAt: caller.startedAt, endsAt: caller.startedAt + allowanceMs });
  }
  return found;
}

/** A short name for each caller: no directory, no argument but a script's
 * own name and a mode word after it. */
export function label(caller: Caller): string {
  const duration = timeoutDuration(caller.argv);
  if (duration !== null) return `timeout ${Math.round(duration / 1000)} s`;
  if (isOwnedRunner(caller)) return "owned runner";
  const script = caller.argv.slice(1).findIndex(arg => /\.(?:[cm]?[jt]s|sh|py)$/.test(arg));
  if (script >= 0) {
    const mode = caller.argv[script + 2];
    return `${path.basename(caller.argv[script + 1]!)}${mode && /^[a-z][a-z-]{1,20}$/.test(mode) ? ` ${mode}` : ""}`;
  }
  return path.basename(caller.argv[0] ?? caller.comm) || caller.comm;
}

export function describe(chain: Caller[], limit = 6): string {
  return chain.slice(0, limit).map(label).join(" < ") || "no caller visible";
}

/** Which caller's deadline had come when a stop arrived, if any did. */
export function expired(found: Bound[], now: number): Bound | null {
  return found.filter(bound => bound.endsAt <= now + 2_000).sort((a, b) => a.endsAt - b.endsAt)[0] ?? null;
}
