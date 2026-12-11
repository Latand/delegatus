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

const directoryFlags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const descriptorPath = (fd: number) => `${process.platform === "linux" ? "/proc/self/fd" : "/dev/fd"}/${fd}`;
export const permissionRepairFile = (directory: string) => path.join(path.dirname(directory), `.${path.basename(directory)}.delegatus-repair.json`);

export function readPermissionRepair(directory: string): { root: string; entries: Record<string, { dev: number; ino: number; mode: number }> } | null {
  try {
    const file = permissionRepairFile(directory), stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) return null;
    const value = JSON.parse(fs.readFileSync(file, "utf8"));
    return value && typeof value.root === "string" && value.entries && typeof value.entries === "object" ? value : null;
  } catch { return null; }
}

/** Walk and unlink through directory descriptors. On Linux each opened
 * directory is checked against the root mount before it is traversed; a mount
 * installed after admission is therefore either invisible to the held fd or
 * rejected before its contents are read. */
function removeAnchored(directory: string, expectedIdentity: string, repairPermissions = false): void {
  const parentPath = path.dirname(directory), name = path.basename(directory);
  const expectedRoot = path.resolve(directory);
  const parentFd = fs.openSync(parentPath, directoryFlags);
  let rootFd: number | undefined;
  try {
    const parentAnchor = descriptorPath(parentFd);
    rootFd = fs.openSync(path.join(parentAnchor, name), directoryFlags);
    const root = fs.fstatSync(rootFd), rootMount = process.platform === "linux" ? mountId(rootFd) : undefined;
    if (`${root.dev}:${root.ino}` !== expectedIdentity || root.isSymbolicLink() || process.platform === "linux" && !rootMount)
      throw new Error("owned tree identity changed during anchored removal");
    const assertContained = (fd: number) => {
      const location = fs.realpathSync(descriptorPath(fd));
      if (location !== expectedRoot && !location.startsWith(expectedRoot + path.sep))
        throw new Error("owned tree moved outside its managed zone during removal");
      if (fs.realpathSync(descriptorPath(rootFd!)) !== expectedRoot)
        throw new Error("owned tree root moved during removal");
    };
    let repairFile: string | undefined;
    if (repairPermissions) {
      const priorRepair = readPermissionRepair(directory);
      if (priorRepair && priorRepair.root !== expectedIdentity) throw new Error("owned tree permission repair belongs to another inode");
      if (priorRepair) repairFile = permissionRepairFile(directory);
      const changed: Record<string, { dev: number; ino: number; mode: number }> = {};
      const collect = (fd: number, relative: string) => {
        const stat = fs.fstatSync(fd);
        if (stat.uid !== process.getuid?.() || stat.dev !== root.dev || process.platform === "linux" && mountId(fd) !== rootMount)
          throw new Error("owned tree boundary changed during permission repair");
        if ((stat.mode & 0o700) !== 0o700) changed[relative || "."] = { dev: stat.dev, ino: stat.ino, mode: stat.mode & 0o777 };
        const anchor = descriptorPath(fd);
        for (const entry of fs.readdirSync(anchor, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const child = fs.openSync(path.join(anchor, entry.name), directoryFlags);
          try { collect(child, path.join(relative, entry.name)); } finally { fs.closeSync(child); }
        }
      };
      collect(rootFd, ".");
      if (Object.keys(changed).length) {
        repairFile = permissionRepairFile(directory);
        const entries = { ...(priorRepair?.entries ?? {}), ...changed };
        const payload = JSON.stringify({ root: expectedIdentity, entries });
        const target = priorRepair ? `${repairFile}.${randomUUID()}.tmp` : repairFile;
        const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
        try { fs.writeFileSync(fd, payload); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        if (priorRepair) fs.renameSync(target, repairFile);
        fs.fsyncSync(parentFd);
        // Root is repaired separately; recursive repair validates every
        // recorded descendant before applying its exact authorized mode.
        const rootRepair = changed["."];
        if (rootRepair) fs.fchmodSync(rootFd, rootRepair.mode | 0o700);
        const repairChildren = (fd: number, rel: string) => {
          assertContained(fd);
          for (const childName of fs.readdirSync(descriptorPath(fd))) {
            const childPath = `${descriptorPath(fd)}/${childName}`, st = fs.lstatSync(childPath);
            if (!st.isDirectory() || st.isSymbolicLink()) continue;
            const child = fs.openSync(childPath, directoryFlags), childRel = path.join(rel, childName), auth = changed[childRel];
            try {
              assertContained(child);
              const opened = fs.fstatSync(child);
              if (auth && (opened.dev !== auth.dev || opened.ino !== auth.ino || (opened.mode & 0o777) !== auth.mode))
                throw new Error("owned tree changed before recorded permission repair");
              if (auth) fs.fchmodSync(child, auth.mode | 0o700);
              repairChildren(child, childRel);
            } finally { fs.closeSync(child); }
          }
        };
        repairChildren(rootFd, ".");
      }
    }
    const visit = (fd: number) => {
      assertContained(fd);
      const stat = fs.fstatSync(fd);
      if (stat.dev !== root.dev || process.platform === "linux" && mountId(fd) !== rootMount)
        throw new Error("owned tree contains a mount boundary");
      const anchor = descriptorPath(fd);
      for (const entry of fs.readdirSync(anchor, { withFileTypes: true })) {
        const childPath = path.join(anchor, entry.name);
        const childStat = fs.lstatSync(childPath);
        if (childStat.isDirectory() && !childStat.isSymbolicLink()) {
          const child = fs.openSync(childPath, directoryFlags);
          try {
            assertContained(child);
            const opened = fs.fstatSync(child);
            if (opened.dev !== childStat.dev || opened.ino !== childStat.ino || opened.dev !== root.dev
              || process.platform === "linux" && mountId(child) !== rootMount)
              throw new Error("owned tree contains a mount boundary or changed directory");
            visit(child);
          } finally { fs.closeSync(child); }
          assertContained(fd);
          fs.rmdirSync(childPath);
        } else {
          assertContained(fd);
          fs.unlinkSync(childPath);
        }
      }
    };
    visit(rootFd);
    assertContained(rootFd);
    const current = fs.lstatSync(path.join(parentAnchor, name));
    if (!current.isDirectory() || current.isSymbolicLink() || `${current.dev}:${current.ino}` !== expectedIdentity)
      throw new Error("owned tree identity changed at removal edge");
    fs.rmdirSync(path.join(parentAnchor, name));
    if (repairFile) fs.unlinkSync(repairFile);
  } finally {
    if (rootFd !== undefined) fs.closeSync(rootFd);
    fs.closeSync(parentFd);
  }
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
  const uid = process.getuid?.();
  if (initial.uid !== uid) throw new Error("owned tree changed owner before permission repair");
  removeAnchored(directory, expectedIdentity, true);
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
    const result = await run(process.execPath, ["-e", "const fs=require('node:fs'), path=require('node:path'), start=process.cpuUsage(); const flags=fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW; const mid=fd=>{try{return /^mnt_id:\\s*(\\d+)$/m.exec(fs.readFileSync('/proc/self/fdinfo/'+fd,'utf8'))?.[1]}catch{return null}}; try{const parent=fs.openSync(path.dirname(process.argv[1]),flags), base=path.basename(process.argv[1]), root=fs.openSync('/proc/self/fd/'+parent+'/'+base,flags), first=fs.fstatSync(root), mount=mid(root), expected=process.argv[2]; if(first.dev+':'+first.ino!==expected||!mount)throw Error('identity or mount changed'); const walk=fd=>{if(mid(fd)!==mount)throw Error('mount boundary'); const here='/proc/self/fd/'+fd; for(const e of fs.readdirSync(here,{withFileTypes:true})){const p=path.join(here,e.name),s=fs.lstatSync(p); if(s.isDirectory()&&!s.isSymbolicLink()){const c=fs.openSync(p,flags); try{const x=fs.fstatSync(c);if(x.dev!==first.dev||x.ino!==s.ino||mid(c)!==mount)throw Error('mount boundary or identity changed');walk(c)}finally{fs.closeSync(c)} fs.rmdirSync(p)}else fs.unlinkSync(p)}}; walk(root); const live=fs.lstatSync('/proc/self/fd/'+parent+'/'+base);if(live.dev!==first.dev||live.ino!==first.ino)throw Error('identity changed');fs.rmdirSync('/proc/self/fd/'+parent+'/'+base);fs.closeSync(root);fs.closeSync(parent)}catch(error){console.error('DELEGATUS_RM_CODE:'+(error.code||'ERR'));process.exitCode=1}finally{const c=process.cpuUsage(start);console.log('DELEGATUS_RM_CPU:'+((c.user+c.system)/1e6))}", tombstone, identity], {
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
