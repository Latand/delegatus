import { execFile, spawn } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { statePath } from "@/lib/configDir";
import { isReviewStage } from "@/lib/forge/autoMerge";
import { githubRepositoryOfRemote } from "@/lib/forge/workLinks";
import { canonicalOrchestratorProject } from "@/lib/orchestrator/seats";
import { latestOperationalStageAttempt } from "@/lib/pipelines/attemptSelection";
import type { Pipeline } from "@/lib/pipelines/types";
import { ReleaseForgeUnavailable } from "./run";

const exec = promisify(execFile);
const maxBuffer = 4 * 1024 * 1024;
const commitSha = /^[a-f0-9]{40}$/;

export type MergedReleasePr = {
  commit: string;
  pr: number;
  head?: string;
  branch?: string;
  body?: string;
  sameRepository: boolean;
};

export async function releasePrIsAncestor(git: (...args: string[]) => Promise<string>, ancestor: string, descendant: string): Promise<boolean> {
  try { await git("merge-base", "--is-ancestor", ancestor, descendant); return true; }
  catch (error) {
    if ((error as { code?: number })?.code === 1) return false;
    throw new ReleaseForgeUnavailable(error);
  }
}

async function bodyMatchesReleaseCut(body: string, cut: string, git: (...args: string[]) => Promise<string>): Promise<boolean> {
  const fields = [...body.matchAll(/^Release-Cut:[ \t]*(.*)$/gim)].map(match => match[1]!.trim().toLowerCase());
  // Older release PRs named the production cut in prose, sometimes abbreviated.
  const prose = [...body.matchAll(/\bproduction cut `?([a-f0-9]{10,40})\b/gi)].map(match => match[1]!.toLowerCase());
  const declaredCuts = [...new Set([...fields, ...prose])];
  if (!declaredCuts.length || declaredCuts.some(sha => !/^[a-f0-9]{10,40}$/.test(sha) || !cut.startsWith(sha))) return false;
  for (const sha of declaredCuts) {
    if (sha === cut) continue;
    try {
      if (await git("rev-parse", "--verify", `${sha}^{commit}`) !== cut) return false;
    } catch (error) { throw new ReleaseForgeUnavailable(error); }
  }
  return true;
}

export async function proveReleasePrIdentity(repo: string, pr: MergedReleasePr, cut: string, project: string,
  preparation: Pipeline, owner: Pipeline, git: (...args: string[]) => Promise<string>): Promise<string | null> {
  const targetsPr = (target: NonNullable<Pipeline["delivery"]>["target"]) =>
    canonicalOrchestratorProject(target.repository) === project
      && githubRepositoryOfRemote(target.remote)?.toLowerCase() === repo.toLowerCase() && target.branch === `refs/heads/${pr.branch}`
      && (target.pr == null || target.pr === pr.pr) && !target.prRepository;
  const delivery = owner.delivery;
  const terminalOwner = owner.state === "completed" || (owner.id === preparation.id && owner.state === "closed");
  if (!pr.sameRepository || typeof pr.branch !== "string" || !pr.branch || typeof pr.body !== "string"
    || !pr.head || !commitSha.test(pr.head) || !preparation.delivery || !targetsPr(preparation.delivery.target)
    || !delivery || !targetsPr(delivery.target) || delivery.disposition !== "owner" || delivery.ownerId !== owner.id
    || delivery.active || !terminalOwner) return null;
  if (!await bodyMatchesReleaseCut(pr.body, cut, git)) return null;
  return await releasePrIsAncestor(git, cut, pr.commit) ? pr.head : null;
}

async function releasePatchId(repoDir: string, base: string, head: string, signal: AbortSignal): Promise<string | null> {
  const diff = spawn("git", ["--no-replace-objects", "diff", "--binary", "--full-index", "--no-renames",
    "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--ignore-submodules=none",
    "--src-prefix=a/", "--dst-prefix=b/", "--unified=0", base, head, "--"],
    { cwd: repoDir, stdio: ["ignore", "pipe", "ignore"], signal });
  const diffExit = new Promise<number | null>(resolve => {
    diff.on("error", () => {});
    diff.on("close", resolve);
  });
  const hash = exec("git", ["patch-id", "--verbatim"], { cwd: repoDir, signal, maxBuffer });
  const [exit, copied, result] = await Promise.allSettled([diffExit, pipeline(diff.stdout, hash.child.stdin!, { signal }), hash]);
  if (exit.status !== "fulfilled" || exit.value !== 0 || copied.status !== "fulfilled" || result.status !== "fulfilled") return null;
  const id = result.value.stdout.split(" ")[0] ?? "";
  return commitSha.test(id) ? id : null;
}

/** A successor can refresh the pictures or just carry the original capture forward. */
export async function releaseCapturePipeline(repoDir: string, commit: string, preparationId: string, ownerId: string) {
  if (preparationId === ownerId) return preparationId;
  const record = await exec("git", ["--no-replace-objects", "show", `${commit}:docs/media/readme/capture-run.json`],
    { cwd: repoDir, timeout: 30_000, maxBuffer, encoding: "buffer" }).then(result => result.stdout, () => null);
  if (!record) return;
  let runId: unknown;
  try { runId = JSON.parse(record.toString()).runId; } catch { return; }
  if (typeof runId !== "string" || !/^llv-readme-[a-zA-Z0-9_-]+$/.test(runId)) return;
  for (const id of [ownerId, preparationId]) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) continue;
    const file = statePath("evidence", id, "readme", `${runId}.json`);
    try {
      const stat = await lstat(file);
      if (stat.isFile() && stat.nlink === 1 && stat.size === record.length && record.equals(await readFile(file))) return id;
    } catch { /* Missing evidence leaves the publisher to locate the original before preflight. */ }
  }
}

export function passedReleaseReview(lane: Pipeline) {
  for (const stage of lane.stages) {
    if (!isReviewStage(lane, stage)) continue;
    const review = latestOperationalStageAttempt(lane, stage.id);
    if (review?.state !== "passed") continue;
    const head = review.reviewHeadSha ?? review.outputBaseHead ?? review.report?.provenance.head;
    if (head === lane.lastPassedCommit) return head;
  }
  return null;
}

export async function proveForgeRelease(repoDir: string, repo: string, main: string, pr: MergedReleasePr, cut: string,
  project: string, preparation: Pipeline, lane: Pipeline): Promise<boolean> {
  const reviewed = passedReleaseReview(lane);
  // A fix-only owner supplies its completed head. The publisher still
  // independently reviews the integrated commit before it can tag.
  const fixOnlySuccessor = lane.id !== preparation.id && lane.stages.length === 1 && lane.stages[0]?.id === "fix";
  const reviewedHead = reviewed ?? (fixOnlySuccessor ? lane.lastPassedCommit : null);
  if (!reviewedHead || !commitSha.test(reviewedHead)) return false;

  const signal = AbortSignal.timeout(30_000);
  const git = async (...args: string[]) => (await exec("git", ["--no-replace-objects", ...args], { cwd: repoDir, signal, maxBuffer })).stdout.trim();
  try {
    const head = await proveReleasePrIdentity(repo, pr, cut, project, preparation, lane, git);
    if (!head || !await releasePrIsAncestor(git, pr.commit, main)) return false;
    const differentHeads = [...new Set([reviewedHead, head])].filter(head => head !== pr.commit);
    if (!differentHeads.length) return true;
    const tree = await git("rev-parse", `${pr.commit}^{tree}`);
    // Bind proof to the commits GitHub integrated for this PR. A squash has
    // one landing commit, whose first parent is its only valid base. A rebase
    // preserves the reviewed first-parent commit count at the tip. Searching
    // every earlier main suffix lets an unrelated commit masquerade as part
    // of this PR's landing.
    const reviewedBase = await git("merge-base", cut, reviewedHead);
    const reviewedCount = Number(await git("rev-list", "--first-parent", "--count", `${reviewedBase}..${reviewedHead}`));
    const landingBases = new Set<string>([await git("rev-parse", `${pr.commit}^1`)]);
    if (reviewedCount > 1) {
      const rebaseBase = await git("rev-parse", `${pr.commit}~${reviewedCount}`);
      landingBases.add(rebaseBase);
    }
    for (const head of differentHeads) {
      try { await git("cat-file", "-e", `${head}^{commit}`); }
      catch { await git("fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "origin", head); }
      await git("merge-base", "--is-ancestor", cut, head);
    }
    let rangeMatched = false;
    for (const base of landingBases) {
      try { await git("merge-base", "--is-ancestor", cut, base); }
      catch { continue; }
      const landedPatch = await releasePatchId(repoDir, base, pr.commit, signal);
      if (!landedPatch) continue;
      let allHeadsMatch = true;
      for (const head of differentHeads) {
        const headBase = await git("merge-base", base, head);
        const reviewedPatch = await releasePatchId(repoDir, headBase, head, signal);
        if (!reviewedPatch || landedPatch !== reviewedPatch
          || await git("merge-tree", "--write-tree", "--no-messages", base, head) !== tree) {
          allHeadsMatch = false;
          break;
        }
      }
      if (allHeadsMatch) { rangeMatched = true; break; }
    }
    if (!rangeMatched) return false;
    return true;
  } catch (error) {
    if (error instanceof ReleaseForgeUnavailable) throw error;
    return false;
  }
}
