import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { PendingTree } from "@/lib/processFileIdentity";
import type { ProcessScan, ScannedProcess } from "@/lib/tempSweep";
import { darwinProcessArgv } from "@/lib/proc/darwinArgv";
import { attemptTempRemaining, checkAttemptTempDeadline } from "./attemptTempDeadline";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";
import { isAttemptWatch } from "./attemptDarwinFence";

const unknown = (reason: string): ProcessScan => ({
  ownNamespace: null, processes: [], unverified: true, reason: "macOS process inventory unavailable (" + reason + ")",
});

const openFiles = new WeakMap<ProcessScan, Set<string>>();

/** lsof -F0 ends each field with NUL and each process/file set with a
 * newline. Never treat a partial listing or a diagnostic as an empty one.
 * The independent ps census catches processes lsof silently omitted. */
export function darwinOwners(listing: string, owners: ReadonlyMap<number, string[]>, roots: readonly string[],
  exited: (pid: number) => boolean): ProcessScan {
  const processes = new Map<number, ScannedProcess>();
  const programs = new Set<number>(), identities = new Set<string>();
  let row: ScannedProcess | undefined;
  if (!listing.endsWith("\0\n") || !owners.has(process.pid)) return unknown("incomplete listing");
  for (const record of listing.slice(0, -2).split("\0\n")) {
    const [key, ...fields] = record.split("\0");
    if (key?.startsWith("p")) {
      const pid = Number(key.slice(1));
      if (!Number.isSafeInteger(pid) || pid <= 0 || processes.has(pid)) return unknown("invalid pid");
      row = { pid, paths: [], namespace: null, stamped: false, references: owners.get(pid) };
      processes.set(pid, row);
      continue;
    }
    if (!row || !key?.startsWith("f")) return unknown("invalid file record");
    const fd = key.slice(1).trim();
    if (!fd || !fields.length) return unknown("incomplete file record");
    if (/^\d+$/.test(fd) && isAttemptWatch(row.pid, Number(fd))) continue;
    const field = (tag: string) => fields.find(item => item.startsWith(tag))?.slice(1);
    const name = field("n"), type = field("t");
    if (name && !name.startsWith("/") && /error:|permission denied|operation not permitted|no more information|\(revoked\)/i.test(name))
      return unknown("lsof refused a process or file");
    if (fd === "cwd" || fd === "txt" || type === "REG" || type === "DIR" || type === "FIFO") {
      const dev = field("D"), inode = field("i");
      // Apple omits D for named pipes. Match their inode on any device,
      // including when the name is an alias or has already disappeared.
      if (!inode || !/^\d+$/.test(inode)) return unknown("missing file identity");
      if (type === "FIFO" && dev === undefined) identities.add("fifo:" + inode);
      else {
        if (!dev || !/^(?:0x[\da-f]+|\d+)$/i.test(dev)) return unknown("missing file identity");
        identities.add(BigInt(dev) + ":" + inode);
      }
      if (fd === "txt" && type === "REG") programs.add(row.pid);
      if (fd === "cwd") {
        if (!name?.startsWith("/")) return unknown("missing working directory");
        row.cwd = name;
      }
    }
    // A directory descriptor can give a consumer access below an otherwise
    // unsearchable checkout ancestor. Keep these paths outside scratch too.
    if (name?.startsWith("/") && (fd === "cwd" || type === "DIR" || roots.some(root => name === root || name.startsWith(root + "/"))))
      row.paths.push(name);
  }
  for (const pid of new Set([...owners.keys(), ...processes.keys()])) {
    if (processes.get(pid)?.cwd && programs.has(pid)) continue;
    if (!exited(pid)) return unknown("missing working directory or program");
    processes.delete(pid);
  }
  const scan = { ownNamespace: null, processes: [...processes.values()] };
  openFiles.set(scan, identities);
  return scan;
}

/** Called only in the leased sweep helper. Restrict a test observation to
 * its owned processes. Production reads the login user's checkout and
 * argument dependencies. The removal guard separately checks every vnode
 * across all users, including processes that libproc cannot inspect. */
export function darwinAttemptScan(directories: readonly string[], only?: readonly number[]): ProcessScan {
  const end = performance.now() + attemptTempRemaining(5_000);
  const read = (command: string, args: string[]) => {
    const timeout = Math.floor(end - performance.now());
    if (timeout <= 0) return null;
    // eslint-disable-next-line no-restricted-syntax -- Final synchronous dispatch check in the leased sweep process.
    const result = spawnSync(command, args, { timeout, killSignal: "SIGKILL", maxBuffer: 32 * 1024 ** 2, encoding: "utf8" });
    if (result.error || result.status !== 0 || result.signal || result.stderr?.trim()) return null;
    return result.stdout;
  };
  const uid = process.getuid?.();
  if (uid === undefined) return unknown("missing uid");
  const pids = only && [process.pid, ...only].join(",");
  const ps = read("/bin/ps", [...(pids ? ["-p", pids] : ["-ax"]), "-o", "pid=,uid=,state="]);
  if (!ps) return unknown("ps failed or timed out");
  const owners = new Map<number, string[]>();
  for (const line of ps.trim().split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    if (!match) return unknown("invalid process census");
    if (Number(match[2]) !== uid || match[3]!.startsWith("Z")) continue;
    const pid = Number(match[1]);
    owners.set(pid, darwinProcessArgv(pid) ?? []);
  }
  const listing = read("/usr/sbin/lsof", ["-nP", "-l", "-F0pftDin", ...(pids ? ["-p", pids] : ["-u", String(uid)])]);
  if (!listing) return unknown("lsof failed or timed out");
  const roots = new Set(directories);
  for (const directory of directories) {
    try { roots.add(fs.realpathSync(directory)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return unknown("root resolution failed"); }
  }
  return darwinOwners(listing, owners, [...roots], pid => {
    try { process.kill(pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  });
}

/** After quarantine compare kernel file identities too. A hardlink, a
 * renamed executable or a differently spelled path can evade name matching.
 * Never follow symlinks or descend onto another volume. */
export function darwinTreeIdle(directory: string, scan: ProcessScan): boolean {
  const files = openFiles.get(scan);
  if (!files) throw new AttemptTempBudgetDeferred("macOS file identity inventory unavailable");
  const root = fs.lstatSync(directory, { bigint: true });
  const parent = fs.statSync(path.dirname(directory), { bigint: true });
  if (!root.isDirectory() || root.dev !== parent.dev) throw new AttemptTempBudgetDeferred("mount boundary in macOS scratch");
  const pending = new PendingTree();
  for (let file: string | undefined = directory; file !== undefined; file = pending.next()) {
    checkAttemptTempDeadline();
    const st = fs.lstatSync(file, { bigint: true });
    if (st.dev !== root.dev) throw new AttemptTempBudgetDeferred("mount boundary in macOS scratch");
    if (st.isSocket() || st.isFIFO() && files.has("fifo:" + st.ino) || files.has(st.dev + ":" + st.ino)) return false;
    if (st.isDirectory()) pending.push(file, fs.readdirSync(file));
  }
  return true;
}
