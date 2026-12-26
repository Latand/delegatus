import fs from "node:fs";
import { cleanerAuditPending, cleanerErrorReason, isCleanerAuditBinding, settleCleanerAudit, type CleanerAuditBinding, type CleanerHold, type CleanerJournal } from "@/lib/cleaner/diskJournal";
import { reconcileDiskCleanerReport } from "@/lib/cleaner/diskReport";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { statePath } from "@/lib/configDir";
import { attemptTempJournalPath, finishTreeTrash, mountPointsUnder, removeTreeViaTrash } from "@/lib/tempSweep";
import { databaseFileIdentity, openCurrentDatabase } from "@/lib/state/currentDatabase";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { readEnvelope } from "@/lib/recordedChecks/wire";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { restoreRefusedAttemptTrash } from "@/lib/pipelines/retirementClaim";
import { RepositoryLinkInventory, type RetainedCheckoutReads, type CheckoutLinkProgress } from "./attemptTempFilesystem";
import { attemptTempRemaining } from "./attemptTempDeadline";
import { AttemptTempBudgetDeferred, attemptTempDeferralCode } from "./attemptTempDiagnostics";
import { TemporaryDataStore, type TemporaryDataCandidate } from "./temporaryDataStore";
import { assertRetentionTestPath, RetentionTestSafetyError } from "@/lib/retentionTestSafety";
import { DeletionPlan } from "@/lib/maintenance/deletionPlan";
import { skippedProtectedReason } from "@/lib/maintenance/protectedPaths";

export const TEMPORARY_DATA_RETENTION_MS = 7 * 86400000;
const MAX_PROTECTION_ENTRIES = 200000;
export const PRESERVATION_NAMES = new Set(["worktree", "worktree-backup.json", "preservation", "bundles", ".git"]);
const lifecycleControlName = (name: string) => name.startsWith(".delegatus-trash-")
  || name.startsWith(".delegatus-sweep-") && name.endsWith(".json");
export type TemporaryDataAuthority = { expiresAt: number | null; reason: string; revision: string; current: () => boolean; pipelineIds?: string[] };
export type TemporaryDataPorts = {
  authority: (row: TemporaryDataCandidate) => Promise<TemporaryDataAuthority>;
  references: (row: TemporaryDataCandidate, target: string, inventory: RepositoryLinkInventory) => Promise<boolean>;
  claim: (row: TemporaryDataCandidate) => Promise<() => void>;
  mounts?: typeof mountPointsUnder;
  now?: () => number; clock?: () => number; budgetMs?: number; mode?: "on" | "dry-run";
  onRemoved?: (row: TemporaryDataCandidate) => void;
  checkoutReads?: RetainedCheckoutReads;
  checkoutProgress?: CheckoutLinkProgress;
  taskReferences?: (row: TemporaryDataCandidate, authority: TemporaryDataAuthority, current: string) => boolean;
  cleaner?: { id: string; allowed: () => boolean; journal: CleanerJournal; processClear: (directory: string, target: string) => boolean;
    onError?: (directory: string, reason: string) => void };
};
const identity = (stat: fs.Stats) => `${stat.dev}:${stat.ino}`;
const signature = (stat: fs.BigIntStats) => [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

/** Sample before matching paths. Take the writer slot only for the final
 * comparison and native removal dispatch, never for the walk or an await. */
function evidenceAdmission(lanes: readonly string[] = []) {
  const file = statePath("state.sqlite");
  const { Database } = process.getBuiltinModule("bun:sqlite") as typeof import("bun:sqlite");
  const db = openCurrentDatabase(file, () => new Database(file, { readwrite: true, create: false }));
  const version = () => {
    const identity = databaseFileIdentity(file);
    const tasks = db.query<{ revision: number }, []>("SELECT revision FROM state_collections WHERE collection='tasks'").get();
    if (!identity || !tasks) throw new Error("task store unavailable");
    const revisions = lanes.map(id => db.query<{ collection: string; row_revision: number }, [string]>(
      "SELECT collection, row_revision FROM state_rows WHERE collection IN ('pipelines','pipelines_archive') AND row_key=? ORDER BY collection",
    ).all(id));
    return JSON.stringify([identity, tasks.revision, revisions]);
  };
  try {
    db.exec("PRAGMA busy_timeout=0");
    const before = version();
    return {
      acquire() {
        db.exec("BEGIN IMMEDIATE");
        return before === version();
      },
      release() {
        try { if (db.inTransaction) db.run("ROLLBACK"); }
        finally { db.close(); }
      },
    };
  } catch (error) { db.close(); throw error; }
}

/** A private synchronous change queue covers the entire validation interval.
 * Access/read events are excluded. Missing watches, overflow and watch loss
 * refuse removal; no descriptor survives dispatch. */
function mutationCurrent(files: readonly string[], directories: readonly string[], validate: () => boolean, deadline: number) {
  if (process.platform !== "linux") return false;
  const ffi = createRequire(import.meta.url)(`bun:${"ffi"}`) as typeof import("bun:ffi");
  const library = ffi.dlopen("libc.so.6", {
    inotify_init1: { args: ["i32"], returns: "i32" },
    inotify_add_watch: { args: ["i32", "cstring", "u32"], returns: "i32" },
    poll: { args: ["ptr", "u64", "i32"], returns: "i32" },
  });
  let fd = -1, mountFd = -1;
  try {
    fd = library.symbols.inotify_init1(0x800 | 0x80000); // NONBLOCK | CLOEXEC
    if (fd < 0) return false;
    const watched = new Map<number, Set<string> | null>();
    const add = (file: string, names: Set<string> | null, directory: boolean) => {
      // MODIFY, ATTRIB, MOVE, CREATE, DELETE, self changes; do not follow links.
      const wd = library.symbols.inotify_add_watch(fd, Buffer.from(file + "\0"), 0xfc6 | 0x2000000 | 0x20000000 | (directory ? 0x1000000 : 0));
      if (wd < 0) return false;
      const previous = watched.get(wd);
      watched.set(wd, previous === null || names === null ? null : new Set([...(previous ?? []), ...names]));
      return true;
    };
    const requested = new Map<string, Set<string> | null>();
    const observe = (directory: string, name?: string) => {
      const previous = requested.get(directory);
      if (previous === null || name !== undefined && previous?.has(name)) return true;
      const names = name === undefined ? null : new Set([...(previous ?? []), name]);
      requested.set(directory, names);
      return add(directory, names, true);
    };
    // Traverse in filesystem order: hop/.. climbs the physical directory
    // reached through hop. Never normalize a link's remaining components.
    // Install each parent watch before reading its child, so a binding change
    // during watch discovery also invalidates the final validation interval.
    const wholeDirectories = new Set(directories);
    const physicalDirectories = new Set<string>();
    let steps = 0;
    for (const file of new Set([...files, ...directories])) {
      if (!path.isAbsolute(file)) return false;
      // Reuse only physical parents whose bindings are already watched. A
      // flat capture tree then visits its shared ancestry once per dispatch.
      const parent = path.dirname(file);
      let reached = physicalDirectories.has(parent) ? parent : path.parse(file).root, hops = 0, missing = false;
      const pending = file.slice(reached.length).split(path.sep).filter(Boolean);
      while (pending.length) {
        if (performance.now() >= deadline || ++steps > MAX_PROTECTION_ENTRIES) return false;
        const name = pending.shift()!;
        if (name === ".") continue;
        if (name === "..") { reached = path.dirname(reached); continue; }
        if (!observe(reached, name)) return false;
        const current = path.join(reached, name);
        const stat = fs.lstatSync(current, { throwIfNoEntry: false });
        if (!stat) { missing = true; break; } // Its existing parent watches the missing name.
        if (stat.isSymbolicLink()) {
          if (++hops > 256) return false;
          const link = fs.readlinkSync(current);
          if (path.isAbsolute(link)) reached = path.parse(link).root;
          pending.unshift(...link.split(path.sep).filter(Boolean));
        } else {
          reached = current;
          if (pending.length && !stat.isDirectory()) return false;
          if (stat.isDirectory()) physicalDirectories.add(reached);
        }
      }
      if (!missing && wholeDirectories.has(file)) {
        if (!physicalDirectories.has(reached) && !fs.lstatSync(reached).isDirectory()) return false;
        if (!observe(reached)) return false;
      }
    }
    // Object watches also detect writes through hardlinks outside the tree.
    for (const file of files) {
      if (performance.now() >= deadline) return false;
      if (fs.lstatSync(file, { throwIfNoEntry: false }) && !add(file, null, false)) return false;
    }
    mountFd = fs.openSync("/proc/self/mountinfo", fs.constants.O_RDONLY);
    const poll = Buffer.alloc(16);
    poll.writeInt32LE(fd); poll.writeInt16LE(1, 4); // inotify: POLLIN
    poll.writeInt32LE(mountFd, 8); poll.writeInt16LE(2, 12); // mountinfo: POLLPRI
    if (!validate()) return false;
    const buffer = Buffer.allocUnsafe(4096);
    while (performance.now() < deadline) {
      let count: number;
      try { count = fs.readSync(fd, buffer, 0, buffer.length, null); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN") return false;
        // A writer can enqueue an event after EAGAIN. Observe both descriptors
        // at the final fence, then classify queued names in the same bounded
        // loop. Unrelated ancestor activity must not hold an eligible root.
        const ready = library.symbols.poll(ffi.ptr(poll), BigInt(2), 0);
        if (ready === 0) return true;
        if (ready < 0 || poll.readInt16LE(14) !== 0 || poll.readInt16LE(6) !== 1) return false;
        continue;
      }
      if (!count) return false;
      for (let offset = 0; offset < count;) {
        if (offset + 16 > count) return false;
        const wd = buffer.readInt32LE(offset), length = buffer.readUInt32LE(offset + 12);
        if (offset + 16 + length > count || !watched.has(wd)) return false;
        const name = buffer.subarray(offset + 16, offset + 16 + length).toString().replace(/\0.*$/, "");
        if (!name || watched.get(wd) === null || watched.get(wd)!.has(name)) return false;
        offset += 16 + length;
      }
    }
    return false;
  } catch { return false; }
  finally {
    if (fd >= 0) fs.closeSync(fd);
    if (mountFd >= 0) fs.closeSync(mountFd);
    library.close();
  }
}

/** What the protection walk finds that keeps a candidate on purpose. */
const PROTECTION_HOLDS = new Set(["identity-changed", "indirect-parent", "indirect-tree", "invalid-scope", "keep-marker",
  "lifecycle-control", "preservation-record", "permission-repair-needed", "protection-budget"]);

/** Protection and measured bytes come from the same bounded, physical walk.
 * Every directory and file is checked again after asynchronous observations.
 * Incomplete measurements retain their reason instead of inventing a size. */
export function temporaryDataProtection(row: TemporaryDataCandidate, target: string, clock: () => number, deadline: number) {
  const root = fs.lstatSync(target), entries = new Map<string, string>(), listings = new Map<string, Set<string>>();
  if (identity(root) !== row.identity || root.isSymbolicLink() || !root.isDirectory() && !root.isFile()
    || process.getuid && root.uid !== process.getuid()) throw new Error("identity-changed");
  const parents = new Map<string, string>();
  for (let parent = path.dirname(row.directory);;) {
    const stat = fs.lstatSync(parent, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(parent) !== parent || stat.dev !== BigInt(root.dev)) throw new Error("indirect-parent");
    if (fs.existsSync(path.join(parent, ".delegatus-keep"))) throw new Error("keep-marker");
    parents.set(parent, signature(stat));
    if (parent === row.scope) break;
    const next = path.dirname(parent);
    if (parent === next || !row.directory.startsWith(row.scope + path.sep)) throw new Error("invalid-scope");
    parent = next;
  }
  const pending = [target], seen = new Set<string>();
  let bytes = 0;
  let newest = 0;
  while (pending.length) {
    if (clock() >= deadline || entries.size >= MAX_PROTECTION_ENTRIES) throw new Error("protection-budget");
    const file = pending.pop()!, stat = fs.lstatSync(file, { bigint: true });
    if (stat.dev !== BigInt(root.dev) || stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory()) throw new Error("indirect-tree");
    const name = path.basename(file);
    newest = Math.max(newest, Number(stat.mtimeNs) / 1e6);
    if (name === ".delegatus-keep") throw new Error("keep-marker");
    if (file !== target && lifecycleControlName(name)) throw new Error("lifecycle-control");
    if (PRESERVATION_NAMES.has(name)) throw new Error("preservation-record");
    entries.set(file, signature(stat));
    const key = `${stat.dev}:${stat.ino}`;
    if (!seen.has(key)) { seen.add(key); bytes += Number(stat.blocks) * 512; }
    if (stat.isDirectory()) {
      // Refuse before quarantine or restore a legacy trash root through the
      // existing pre-dispatch catch. Native rm cannot finish these directories.
      if ((Number(stat.mode) & 0o300) !== 0o300) throw new Error("permission-repair-needed");
      const names = new Set<string>();
      const stream = fs.opendirSync(file);
      try {
        for (let entry; (entry = stream.readSync());) {
          if (pending.length + entries.size >= MAX_PROTECTION_ENTRIES || clock() >= deadline) throw new Error("protection-budget");
          names.add(entry.name);
          pending.push(path.join(file, entry.name));
        }
      } finally { stream.closeSync(); }
      if (names.has("HEAD") && names.has("objects") && names.has("refs")) {
        const head = fs.lstatSync(path.join(file, "HEAD"), { throwIfNoEntry: false });
        const objects = fs.lstatSync(path.join(file, "objects"), { throwIfNoEntry: false });
        const refs = fs.lstatSync(path.join(file, "refs"), { throwIfNoEntry: false });
        if (head?.isFile() && !head.isSymbolicLink() && objects?.isDirectory() && !objects.isSymbolicLink()
          && refs?.isDirectory() && !refs.isSymbolicLink()) throw new Error("git-data");
      }
      listings.set(file, names);
    }
  }
  return { bytes, newest, files: [...entries.keys()], directories: [...parents.keys(), ...listings.keys()], current: () => {
    try {
      if (![...entries, ...parents].every(([file, before]) => signature(fs.lstatSync(file, { bigint: true })) === before)) return false;
      // Directory clocks can share a kernel granule. Compare the actual names
      // too so a marker created within that granule cannot evade the fence.
      for (const [file, before] of listings) {
        const stream = fs.opendirSync(file); let count = 0;
        try { for (let entry; (entry = stream.readSync());) if (++count > before.size || !before.has(entry.name)) return false; }
        finally { stream.closeSync(); }
        if (count !== before.size) return false;
      }
      // Markers are valid at every level, including the candidate's own root.
      // Recheck after listings close so a marker created at that boundary is
      // visible even when directory timestamps share a kernel granule.
      if ([...parents.keys(), ...listings.keys()].some(directory => fs.existsSync(path.join(directory, ".delegatus-keep")))) return false;
      return true;
    } catch { return false; }
  } };
}

type FileIntent = { version: 1; kind: "temporary-file"; directory: string; trash: string; identity: string; uid: number; cleaner?: CleanerAuditBinding };
function candidateIntent(row: TemporaryDataCandidate, journal: string) {
  const intent = readEnvelope(journal) as { kind?: string; directory?: unknown; identity?: unknown; trash?: unknown; cleaner?: unknown };
  if (intent.directory !== row.directory || intent.identity !== row.identity || typeof intent.trash !== "string"
    || path.dirname(intent.trash) !== path.dirname(row.directory)
    || !path.basename(intent.trash).startsWith(`.delegatus-trash-${path.basename(row.directory)}-`)) throw new Error("journal-binding-changed");
  if (intent.cleaner !== undefined && !isCleanerAuditBinding(intent.cleaner)) throw new Error("Cleaner audit binding changed");
  return { kind: intent.kind, trash: intent.trash, cleaner: intent.cleaner as CleanerAuditBinding | undefined };
}
function fileIntent(row: TemporaryDataCandidate, journal: string): FileIntent {
  const intent = readEnvelope(journal) as FileIntent;
  if (intent.version !== 1 || intent.kind !== "temporary-file" || intent.directory !== row.directory || intent.identity !== row.identity
    || typeof intent.trash !== "string" || path.dirname(intent.trash) !== path.dirname(row.directory)
    || !path.basename(intent.trash).startsWith(`.delegatus-trash-${path.basename(row.directory)}-`)) throw new Error("journal-binding-changed");
  return intent;
}

function restoreCandidate(row: TemporaryDataCandidate, journal: string, retainJournal: boolean) {
  assertRetentionTestPath(row.directory);
  if (!fs.existsSync(journal)) return;
  if (fs.realpathSync(path.dirname(row.directory)) !== path.dirname(row.directory)) throw new Error("indirect-parent");
  const intent = readEnvelope(journal) as { kind?: unknown };
  if (intent.kind !== "temporary-file") { restoreRefusedAttemptTrash(row.directory, row.identity, retainJournal); return; }
  const file = fileIntent(row, journal), target = fs.lstatSync(file.trash, { throwIfNoEntry: false });
  const original = fs.lstatSync(row.directory, { throwIfNoEntry: false });
  const owned = (stat: fs.Stats | undefined) => stat?.isFile() && !stat.isSymbolicLink() && identity(stat) === row.identity
    && stat.uid === file.uid && (!process.getuid || stat.uid === process.getuid());
  if (owned(original) && !target) { if (!retainJournal) fs.unlinkSync(journal); return; }
  if (original || !owned(target)) throw new Error("quarantine-identity-changed");
  fs.renameSync(file.trash, row.directory);
  if (!retainJournal) fs.unlinkSync(journal);
}

/** The same admission as automatic copies serializes overlapping discovery.
 * Journals bind to an existing row; losing that row grants no recovery power. */
export function sweepTemporaryData(store: TemporaryDataStore, ports: TemporaryDataPorts, admission = store.filename + ".sweep") {
  assertRetentionTestPath(admission);
  return withFileTransactionAsync(admission, "temporary data retention", async () => {
    const now = ports.now ?? Date.now, clock = ports.clock ?? (() => performance.now());
    const deadline = clock() + attemptTempRemaining(ports.budgetMs ?? 5000), mounts = ports.mounts ?? mountPointsUnder;
    // The parent can stop a walk before the local time limit, e.g. for RSS.
    // Do not admit another row or issue a mutation after that checkpoint.
    const remaining = () => attemptTempRemaining(deadline - clock());
    const retained: RetainedCheckoutReads = ports.checkoutReads ?? new Map();
    const repositories = new Set<string>(), discoveries = new Set<string>();
    // Keep the watch inputs local to this consumer; the shared inventory's
    // discovery, caching and validation contracts remain authoritative.
    const inventory = new class extends RepositoryLinkInventory {
      override repositoryOf(cwd: string, pids: readonly (number | null)[] = []) {
        for (let directory = cwd;;) {
          discoveries.add(path.join(directory, ".git"));
          const parent = path.dirname(directory);
          if (parent === directory) break;
          directory = parent;
        }
        return super.repositoryOf(cwd, pids);
      }
      override targets(repository: string, discovered = false) {
        repositories.add(repository);
        return super.targets(repository, discovered);
      }
    }({ now: ports.checkoutProgress ? Date.now : clock, budgetMs: remaining(), retained, progress: ports.checkoutProgress,
      freshMs: ports.checkoutReads ? undefined : 10000 });
    const keptRows: CleanerHold[] = [];
    const cleaner = ports.cleaner;
    // The page is this call's deletion plan, recorded before any removal.
    const plan = new DeletionPlan("evidence-retention", { mode: ports.mode ?? "on", now, ...(cleaner ? { via: "disk-cleaner" } : {}) });
    const report = { checked: 0, removed: 0, removedBytes: 0, wouldRemove: 0, wouldRemoveBytes: 0,
      kept: {} as Record<string, number>, errors: 0, deferred: 0, keptRows, plan: { pass: plan.pass, run: plan.run } };
    const page = cleaner ? store.dueEvidence(now()) : store.due(now(), 128);
    if (page.length) plan.admit(page.map(row => row.directory));
    for (const [index, row] of page.entries()) {
      // Unvisited rows keep their due position. A partially checked row is
      // already rotated behind them by the durable pending marker below.
      if (remaining() <= 0) { report.deferred += page.length - index; break; }
      assertRetentionTestPath(row.directory);
      assertRetentionTestPath(row.scope);
      if (cleaner && (row.directory !== path.resolve(row.directory) || !row.directory.startsWith(row.scope + path.sep))) continue;
      if (cleaner && !cleaner.allowed()) break;
      report.checked++;
      store.record(row.directory, now() + 60000, row.bytes, "pending");
      let release: (() => void) | undefined;
      let claimed = false, mutationStarted = false;
      let bytes = row.bytes, reason = "held";
      let nextCheck = now() + 60000;
      const journal = attemptTempJournalPath(row.directory);
      const proof = () => `evidence ledger identity ${row.identity}, ${row.kind}, seven-day expiry and tree age, open-task and live reference checks clear`;
      let audit: CleanerAuditBinding | undefined;
      let auditStartedHere = false;
      const settleAudit = async (phase: "removed" | "refused") => {
        if (!audit) return;
        if (auditStartedHere && cleaner) {
          cleaner.journal(phase, row.directory, audit.bytes!, audit.proof);
          return;
        }
        await settleCleanerAudit(audit, "evidence", row.directory, phase);
        if (!await reconcileDiskCleanerReport(audit.passId) && !cleaner)
          throw new Error("awaiting original Cleaner report");
      };
      const recordError = (detail: string) => {
        report.errors++;
        cleaner?.onError?.(row.directory, detail);
      };
      const restore = async () => {
        if (!fs.existsSync(journal)) return;
        restoreCandidate(row, journal, !!audit);
        if (audit) { await settleAudit("refused"); fs.unlinkSync(journal); audit = undefined; }
      };
      const taskHeld = (authority: TemporaryDataAuthority, current = row.directory) =>
        row.kind !== "journal" && ports.taskReferences?.(row, authority, current) === true;
      try {
        const candidateName = path.basename(row.directory);
        if (lifecycleControlName(candidateName)) {
          reason = "lifecycle-control";
          nextCheck = now() + 3600000;
          continue;
        }
        const original = fs.lstatSync(row.directory, { throwIfNoEntry: false });
        const pending = fs.existsSync(journal) ? candidateIntent(row, journal) : null;
        audit = pending?.cleaner;
        if (!original && !pending) {
          ports.onRemoved?.(row); store.forget(row.directory); reason = "absent"; continue;
        }
        if (!original && pending) {
          if (!fs.lstatSync(pending.trash, { throwIfNoEntry: false })) {
            if (fs.realpathSync(path.dirname(row.directory)) !== path.dirname(row.directory)) throw new Error("indirect-parent");
            // Both resources are absent: settle a crash after removal without
            // asking a vanished manifest to authorize bookkeeping cleanup.
            if (ports.mode === "dry-run") { reason = "terminal recovery pending"; continue; }
            await settleAudit("removed");
            fs.unlinkSync(journal); ports.onRemoved?.(row); store.forget(row.directory); reason = "absent"; continue;
          }
          if (!!audit !== !!cleaner) {
            reason = audit ? "awaiting Cleaner quarantine recovery" : "awaiting ordinary quarantine recovery";
            nextCheck = now() + 1000;
            continue;
          }
          if (audit && !await cleanerAuditPending(audit, "evidence", row.directory)) { reason = "Cleaner audit is already terminal"; continue; }
        }
        // A claim also protects replay when a previous process died in trash.
        if (ports.mode !== "dry-run") {
          release = await ports.claim(row);
          claimed = true;
          // The durable writer can stop before rename, or after restoration
          // but before cancelling its intent. Reconcile only the recorded
          // original identity; competing paths and identities remain fenced.
          if (original && pending) { await restore(); }
        }
        assertRetentionTestPath(row.directory);
        // The protected-path list holds evidence another project or a
        // migration names, and all evidence while a migration is on hold. A
        // quarantine an earlier pass left goes back to its path.
        const protectedHold = plan.hold(row.directory);
        if (protectedHold || !plan.allows(row.directory)) {
          if (claimed) await restore();
          reason = protectedHold ? skippedProtectedReason(protectedHold) : "absent from the recorded deletion plan";
          nextCheck = now() + 3600000;
          continue;
        }
        const authority = await ports.authority(row);
        assertRetentionTestPath(row.directory);
        if (taskHeld(authority, pending?.trash)) {
          // A task may have linked this evidence while the Viewer was down.
          // Put an intact, identity-bound quarantine back at its public path
          // before retaining it for that task.
          if (claimed) await restore();
          reason = "referenced by an open task";
          nextCheck = now() + 3600000;
          if (cleaner && !bytes && !fs.existsSync(journal)) {
            try { bytes = temporaryDataProtection(row, row.directory, clock, deadline).bytes; }
            catch { /* Keep the task reference as the reason even when allocation is unavailable. */ }
          }
          continue;
        }
        let currentAuthority = authority;
        const due = () => currentAuthority.expiresAt !== null && now() >= currentAuthority.expiresAt && authority.current() && currentAuthority.current();
        if (!due()) {
          if (claimed) await restore();
          reason = authority.reason;
          nextCheck = authority.expiresAt !== null && authority.expiresAt > now() ? authority.expiresAt
            : authority.expiresAt === null ? now() + 3600000 : nextCheck;
          continue;
        }
        let target = row.directory;
        let file: FileIntent | undefined;
        if (fs.existsSync(journal)) {
          const intent = candidateIntent(row, journal);
          if (intent.kind === "temporary-file") file = fileIntent(row, journal);
          target = intent.trash;
        }
        if (!fs.existsSync(target)) {
          if (target === row.directory && !fs.existsSync(journal)) { store.forget(row.directory); reason = "absent"; continue; }
          if (!fs.existsSync(row.directory) && due() && ports.mode !== "dry-run") {
            // Crash after native removal and before settling its intent. This
            // removes only our bookkeeping; no surviving resource is touched.
            await settleAudit("removed");
            fs.unlinkSync(journal); ports.onRemoved?.(row); store.forget(row.directory); reason = "absent"; continue;
          }
          throw new Error("quarantine-unavailable");
        }
        let protection: ReturnType<typeof temporaryDataProtection>;
        let admission: ReturnType<typeof evidenceAdmission> | undefined;
        const releaseAdmission = () => { const held = admission; admission = undefined; held?.release(); };
        const dispatch = (current: string, final = true) => {
          assertRetentionTestPath(current);
          const checkouts = [...repositories].flatMap(repository => {
            const read = retained.get(repository);
            return read ? [...read.directories.map(directory => directory.path), ...read.lexicalTargets] : [repository];
          });
          const files = [...protection.files, ...checkouts, ...discoveries];
          const directories = [...protection.directories, ...[...repositories].flatMap(repository => retained.get(repository)?.directories.map(directory => directory.path) ?? [])];
          if (row.kind !== "journal" && ports.taskReferences) {
            // Only the legacy store has a dedicated file. Unrelated commits
            // also modify the shared SQLite database and its WAL.
            files.push(statePath("tasks.json"));
          }
          let admitted = false;
          try {
            if (final && row.kind !== "journal" && ports.taskReferences) admission = evidenceAdmission(currentAuthority.pipelineIds);
            admitted = mutationCurrent(files, directories, () => remaining() > 0
              && store.get(row.directory)?.identity === row.identity
              && mounts(current).length === 0
              && inventory.unchangedAll()
              && protection?.current() === true
              && (!cleaner || cleaner.allowed() && cleaner.processClear(row.directory, current))
              && plan.allows(row.directory)
              // Re-read open tasks and revalidate the lane revisions and
              // registry facts after the last filesystem and process checks.
              // An unreadable source refuses dispatch inside mutationCurrent.
              && remaining() > 0 && !taskHeld(currentAuthority, current) && due()
              && (!admission || admission.acquire()), performance.now() + remaining());
          } catch { reason = "mutation-fence-unavailable"; return false; }
          finally { if (!admitted) releaseAdmission(); }
          if (!admitted) reason = "fence-changed";
          return admitted;
        };
        const validate = (current: string) => dispatch(current, false);
        const held = async (current: string) => {
          assertRetentionTestPath(current);
          protection = temporaryDataProtection(row, current, clock, deadline);
          bytes = protection.bytes;
          if ((row.kind === "lane-evidence" || row.kind === "agent-evidence" || row.kind === "ownerless-copy")
            && protection.newest > now() - TEMPORARY_DATA_RETENTION_MS) { reason = "evidence touched within seven days"; return true; }
          const clear = await ports.references(row, current, inventory);
          assertRetentionTestPath(current);
          if (!clear) { reason = "live-reference"; return true; }
          currentAuthority = await ports.authority(row);
          assertRetentionTestPath(current);
          if (taskHeld(currentAuthority, current)) { reason = "referenced by an open task"; return true; }
          if (cleaner && !audit && ports.mode !== "dry-run") {
            const binding = { passId: cleaner.id, bytes, proof: proof() };
            cleaner.journal("intent", row.directory, binding.bytes, binding.proof);
            audit = binding;
            auditStartedHere = true;
          }
          if (currentAuthority.revision !== authority.revision || !validate(current)) { reason = "fence-changed"; return true; }
          return false;
        };
        if (await held(target)) {
          if (claimed) await restore();
          continue;
        }
        if (ports.mode === "dry-run") { report.wouldRemove++; report.wouldRemoveBytes += bytes; reason = "due"; continue; }
        const stat = fs.lstatSync(target);
        let removed = false;
        if (stat.isDirectory()) {
          const remove = (current: string, started: () => void) => {
            try {
              mutationStarted = true; started();
              return fs.promises.rm(current, { recursive: true, force: true });
            } finally { releaseAdmission(); }
          };
          removed = fs.existsSync(journal) ? await finishTreeTrash(journal, held, remove, validate, true, dispatch)
            : await removeTreeViaTrash(row.directory, { journal, held, remove, validate, dispatch, disposable: true, cleaner: audit });
          if (!removed) await restore();
        } else {
          if (!file) {
            file = { version: 1, kind: "temporary-file", directory: row.directory,
              trash: path.join(path.dirname(row.directory), `.delegatus-trash-${path.basename(row.directory)}-${randomUUID()}`), identity: row.identity, uid: stat.uid,
              ...(audit ? { cleaner: audit } : {}) };
            if (!validate(row.directory)) { reason = "fence-changed"; continue; }
            writeJsonDurably(journal, file);
            fs.renameSync(row.directory, file.trash);
          }
          const moved = fs.lstatSync(file.trash);
          if (!moved.isFile() || moved.uid !== file.uid || identity(moved) !== row.identity) throw new Error("file-identity-changed");
          if (!await held(file.trash) && dispatch(file.trash)) {
            try {
              mutationStarted = true;
              fs.unlinkSync(file.trash); removed = true;
            } finally { releaseAdmission(); }
            if (!audit) fs.unlinkSync(journal);
          } else await restore();
        }
        if (removed) {
          await settleAudit("removed");
          if (audit) fs.unlinkSync(journal);
          report.removed++; report.removedBytes += bytes; ports.onRemoved?.(row); store.forget(row.directory); reason = "removed";
        }
      } catch (error) {
        if (error instanceof RetentionTestSafetyError) throw error;
        reason = error instanceof Error ? error.message : "inspection-unavailable";
        // In a Cleaner pass, a hold on a candidate that was never quarantined
        // is a reason to keep it, listed with the kept rows. The same finding
        // in an interrupted removal means that removal cannot finish, which is
        // a failure, as is everything unrecognised.
        const keptOnPurpose = !!cleaner && PROTECTION_HOLDS.has(reason) && !mutationStarted && !fs.existsSync(journal);
        // Protection and reference inspection can throw before dispatch, even
        // on replay. Return that verified resource to its owner in this call.
        // A native removal error keeps the intent and partial tree in custody.
        if (claimed && !mutationStarted) {
          try { await restore(); }
          catch (restoreError) { reason += `; restoration: ${restoreError instanceof Error ? restoreError.message : "unavailable"}`; }
        }
        // A time slice ending before dispatch is normal. A failed restore,
        // an unresolved journal or a partially executed delete still fails.
        if (error instanceof AttemptTempBudgetDeferred && !mutationStarted
          && reason === error.message && !fs.existsSync(journal)) {
          report.deferred++;
          reason = attemptTempDeferralCode(reason, "tick_budget");
        } else if (reason !== "git-data" && !keptOnPurpose) recordError(reason);
      }
      finally {
        try { release?.(); } catch (error) { recordError(`release retirement claim: ${cleanerErrorReason(error)}`); }
        if (reason !== "removed" && reason !== "absent") {
          if (audit && !mutationStarted && !fs.existsSync(journal) && fs.existsSync(row.directory)) {
            try { await settleAudit("refused"); }
            catch (error) {
              const detail = `settle Cleaner audit: ${cleanerErrorReason(error)}`;
              reason += `; Cleaner audit: ${error instanceof Error ? error.message : "unavailable"}`;
              recordError(detail);
            }
          }
          store.record(row.directory, nextCheck, bytes, reason);
          report.kept[reason] = (report.kept[reason] ?? 0) + 1;
          if (cleaner) keptRows.push({ path: row.directory, reason, bytes });
        }
      }
    }
    return report;
  });
}
