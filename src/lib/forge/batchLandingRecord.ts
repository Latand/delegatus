import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { readWorktreeProvenance } from "@/lib/pipelines/worktreeProvenance";
import { realExec } from "@/lib/workflows/provision";

export type BatchMemberLanding = { batch: number; commit: string };

const BATCH_RUN_BRANCH = /^(?:batch|merge-batch)\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** The merger keeps its private run record beside its registered checkout.
 * Only its own checkout and a final row for this repository, PR and head
 * can supply a landing. Retention may already have removed the run. */
export async function batchLandingRecord(repoDir: string, repository: string, number: number, head: string, base: string): Promise<BatchMemberLanding | null> {
  const listing = await realExec("git", ["for-each-ref", "--format=%(refname:lstrip=2)%00%(worktreepath)%00",
    "refs/heads/batch/", "refs/heads/merge-batch/"], repoDir, undefined, { timeoutMs: 5_000 });
  if (listing.code !== 0) return null;
  for (const entry of listing.stdout.split("\0\n")) {
    const [branch, work] = entry.split("\0");
    if (!branch || !BATCH_RUN_BRANCH.test(branch) || !work || path.basename(work) !== "checkout") continue;
    const owner = readWorktreeProvenance(work);
    if (owner?.creator !== "merge-batch" || owner.id !== branch) continue;
    const file = path.join(path.dirname(path.dirname(work)), "merge-batch.json");
    try {
      const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await fd.stat();
        if (!stat.isFile() || stat.size > 16 * 1024 * 1024) continue;
        const state = JSON.parse(await fd.readFile("utf8"));
        const batch = state?.batch?.number;
        if (![1, 3].includes(state?.version) || state.landed !== true || state.branch !== branch || state.work !== work
          || !Number.isSafeInteger(batch) || batch <= 0 || batch === number
          || state.batch.url?.toLowerCase() !== `https://github.com/${repository}/pull/${batch}`.toLowerCase()
          || !Array.isArray(state.rows)) continue;
        for (const row of state.rows) {
          if (row?.number === number && row.status === "merged" && row.head === head && row.view?.baseRefName === base
            && typeof row.commit === "string" && /^[0-9a-f]{40}$/.test(row.commit)) return { batch, commit: row.commit };
        }
      } finally { await fd.close(); }
    } catch { /* A missing or unreadable local record leaves the forge receipt path. */ }
  }
  return null;
}
