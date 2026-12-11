import { randomUUID } from "node:crypto";
import { boundedRepository, githubRepositoryOfRemote } from "@/lib/forge/workLinks";
import { appendGitConfigOverride } from "@/lib/git/commandConfig";
import { networkFailureIsTransient } from "@/lib/git/transientFailure";
import { runGithubCliRead } from "@/lib/forge/githubCli";
import { findAgentBinary } from "../../../bin/agent-binaries.mjs";
import { githubRunner, type GithubRunner } from "@/lib/monitor/githubEvidence";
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

function unavailable(result: Partial<ExecResult>): boolean {
  const { stdout = "", stderr = "" } = result;
  return (result.signal === "SIGKILL" && !stderr) || result.code === 124 || result.code === 137
    || (result.code === null && stderr.startsWith("command timed out"))
    || networkFailureIsTransient(`${stderr}\n${stdout}`);
}

const refuse = (reason: string) => ({ ok: false as const, error: `publication refused because ${reason}` });
const retry = { ok: false as const, error: PUBLICATION_COMPARISON_UNAVAILABLE, unavailable: true as const };

type PullRequestRefResult = { ok: true; ref: string } | { ok: false; error: string; unavailable?: true };

async function readPullRequestRef(run: GithubRunner, repository: string, number: number, destination: string, remoteSha: string): Promise<PullRequestRefResult> {
  let raw: string;
  try {
    // The repository-qualified endpoint is also how githubRunner selects the
    // credential for this read.
    raw = await run(["api", `repos/${repository}/pulls/${number}`, "--hostname", "github.com", "--method", "GET"]);
  } catch (error) {
    return error instanceof Error && unavailable(error as Partial<ExecResult>)
      ? retry : refuse("the delivery pull request lookup failed");
  }
  let pr: { number?: unknown; state?: unknown; base?: { ref?: unknown; repo?: { full_name?: unknown } };
    head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } } } | null;
  try { pr = JSON.parse(raw); }
  catch { return refuse("the delivery pull request response is invalid"); }
  if (pr?.number !== number || pr.state !== "open") return refuse("the linked delivery pull request could not be verified as open");
  const sameRepository = (name: unknown) => typeof name === "string" && name.toLowerCase() === repository;
  if (!sameRepository(pr.base?.repo?.full_name)) return refuse("the pull request base repository does not match the delivery repository");
  if (!sameRepository(pr.head?.repo?.full_name) || typeof pr.head?.ref !== "string" || `refs/heads/${pr.head.ref}` !== destination
    || !remoteSha || pr.head?.sha !== remoteSha) return refuse("the pull request head does not match the observed publication destination");
  const branch = pr.base?.ref;
  if (typeof branch !== "string" || branch.includes("\0")) return refuse("the pull request base branch is invalid");
  return { ok: true as const, ref: `refs/heads/${branch}` };
}

/** The PR identifies the repository and ref. Git supplies their live tips,
 * since the PR payload can report an older base SHA. */
export async function readPublicationPullRequestBase(cwd: string, target: PublicationPullRequest,
  remoteSha: string, exec: ExecPort,
  { platform = process.platform, findBinary = findAgentBinary }: { platform?: NodeJS.Platform; findBinary?: typeof findAgentBinary } = {}): Promise<
    ({ ok: true } & PublicationBaseEvidence) | { ok: false; error: string; unavailable?: true }
  > {
  const { repository, pr: number, remote, branch: destination } = target;
  if (!boundedRepository(repository) || !Number.isSafeInteger(number) || !number || number < 1) {
    return refuse("the delivery pull request is invalid");
  }
  const fetch = await exec("git", ["ls-remote", "--get-url", "--", remote], cwd, undefined,
    { timeoutMs: REMOTE_READ_TIMEOUT_MS });
  const endpoint = fetch.stdout.trim();
  if (fetch.code !== 0 && unavailable(fetch)) return retry;
  if (fetch.code !== 0 || /[\r\n\0]/.test(endpoint) || githubRepositoryOfRemote(endpoint) !== repository) {
    return refuse("the publication comparison remote no longer matches the pull request repository");
  }
  const timeoutMs = 10_000;
  const run = githubRunner(cwd, timeoutMs, {
    readExec: async (args, env) => {
      // ExecPort overlays the parent environment. Keep removals made by the
      // App credential path when adapting its complete subprocess environment.
      const overlay = env && { ...env };
      if (overlay) {
        for (const key of Object.keys(process.env)) if (!(key in overlay)) overlay[key] = undefined;
      }
      return runGithubCliRead(args, { cwd, timeout: timeoutMs, maxBuffer: 1_048_576, env: overlay }, {
        platform,
        findBinary,
        execFile: async (binary: string, cliArgs: string[] = [], options: {
          cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number;
        } = {}) => {
          const result = await exec(binary, cliArgs, cwd, options.env, {
            timeoutMs: options.timeout ?? timeoutMs,
            maxOutputBytes: options.maxBuffer ?? 1_048_576,
          });
          if (result.code !== 0) {
            const missing = result.code === null && /\bENOENT\b/.test(result.stderr);
            throw Object.assign(new Error(result.stderr || "GitHub read failed"), {
              code: missing ? "ENOENT" : result.code, stdout: result.stdout, stderr: result.stderr,
            });
          }
          return { stdout: result.stdout, stderr: result.stderr };
        },
      });
    },
  });
  const initial = await readPullRequestRef(run, repository, number, destination, remoteSha);
  if (!initial.ok) return initial;
  const { ref } = initial;
  const format = await exec("git", ["check-ref-format", ref], cwd, undefined, { timeoutMs: REMOTE_READ_TIMEOUT_MS });
  if (ref === destination || format.code !== 0) {
    return refuse("the pull request base branch is invalid");
  }
  // Git applies insteadOf once. Map a fresh, exact alias straight to the
  // verified endpoint and retain the checkout's transport configuration.
  // Putting the endpoint in command-scoped config keeps it out of argv.
  const alias = `delegatus-comparison-${randomUUID()}`;
  const config = { GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT };
  if (!appendGitConfigOverride(config, `url.${endpoint}.insteadOf`, alias)) {
    return refuse("the publication comparison remote could not be bound to the ref read");
  }
  const readTips = async (): Promise<{ tips: Map<string, string> } | { error: { ok: false; error: string; unavailable?: true } }> => {
    const probe = await exec("git", ["ls-remote", "--heads", "--", alias, destination, ref], cwd, config,
      { timeoutMs: REMOTE_READ_TIMEOUT_MS });
    if (probe.code !== 0) return { error: unavailable(probe) ? retry : refuse("the live pull request base tip could not be verified") } as const;
    const tips = exactBranchTips(probe.stdout, [destination, ref]);
    if (!tips?.get(ref)) return { error: refuse("the live pull request base tip could not be verified") } as const;
    if (tips.get(destination) !== remoteSha) return { error: refuse("the publication destination changed during pull request verification") } as const;
    return { tips } as const;
  };
  const beforeConfirmation = await readTips();
  if ("error" in beforeConfirmation) return beforeConfirmation.error;
  const confirmed = await readPullRequestRef(run, repository, number, destination, remoteSha);
  if (!confirmed.ok) return confirmed;
  if (confirmed.ref !== ref) return refuse("the live pull request base changed during verification");
  const afterConfirmation = await readTips();
  if ("error" in afterConfirmation) return afterConfirmation.error;
  if (beforeConfirmation.tips.get(ref) !== afterConfirmation.tips.get(ref)) {
    return refuse("the live pull request base changed during verification");
  }
  return { ok: true, ref, sha: afterConfirmation.tips.get(ref)! };
}

export function publicationComparisonChanged(expected: PublicationBaseEvidence, current: PublicationBaseEvidence): boolean {
  return current.ref !== expected.ref || current.sha !== expected.sha;
}

export const PUBLICATION_COMPARISON_CHANGED = "publication refused because the live pull request base changed after attribution checks";
