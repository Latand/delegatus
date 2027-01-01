import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { attemptTempRemaining, checkAttemptTempDeadline } from "./attemptTempDeadline";
import { AttemptTempBudgetDeferred } from "./attemptTempDiagnostics";
import { ATTEMPT_BINDING } from "./attemptTempPaths";

const execFileAsync = promisify(execFile);
type RemovalRunner = typeof execFileAsync;

/** The remover works from inside the claimed directory. On Linux it reaches it
 * through its pinned parent, compares both inodes with the ones its caller
 * admitted, and then names every entry through its own working directory, so a
 * name or an ancestor that is rebound meanwhile leads it nowhere else. The
 * emptied root goes by the same pinned parent, once its inode still answers.
 * The creation binding goes last, so a removal cut short keeps its proof. */
const REMOVER = `
const fs = require('node:fs'), path = require('node:path'), start = process.cpuUsage();
const [target, identity, parentIdentity] = process.argv.slice(1);
const same = (stat, expected) => stat.isDirectory() && stat.dev + ':' + stat.ino === expected;
const changed = () => { throw Object.assign(new Error('attempt removal target changed; replacement retained'), { code: 'DELEGATUS_REBOUND' }); };
try {
  let name = target, inside = target;
  if (process.platform === 'linux') {
    const parent = fs.openSync(path.dirname(target), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    if (!same(fs.fstatSync(parent), parentIdentity)) changed();
    name = '/proc/self/fd/' + parent + '/' + path.basename(target);
    if (!same(fs.lstatSync(name), identity)) changed();
    process.chdir(name); inside = '/proc/self/cwd';
  }
  if (!same(fs.statSync(inside), identity)) changed();
  let failed;
  const binding = '${ATTEMPT_BINDING}', entries = fs.readdirSync(inside);
  for (const entry of entries.filter(entry => entry !== binding)) {
    try { fs.rmSync(inside + '/' + entry, { recursive: true, force: true }); } catch (error) { failed ??= error; }
  }
  if (failed) throw failed;
  if (!same(fs.lstatSync(name), identity)) changed();
  if (entries.includes(binding)) fs.rmSync(inside + '/' + binding, { recursive: true, force: true });
  fs.rmdirSync(name);
} catch (error) { console.error('DELEGATUS_RM_CODE:' + (error.code || 'unknown') + ' ' + error.message); process.exitCode = 1; }
finally { const c = process.cpuUsage(start); console.log('DELEGATUS_RM_CPU:' + ((c.user + c.system) / 1e6)); }
`;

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
  const parent = path.dirname(directory), parentStat = fs.statSync(parent);
  const parentIdentity = `${parentStat.dev}:${parentStat.ino}`;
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
  try {
    const result = await run(process.execPath, ["-e", REMOVER, tombstone, identity, parentIdentity], {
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
