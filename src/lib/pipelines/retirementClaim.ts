import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { statePath } from "@/lib/configDir";
import { attemptParentBinding, attemptTempJournalPath, readAttemptTempTrash, retireEmptyAttemptJournal } from "@/lib/tempSweep";
import { writeJsonDurably } from "@/lib/state/durableJson";
import { processIdentityProvenDead, sameRecordedProcessIdentity, type ProcessIdentity } from "@/lib/processIdentity";

// A null admission keeps the recovery fence after the remover has returned.
type Binding = { admission: string | null; parent: string | null; identity?: string };
type Claim = { directories: string[]; bindings?: Record<string, Binding>; revision: string; owner: ProcessIdentity };

/** Called only by the serialized sweep after its removal has settled without
 * dispatch or error. Preserve a refused replay's surviving tree, then cancel
 * its intent before releasing the lane claim. Changed bindings stay fenced. */
export function restoreRefusedAttemptTrash(directory: string, expectedIdentity?: string, retainJournal = false) {
  const journal = attemptTempJournalPath(directory);
  if (!fs.existsSync(journal)) return;
  const row = JSON.parse(fs.readFileSync(journal, "utf8")) as {
    directory: string; trash: string; uid: number; identity: string; disposable?: boolean;
  };
  if (row.directory !== directory || typeof row.trash !== "string" || row.disposable !== true
    || path.dirname(row.trash) !== path.dirname(directory)
    || !path.basename(row.trash).startsWith(`.delegatus-trash-${path.basename(directory)}-`)
    || expectedIdentity !== undefined && row.identity !== expectedIdentity)
    throw new Error("refused attempt quarantine binding changed");
  const resolved = readAttemptTempTrash(journal, path.dirname(directory));
  const trashPath = resolved?.trash ?? row.trash;
  const current = fs.lstatSync(directory, { throwIfNoEntry: false });
  const trash = fs.lstatSync(trashPath, { throwIfNoEntry: false });
  const owned = (stat: fs.Stats | undefined) => stat?.isDirectory() && !stat.isSymbolicLink()
    && `${stat.dev}:${stat.ino}` === row.identity && stat.uid === row.uid
    && (!process.getuid || stat.uid === process.getuid())
    && stat.dev === fs.statSync(path.dirname(directory)).dev;
  // A crash between restore and journal removal leaves the original identity
  // in place. Complete that cancellation without touching a replacement.
  if (owned(current) && !trash) { if (!retainJournal) fs.unlinkSync(journal); return; }
  if (current || !owned(trash)) throw new Error("refused attempt quarantine identity changed");
  fs.renameSync(trashPath, directory);
  if (!retainJournal) fs.unlinkSync(journal);
}

function claimPath(pipelineId: string) {
  return statePath("attempt-retirements", createHash("sha256").update(pipelineId).digest("hex") + ".json");
}

export function hasAttemptRetirementClaim(pipelineId: string) {
  return fs.existsSync(claimPath(pipelineId));
}

function cleared(claim: Claim, directory: string) {
  const binding = claim.bindings?.[directory];
  return retireEmptyAttemptJournal(directory, binding?.identity, binding?.parent);
}

function ownerProvenDead(owner: ProcessIdentity) {
  return owner && Number.isSafeInteger(owner.pid) && owner.pid > 0
    && (owner.startIdentity === null || typeof owner.startIdentity === "string" && owner.startIdentity.length > 0)
    && processIdentityProvenDead(owner);
}

/** Called by every pipeline writer under its existing state lease. Claim
 * admission uses that same lease, but no lease survives content removal. */
export function assertPipelineNotRetiring(pipelineId: string, revision: () => string) {
  const file = claimPath(pipelineId);
  if (!fs.existsSync(file)) return;
  const claim = JSON.parse(fs.readFileSync(file, "utf8")) as Claim;
  // The ledger may already have forgotten this root. Recover the gap
  // between the remover's last unlink and cancellation of its intent.
  if (ownerProvenDead(claim.owner) && claim.directories.every(directory => cleared(claim, directory))) {
    fs.unlinkSync(file); return;
  }
  if (claim.revision !== revision()) throw new Error("pipeline attempt retirement pending; retry after recovery");
}

/** The attempt-sweep admission is the sole owner of these claims, including
 * replay after a helper dies. Pending journals keep mutation admission fenced
 * while independent namespaces of this lane can still retire. */
export function admitAttemptRetirement(pipelineId: string, directory: string, revision: string, owner: ProcessIdentity): () => void {
  const file = claimPath(pipelineId);
  const directories: string[] = [];
  const bindings: Record<string, Binding> = {};
  if (fs.existsSync(file)) {
    const prior = JSON.parse(fs.readFileSync(file, "utf8")) as Claim;
    const dead = ownerProvenDead(prior.owner);
    const sameOwner = prior.owner && owner.startIdentity && sameRecordedProcessIdentity(owner, prior.owner);
    if (!dead && !sameOwner
      && !prior.directories.every(root => prior.bindings?.[root]?.admission === null))
      throw new Error("pipeline attempt retirement pending; retry after recovery");
    for (const root of prior.directories) {
      const binding = prior.bindings?.[root];
      // A later sweep may have finished a released quarantine. Only dead
      // owner recovery may cancel a journal that still exists here.
      if (dead && binding) binding.admission = null;
      if (root !== directory && (dead || binding?.admission === null)) {
        const pending = !dead && fs.lstatSync(attemptTempJournalPath(root), { throwIfNoEntry: false });
        if (!pending && cleared(prior, root)) continue;
      }
      directories.push(root);
      if (binding) bindings[root] = binding;
    }
  }
  const parent = attemptParentBinding(directory);
  const original = fs.lstatSync(directory, { throwIfNoEntry: false });
  const identity = original && `${original.dev}:${original.ino}`;
  const prior = bindings[directory];
  if (prior && (prior.parent !== parent || prior.identity && identity && prior.identity !== identity))
    throw new Error("pipeline attempt retirement pending; retry after recovery");
  if (!directories.includes(directory)) directories.push(directory);
  const admission = randomUUID();
  bindings[directory] = { admission, parent, identity: prior?.identity ?? identity };
  const claim = { directories, bindings, revision, owner };
  writeJsonDurably(file, claim);
  return () => {
    // Only this visit can cancel its own settled refusal (original restored
    // or never moved). A sibling's original still fences the next write.
    if (attemptParentBinding(directory) !== parent || !fs.existsSync(file)) return;
    const latest = JSON.parse(fs.readFileSync(file, "utf8")) as Claim;
    const binding = latest.bindings?.[directory];
    if (!binding || binding.admission !== admission) return;
    if (fs.lstatSync(attemptTempJournalPath(directory), { throwIfNoEntry: false })) {
      binding.admission = null;
      writeJsonDurably(file, latest);
      return;
    }
    const current = fs.lstatSync(directory, { throwIfNoEntry: false });
    if (current) {
      if (binding.identity && binding.identity !== `${current.dev}:${current.ino}`) return;
    } else if (!cleared(latest, directory)) return;
    latest.directories = latest.directories.filter(root => root !== directory);
    delete latest.bindings?.[directory];
    if (latest.directories.length) writeJsonDurably(file, latest);
    else fs.unlinkSync(file);
  };
}
