import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { resolveTrackedCommitPrefix } from "@/lib/runtime/canonicalRevision";
/* The update check (#2007): ls-remote (no objects), then, only when the tip
   differs, a fetch into refs/self-update/tip and a local delta. Nothing here
   moves HEAD, a branch or a working tree. The repository may be the
   checkout itself (checkout mode) or a bare repository the Viewer keeps for
   the check (managed mode). */
import { spawn } from "node:child_process";

import { changelogDelta, summarizeDelta } from "./changelog";
import { shortSha, type CheckFailureCode, type CommitLine, type Relation, type Revision, type UpdateDelta } from "./types";

export const TIP_REF = "refs/self-update/tip";
export const CANONICAL_REMOTE = "https://github.com/Latand/delegatus.git";

export interface GitResult { code: number; stdout: string; stderr: string }

/** A check failure whose reason is ours to word; the client words it from
    `code`, and the message is for logs and API readers. */
export class CheckError extends Error {
  constructor(readonly code: CheckFailureCode, message: string) {
    super(message);
    this.name = "CheckError";
  }
}

/* Git never prompts: a remote that wants credentials fails the check instead
   of hanging it. */
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo", LC_ALL: "C" };

export function runGit(args: string[], cwd: string): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...GIT_ENV } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", (error) => resolve({ code: 127, stdout, stderr: `${stderr}${error.message}` }));
    child.once("close", (code, signal) => resolve({ code: code ?? 128, stdout, stderr: stderr || (signal ? `git stopped by ${signal}` : "") }));
  });
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return gitOutput(args[0]!, await runGit(args, cwd));
}

function gitOutput(command: string, result: GitResult): string {
  if (result.code !== 0) throw new Error(firstError(result.stderr) || `git ${command} exited with ${result.code}`);
  return result.stdout;
}

export function firstError(stderr: string): string {
  const lines = stderr.split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.find((line) => line.startsWith("fatal:")) ?? lines.find((line) => line.startsWith("error:")) ?? lines[0] ?? "";
}

async function showFile(cwd: string, rev: string, path: string): Promise<string | null> {
  const result = await runGit(["show", `${rev}:${path}`], cwd);
  return result.code === 0 ? result.stdout : null;
}

export async function readRevision(repo: string, rev: string): Promise<Revision> {
  const [line, pkg] = await Promise.all([
    git(repo, "log", "-1", "--format=%H%x09%cI", rev),
    showFile(repo, rev, "package.json"),
  ]);
  const [sha = "", date = ""] = line.trim().split("\t");
  let version = "";
  try { version = String((JSON.parse(pkg ?? "{}") as { version?: unknown }).version ?? ""); } catch { /* keeps "" */ }
  return { version, sha, short: shortSha(sha), date };
}

export async function lsRemote(repo: string, remote: string, branch: string): Promise<string> {
  const ref = `refs/heads/${branch}`;
  const out = await git(repo, "ls-remote", remote, ref);
  const row = out.trim().split("\n").find(line => line.split("\t")[1] === ref);
  if (!row) throw new CheckError("no-branch", `The remote has no branch ${branch}`);
  const sha = row.split("\t")[0]!;
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("git ls-remote returned an invalid commit SHA");
  return sha;
}

/* The refspec is forced: a remote that was force-pushed (or a check against
   a different remote) must still move the local ref. */
export async function fetchTip(repo: string, remote: string, branch: string): Promise<void> {
  await git(repo, "fetch", "--no-tags", remote, `+refs/heads/${branch}:${TIP_REF}`);
}

/** Fetch the advertised commit into the install's object store. A later
    remote update or a concurrent fetch cannot change the tip we verify. */
async function fetchCompleteBranchTip(repo: string, remote: string, branch: string, run = runGit): Promise<string> {
  const tip = await lsRemote(repo, remote, branch);
  const isShallow = async () => (await git(repo, "rev-parse", "--is-shallow-repository")).trim() === "true";
  const shallow = await isShallow();
  gitOutput("fetch", await run(["fetch", "--no-tags", ...(shallow ? ["--unshallow"] : []), remote, `+${tip}:${TIP_REF}`], repo));
  if (await isShallow()) throw new Error("The remote did not provide complete tracked branch history");
  return tip;
}

export async function targetOnCurrentBranch(repo: string, remote: string, branch: string, target: string, run = runGit): Promise<boolean> {
  const tip = await fetchCompleteBranchTip(repo, remote, branch, run);
  const result = await run(["merge-base", "--is-ancestor", target, tip], repo);
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new Error(firstError(result.stderr) || `git merge-base exited with ${result.code}`);
}

async function hasCommit(repo: string, sha: string): Promise<boolean> {
  return (await runGit(["cat-file", "-e", `${sha}^{commit}`], repo)).code === 0;
}

/** Makes a commit readable: the branch tip is fetched first (it usually
    contains the commit), then the commit itself by SHA. */
export async function ensureCommit(repo: string, remote: string, branch: string, sha: string): Promise<void> {
  if (await hasCommit(repo, sha)) return;
  await fetchTip(repo, remote, branch);
  if (await hasCommit(repo, sha)) return;
  await git(repo, "fetch", "--no-tags", remote, sha);
}

async function count(repo: string, range: string): Promise<number> {
  return Number((await git(repo, "rev-list", "--count", range)).trim());
}

/* Merge commits are left out: a pull request's merge subject names its
   branch, and the commits it brings are listed on their own. Every SHA on
   the surface is spelled with 7 characters; %h would lengthen some. */
async function commitsBetween(repo: string, from: string, to: string): Promise<CommitLine[]> {
  const out = await git(repo, "log", "--no-merges", "--format=%H%x09%s", `${from}..${to}`);
  return out.split("\n").filter(Boolean).map((line) => {
    const tab = line.indexOf("\t");
    return { short: shortSha(line), subject: line.slice(tab + 1) };
  });
}

export type CheckOutcome =
  | { ok: true; installed: Revision; available: Revision | null; relation: Relation; ahead: number; behind: number; delta: UpdateDelta | null }
  | { ok: false; error: string; code?: CheckFailureCode; installed: Revision | null };

/** installed: the revision the install runs or will run next; `HEAD` in a
    checkout that was never updated. `fetchInstalled` lets a bare check
    repository learn it from the remote first. */
export interface CheckInput { repo: string; remote: string; branch: string; installed?: string; fetchInstalled?: boolean }

/** Mainline revisions ordered from the advertised tip back to the serving range. */
export async function trackedUpdateHistory(repo: string, installed: string, tip: string, limit = 1000, skip = 0): Promise<string[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000 || !Number.isSafeInteger(skip) || skip < 0) {
    throw new Error("tracked update history page is invalid");
  }
  return (await git(repo, "rev-list", "--first-parent", `--max-count=${limit}`, `--skip=${skip}`, `${installed}..${tip}`)).trim().split("\n").filter(Boolean);
}

export async function updateRange(repo: string, base: string, target: string, countHint?: number): Promise<{ delta: UpdateDelta; behind: number }> {
  const [commits, oldLog, newLog] = await Promise.all([
    commitsBetween(repo, base, target), showFile(repo, base, "CHANGELOG.md"), showFile(repo, target, "CHANGELOG.md"),
  ]);
  // A tip that only merges known work still counts its merges.
  const behind = commits.length || countHint || await count(repo, `${base}..${target}`);
  return { behind, delta: { commits, summary: summarizeDelta(changelogDelta(oldLog, newLog), behind) } };
}

export async function checkForUpdate({ repo, remote, branch, installed: installedRev = "HEAD", fetchInstalled = false }: CheckInput): Promise<CheckOutcome> {
  let installed: Revision | null = null;
  try {
    if (fetchInstalled) await ensureCommit(repo, remote, branch, installedRev);
    installed = await readRevision(repo, installedRev);
    const base = installed.sha;
    const tip = await lsRemote(repo, remote, branch);
    if (tip === base) return { ok: true, installed, available: null, relation: "equal", ahead: 0, behind: 0, delta: null };

    const fetched = await runGit(["rev-parse", "--verify", "--quiet", TIP_REF], repo);
    if (!await hasCommit(repo, tip) || fetched.stdout.trim() !== tip) await fetchTip(repo, remote, branch);

    const [ahead, behindAll] = await Promise.all([count(repo, `${tip}..${base}`), count(repo, `${base}..${tip}`)]);
    const relation: Relation = behindAll === 0 ? "ahead" : ahead === 0 ? "behind" : "diverged";
    if (relation === "ahead") return { ok: true, installed, available: null, relation, ahead, behind: 0, delta: null };

    const [available, range] = await Promise.all([
      readRevision(repo, tip), updateRange(repo, base, tip, behindAll),
    ]);
    return {
      ok: true,
      installed,
      available,
      relation,
      ahead,
      ...range,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof CheckError ? { code: error.code } : {}),
      installed,
    };
  }
}

/** Resolve only commits reachable from the fetched tracked branch. */
export async function resolveTrackedRevision(repo: string, remote: string, branch: string, prefix: string, list = runGit): Promise<string> {
  return withViewerOperation("self-update.revision-prefix", async () => {
    const tip = await fetchCompleteBranchTip(repo, remote, branch);
    const rows = await list(["rev-list", tip], repo);
    if (rows.code !== 0) throw new Error(firstError(rows.stderr) || "Could not read the tracked branch history");
    return resolveTrackedCommitPrefix(rows.stdout, prefix);
  });
}
