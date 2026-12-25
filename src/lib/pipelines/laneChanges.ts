import { access } from "node:fs/promises";

import { diffFromGitFilePatch, REVIEW_DIFF_CAPS, type FileDiff } from "@/components/feed/diff";
import { lanePullRequest, recordedLanePullRequest } from "@/lib/forge/resolve";
import { boundedRepository, normalizeWorkLinkInput, workLinkUrl } from "@/lib/forge/workLinks";
import { redactSecrets } from "@/lib/review";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import type { ExecPort } from "@/lib/workflows/provision";
import { DEFAULT_PIPELINE_BASE_BRANCH, pipelineWorktreeChanges } from "./git";
import type { Pipeline } from "./types";

/* A lane's committed changes for the review sheet
   (docs/design/lane-diff-comments.md §1). The review and task files share one interval.
   Every git call runs in the repository checkout,
   since worktrees share its refs and the lane's worktree may be gone. */

export const LANE_CHANGE_LIMITS = { files: 200, uncommitted: 1_000 } as const;

const INLINE_LIMITS = { files: 10, lines: 400 } as const;
const GIT_OPTIONS = { timeoutMs: 10_000 };
const SHA_RE = /^[0-9a-f]{40}$/;

function withDeadline(exec: ExecPort): ExecPort {
  const signal = AbortSignal.timeout(GIT_OPTIONS.timeoutMs);
  return (command, args, cwd, env, options) => exec(command, args, cwd, env, { ...options, signal });
}

export type LaneChangeOp = "add" | "update" | "delete";
export type LaneChangeFile = { path: string; op: LaneChangeOp; added: number; removed: number; binary: boolean };

export type LaneRevisions = { base: string; head: string; baseSource: "merge-base" | "base-ref"; headSource: "branch" | "last-passed" };

export type LaneChangeSummary = LaneRevisions & {
  branch: string;
  baseBranch: string;
  files: LaneChangeFile[];
  added: number;
  removed: number;
  /** Null means counts only. The client never asks for individual patches. */
  diffs: FileDiff[] | null;
  pullRequest: string | null;
  /** Every changed file, listed or not. */
  total: number;
  truncated: boolean;
  /** Uncommitted paths are counted only for inline reviews. */
  uncommitted: number;
};

export type LaneChangeError = { error: string; code: "head_unavailable" | "base_unavailable" | "git_failed" | "path_not_changed" | "summary_only" };

type LanePipeline = Pick<Pipeline, "repoDir" | "worktreeDir" | "branch" | "baseBranch" | "baseRef" | "lastPassedCommit">;

async function commitOf(pipeline: LanePipeline, revision: string, exec: ExecPort): Promise<string | null> {
  const result = await exec("git", ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`], pipeline.repoDir, undefined, GIT_OPTIONS);
  const sha = result.stdout.trim();
  return result.code === 0 && SHA_RE.test(sha) ? sha : null;
}

export async function isAncestor(lane: LanePipeline, head: string, of: string, exec: ExecPort): Promise<boolean | "failed"> {
  const result = await exec("git", ["merge-base", "--is-ancestor", head, of], lane.repoDir, undefined, GIT_OPTIONS);
  if (result.code === 0) return true;
  /* 1: not an ancestor; 128: git does not know the object. */
  if (result.code === 1 || result.code === 128) return false;
  return "failed";
}

/** Once the lane has landed, walk the fetched branch's first parents back
    past commits outside the lane. The first shared commit is the upstream
    tip the lane incorporated, even when it landed through a batch merge. */
async function landedBase(lane: LanePipeline, start: string, head: string, remote: string, exec: ExecPort): Promise<string | null> {
  const git = (...args: string[]) => exec("git", ["rev-list", "--first-parent", ...args], lane.repoDir, undefined, GIT_OPTIONS);
  const merge = await git("--merges", "-1", "--parents", `${start}..${head}`);
  if (merge.code !== 0) return null;
  if (!merge.stdout.trim()) return start;
  const parents = merge.stdout.trim().split(" ");
  if (parents.length < 3 || !parents.every(sha => SHA_RE.test(sha))) return null;

  let base = head;
  if (remote !== head) {
    const distance = await git("--count", `${head}..${remote}`);
    const steps = distance.stdout.trim();
    if (distance.code !== 0 || !/^\d+$/.test(steps)) return null;
    const shared = await commitOf(lane, `${remote}~${steps}`, exec);
    if (!shared) return null;
    base = shared;
  }
  // A fast-forward keeps the lane on the first-parent chain. Its last
  // refresh took upstream as the second parent.
  if (base === head) base = parents[2];
  if (base === start) return start;
  const within = await isAncestor(lane, start, base, exec);
  return within === "failed" ? null : within ? base : start;
}

/** Keep the creation commit separately for earlier task-file requests. */
export async function resolveLaneRevisions(pipeline: LanePipeline, exec: ExecPort): Promise<(LaneRevisions & { taskBase: string | null }) | LaneChangeError> {
  let head = pipeline.branch ? await commitOf(pipeline, `refs/heads/${pipeline.branch}`, exec) : null;
  let headSource: LaneRevisions["headSource"] = "branch";
  if (!head && SHA_RE.test(pipeline.lastPassedCommit ?? "")) {
    head = await commitOf(pipeline, pipeline.lastPassedCommit, exec);
    headSource = "last-passed";
  }
  if (!head) return { error: "the lane has no branch and no passed commit to compare", code: "head_unavailable" };
  const baseBranch = pipeline.baseBranch || DEFAULT_PIPELINE_BASE_BRANCH;
  const remote = await commitOf(pipeline, `refs/remotes/origin/${baseBranch}`, exec);
  const merged = remote ? await exec("git", ["merge-base", head, remote], pipeline.repoDir, undefined, GIT_OPTIONS) : null;
  const mergeBase = merged?.code === 0 && SHA_RE.test(merged.stdout.trim()) ? merged.stdout.trim() : null;
  const created = pipeline.baseRef === mergeBase ? mergeBase : pipeline.baseRef ? await commitOf(pipeline, pipeline.baseRef, exec) : null;
  const busy: LaneChangeError = { error: "git did not answer in time", code: "git_failed" };
  let taskBase: string | null = null;
  if (created) {
    const within = created === head || created === mergeBase || await isAncestor(pipeline, created, head, exec);
    if (within === "failed") return busy;
    if (within) taskBase = created;
    else if (!mergeBase || mergeBase === head) return { error: "the lane's base is not part of its history", code: "base_unavailable" };
  }
  if (taskBase && taskBase !== mergeBase) {
    if (mergeBase === head && remote) {
      const base = await landedBase(pipeline, taskBase, head, remote, exec);
      if (!base) return busy;
      return { base, head, baseSource: base === taskBase ? "base-ref" : "merge-base", headSource, taskBase };
    }
    const useStart = !mergeBase || await isAncestor(pipeline, mergeBase, taskBase, exec);
    if (useStart === "failed") return busy;
    if (useStart) return { base: taskBase, head, baseSource: "base-ref", headSource, taskBase };
  }
  if (!mergeBase) return { error: "the lane's base commit cannot be resolved", code: "base_unavailable" };
  return { base: mergeBase, head, baseSource: "merge-base", headSource, taskBase };
}

const nulFields = (stdout: string): string[] | null => (!stdout || stdout.endsWith("\0") ? stdout.split("\0").slice(0, -1) : null);

/** Every file `base..head` changes, with its op and line counts, in git's order. */
export async function laneChangeFiles(pipeline: LanePipeline, base: string, head: string, exec: ExecPort): Promise<LaneChangeFile[] | null> {
  const common = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "-z"];
  const [numstat, status] = await Promise.all([
    exec("git", [...common, "--numstat", base, head], pipeline.repoDir, undefined, GIT_OPTIONS),
    exec("git", [...common, "--name-status", base, head], pipeline.repoDir, undefined, GIT_OPTIONS),
  ]);
  if (numstat.code !== 0 || status.code !== 0) return null;
  const counts = nulFields(numstat.stdout);
  const statuses = nulFields(status.stdout);
  if (!counts || !statuses || statuses.length % 2) return null;
  /* --numstat -z: `added\tremoved\tpath` per record; `-\t-` marks binary. */
  const stats = new Map<string, { added: number; removed: number; binary: boolean }>();
  for (const record of counts) {
    const match = record.match(/^(-|\d+)\t(-|\d+)\t([\s\S]*)$/);
    if (!match || !match[3] || stats.has(match[3]) || (match[1] === "-") !== (match[2] === "-")) return null;
    const binary = match[1] === "-" && match[2] === "-";
    stats.set(match[3], { added: binary ? 0 : Number(match[1]), removed: binary ? 0 : Number(match[2]), binary });
  }
  const files: LaneChangeFile[] = [];
  for (let i = 0; i < statuses.length; i += 2) {
    const letter = statuses[i][0];
    const path = statuses[i + 1];
    const stat = stats.get(path);
    if (!stat || !Number.isSafeInteger(stat.added + stat.removed)) return null;
    stats.delete(path);
    files.push({ path, op: letter === "A" ? "add" : letter === "D" ? "delete" : "update", ...stat });
  }
  return stats.size ? null : files;
}

/** The decision covers the entire comparison, including the direct file route.
    Check sizes without reading blobs: a generated single line can be enormous. */
async function canShowDiff(pipeline: LanePipeline, base: string, head: string, files: LaneChangeFile[], changed: number, exec: ExecPort) {
  if (files.length > INLINE_LIMITS.files || changed > INLINE_LIMITS.lines || files.some(file => file.binary)) return false;
  if (!files.length) return true;
  const sizes = await Promise.all([base, head].map(async revision => {
    const paths = files.filter(file => file.op !== (revision === base ? "add" : "delete")).map(file => file.path);
    if (!paths.length) return true;
    const result = await exec("git", ["--literal-pathspecs", "ls-tree", "-l", "-z", revision, "--", ...paths], pipeline.repoDir, undefined, GIT_OPTIONS);
    const entries = nulFields(result.stdout);
    if (result.code !== 0 || !entries || entries.length !== paths.length) return false;
    const expected = new Set(paths);
    return entries.every(entry => {
      const match = entry.match(/^\d+ blob [0-9a-f]+ +(\d+)\t([\s\S]+)$/);
      return match && expected.delete(match[2]) && Number(match[1]) <= REVIEW_DIFF_CAPS.totalChars;
    });
  }));
  return sizes.every(Boolean);
}

function pullRequestUrl(pipeline: Pipeline): string | null {
  if (pipeline.delivery?.disposition === "comparison") return null;
  const pr = recordedLanePullRequest(pipeline) ?? lanePullRequest(pipeline);
  if (pr) return boundedRepository(pr.repository) && Number.isSafeInteger(pr.number) && pr.number > 0
    ? workLinkUrl(pr.repository, pr.number, "pr") : null;

  // Older lanes may keep only the observed URL, without a recorded project remote.
  const urls = new Set<string>();
  for (const run of pipeline.runs) for (const attempt of run.attempts) {
    const seen = attempt.report?.provenance?.pullRequest;
    if (!seen) continue;
    const parsed = normalizeWorkLinkInput(seen.url, { repository: null });
    if (parsed.ok && parsed.link.kind === "pr" && parsed.link.number === seen.number) {
      urls.add(workLinkUrl(parsed.link.repository, seen.number, "pr"));
    }
  }
  return urls.size === 1 ? [...urls][0] : null;
}

function totals(files: LaneChangeFile[]) {
  let added = 0, removed = 0;
  for (const file of files) {
    added += file.added;
    removed += file.removed;
  }
  return { added, removed };
}

async function readPatch(pipeline: LanePipeline, base: string, head: string, file: LaneChangeFile, exec: ExecPort): Promise<FileDiff | LaneChangeError> {
  // A literal path still includes descendants. When a file replaces a directory
  // (or vice versa), every descendant has the opposite status to the file.
  const filter = file.op === "add" ? "A" : file.op === "delete" ? "D" : "MT";
  const patch = await exec("git", ["--literal-pathspecs", "diff", `--diff-filter=${filter}`, "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "-U3", base, head, "--", file.path], pipeline.repoDir, undefined, GIT_OPTIONS);
  if (patch.code !== 0) return { error: "git could not read the file's diff", code: "git_failed" };
  // Each changed line can have three context lines on either side. Both blobs fit the byte check.
  const diff = diffFromGitFilePatch(file.path, file.op, patch.stdout, {
    files: 1, hunksPerFile: INLINE_LIMITS.lines, linesPerFile: INLINE_LIMITS.lines * 7,
    charsPerLine: REVIEW_DIFF_CAPS.totalChars, totalChars: REVIEW_DIFF_CAPS.totalChars * 2,
  });
  for (const hunk of diff.hunks) if (hunk.header) hunk.header = redactSecrets(hunk.header);
  return { ...diff, added: file.added, removed: file.removed };
}

export async function laneChangeSummary(pipeline: Pipeline, run: ExecPort): Promise<LaneChangeSummary | LaneChangeError> {
  return withViewerOperation("pipelines.laneChanges", async () => {
    const exec = withDeadline(run);
    const revisions = await resolveLaneRevisions(pipeline, exec);
    if ("error" in revisions) return revisions;
    const files = await laneChangeFiles(pipeline, revisions.base, revisions.head, exec);
    if (!files) return { error: "git could not list the lane's changes", code: "git_failed" };
    const { added, removed } = totals(files);
    const inline = await canShowDiff(pipeline, revisions.base, revisions.head, files, added + removed, exec);
    const pullRequest = inline ? null : pullRequestUrl(pipeline);
    const diffs: FileDiff[] | null = inline ? [] : null;
    if (diffs) {
      for (const file of files) {
        const diff = await readPatch(pipeline, revisions.base, revisions.head, file, exec);
        if ("error" in diff) return diff;
        diffs.push(diff);
      }
    }
    let uncommitted = 0;
    if (inline && pipeline.worktreeDir && await access(pipeline.worktreeDir).then(() => true, () => false)) {
      const changes = await pipelineWorktreeChanges(pipeline, exec, LANE_CHANGE_LIMITS.uncommitted);
      if (changes.ok) uncommitted = changes.paths.length;
    }
    return {
      base: revisions.base, head: revisions.head, baseSource: revisions.baseSource, headSource: revisions.headSource,
      branch: pipeline.branch,
      baseBranch: pipeline.baseBranch || DEFAULT_PIPELINE_BASE_BRANCH,
      files: pullRequest ? [] : files,
      added, removed, diffs, pullRequest,
      total: files.length,
      truncated: Boolean(pullRequest),
      uncommitted,
    };
  });
}

/** One file's diff over exactly this pair. A path the pair does not change is
    refused before git sees it, and git reads it as a literal path. */
export async function laneFileDiff(pipeline: LanePipeline, base: string, head: string, path: string, run: ExecPort): Promise<FileDiff | LaneChangeError> {
  return withViewerOperation("pipelines.laneChanges", async () => {
    const exec = withDeadline(run);
    if (!SHA_RE.test(base) || !SHA_RE.test(head)) return { error: "base and head must be full commit ids", code: "git_failed" };
    const files = await laneChangeFiles(pipeline, base, head, exec);
    if (!files) return { error: "git could not list the lane's changes", code: "git_failed" };
    const file = files.find((entry) => entry.path === path);
    if (!file) return { error: "this path is not changed between base and head", code: "path_not_changed" };
    const { added, removed } = totals(files);
    if (!await canShowDiff(pipeline, base, head, files, added + removed, exec)) {
      return { error: "this comparison has counts only", code: "summary_only" };
    }
    return readPatch(pipeline, base, head, file, exec);
  });
}

/** Read one file's bytes from a pinned revision. Binary previews use this
    alongside laneFileDiff, which deliberately returns no binary patch rows. */
export async function laneFileVersion(pipeline: LanePipeline, base: string, head: string, revision: string, path: string,
  exec: ExecPort, listed: readonly LaneChangeFile[]): Promise<Buffer | LaneChangeError> {
  return withViewerOperation("pipelines.laneChanges", async () => {
    if (!SHA_RE.test(base) || !SHA_RE.test(head) || !SHA_RE.test(revision) || revision !== base && revision !== head) {
      return { error: "revision must be one of the pinned comparison commits", code: "git_failed" };
    }
    if (!listed.some((entry) => entry.path === path)) return { error: "this path is not in the pinned comparison", code: "path_not_changed" };
    const object = await exec("git", ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}:${path}`], pipeline.repoDir, undefined, GIT_OPTIONS);
    const oid = object.stdout.trim();
    if (object.code !== 0 || !SHA_RE.test(oid)) return { error: "git could not resolve the file at this revision", code: "git_failed" };
    const type = await exec("git", ["cat-file", "-t", oid], pipeline.repoDir, undefined, GIT_OPTIONS);
    if (type.code !== 0 || type.stdout.trim() !== "blob") return { error: "the pinned path is not a file", code: "git_failed" };
    const content = await exec("git", ["cat-file", "blob", oid], pipeline.repoDir, undefined,
      { ...GIT_OPTIONS, stdoutEncoding: "latin1", maxOutputBytes: 8 * 1024 * 1024 });
    if (content.code !== 0) return { error: "git could not read the file at this revision", code: "git_failed" };
    return Buffer.from(content.stdout, "latin1");
  });
}
