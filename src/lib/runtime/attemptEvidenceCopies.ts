import { attemptTempRemaining } from "./attemptTempDeadline";
import fs from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { readEnvelope } from "@/lib/recordedChecks/wire";
import { attemptTempJournalPath, finishTreeTrash, removeTreeViaTrash } from "@/lib/tempSweep";
import { allocatedAttemptBytes, attemptReferencesClear, inspectAttemptTree, snapshotAttemptProtection, RepositoryLinkInventory } from "./attemptTempFilesystem";
import { type AttemptTempStore, type AttemptTempSweepOptions, type AttemptTempAuthority, type EvidenceCopy } from "./attemptTempRetention";
import { attemptTempFailureDetail } from "./attemptTempDiagnostics";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { claimAttemptRetirement } from "@/lib/pipelines/store";
import { restoreRefusedAttemptTrash } from "@/lib/pipelines/retirementClaim";
import { discoverAttemptCopies } from "./attemptCopyDiscovery";
import { attemptEvidenceKey, readAttemptEvidenceBinding } from "./attemptEvidenceBinding";
import { DeletionPlan } from "@/lib/maintenance/deletionPlan";
import { skippedProtectedReason } from "@/lib/maintenance/protectedPaths";

const HOUR = 3600000;
/** Pin the nearest existing ancestor as well as each absent segment. A missing
 * namespace is evidence only while its readable, direct parent proof survives. */
function copyParentProof() {
  const parent = statePath("evidence", "attempt-temp"), missing: string[] = [];
  let anchor = parent, stat: fs.Stats | undefined;
  while (!(stat = fs.lstatSync(anchor, { throwIfNoEntry: false }))) {
    missing.push(anchor);
    const next = path.dirname(anchor);
    if (next === anchor) throw new Error("attempt evidence has no readable ancestor");
    anchor = next;
  }
  const identity = `${stat.dev}:${stat.ino}`;
  const current = () => {
    const checked = fs.lstatSync(anchor, { throwIfNoEntry: false });
    if (!checked?.isDirectory() || checked.isSymbolicLink() || `${checked.dev}:${checked.ino}` !== identity
      || fs.realpathSync(anchor) !== anchor || process.getuid && checked.uid !== process.getuid()) return false;
    fs.accessSync(anchor, fs.constants.R_OK | fs.constants.X_OK);
    return missing.every(directory => !fs.lstatSync(directory, { throwIfNoEntry: false }));
  };
  if (!current()) throw new Error("indirect attempt evidence parent");
  return { parent, exists: missing.length === 0, current };
}
function copyPath(destination: string, parent: string) {
  if (path.dirname(destination) !== parent || !/^[a-f0-9]{64}$/.test(path.basename(destination))) throw new Error("unowned attempt evidence destination");
}

/** One bounded legacy page. Unattributable copies are explicit retained data;
 * directory age and a familiar name grant no removal authority. */
async function adoptCopies(store: AttemptTempStore, now: () => number, deadline: number) {
  let adopted = 0, sourceAttributed = 0;
  const cursor = store.copyCursor();
  if (cursor.done) return { adopted, sourceAttributed };
  const proof = copyParentProof(), { parent } = proof;
  if (!proof.exists) return { adopted, sourceAttributed };
  const page = discoverAttemptCopies(parent, cursor.cursor, () => attemptTempRemaining() <= 0 ? deadline : now(), deadline);
  for (const name of page.names) {
    if (now() >= deadline || attemptTempRemaining() <= 0) return { adopted, sourceAttributed };
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    const destination = path.join(parent, name);
    if (store.copy(destination)) {
      if (store.copySourcePending(destination) && copyHasRegisteredSource(store, destination, proof))
        sourceAttributed += store.attributeCopySource(destination);
      continue;
    }
    const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink() || process.getuid && stat.uid !== process.getuid()) continue;
    // The manifest describes the source. Only a producer's ledger
    // registration grants retirement authority over the destination.
    store.registerCopy({ destination, pipelineId: null, launchId: "legacy", kind: "unattributed",
      createdAt: now(), expiresAt: null, checkedAt: now(), bytes: 0 });
    adopted++;
    if (copyHasRegisteredSource(store, destination, proof)) sourceAttributed += store.attributeCopySource(destination);
    // Measuring is bounded by the same owned native-command deadline as roots.
    const row = store.copy(destination)!;
    try { store.registerCopy({ ...row, bytes: await allocatedAttemptBytes(destination) }); }
    catch (error) {
      const detail = attemptTempFailureDetail(error);
      if (store.copyFailure(destination, detail)) console.error("[attempt evidence] adoption retained", detail);
    }
  }
  // Commit only after the entire bounded page is registered. A crash replays
  // at most this page and the primary key makes that replay idempotent.
  store.checkpointCopies(page.cursor, page.done);
  return { adopted, sourceAttributed };
}

function copyHasRegisteredSource(store: AttemptTempStore, destination: string, proof: ReturnType<typeof copyParentProof>) {
  if (!proof.exists) return false;
  let binding: ReturnType<typeof readAttemptEvidenceBinding>;
  try {
    copyPath(destination, proof.parent);
    const stat = fs.lstatSync(destination, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink() || process.getuid && stat.uid !== process.getuid()) return false;
    binding = readAttemptEvidenceBinding(path.join(destination, "manifest.json"));
    const name = attemptEvidenceKey(binding.original, binding.identity);
    const after = fs.lstatSync(destination);
    if (name !== path.basename(destination) || after.dev !== stat.dev || after.ino !== stat.ino || !proof.current()) return false;
  } catch { return false; }
  const owner = store.owner(binding.original);
  return !!owner && owner.launchId !== "adopted" && owner.identity === binding.identity
    && (binding.pipelineId == null || binding.pipelineId === owner.pipelineId)
    && (binding.launchId == null || binding.launchId === owner.launchId);
}

/** Capture the binding before the root's ledger row can disappear, even if
 * the independent legacy copy cursor has yet to reach this destination. */
export function attributeCopyBeforeRootRetirement(store: AttemptTempStore, original: string, identity: string) {
  const name = attemptEvidenceKey(original, identity);
  const destination = statePath("evidence", "attempt-temp", name);
  let proof: ReturnType<typeof copyParentProof>;
  try { proof = copyParentProof(); } catch { return 0; }
  if (!copyHasRegisteredSource(store, destination, proof)) return 0;
  if (store.copySourcePending(destination)) return store.attributeCopySource(destination);
  if (store.copy(destination)) return 0;

  // A sealed discovery cursor may never have seen this legacy destination.
  // Record its verified source for reporting while the owner still exists.
  // Legacy attribution alone never grants authority to remove the destination.
  const owner = store.owner(original);
  if (!owner || owner.identity !== identity) return 0;
  store.registerCopy({ destination, pipelineId: null, launchId: "legacy",
    kind: "unattributed", createdAt: owner.createdAt, expiresAt: null,
    checkedAt: Date.now() + HOUR, bytes: 0 });
  return store.attributeCopySource(destination);
}

/** New bindings queue only their matching copy. The separate cursor checks
 * copies already in the ledger at upgrade. Each pass has its own page. */
function attributeRegisteredSources(store: AttemptTempStore, remaining: () => boolean) {
  const position = store.copySourceCursor(), limit = 32;
  if (!remaining()) return 0;
  const pending = store.pendingCopySourceRepairs(limit);
  if (position.done && !pending.length) return 0;
  const proof = copyParentProof();
  let attributed = 0;
  for (const { destination } of pending) {
    if (!remaining()) return attributed;
    attributed += store.finishCopySourceRepair(destination, copyHasRegisteredSource(store, destination, proof));
  }
  if (position.done) return attributed;
  const rows = store.copySourcePage(position.cursor, limit);
  let cursor = position.cursor;
  for (const { destination } of rows) {
    if (!remaining()) return attributed;
    attributed += store.checkpointCopySource(destination, false, copyHasRegisteredSource(store, destination, proof));
    cursor = destination;
  }
  if (rows.length < limit) store.checkpointCopySource(cursor, true);
  return attributed;
}

/** Runs after root admission is released. Each removal has its own journal;
 * due-row checkpoints, attribution and errors survive a helper restart. */
export async function sweepEvidenceCopies(store: AttemptTempStore, options: AttemptTempSweepOptions, policy: { agentCopiesManagedSeparately?: boolean } = {}) {
  if (attemptTempRemaining() <= 0) return { adopted: 0, sourceAttributed: 0, checked: 0, inspected: 0, removed: 0, removedBytes: 0,
    errors: 0, unattributed: store.unattributedCopies() };
  return withFileTransactionAsync(store.filename + ".sweep", "attempt evidence copy admission", () => sweepOwnedCopies(store, options, policy),
    { sweep: true, waitMs: attemptTempRemaining(10_000) });
}

async function sweepOwnedCopies(store: AttemptTempStore, options: AttemptTempSweepOptions, policy: { agentCopiesManagedSeparately?: boolean }) {
  const now = options.now ?? Date.now, deadline = now() + attemptTempRemaining(10000);
  const plan = new DeletionPlan("evidence-retention", { mode: options.mode ?? "on", now, via: "attempt evidence copies" });
  const report = { adopted: 0, sourceAttributed: 0, checked: 0, inspected: 0, removed: 0, removedBytes: 0, errors: 0,
    unattributed: { count: 0, bytes: 0 },
    /** Copies the protected-path list holds, each with its reason. */
    skippedProtected: [] as { path: string; reason: string }[],
    plan: { pass: plan.pass, run: plan.run } };
  if (options.mode !== "dry-run") {
    try {
      const discovery = await adoptCopies(store, now, deadline);
      report.adopted = discovery.adopted;
      report.sourceAttributed = discovery.sourceAttributed;
      report.sourceAttributed += attributeRegisteredSources(store, () => now() < deadline && attemptTempRemaining() > 0);
      store.copyFailure(statePath("evidence", "attempt-temp"), null);
    }
    catch (error) {
      report.errors++;
      const detail = attemptTempFailureDetail(error), parent = statePath("evidence", "attempt-temp");
      if (store.copyFailure(parent, detail)) console.error("[attempt evidence] discovery retained", detail);
    }
  }
  if (options.mode !== "dry-run") {
    store.refreshReporting(() => attemptTempRemaining() <= 0 ? deadline : now(), deadline);
  }
  const inventory = new RepositoryLinkInventory({ now, budgetMs: attemptTempRemaining(10000) });
  const observe = async (row: EvidenceCopy): Promise<AttemptTempAuthority> => {
    if (row.kind === "agent" && policy.agentCopiesManagedSeparately) return { state: "unknown", expiresAt: null,
      revision: "host-ended-retention", isCurrent: () => false };
    if (row.kind === "agent") return { state: row.expiresAt !== null && now() >= row.expiresAt ? "expired" : "closed",
      expiresAt: row.expiresAt, revision: "agent", isCurrent: () => row.expiresAt !== null && now() >= row.expiresAt };
    const owner = { directory: row.destination, pipelineId: row.pipelineId, launchId: row.launchId, createdAt: row.createdAt, retainUntilClose: true };
    return options.authority ? options.authority(owner, inventory)
      : { state: await options.state(owner, inventory), revision: "", isCurrent: () => true };
  };
  const visited = new Set<string>();
  const page = (now() >= deadline || attemptTempRemaining() <= 0) ? [] : store.dueCopies(now(), 8);
  // The page is this call's deletion plan, recorded before any removal.
  if (page.length) plan.admit(page.map(row => row.destination));
  for (const row of page) {
    if ((now() >= deadline || attemptTempRemaining() <= 0)) break;
    visited.add(row.destination);
    report.checked++;
    store.registerCopy({ ...row, checkedAt: now() + 60000 });
    let releaseClaim: (() => void) | null = null;
    try {
      const parentProof = copyParentProof(), parent = parentProof.parent;
      copyPath(row.destination, parent);
      const journal = attemptTempJournalPath(row.destination), pending = fs.existsSync(journal);
      if (pending && row.pipelineId && options.mode !== "dry-run")
        releaseClaim = await claimAttemptRetirement(row.pipelineId, row.destination, attemptTempRemaining(deadline - now()));
      const protectedHold = plan.hold(row.destination);
      if (protectedHold || !plan.allows(row.destination)) {
        if (protectedHold) report.skippedProtected.push({ path: row.destination, reason: skippedProtectedReason(protectedHold) });
        if (pending && options.mode !== "dry-run") restoreRefusedAttemptTrash(row.destination);
        store.registerCopy({ ...row, checkedAt: now() + HOUR });
        continue;
      }
      const authority = await observe(row);
      const expiresAt = authority.expiresAt ?? null;
      store.registerCopy({ ...row, expiresAt, checkedAt: expiresAt && expiresAt > now() ? expiresAt : now() + (authority.state === "expired" ? 60000 : HOUR) });
      if (!parentProof.current()) throw new Error("attempt evidence parent changed after authority");
      let target = row.destination;
      if (pending) {
        const intent = readEnvelope(journal) as { directory?: unknown; trash?: unknown };
        if (intent.directory !== row.destination || typeof intent.trash !== "string" || path.dirname(intent.trash) !== parent)
          throw new Error("attempt evidence journal binding changed");
        target = intent.trash;
      }
      if (parentProof.exists && fs.lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) {
        // Eligibility is independent of the lane's expiry. Recent copies must
        // also drop out of the forecast when a person pins them.
        const protection = await snapshotAttemptProtection(target, attemptTempRemaining(deadline - now()));
        const clear = await inspectAttemptTree(target, row.destination, { budgetMs: attemptTempRemaining(deadline - now()) });
        store.copyEligible(row.destination, clear && protection.current() && parentProof.current());
      }
      if (authority.state !== "expired" || !authority.isCurrent()) {
        if (pending && options.mode !== "dry-run") restoreRefusedAttemptTrash(row.destination);
        continue;
      }
      if (!releaseClaim && row.pipelineId && options.mode !== "dry-run") {
        releaseClaim = await claimAttemptRetirement(row.pipelineId, row.destination, attemptTempRemaining(deadline - now()));
      }
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat && !pending) {
        if (!parentProof.current() || !authority.isCurrent() || (now() >= deadline || attemptTempRemaining() <= 0))
          throw new Error("attempt evidence absence proof changed");
        if (options.mode !== "dry-run") store.forgetCopy(row.destination);
        continue;
      }
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || process.getuid && stat.uid !== process.getuid())) throw new Error("attempt evidence identity changed");
      const identity = stat ? `${stat.dev}:${stat.ino}` : null;
      let dispatchAuthority = authority;
      let protection: { current: () => boolean } | undefined;
      const validate = (directory: string) => {
        if (!parentProof.current() || !dispatchAuthority.isCurrent() || dispatchAuthority.state !== "expired" || (now() >= deadline || attemptTempRemaining() <= 0)) return false;
        const current = fs.lstatSync(directory, { throwIfNoEntry: false });
        return !!current?.isDirectory() && !current.isSymbolicLink() && `${current.dev}:${current.ino}` === identity
          && protection?.current() === true && inventory.unchangedAll();
      };
      const held = async (directory: string) => {
        protection = await snapshotAttemptProtection(directory, attemptTempRemaining(deadline - now()));
        if (!await inspectAttemptTree(directory, row.destination, { budgetMs: attemptTempRemaining(deadline - now()) })) {
          store.copyEligible(row.destination, false);
          return true;
        }
        const scan = options.scan([row.destination, directory]);
        const clear = options.references ? await options.references(row.destination, directory, scan)
          : await attemptReferencesClear(row.destination, directory, scan, undefined, inventory);
        dispatchAuthority = await observe(row);
        const valid = validate(directory);
        // A changed protection snapshot may be a marker created during any
        // awaited observation. Exclude conservatively and re-prove next visit.
        store.copyEligible(row.destination, clear && valid);
        return !clear || !valid;
      };
      if (options.mode === "dry-run") continue;
      // The initial quarantine validation also needs a protection snapshot.
      if (!pending && await held(row.destination)) continue;
      const removed = pending ? await finishTreeTrash(journal, held, undefined, validate, true)
        : await removeTreeViaTrash(row.destination, { journal, held, validate, disposable: true });
      if (!removed) restoreRefusedAttemptTrash(row.destination, identity ?? undefined);
      if (removed || !fs.existsSync(row.destination) && !fs.existsSync(journal)) {
        store.forgetCopy(row.destination);
        if (removed) { report.removed++; report.removedBytes += row.bytes; }
      } else store.registerCopy({ ...row, expiresAt, checkedAt: now() + 60000 });
      store.copyFailure(row.destination, null);
    } catch (error) {
      report.errors++;
      store.copyEligible(row.destination, false);
      const detail = attemptTempFailureDetail(error);
      if (store.copyFailure(row.destination, detail)) console.error("[attempt evidence] copy retained", detail);
    } finally {
      try { releaseClaim?.(); }
      catch (error) {
        report.errors++;
        const detail = attemptTempFailureDetail(error);
        if (store.copyFailure(row.destination, detail)) console.error("[attempt evidence] retirement claim retained", detail);
      }
    }
  }
  // A producer schedules checkedAt at expiry. Visit a separate indexed page
  // for human pins without changing that schedule or granting removal authority.
  // The durable cursor keeps advancing even if a particular copy is unreadable.
  for (const row of (now() >= deadline || attemptTempRemaining() <= 0) ? [] : store.copiesToInspect(8)) {
    if ((now() >= deadline || attemptTempRemaining() <= 0)) break;
    store.checkpointCopyInspection(row.destination);
    if (visited.has(row.destination)) continue;
    report.inspected++;
    store.copyEligible(row.destination, false);
    try {
      const parent = copyParentProof();
      copyPath(row.destination, parent.parent);
      if (!parent.exists || fs.existsSync(attemptTempJournalPath(row.destination))) continue;
      const stat = fs.lstatSync(row.destination, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isDirectory() || stat.isSymbolicLink() || process.getuid && stat.uid !== process.getuid())
        throw new Error("attempt evidence identity changed");
      const protection = await snapshotAttemptProtection(row.destination, attemptTempRemaining(deadline - now()));
      const clear = await inspectAttemptTree(row.destination, row.destination, { budgetMs: attemptTempRemaining(deadline - now()) });
      store.copyEligible(row.destination, clear && protection.current() && parent.current() && now() < deadline);
      store.copyFailure(row.destination, null);
    } catch (error) {
      report.errors++;
      const detail = attemptTempFailureDetail(error);
      if (store.copyFailure(row.destination, detail)) console.error("[attempt evidence] inspection retained", detail);
    }
  }
  report.unattributed = store.unattributedCopies();
  return report;
}
