import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { githubRepositoryOfRemote } from "@/lib/forge/workLinks";
import { engineForgeWriteEnv } from "@/lib/git/agentForgeCredentials";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { DELEGATUS_COAUTHOR } from "@/lib/git/repositoryCommitIdentity";
import { copyMedia, mediaFilename } from "@/lib/prototypeReview/copy";
import { PROTOTYPE_LIMITS } from "@/lib/prototypeReview/input";
import type { ExecPort } from "@/lib/workflows/provision";
import type { Pipeline, PipelineStageAttempt, StageVerdict } from "./types";
import { renderedFrames, type RenderedFrame } from "./verdict";

const START = "<!-- delegatus:screenshots -->";
const END = "<!-- /delegatus:screenshots -->";
const SHA = /^[a-f0-9]{40}$/;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const FIX_FIXTURES = "Fix the visual fixtures and repeat the check. Every final screenshot must be verified as synthetic only, with no real names, paths, accounts, emails or tokens.";
export const NO_FRAME_REMOTE = "Screenshots skipped because this lane has no GitHub delivery.";
type Receipt = NonNullable<Pipeline["pullRequestFrames"]>;
type Selection = { frames: RenderedFrame[]; head: string; at: string };

export function visualPassPolicy(pipeline: Pipeline, attempt: PipelineStageAttempt, verdict: StageVerdict) {
  if (verdict.status !== "pass" || (!verdict.frames && attempt.effectiveRole.roleId !== "visual-critic")) return;
  if (!githubRepositoryOfRemote(pipeline.delivery?.target.remote) || pipeline.publication === "internal") return NO_FRAME_REMOTE;
  if (!verdict.frames?.length || verdict.frames.some(frame => frame.syntheticOnly !== true)) return FIX_FIXTURES;
}

/** Never collect files from the shared evidence directory by glob. When a
 * critic is in the graph only its own passes authorize publication. */
export function finalVisualPass(pipeline: Pipeline, current: PipelineStageAttempt): Selection | undefined {
  const hasCritic = pipeline.stages.some(stage => stage.effectiveRole.roleId === "visual-critic");
  const latest = pipeline.runs.flatMap(run => run.attempts)
    .filter(a => !a.historical && a.verdict?.status === "pass" && !a.verdict.blocked
      && (a.state === "passed" || a === current && a.state === "committing")
      && (hasCritic ? a.effectiveRole.roleId === "visual-critic" : !!a.verdict.frames))
    .sort((a, b) => (b.completedAt ?? b.startedAt ?? "").localeCompare(a.completedAt ?? a.startedAt ?? "")
      || Number(b === current) - Number(a === current)
      || (b.report?.seq ?? 0) - (a.report?.seq ?? 0) || b.n - a.n)[0];
  if (!latest) return;
  const frames = renderedFrames.safeParse(latest.verdict!.frames);
  const head = latest.reviewHeadSha ?? latest.reviewedHead ?? latest.report?.provenance.head;
  const at = latest.completedAt ?? latest.startedAt;
  if (!frames.success || frames.data.some(frame => frame.syntheticOnly !== true) || !head || !SHA.test(head) || !at)
    throw new Error(FIX_FIXTURES);
  return { frames: frames.data, head, at };
}

function filename(frame: RenderedFrame, index: number) {
  return `frame-${index + 1}.${path.extname(frame.path).slice(1).toLowerCase().replace("jpeg", "jpg")}`;
}

export function ownsScreenshotSection(body: string, receipt: Receipt) {
  const section = body.split(START)[1]?.split(END)[0];
  return section?.includes(`https://raw.githubusercontent.com/${receipt.repository}/${receipt.commit}/`) === true;
}

export function screenshotBody(body: string, frames: RenderedFrame[], receipt: Receipt, head: string): string {
  const start = body.indexOf(START), end = body.indexOf(END);
  if (start !== body.lastIndexOf(START) || end !== body.lastIndexOf(END)
    || (start < 0) !== (end < 0) || end < start) throw new Error("Ambiguous screenshot markers");
  const links = frames.map((frame, i) => {
    const caption = `${frame.width} px · ${frame.lang} · ${frame.theme}`;
    const url = `https://raw.githubusercontent.com/${receipt.repository}/${receipt.commit}/${filename(frame, i)}`;
    return `![${caption}](${url})\n\n${caption}`;
  });
  const label = receipt.head === head ? "Visual check" : "**Earlier head** — the PR has changed since this visual check";
  const section = [START, "## Screenshots", `${label} · \`${receipt.head}\``, ...links, END].join("\n\n");
  return start < 0 ? body + (body ? "\n\n" : "") + section : body.slice(0, start) + section + body.slice(end + END.length);
}

// A successor lane can own the same PR. Neither one's cleanup may delete the
// other's ref. Keep the name independent of the source paths and branch name.
function sideRef(pipeline: Pipeline, number: number) {
  const name = `pr-frames/${number}-${digest(pipeline.id).slice(0, 16)}`;
  if ([pipeline.branch, pipeline.baseBranch, pipeline.delivery?.target.branch].some(b => b?.replace(/^refs\/heads\//, "") === name))
    throw new Error("Screenshot ref conflicts with the delivery");
  return `refs/heads/${name}`;
}

function gitCommands(exec: ExecPort, dir: string, authorize: () => boolean) {
  const deadline = performance.now() + 90_000;
  return async (args: string[], env?: Partial<NodeJS.ProcessEnv>) => {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0 || !authorize()) throw new Error("Screenshot operation expired");
    const result = await exec("git", args, dir, { ...env, GIT_DIR: undefined, GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined, GIT_OBJECT_DIRECTORY: undefined, GIT_COMMON_DIR: undefined,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined, GIT_NO_REPLACE_OBJECTS: "1" },
    { timeoutMs: Math.min(remaining, args[0] === "push" ? 45_000 : 15_000) });
    if (result.code !== 0 || !authorize()) throw new Error("Screenshot Git operation failed");
    return result.stdout.trim();
  };
}

function transport(pipeline: Pipeline, repository: string) {
  const remote = pipeline.delivery?.target.remote;
  // Preserve SSH transport without retaining credentials or accepting a
  // changed remote as the destination of a cleanup.
  return remote && /^(?:ssh:\/\/|git@)/i.test(remote) && githubRepositoryOfRemote(remote) === repository
    ? `ssh://${["git", "github.com"].join("@")}/${repository}.git` : `https://github.com/${repository}.git`;
}

async function changeRef(git: ReturnType<typeof gitCommands>, remote: string, ref: string, previous: string, commit: string) {
  const read = () => git(["ls-remote", "--refs", remote, ref]);
  const expected = commit ? `${commit}\t${ref}` : "";
  const before = await read();
  if (before === expected) return;
  if (before !== (previous ? `${previous}\t${ref}` : "")) throw new Error("Unowned screenshot ref");
  // A lost push response is settled by reading this exact ref.
  await git(["push", `--force-with-lease=${ref}:${previous}`, "--", remote, `${commit}:${ref}`], engineForgeWriteEnv()).catch(() => {});
  if (await read() !== expected) throw new Error("Screenshot ref could not be verified");
}

export async function prepareFrames(pipeline: Pipeline, selection: Selection, repository: string, prRepository: string,
  number: number, directory: string, exec: ExecPort, authorize: () => boolean) {
  const { head, frames, at } = selection;
  const fingerprint = digest(JSON.stringify([head, frames]));
  const prior = pipeline.pullRequestFrames;
  if (prior && (prior.repository !== repository || prior.number !== number || prior.prRepository !== prRepository))
    throw new Error("Screenshot delivery changed");
  const ref = sideRef(pipeline, number);
  if (prior?.digest === fingerprint) {
    // The local evidence may have expired. Reuse an immutable commit only
    // while the forge still confirms the exact ref this lane published.
    return { receipt: prior, publish: async () => {
      const git = gitCommands(exec, directory, authorize);
      const found = await git(["ls-remote", "--refs", transport(pipeline, repository), ref]);
      if (found !== `${prior.commit}\t${ref}`) throw new Error("Missing screenshot ref");
    } };
  }
  const root = await fs.realpath(statePath("evidence"));
  if (!/^[\w-]+$/.test(pipeline.id)) throw new Error(FIX_FIXTURES);
  const stage = path.join(directory, "frames");
  await fs.mkdir(stage, { mode: 0o700 });
  const copies: string[] = [];
  const expectedBlobs: string[] = [];
  let total = 0;
  for (const frame of frames) {
    if (frame.syntheticOnly !== true || !authorize()) throw new Error(FIX_FIXTURES);
    const source = path.resolve(root, pipeline.id, frame.path);
    if (!source.startsWith(path.join(root, pipeline.id) + path.sep)) throw new Error(FIX_FIXTURES);
    const media = await copyMedia(source, stage, async file => {
      if (await fs.realpath(file) !== file) throw new Error(FIX_FIXTURES);
      return file;
    });
    total += media.bytes;
    if (media.id !== frame.sha256 || total > PROTOTYPE_LIMITS.imageSetBytes) throw new Error(FIX_FIXTURES);
    const name = mediaFilename(media);
    const bytes = await fs.readFile(path.join(stage, name));
    if (createHash("sha256").update(bytes).digest("hex") !== frame.sha256) throw new Error(FIX_FIXTURES);
    expectedBlobs.push(createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"));
    copies.push(name);
  }
  // An empty repository has no checkout, tracked files or parents in common
  // with the PR. Only the pinned, type-checked copies enter its index.
  const git = gitCommands(exec, stage, authorize);
  await git(["init", "--quiet", "--object-format=sha1"]);
  const blobs = (await git(["hash-object", "-w", "--no-filters", "--", ...copies])).split("\n");
  if (blobs.length !== frames.length || !blobs.every((id, i) => id === expectedBlobs[i])) throw new Error(FIX_FIXTURES);
  await git(["update-index", "--add", ...blobs.flatMap((id, i) => ["--cacheinfo", `100644,${id},${filename(frames[i]!, i)}`])]);
  const tree = await git(["write-tree"]);
  if (!SHA.test(tree)) throw new Error(FIX_FIXTURES);
  const commit = await git(["commit-tree", tree, "-m", `Visual check for PR #${number}\n\n${DELEGATUS_COAUTHOR}`],
    { ...controllerCommitIdentityEnv(), GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });
  if (!SHA.test(commit)) throw new Error(FIX_FIXTURES);
  const receipt: Receipt = { repository, prRepository, number, commit, head, digest: fingerprint };
  return { receipt, publish: async () => {
    await changeRef(git, transport(pipeline, repository), ref, prior?.commit ?? "", commit);
    pipeline.pullRequestFrames = receipt;
  } };
}

export async function removeFrameRef(pipeline: Pipeline, receipt: Receipt, exec: ExecPort, authorize: () => boolean) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pr-frames-"));
  try {
    const git = gitCommands(exec, directory, authorize);
    await git(["init", "--quiet"]);
    await changeRef(git, transport(pipeline, receipt.repository), sideRef(pipeline, receipt.number), receipt.commit, "");
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
