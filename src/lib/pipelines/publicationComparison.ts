import { boundedRepository } from "@/lib/forge/workLinks";
import { networkFailureIsTransient } from "@/lib/git/transientFailure";
import type { ExecPort, ExecResult } from "@/lib/workflows/provision";

export const PUBLICATION_COMPARISON_DIAGNOSTIC = "pre-push: publication comparison: ";
export const PUBLICATION_COMPARISON_UNAVAILABLE = "live pull request evidence is temporarily unavailable";
export const REMOTE_READ_TIMEOUT_MS = 5_000;

export function validBaseBranch(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/.test(value) &&
    !value.includes("..") && !value.includes("//") && !value.includes("@{") &&
    !value.endsWith("/") && !value.endsWith(".") && !value.endsWith(".lock");
}

export function exactBranchTips(stdout: string, refs: readonly string[]): Map<string, string> | null {
  const tips = new Map<string, string>();
  for (const row of stdout.trim().split("\n").filter(Boolean)) {
    const [sha, ref, extra] = row.trim().split(/\s+/);
    if (!sha || !ref || !/^[0-9a-f]{40}$/i.test(sha) || extra || !refs.includes(ref) || tips.has(ref)) return null;
    tips.set(ref, sha);
  }
  return tips;
}

export type PublicationPullRequest = { repository: string; pr: number | undefined; remote: string; branch: string };
export type PublicationBaseEvidence = { ref: string; sha: string };

function unavailable(result: ExecResult): boolean {
  return (result.signal === "SIGKILL" && !result.stderr) || result.code === 124 || result.code === 137
    || (result.code === null && result.stderr.startsWith("command timed out"))
    || networkFailureIsTransient(`${result.stderr}\n${result.stdout}`);
}

/** The PR identifies the repository and ref. Git supplies their live tips,
 * since the PR payload can report an older base SHA. */
export async function readPublicationPullRequestBase(cwd: string, target: PublicationPullRequest,
  remoteSha: string, exec: ExecPort): Promise<
    ({ ok: true } & PublicationBaseEvidence) | { ok: false; error: string; unavailable?: true }
  > {
  const refuse = (reason: string) => ({ ok: false as const, error: `publication refused because ${reason}` });
  const retry = { ok: false as const, error: PUBLICATION_COMPARISON_UNAVAILABLE, unavailable: true as const };
  const { repository, pr: number, remote, branch: destination } = target;
  if (!boundedRepository(repository) || !Number.isSafeInteger(number) || !number || number < 1) {
    return refuse("the delivery pull request is invalid");
  }
  const result = await exec("gh", ["api", "--hostname", "github.com", "--method", "GET", `repos/${repository}/pulls/${number}`],
    cwd, undefined, { timeoutMs: 10_000, maxOutputBytes: 1_048_576 });
  if (result.code !== 0) return unavailable(result) ? retry : refuse("the delivery pull request lookup failed");
  let pr: { number?: unknown; state?: unknown; base?: { ref?: unknown; repo?: { full_name?: unknown } };
    head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } } } | null;
  try { pr = JSON.parse(result.stdout); }
  catch { return refuse("the delivery pull request response is invalid"); }
  if (pr?.number !== number || pr.state !== "open") return refuse("the linked delivery pull request could not be verified as open");
  const sameRepository = (name: unknown) => typeof name === "string" && name.toLowerCase() === repository;
  if (!sameRepository(pr.base?.repo?.full_name)) return refuse("the pull request base repository does not match the delivery repository");
  if (!sameRepository(pr.head?.repo?.full_name) || typeof pr.head?.ref !== "string" || `refs/heads/${pr.head.ref}` !== destination
    || !remoteSha || pr.head?.sha !== remoteSha) return refuse("the pull request head does not match the observed publication destination");
  const branch = pr.base?.ref;
  if (typeof branch !== "string" || !validBaseBranch(branch) || `refs/heads/${branch}` === destination) {
    return refuse("the pull request base branch is invalid");
  }
  const ref = `refs/heads/${branch}`;
  const probe = await exec("git", ["ls-remote", "--heads", remote, destination, ref], cwd, undefined,
    { timeoutMs: REMOTE_READ_TIMEOUT_MS });
  if (probe.code !== 0) return unavailable(probe) ? retry : refuse("the live pull request base tip could not be verified");
  const tips = exactBranchTips(probe.stdout, [destination, ref]);
  const sha = tips?.get(ref);
  if (!sha) return refuse("the live pull request base tip could not be verified");
  if (tips?.get(destination) !== remoteSha) return refuse("the publication destination changed during pull request verification");
  return { ok: true, ref, sha };
}

export function publicationComparisonChanged(expected: PublicationBaseEvidence, current: PublicationBaseEvidence): boolean {
  return current.ref !== expected.ref || current.sha !== expected.sha;
}

export const PUBLICATION_COMPARISON_CHANGED = "publication refused because the live pull request base changed after attribution checks";
