import { spawnSync } from "node:child_process";
import path from "node:path";
import { githubRepositoryOfRemote } from "../src/lib/forge/workLinks";
import {
  PUBLICATION_COMPARISON_CHANGED, PUBLICATION_COMPARISON_DIAGNOSTIC, REMOTE_READ_TIMEOUT_MS,
  publicationComparisonChanged, readPublicationPullRequestBase,
  type PublicationBaseEvidence, type PublicationPullRequest,
} from "../src/lib/pipelines/publicationComparison";
import type { ExecPort } from "../src/lib/workflows/provision";

// Keep reads in Git's owned process group. Neither child's output is printed.
const exec: ExecPort = (command, args, cwd, env, options) => {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: options?.timeoutMs,
    killSignal: "SIGKILL", maxBuffer: options?.maxOutputBytes ?? 1_048_576,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const error = result.error as NodeJS.ErrnoException | undefined;
  return { code: result.status, stdout: result.stdout ?? "",
    stderr: error?.code === "ETIMEDOUT" ? "command timed out" : result.stderr ?? "" };
};

async function verify(): Promise<string | null> {
  const { target, base, runtimeRoot } = JSON.parse(process.env.LLV_GATE_PR_COMPARISON ?? "") as {
    target: PublicationPullRequest; base: PublicationBaseEvidence; runtimeRoot: string;
  };
  const cwd = process.cwd();
  const remoteSha = process.env.LLV_GATE_PUBLICATION_REMOTE_HEAD;
  if (!remoteSha || !/^[0-9a-f]{40}$/i.test(remoteSha)
    || target.branch !== process.env.LLV_GATE_PUBLICATION_REF
    || githubRepositoryOfRemote(process.argv[2]) !== target.repository) {
    return "the actual publication transport does not match the pull request destination";
  }
  const state = process.env.LLV_GATE_STATE_DIR;
  if (!state || !path.isAbsolute(state) || !path.isAbsolute(runtimeRoot)) {
    return "the publication comparison could not resolve the publisher's credential context";
  }
  // Git commands still inspect the pushing checkout. Forge helpers come from
  // the controller's runtime, and only this verifier receives its state root.
  process.chdir(runtimeRoot);
  process.env.LLV_STATE_DIR = state;
  const current = await readPublicationPullRequestBase(cwd, target, remoteSha, exec);
  if (!current.ok) return current.error;
  if (publicationComparisonChanged(base, current)) return PUBLICATION_COMPARISON_CHANGED;
  const head = await exec("git", ["rev-parse", "--verify", "HEAD"], cwd, undefined, { timeoutMs: REMOTE_READ_TIMEOUT_MS });
  if (head.code !== 0 || head.stdout.trim() !== process.env.LLV_GATE_PUSH_HEAD) {
    return "publication refused because the accepted revision changed during publication transport";
  }
  return null;
}

const error = await verify().catch(() => "the publication comparison could not be verified");
if (error) {
  console.error(`${PUBLICATION_COMPARISON_DIAGNOSTIC}${process.env.LLV_GATE_PR_COMPARISON_TOKEN} ${error}`);
  process.exitCode = 1;
}
