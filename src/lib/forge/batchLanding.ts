import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GithubRunner } from "@/lib/monitor/githubEvidence";
import { githubReadDiagnostic } from "./githubReadFailure";
import { batchLandingRecord, type BatchMemberLanding } from "./batchLandingRecord";
import { realExec } from "@/lib/workflows/provision";

/** Replay the reviewed change onto the landing parent and compare trees,
 * then reverse-merge it from the base tree and compare the whole resulting
 * change. Already reverted hunks become no-ops and cannot pass.
 * Closed-PR hints may name a batch tip with companion changes; that mode
 * verifies the reviewed diff itself, leaving the native exact-patch rule intact.
 * Git writes only objects; the checkout, index and branch refs stay untouched. */
async function patchPresent(repoDir: string, head: string, landing: string, bases: string[], allowCompanions = false, fetchEnv: Partial<NodeJS.ProcessEnv> = {}): Promise<boolean> {
  if (![head, landing, ...bases].every((sha) => /^[0-9a-f]{40}$/i.test(sha))) return false;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "llv-batch-patch-"));
  const env = { GIT_NO_REPLACE_OBJECTS: "1", ...fetchEnv };
  const git = (args: string[]) => realExec("git", args, repoDir, env, { timeoutMs: 30_000 });
  const checked = async (args: string[]) => {
    const result = await git(args);
    if (result.code !== 0) throw new Error("batch landing Git evidence is unavailable");
    return result.stdout.trim();
  };
  try {
    const missing: string[] = [];
    for (const sha of new Set([head, landing, ...bases])) {
      if ((await git(["cat-file", "-e", `${sha}^{commit}`])).code !== 0) missing.push(sha);
    }
    if (missing.length) await checked(["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "origin", ...missing]);
    const parents = (await checked(["rev-list", "--parents", "-n", "1", landing])).split(" ");
    if (allowCompanions ? parents.length < 2 : parents.length !== 2) return false;
    const firstParent = parents[1]!;
    // A merge commit may already contain the reviewed head through another parent.
    const fork = await checked(["merge-base", allowCompanions && parents.length === 2 ? landing : firstParent, head]);
    // Git's three-way replay preserves which occurrence was reviewed while
    // incorporating nearby edits and line shifts from the landing parent.
    const replayed = await git(["-c", "merge.renames=false", "merge-tree", "--write-tree", "--no-messages", `--merge-base=${fork}`, allowCompanions ? landing : firstParent, head]);
    if (replayed.code !== 0 || replayed.stdout.trim() !== await checked(["rev-parse", `${landing}^{tree}`])) return false;
    const patch = async (from: string, to: string, name: string) => {
      const file = path.join(scratch, name);
      await checked(["diff", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color",
        "--no-indent-heuristic", "--ignore-submodules=none", "--binary", "--full-index", "--unified=0", `--output=${file}`, from, to, "--"]);
      return { file, signature: fs.readFileSync(file, "latin1").split("\n")
        .filter((line) => !line.startsWith("index "))
        .map((line) => line.replace(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/, "@@")).join("\n") };
    };
    const reverseBase = allowCompanions ? head : landing;
    const reverseParent = allowCompanions ? fork : firstParent;
    const expectedReverse = await patch(reverseBase, reverseParent, "expected-reverse.diff");
    if (!expectedReverse.signature.trim()) return false;
    for (const base of new Set(bases)) {
      const reversed = await git(["-c", "merge.renames=false", "merge-tree", "--write-tree", "--no-messages", `--merge-base=${reverseBase}`, base, reverseParent]);
      if (reversed.code !== 0) return false;
      const tree = reversed.stdout.trim();
      if (!/^[0-9a-f]{40}$/i.test(tree)
        || (await patch(base, tree, "current-reverse.diff")).signature !== expectedReverse.signature) return false;
    }
    return true;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function projectLandingComment(repository: string, number: number, base: string, run: GithubRunner): Promise<BatchMemberLanding | null> {
  const owner = repository.split("/")[0]!.toLowerCase();
  const raw = await run(["api", `repos/${repository}/issues/${number}/comments?per_page=100`, "--paginate", "--jq",
    '.[] | select(.body | startswith("Landed on ")) | {body, author: .user.login} | @json']);
  for (const line of raw.split("\n").reverse()) {
    if (!line.trim()) continue;
    const receipt = JSON.parse(line);
    if (typeof receipt?.author !== "string" || receipt.author.toLowerCase() !== owner || typeof receipt.body !== "string") continue;
    const match = /^Landed on (\S+) as ([0-9a-f]{40}) through #([1-9]\d*)\.?(?: (https:\/\/\S+))?$/i.exec(receipt.body.trim());
    if (!match || match[1] !== base || match[4] && match[4].toLowerCase() !== `https://github.com/${repository}/pull/${match[3]}`.toLowerCase()) continue;
    const batch = Number(match[3]);
    if (Number.isSafeInteger(batch) && batch !== number) return { commit: match[2]!.toLowerCase(), batch };
  }
  return null;
}

/** The run record identifies the individual rebased commit. Once retention
 * removes it, only the repository owner's original landing comment can
 * substitute. Both sources still require live forge ancestry evidence. */
export async function readBatchLanding(repository: string, number: number, base: string,
  reviewed: { head: string; repoDir: string; requireReviewedPatch?: boolean }, run: GithubRunner): Promise<{ commit: string; mergedAt: string | null } | null> {
  const record = await batchLandingRecord(reviewed.repoDir, repository, number, reviewed.head, base);
  const receipt = record ?? await projectLandingComment(repository, number, base, run);
  if (!receipt) return null;
  const { commit } = receipt;
  try {
    const batch = JSON.parse(await run(["pr", "view", String(receipt.batch), "--repo", repository, "--json", "state,baseRefName,mergeCommit,mergedAt"])) as {
      state?: string; baseRefName?: string; mergeCommit?: { oid?: string }; mergedAt?: string;
    };
    const tip = batch.mergeCommit?.oid;
    if (batch.state !== "MERGED" || batch.baseRefName !== base || !tip || !/^[0-9a-f]{40}$/i.test(tip)) return null;
    const ancestor = async (sha: string, target: string): Promise<boolean> => {
      if (sha === target) return true;
      const comparison = JSON.parse(await run(["api", `repos/${repository}/compare/${sha}...${encodeURIComponent(target)}`, "--jq", "{status, merge_base_commit: {sha: .merge_base_commit.sha}}"]));
      return (comparison.status === "ahead" || comparison.status === "identical") && comparison.merge_base_commit?.sha === sha;
    };
    const baseRead = ["api", `repos/${repository}/branches/${encodeURIComponent(base)}`, "--jq", ".commit.sha"];
    const baseTip = (await run(baseRead)).trim();
    if (!/^[0-9a-f]{40}$/i.test(baseTip)) throw new Error("batch landing base tip is unavailable");
    if (!await ancestor(commit, tip) || !await ancestor(tip, baseTip)) return null;
    // A member row already binds the head. For a reviewed lane using a
    // comment, verify the patch at the historical landing commit.
    if (!record && reviewed.requireReviewedPatch !== false && !await patchPresent(reviewed.repoDir, reviewed.head, commit, [commit])) return null;
    return (await run(baseRead)).trim() === baseTip ? { commit, mergedAt: batch.mergedAt ?? null } : null;
  } catch (error) {
    if (githubReadDiagnostic(error).cause === "not-found") return null;
    throw error;
  }
}

export type CarriedBranchLanding = { state: "waiting"; batch?: number; commit?: string; after?: string; unproven?: true }
  | { state: "landed"; batch: number; mergedAt: string; commit: string };

type Carrier = {
  number?: number; state?: string; merged_at?: string | null; merge_commit_sha?: string | null;
  base?: { ref?: string };
};
export type CarriedLandingHint = { commit?: string; after?: string; carrier?: Carrier };

/** Verify the reviewed patch in the carrier merge and at the current base tip.
 * The work merge supplies a commit for an associated carrier. A locally
 * squashed work PR supplies commit hints in comments. Contents reads use a
 * separate App permission. */
export async function readCarriedBranchLanding(repository: string, number: number, base: string,
  reviewed: { head: string; repoDir: string } & CarriedLandingHint, issueRead: GithubRunner, contentsRead: GithubRunner,
  fetchEnv: Partial<NodeJS.ProcessEnv> = {}): Promise<CarriedBranchLanding> {
  if (!/^[0-9a-f]{40}$/i.test(reviewed.head)) throw new Error("Reviewed batch head is unavailable");
  if (typeof base !== "string" || !base) throw new Error("Batch default branch is unavailable");
  const preferred = reviewed.commit && /^[0-9a-f]{40}$/i.test(reviewed.commit) ? reviewed.commit.toLowerCase() : undefined;
  if (reviewed.carrier && !preferred) throw new Error("Batch work merge commit is invalid");
  let all: string[] = [];
  if (!reviewed.carrier) {
    const raw = await issueRead(["api", `repos/${repository}/issues/${number}/comments?per_page=100`, "--paginate", "--jq", ".[] | {body} | @json"]);
    const comments = raw.split("\n").filter(line => line.trim()).map(line => JSON.parse(line) as { body?: unknown });
    all = [...new Set(comments.reverse().flatMap(comment => {
      if (typeof comment.body !== "string") return [];
      return [...comment.body.matchAll(/\b[0-9a-f]{40}\b/gi)].map(match => match[0].toLowerCase());
    }))];
  }
  const cursor = reviewed.after ? all.indexOf(reviewed.after) + 1 : 0;
  const start = cursor >= all.length ? 0 : cursor;
  const page = all.slice(start, start + (preferred ? 4 : 5));
  const candidates = [...new Set([...(preferred ? [preferred] : []), ...page])];
  const after = start + page.length < all.length ? page.at(-1) : undefined;
  const baseTip = async () => {
    const value = (await contentsRead(["api", `repos/${repository}/branches/${encodeURIComponent(base)}`, "--jq", ".commit.sha"])).trim();
    if (!/^[0-9a-f]{40}$/i.test(value)) throw new Error("Batch default tip is unavailable");
    return value;
  };
  const ancestor = async (sha: string, target: string) => {
    if (sha === target) return true;
    const value = JSON.parse(await contentsRead(["api", `repos/${repository}/compare/${sha}...${target}?per_page=1`, "--jq", "{status, merge_base_commit:{sha:.merge_base_commit.sha}}"]));
    return ["ahead", "identical"].includes(value.status) && value.merge_base_commit?.sha === sha;
  };
  if (!candidates.length) return { state: "waiting" };
  // Establish App read authority before Git may fetch a missing object.
  const current = await baseTip();
  let waitingBatch: number | undefined;
  let provenCommit: string | undefined;
  let unproven = false;
  let openCarrier: { batch: number; commit: string } | undefined;
  for (const commit of candidates) {
    // Arbitrary comments can contain nonexistent or unrelated commit ids.
    // Establish a carrier before fetching Git objects for a hint.
    let carriers: Carrier[] = reviewed.carrier ? [reviewed.carrier] : [];
    if (!reviewed.carrier) {
      try { carriers = JSON.parse(await issueRead(["api", `repos/${repository}/commits/${commit}/pulls?per_page=100`])); }
      catch (error) {
        if (/\b404\b/.test(String((error as { stderr?: unknown })?.stderr ?? error))) continue;
        throw error;
      }
    }
    if (!Array.isArray(carriers)) throw new Error("Batch carrier list is unavailable");
    if (!carriers.some(carrier => carrier.number !== number && carrier.base?.ref === base
      && (carrier.state === "open" || carrier.merged_at))) continue;
    if (!await patchPresent(reviewed.repoDir, reviewed.head, commit, [commit], true, fetchEnv)) continue;
    provenCommit ??= commit;
    for (const carrier of carriers) {
      const batch = carrier.number;
      if (typeof batch !== "number" || !Number.isSafeInteger(batch) || batch <= 0 || batch === number
        || carrier.base?.ref !== base) continue;
      if (!carrier.merged_at) {
        if (carrier.state === "open") openCarrier ??= { batch, commit };
        continue;
      }
      const tip = carrier.merge_commit_sha;
      if (carrier.state !== "closed" || !Number.isFinite(Date.parse(carrier.merged_at)) || !tip || !/^[0-9a-f]{40}$/i.test(tip)) throw new Error("Batch carrier is invalid");
      unproven = true;
      waitingBatch = batch; provenCommit = commit;
      if (await ancestor(commit, tip) && await ancestor(tip, current)
        && await patchPresent(reviewed.repoDir, reviewed.head, commit, [tip, current], true, fetchEnv)
        && await baseTip() === current) return { state: "landed", batch, mergedAt: carrier.merged_at, commit };
    }
  }
  if (openCarrier) return { state: "waiting", ...openCarrier, ...(after ? { after } : {}) };
  return { state: "waiting", ...(waitingBatch ? { batch: waitingBatch } : {}), ...(provenCommit ? { commit: provenCommit } : {}), ...(after ? { after } : {}), ...(unproven ? { unproven: true } : {}) };
}
