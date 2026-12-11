import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { GATE_ALLOCATION_FILE, GATE_OWNER_FILE, isSandboxJournal, LOCAL_GATE_SANDBOX_NAME, readSandboxRows,
  type SandboxIdentity } from "../src/lib/gateSandboxProof";
import { cpuOwnerIdentity } from "../src/lib/runtime/signalSandboxContext";
import { removeTreeWithPermissionRepair } from "../src/lib/runtime/attemptTempRemoval";
import { retentionProcessScan } from "../src/lib/selfUpdate/retentionInspection";
import { identitiesInUse, mappedFileIdentity, treeHoldsIdentity } from "../src/lib/processFileIdentity";

const allocations = new Map<string, { identity: SandboxIdentity; journal: string }>();
const identityKey = (row: SandboxIdentity) => JSON.stringify([row.directory, row.dev, row.ino, row.generation]);

export class GateSandboxInventoryIncompleteError extends Error {
  constructor() { super("gate sandbox process inventory is incomplete"); this.name = "GateSandboxInventoryIncompleteError"; }
}

function treeHasSocket(directory: string): boolean {
  const pending = [directory]; let visited = 0;
  while (pending.length) {
    const current = pending.pop()!;
    if (++visited > 100_000) throw new Error("gate sandbox socket inspection exceeded its limit");
    const stat = fs.lstatSync(current);
    if (stat.isSocket()) return true;
    if (stat.isDirectory() && !stat.isSymbolicLink())
      for (const name of fs.readdirSync(current)) pending.push(path.join(current, name));
  }
  return false;
}

/** A timed-out test can leave a sealed dependency cache behind. Restore write
 * access on owned directories only, after the test's runner has ended. */
function removeSandbox(directory: string, expected?: SandboxIdentity): void {
  // Portable proc inventories do not prove descriptor or mapping ownership.
  // Keep the allocation for retention on hosts without the Linux proof.
  if (process.platform !== "linux") return;
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return;
  const checkRoot = (current: fs.Stats) => {
    if (!current.isDirectory() || current.dev !== stat.dev || current.ino !== stat.ino
      || (expected && (current.dev !== expected.dev || current.ino !== expected.ino
        || fs.realpathSync(directory) !== expected.directory))) throw new Error("recorded gate sandbox changed identity");
  };
  checkRoot(stat);
  const current = fs.realpathSync(directory);
  let strict: ReturnType<typeof retentionProcessScan>;
  try { strict = retentionProcessScan(current); }
  catch { throw new GateSandboxInventoryIncompleteError(); }
  if (strict.uncertain?.length) throw new GateSandboxInventoryIncompleteError();
  const identities = identitiesInUse(strict.processes.flatMap(proc => proc.procDirectory
    ? [{ directory: proc.procDirectory, namespace: proc.namespace, mapped: proc.mapped, paths: proc.paths }] : []));
  // Keep the raw descriptor and mapping identities too. A bind alias can
  // spell the file outside this namespace's tree while preserving its inode.
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const base = path.join("/proc", name);
    try {
      for (const fd of fs.readdirSync(path.join(base, "fd"))) {
        try {
          const target = path.join(base, "fd", fd), stat = fs.statSync(target, { bigint: true });
          identities.add(`${stat.dev}:${stat.ino}`);
        } catch { /* The retention scan owns unreadable-process uncertainty. */ }
      }
      for (const line of fs.readFileSync(path.join(base, "maps"), "utf8").split("\n")) {
        const identity = mappedFileIdentity(line);
        if (identity) identities.add(identity);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ESRCH" && strict.uncertain?.some(row => row.pid === Number(name)))
        throw new Error("gate sandbox process inventory is incomplete");
    }
  }
  if (treeHoldsIdentity(current, identities, 100_000)) throw new Error("a live process holds a gate sandbox file by identity");
  if (treeHasSocket(current)) throw new Error("a UNIX socket remains in the gate sandbox");
  // A live UNIX socket can survive without a workspace file descriptor or
  // cwd. Its pathname remains in this kernel table while a process holds it.
  // An unreadable table fails closed.
  if (process.platform === "linux") {
    let activeSocket = false;
    for (const line of fs.readFileSync("/proc/net/unix", "utf8").split("\n").slice(1)) {
      const socketPath = /^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(line.trim())?.[1];
      if (socketPath?.startsWith("/") && (socketPath === current || socketPath.startsWith(current + path.sep))) activeSocket = true;
    }
    if (activeSocket) throw new Error("a live process still references the gate sandbox socket");
  }
  removeTreeWithPermissionRepair(directory, `${stat.dev}:${stat.ino}`);
}

function currentPath(directory: string): string { return fs.realpathSync(directory); }

function writeRecoveryRecord(file: string, values: object): void {
  try {
    fs.writeFileSync(file, JSON.stringify({ ...values, owner: cpuOwnerIdentity(process.pid) }), { mode: 0o600, flag: "wx" });
  } catch {
    // Orphan recovery requires this proof. Ordinary gate cleanup still owns
    // the allocation recorded in the journal when the extra write fails.
  }
}

/** A child can recognize a still-owned allocation in its supervisor's journal.
 * A path spelling or an old allocation at the same path is insufficient. */
export function hasActiveGateSandbox(directory: string, journal: string | undefined): boolean {
  if (!journal) return false;
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) return false;
    const physical = fs.realpathSync(directory);
    const live = new Set<string>();
    for (const row of readSandboxRows(journal, stat.uid)) {
      if (row.directory !== physical || row.dev !== stat.dev || row.ino !== stat.ino || !row.generation) continue;
      if (row.released || row.retained) live.delete(row.generation);
      else live.add(row.generation);
    }
    return live.size === 1;
  } catch { return false; }
}

/** The creating process records the exact allocation before using it. The
 * outer owned runner consumes this journal only after its children stop. */
export function recordGateSandbox(directory: string): string {
  const record = process.env.LLV_GATE_SANDBOX_RECORD;
  if (record) {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("invalid gate sandbox allocation");
    const identity = { directory: fs.realpathSync(directory), dev: stat.dev, ino: stat.ino, generation: randomUUID() };
    fs.appendFileSync(record, JSON.stringify(identity) + "\n");
    allocations.set(path.resolve(directory), { identity, journal: record });
    if (LOCAL_GATE_SANDBOX_NAME.test(path.basename(directory)) && isSandboxJournal(record)) {
      writeRecoveryRecord(path.join(directory, GATE_ALLOCATION_FILE), { ...identity, journal: record });
    }
  }
  return directory;
}

/** Roll back an allocation whose owner-journal append failed. It has no
 * recorded authority, so capture its identity now and use the same guarded
 * remover; any uncertainty leaves it for retention. */
export function rollbackUnregisteredGateSandbox(directory: string, expected: SandboxIdentity | undefined): void {
  if (!expected) return;
  try {
    const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== expected.dev || stat.ino !== expected.ino
      || fs.realpathSync(directory) !== expected.directory) return;
    removeSandbox(directory, expected);
  } catch { /* Retention owns an allocation whose safe removal was unproven. */ }
}

/** Normal cleanup retires this allocation's identity. A later directory at the
 * same path belongs to a different owner and must survive outer cleanup. */
export function releaseGateSandbox(directory: string) {
  const key = path.resolve(directory);
  const allocation = allocations.get(key);
  if (!allocation) {
    if (process.env.LLV_GATE_SANDBOX_RECORD) throw new Error("gate sandbox has no local allocation record");
    removeSandbox(directory);
    return;
  }
  const { identity, journal } = allocation;
  if (process.platform !== "linux") {
    try { fs.appendFileSync(journal, JSON.stringify({ ...identity, retained: true }) + "\n"); }
    catch { /* The workspace remains available to the configured retention scan. */ }
    allocations.delete(key);
    return;
  }
  try { removeSandbox(identity.directory, identity); }
  catch (error) {
    if (error instanceof GateSandboxInventoryIncompleteError) return;
    throw error;
  }
  fs.appendFileSync(journal, JSON.stringify({ ...identity, released: true }) + "\n");
  allocations.delete(key);
}

/** Keep a sandbox whose consumer completion could not be proven. Its owner
 * journal records the deliberate retention so the outer runner cannot remove
 * inputs from beneath an unobserved child process. */
export function retainGateSandbox(directory: string) {
  const key = path.resolve(directory);
  const allocation = allocations.get(key);
  if (!allocation) throw new Error("gate sandbox has no local allocation record");
  const { identity, journal } = allocation;
  const stat = fs.lstatSync(identity.directory, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== identity.dev || stat.ino !== identity.ino
    || fs.realpathSync(identity.directory) !== identity.directory) throw new Error("recorded gate sandbox changed identity");
  fs.appendFileSync(journal, JSON.stringify({ ...identity, retained: true }) + "\n");
  allocations.delete(key);
}

export function ownGateSandboxes(canClean: () => boolean = () => true) {
  if (process.env.LLV_GATE_SANDBOX_RECORD) return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "delegatus-gate-record-"));
  const record = path.join(root, "sandboxes.ndjson");
  fs.writeFileSync(record, "", { mode: 0o600, flag: "wx" });
  writeRecoveryRecord(path.join(root, GATE_OWNER_FILE), {});
  process.env.LLV_GATE_SANDBOX_RECORD = record;
  process.once("exit", () => {
    // Leave the allocation and journal available to retention if the
    // supervisor could not finish draining its command.
    if (!canClean()) return;
    try {
      const rows = fs.readFileSync(record, "utf8").split("\n").filter(Boolean)
        .map(line => JSON.parse(line) as SandboxIdentity & { released?: true; retained?: true });
      const released = new Set(rows.filter(row => row.released === true).map(identityKey));
      const retained = new Set(rows.filter(row => row.retained === true).map(identityKey));
      let preserveJournal = false;
      for (const row of rows) {
        if (row.released || row.retained || released.has(identityKey(row)) || retained.has(identityKey(row))) continue;
        try { removeSandbox(row.directory, row); }
        catch (error) {
          if (!(error instanceof GateSandboxInventoryIncompleteError)) throw error;
          try { fs.appendFileSync(record, JSON.stringify({ ...row, retained: true }) + "\n"); }
          catch { preserveJournal = true; }
        }
      }
      if (!preserveJournal) fs.rmSync(root, { recursive: true, force: true });
    } catch (error) {
      console.error("owned runner: sandbox cleanup failed", error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  });
}
