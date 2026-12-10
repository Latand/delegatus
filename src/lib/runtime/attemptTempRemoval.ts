import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { attemptTempRemaining, checkAttemptTempDeadline } from "./attemptTempDeadline";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";

function mountId(fd: number): string | undefined {
  try { return /^mnt_id:\s*(\d+)$/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1]; }
  catch { return undefined; }
}

function mountInfoAndPath(directory: string): [string, string] {
  const view = /^\/proc\/(\d+)\/root(\/.*)$/.exec(directory);
  return view ? [`/proc/${view[1]}/mountinfo`, view[2]!] : ["/proc/self/mountinfo", directory];
}

/** Remove a private owned tree without crossing a mount or changing a linked
 * target. Sealed cache directories may need owner-only write bits restored. */
export function removeTreeWithPermissionRepair(directory: string, expectedIdentity: string): void {
  const initial = fs.lstatSync(directory);
  if (!initial.isDirectory() || initial.isSymbolicLink() || `${initial.dev}:${initial.ino}` !== expectedIdentity)
    throw new Error("owned tree identity changed before removal");
  const assertMountFree = () => {
    if (process.platform !== "linux") return;
    const [mountInfo, target] = mountInfoAndPath(directory);
    const rows = fs.readFileSync(mountInfo, "utf8").split("\n");
    for (const row of rows) {
      const field = row.split(" ")[4];
      if (!field) continue;
      const point = field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
      if (point === target || point.startsWith(target + path.sep)) throw new Error("owned tree contains a mount boundary");
    }
  };
  assertMountFree();
  try { fs.rmSync(directory, { recursive: true, force: true }); return; }
  catch (error) {
    if (process.platform !== "linux" || (error as NodeJS.ErrnoException).code !== "EACCES") throw error;
  }
  const rootFd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const root = fs.fstatSync(rootFd), rootMount = mountId(rootFd), uid = process.getuid?.();
    if (root.dev !== initial.dev || root.ino !== initial.ino || root.uid !== uid || !rootMount)
      throw new Error("owned tree changed during permission repair");
    const repair = (fd: number) => {
      const stat = fs.fstatSync(fd);
      if (stat.uid !== uid || stat.dev !== initial.dev || mountId(fd) !== rootMount)
        throw new Error("owned tree boundary changed during permission repair");
      if ((stat.mode & 0o700) !== 0o700) fs.fchmodSync(fd, (stat.mode & 0o777) | 0o700);
      const anchor = `/proc/self/fd/${fd}`;
      for (const entry of fs.readdirSync(anchor, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const child = fs.openSync(path.join(anchor, entry.name), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
        try { repair(child); } finally { fs.closeSync(child); }
      }
    };
    repair(rootFd);
  } finally { fs.closeSync(rootFd); }
  const current = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!current?.isDirectory() || current.isSymbolicLink() || `${current.dev}:${current.ino}` !== expectedIdentity)
    throw new Error("owned tree identity changed after permission repair");
  assertMountFree();
  fs.rmSync(directory, { recursive: true, force: true });
}

const execFileAsync = promisify(execFile);
type RemovalRunner = typeof execFileAsync;

function assertNoMounts(directory: string): void {
  if (process.platform !== "linux") return;
  const [mountInfo, target] = mountInfoAndPath(directory);
  for (const row of fs.readFileSync(mountInfo, "utf8").split("\n")) {
    const field = row.split(" ")[4];
    if (!field) continue;
    const point = field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
    if (point === target || point.startsWith(target + path.sep)) throw new Error("attempt removal contains a mount boundary");
  }
}

/** Run recursive deletion in an owned process so an expired tick can stop it.
 * The caller keeps its durable trash journal when this process is interrupted. */
export async function removeTreeWithinAttemptBudget(directory: string, mutationStarted: () => void, run: RemovalRunner = execFileAsync,
  expectedIdentity?: string, accountCpuSeconds?: (seconds: number) => void) {
  checkAttemptTempDeadline();
  const timeout = Math.floor(attemptTempRemaining(30_000));
  if (timeout <= 0) throw new AttemptTempBudgetDeferred("tick deadline exhausted before recursive removal");
  const initial = fs.lstatSync(directory);
  const identity = `${initial.dev}:${initial.ino}`;
  if (!initial.isDirectory() || initial.isSymbolicLink() || expectedIdentity && identity !== expectedIdentity)
    throw new Error("attempt removal identity changed before atomic claim");
  assertNoMounts(directory);
  const parent = path.dirname(directory);
  const tombstone = path.join(parent, `.delegatus-trash-claim-${identity.replace(":", "-")}-${randomUUID()}`);
  fs.renameSync(directory, tombstone);
  const restoreChangedClaim = () => {
    try {
      fs.lstatSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") fs.renameSync(tombstone, directory);
    }
  };
  const claimed = fs.lstatSync(tombstone, { throwIfNoEntry: false });
  if (!claimed?.isDirectory() || claimed.isSymbolicLink() || `${claimed.dev}:${claimed.ino}` !== identity
    || expectedIdentity && identity !== expectedIdentity) {
    restoreChangedClaim();
    throw new Error("attempt removal inode changed during atomic claim; payload retained");
  }
  // The journal reader can recover this same-parent claim by its admitted
  // device/inode if the process exits between rename and journal cleanup.
  mutationStarted();
  // The callback can read accounting state and yield to an injected race.
  // Recheck the claimed name after it returns so a replacement at that exact
  // handoff is returned to its original quarantine path, never passed to rm.
  const finalClaim = fs.lstatSync(tombstone, { throwIfNoEntry: false });
  if (!finalClaim?.isDirectory() || finalClaim.isSymbolicLink() || `${finalClaim.dev}:${finalClaim.ino}` !== identity) {
    restoreChangedClaim();
    throw new Error("attempt removal inode changed at final handoff; payload retained");
  }
  assertNoMounts(tombstone);
  try {
    const result = await run(process.execPath, ["-e", "const fs=require('node:fs'), start=process.cpuUsage(); try { fs.rmSync(process.argv[1], { recursive: true, force: true }); } catch (error) { console.error('DELEGATUS_RM_CODE:' + (error.code || 'unknown')); process.exitCode=1 } finally { const c=process.cpuUsage(start); console.log('DELEGATUS_RM_CPU:' + ((c.user+c.system)/1e6)); }", tombstone], {
      timeout, killSignal: "SIGKILL", maxBuffer: 1024 * 1024,
    });
    const cpu = /DELEGATUS_RM_CPU:([0-9.]+)/.exec(result.stdout)?.[1];
    if (cpu) accountCpuSeconds?.(Number(cpu));
    checkAttemptTempDeadline();
  } catch (error) {
    const stopped = error as { killed?: boolean; signal?: string };
    if (error instanceof AttemptTempBudgetDeferred || attemptTempRemaining() <= 0 && (stopped.killed || stopped.signal === "SIGKILL")) {
      throw new AttemptTempBudgetDeferred("tick deadline exhausted during recursive removal");
    }
    const code = /DELEGATUS_RM_CODE:([A-Z0-9_]+)/.exec(String((error as { stderr?: unknown }).stderr ?? ""))?.[1];
    if (code === "EACCES") {
      removeTreeWithPermissionRepair(tombstone, identity);
      return;
    }
    if (code) Object.assign(error as object, { code, claimedDirectory: tombstone, claimedIdentity: identity });
    throw error;
  }
}

/** Restore a failed native-removal claim before namespace fallback. Both names
 * are checked against the inode admitted by the native claim. */
export function restoreAttemptTempClaim(claimedDirectory: string, directory: string, expectedIdentity: string): void {
  const original = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (original) throw new Error("attempt removal original path reappeared before claim restoration");
  const claim = fs.lstatSync(claimedDirectory, { throwIfNoEntry: false });
  if (!claim?.isDirectory() || claim.isSymbolicLink() || `${claim.dev}:${claim.ino}` !== expectedIdentity)
    throw new Error("attempt removal claim identity changed before restoration; payload retained");
  fs.renameSync(claimedDirectory, directory);
  const restored = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!restored?.isDirectory() || restored.isSymbolicLink() || `${restored.dev}:${restored.ino}` !== expectedIdentity)
    throw new Error("attempt removal identity changed during claim restoration; payload retained");
}
