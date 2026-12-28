import fs from "node:fs";
import path from "node:path";
import type { ExecPort } from "@/lib/workflows/provision";
import { publishNoReplace } from "./dependencyScratch";
import { recordWorktreeProvenance, worktreeRegistration } from "./worktreeProvenance";
import type { Pipeline } from "./types";

/** An occupied directory alone cannot authorize dependency setup. Route
 * ambiguous checkouts through Git verification before touching their files. */
export function laneCheckoutPresent(directory: string, lane: Pick<Pipeline, "branch" | "delivery" | "repoDir">): boolean {
  try {
    if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return false;
    const link = worktreeRegistration(directory);
    if (!link) return false;
    const registrations = path.join(lane.repoDir, ".git", "worktrees");
    if (path.dirname(fs.realpathSync(link.admin)) !== fs.realpathSync(registrations)) return false;
    const head = fs.readFileSync(path.join(link.admin, "HEAD"), "utf8").trim();
    return head === `ref: refs/heads/${lane.branch}`
      || (lane.delivery?.disposition === "owner" && head === `ref: ${lane.delivery.target.branch}`);
  } catch { return false; }
}

/** Verify a returned checkout or explain what must be restored, preserving
 * the local branch tip and every other checkout's data. */
export async function restoreMissingLaneWorktree(
  lane: Pick<Pipeline, "id" | "repoDir" | "worktreeDir" | "branch">,
  exec: ExecPort,
  assertCurrent: () => void,
  signal: AbortSignal,
): Promise<void> {
  const prefix = `lane worktree is missing at ${lane.worktreeDir}`;
  const missing = () => !fs.lstatSync(lane.worktreeDir, { throwIfNoEntry: false });
  const deadline = performance.now() + 60_000;
  const ownPath = path.join(fs.realpathSync(path.dirname(lane.worktreeDir)), path.basename(lane.worktreeDir));
  const ref = `refs/heads/${lane.branch}`;
  const directoryOf = (fields: string[]) => fields.find(field => field.startsWith("worktree "))?.slice(9);
  const inspectRegistrations = (output: string, staging?: string) => {
    const registrations = output.split("\0\0").filter(Boolean).map(record => record.split("\0"));
    const holder = registrations.find(fields => fields.includes(`branch ${ref}`)
      && directoryOf(fields) !== undefined && path.resolve(directoryOf(fields)!) !== ownPath && directoryOf(fields) !== staging);
    if (holder) throw new Error(`${prefix}; branch ${lane.branch} is held by ${directoryOf(holder)}; release the branch from that worktree or correct the lane directory, then retry the stage`);
    const registration = registrations.find(fields => directoryOf(fields) !== undefined && path.resolve(directoryOf(fields)!) === ownPath);
    if (registration?.some(field => field === "locked" || field.startsWith("locked ")))
      throw new Error(`${prefix}; its worktree registration is locked; resolve the lock and retry the stage`);
    if (registration) {
      const registeredBranch = registration.find(field => field.startsWith("branch "))?.slice(7);
      if (registeredBranch !== ref) {
        const owner = registeredBranch ?? "detached HEAD";
        throw new Error(`${prefix}; its worktree registration belongs to ${owner}; restore its checkout or correct the lane directory, then retry the stage`);
      }
    }
    if (staging && !registrations.some(fields => directoryOf(fields) === staging && fields.includes(`branch ${ref}`)
      && fields.includes(`HEAD ${head}`) && !fields.some(field => field === "locked" || field.startsWith("locked "))))
      throw new Error(`${prefix}; temporary checkout changed during recovery; inspect the branch and retry the stage`);
    return registration;
  };
  const gitCommonDir = async (directory: string) => {
    const result = await git(["-C", directory, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (result.code !== 0) return null;
    try { return await fs.promises.realpath(result.stdout.trim()); } catch { return null; }
  };
  const git = async (args: string[]) => {
    assertCurrent();
    const remaining = deadline - performance.now();
    if (signal.aborted || remaining <= 0) throw new Error(`${prefix}; checkout recovery was interrupted; retry the stage`);
    const result = await exec("git", args, lane.repoDir, undefined, { signal, timeoutMs: Math.ceil(remaining) });
    assertCurrent();
    return result;
  };
  const verifyAppeared = async (head: string, ref: string, expectedCommonDir: string) => {
    const initial = fs.lstatSync(lane.worktreeDir, { throwIfNoEntry: false });
    if (!initial || initial.isSymbolicLink()) return false;
    const appearedHead = await git(["-C", lane.worktreeDir, "rev-parse", "--verify", "HEAD"]);
    if (appearedHead.code !== 0 || appearedHead.stdout.trim() !== head) return false;
    const afterHead = fs.lstatSync(lane.worktreeDir, { throwIfNoEntry: false });
    if (!afterHead || afterHead.isSymbolicLink() || afterHead.dev !== initial.dev || afterHead.ino !== initial.ino) return false;
    const appearedBranch = await git(["-C", lane.worktreeDir, "symbolic-ref", "--quiet", "HEAD"]);
    if (appearedBranch.code !== 0 || appearedBranch.stdout.trim() !== ref) return false;
    const appearedCommonDir = await gitCommonDir(lane.worktreeDir);
    if (appearedCommonDir !== expectedCommonDir) return false;
    const listing = await git(["worktree", "list", "--porcelain", "-z"]);
    if (listing.code !== 0) throw new Error(`${prefix}; registered worktrees cannot be read; restore repository access, then retry the stage`);
    // A matching HEAD and common git directory can belong to a peer checkout
    // reached through a symlink. Accept only the lane's own registered path,
    // after refreshing locks and branch holders at this successful return.
    const registration = inspectRegistrations(listing.stdout);
    if (!registration || directoryOf(registration) !== ownPath || !worktreeRegistration(ownPath)) return false;
    const final = fs.lstatSync(lane.worktreeDir, { throwIfNoEntry: false });
    if (!final || final.isSymbolicLink() || final.dev !== initial.dev || final.ino !== initial.ino) return false;
    return true;
  };
  assertCurrent();
  const repositoryCommonDir = await gitCommonDir(lane.repoDir);
  if (!repositoryCommonDir) throw new Error(`${prefix}; repository identity could not be verified; restore repository access, then retry the stage`);
  if (!missing()) {
    const branchNow = await git(["rev-parse", "--verify", `refs/heads/${lane.branch}^{commit}`]);
    if (branchNow.code === 0 && await verifyAppeared(branchNow.stdout.trim(), `refs/heads/${lane.branch}`, repositoryCommonDir)) return;
    throw new Error(`${prefix}; a checkout appeared during recovery and could not be verified on ${lane.branch}; inspect it and retry the stage`);
  }
  const branch = await git(["rev-parse", "--verify", `${ref}^{commit}`]);
  if (!missing()) {
    if (branch.code === 0 && await verifyAppeared(branch.stdout.trim(), ref, repositoryCommonDir)) return;
    throw new Error(`${prefix}; a checkout appeared during recovery and could not be verified on ${lane.branch}; inspect it and retry the stage`);
  }
  if (branch.code !== 0) throw new Error(`${prefix}; local branch ${lane.branch} cannot be read; restore the local branch in the repository, then retry the stage`);
  const head = branch.stdout.trim();
  const current = await git(["rev-parse", "--verify", `${ref}^{commit}`]);
  if (!missing()) {
    if (current.code === 0 && current.stdout.trim() === head
      && await verifyAppeared(head, ref, repositoryCommonDir)) return;
    throw new Error(`${prefix}; a checkout appeared during recovery and could not be verified on ${lane.branch}; inspect it and retry the stage`);
  }
  if (current.code !== 0 || current.stdout.trim() !== head)
    throw new Error(`${prefix}; local branch ${lane.branch} changed during recovery; check the branch and retry the stage`);
  // Refresh ownership after every ref read, including for a returned checkout.
  const listing = await git(["worktree", "list", "--porcelain", "-z"]);
  if (listing.code !== 0) throw new Error(`${prefix}; registered worktrees cannot be read; restore repository access, then retry the stage`);
  const registration = inspectRegistrations(listing.stdout);
  if (!missing()) {
    if (await verifyAppeared(head, ref, repositoryCommonDir)) return;
    throw new Error(`${prefix}; a checkout appeared during recovery and could not be verified on ${lane.branch}; inspect it and retry the stage`);
  }
  const registered = `${prefix}; its worktree registration is still present; restore the registered checkout or correct the lane directory, then retry the stage`;
  if (registration) throw new Error(registered);

  // Native add can truncate a peer's .git even after a successful preflight.
  // Check out the actual local branch in a private sibling. Only an exclusive
  // rename may make it visible at the recorded path, even if a peer is empty.
  const staging = fs.mkdtempSync(path.join(path.dirname(ownPath), ".lane-recovery-"));
  const initial = fs.lstatSync(staging);
  const ownsStaging = () => {
    const stat = fs.lstatSync(staging, { throwIfNoEntry: false });
    return stat?.dev === initial.dev && stat.ino === initial.ino;
  };
  let published = false;
  try {
    const added = await git(["worktree", "add", "--", staging, lane.branch]);
    if (added.code !== 0) throw new Error(`${prefix}; cannot check out ${lane.branch}: ${added.stderr.trim()}; inspect the branch and retry the stage`);
    const fresh = await git(["worktree", "list", "--porcelain", "-z"]);
    if (fresh.code !== 0) throw new Error(`${prefix}; registered worktrees cannot be read; restore repository access, then retry the stage`);
    if (inspectRegistrations(fresh.stdout, staging)) throw new Error(registered);
    const link = worktreeRegistration(staging);
    if (!ownsStaging() || !link || path.dirname(fs.realpathSync(link.admin)) !== path.join(repositoryCommonDir, "worktrees"))
      throw new Error(`${prefix}; temporary checkout identity changed; inspect the branch and retry the stage`);

    // The sibling move preserves even a relative .git pointer. Update only
    // this registration's reverse pointer. A repository-wide repair could
    // rewrite other owners' temporarily unavailable checkouts.
    const backlink = path.join(link.admin, "gitdir");
    const next = path.join(ownPath, ".git");
    const pending = backlink + ".lock";
    fs.writeFileSync(pending, (path.isAbsolute(link.gitdir) ? next : path.relative(link.admin, next)) + "\n", { flag: "wx" });
    try {
      assertCurrent();
      if (!publishNoReplace(staging, ownPath))
        throw new Error(`${prefix}; automatic reconstruction cannot safely reserve this path; inspect the directory or restore the checkout from that branch, then retry the stage`);
      published = true;
      fs.renameSync(pending, backlink);
    } finally {
      if (!published) fs.unlinkSync(pending);
    }
    if (!await verifyAppeared(head, ref, repositoryCommonDir))
      throw new Error(`${prefix}; rebuilt checkout could not be verified on ${lane.branch}; inspect it and retry the stage`);
    recordWorktreeProvenance(ownPath, { creator: "pipeline", id: lane.id });
  } finally {
    if (!published && ownsStaging()) {
      // Cancellation also releases our temporary branch claim. Never force
      // removal of a checkout that acquired edits during preparation.
      if (worktreeRegistration(staging))
        await exec("git", ["worktree", "remove", "--", staging], lane.repoDir, undefined, { timeoutMs: 10_000 });
      else try { fs.rmdirSync(staging); } catch { /* preserve unexpected contents */ }
    }
  }
}
