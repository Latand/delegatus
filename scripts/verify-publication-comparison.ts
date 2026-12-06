import { spawnSync } from "node:child_process";
import { githubRepositoryOfRemote } from "../src/lib/forge/workLinks";
import {
  PUBLICATION_COMPARISON_CHANGED, PUBLICATION_COMPARISON_DIAGNOSTIC, REMOTE_READ_TIMEOUT_MS,
  publicationComparisonChanged, readPublicationPullRequestBase,
  type PublicationBaseEvidence, type PublicationPullRequest,
} from "../src/lib/pipelines/publicationComparison";
import type { ExecPort } from "../src/lib/workflows/provision";

// Keep reads in Git's owned process group. Neither child's output is printed.
const exec: ExecPort = (command, args, cwd, _env, options) => {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: options?.timeoutMs,
    killSignal: "SIGKILL", maxBuffer: options?.maxOutputBytes ?? 1_048_576,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  const error = result.error as NodeJS.ErrnoException | undefined;
  return { code: result.status, stdout: result.stdout ?? "",
    stderr: error?.code === "ETIMEDOUT" ? "command timed out" : result.stderr ?? "" };
};

async function verify(): Promise<string | null> {
  const { target, base } = JSON.parse(process.env.LLV_GATE_PR_COMPARISON ?? "") as {
    target: PublicationPullRequest; base: PublicationBaseEvidence;
  };
  const cwd = process.cwd();
  const remoteSha = process.env.LLV_GATE_PUBLICATION_REMOTE_HEAD;
  if (!remoteSha || !/^[0-9a-f]{40}$/i.test(remoteSha)
    || target.branch !== process.env.LLV_GATE_PUBLICATION_REF
    || githubRepositoryOfRemote(process.argv[2]) !== target.repository) {
    return "the actual publication transport does not match the pull request destination";
  }
  // Push URLs can differ from fetch URLs, including for GitHub App writes.
  // Independently verify where the live ref query will go.
  const fetch = await exec("git", ["ls-remote", "--get-url", target.remote], cwd, undefined, { timeoutMs: REMOTE_READ_TIMEOUT_MS });
  if (fetch.code !== 0 || githubRepositoryOfRemote(fetch.stdout.trim()) !== target.repository) {
    return "the publication comparison remote no longer matches the pull request repository";
  }
  const current = await readPublicationPullRequestBase(cwd, target, remoteSha, exec);
  if (!current.ok) return current.error;
  return publicationComparisonChanged(base, current) ? PUBLICATION_COMPARISON_CHANGED : null;
}

const error = await verify().catch(() => "the publication comparison could not be verified");
if (error) {
  console.error(`${PUBLICATION_COMPARISON_DIAGNOSTIC}${process.env.LLV_GATE_PR_COMPARISON_TOKEN} ${error}`);
  process.exitCode = 1;
}
