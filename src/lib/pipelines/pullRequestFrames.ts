/* The final frames of a lane's visual check, shown in its pull request
   (docs/design/pull-request-frames.md). This runs beside the controller and
   never inside a settlement: its state is one file of its own, it writes no
   pipeline row, and nothing waits for it. */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { statePath } from "@/lib/configDir";
import { canonicalRepository } from "@/lib/forge/resolve";
import { deliveryPullRequestRepository, githubRepositoryOfRemote } from "@/lib/forge/workLinks";
import { engineForgeWriteEnv } from "@/lib/git/agentForgeCredentials";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { DELEGATUS_COAUTHOR } from "@/lib/git/repositoryCommitIdentity";
import { copyMedia, mediaFilename } from "@/lib/prototypeReview/copy";
import { writeJsonDurably } from "@/lib/state/durableJson";
import type { ExecPort } from "@/lib/workflows/provision";
import { provenFrames } from "./frameReceipts";
import { PIPELINE_MERGE_LIVE_STATES, type Pipeline } from "./types";
import type { RenderedFrame } from "./verdict";

const START = "<!-- delegatus:screenshots -->";
const END = "<!-- /delegatus:screenshots -->";
const SHA = /^[a-f0-9]{40}$/;
const MAX_SHOWN = 24;
const MAX_SET_BYTES = 32 * 1024 * 1024;
const MAX_BODY = 60 * 1024;
const LANES_PER_SWEEP = 2;
const MINUTE = 60_000;
/** Waits between tries; one try more than there are waits, then it stops. */
const RETRY_WAITS = [1, 5, 15, 60].map(minutes => minutes * MINUTE);
/** Time for a finished lane to enter the merge queue before its PR is edited. */
const ENROLMENT_MS = 2 * MINUTE;
const NATIVE_AUTO_MERGE_LIMIT_MS = 3 * 24 * 60 * MINUTE;

export type FramePorts = {
  now: () => number;
  loadPipelines: () => readonly Pipeline[];
  /** Reads through `gh`; answers standard output and throws on a failure. */
  run: (args: string[]) => Promise<string>;
  exec: ExecPort;
  fetch?: (url: string) => Promise<Response>;
  log?: (message: string, error?: unknown) => void;
};

/* ── What the pull request shows ────────────────────────────────────────── */

const resultSchema = z.object({
  /** The commit holding the images. Absent when none is shown. */
  commit: z.string().regex(SHA).optional(),
  /** Positions in the reported list, in the order of the images. */
  shown: z.array(z.number().int().nonnegative()),
  /** Images of a private repository need the reader's own GitHub session. */
  signedIn: z.boolean().optional(),
  failed: z.literal(true).optional(),
});
type Result = z.infer<typeof resultSchema>;

const imageName = (frame: RenderedFrame, index: number) =>
  `frame-${index + 1}.${path.extname(frame.path).slice(1).toLowerCase().replace("jpeg", "jpg")}`;

export function frameSection(frames: readonly RenderedFrame[], result: Result, repository: string, head: string, earlier: boolean): string {
  const where = "Open the visual check of this lane in Delegatus to see";
  const lines: string[] = [];
  if (result.commit) {
    lines.push(earlier ? `**From an earlier commit.** The pull request has changed since this visual check of \`${head.slice(0, 10)}\`.`
      : `Final visual check, taken at \`${head.slice(0, 10)}\`.`);
    result.shown.forEach((position, index) => {
      const frame = frames[position]!;
      const caption = `${frame.width} px · ${frame.lang} · ${frame.theme}`;
      const file = imageName(frame, index);
      const url = result.signedIn ? `https://github.com/${repository}/blob/${result.commit}/${file}?raw=true`
        : `https://raw.githubusercontent.com/${repository}/${result.commit}/${file}`;
      lines.push(`**${caption}**`, `<img alt="${caption}" width="${Math.min(frame.width, 840)}" src="${url}">`);
    });
  }
  const missing = frames.length - result.shown.length;
  const them = missing === 1 ? "it" : "them";
  if (result.failed) lines.push(`The frames of the visual check could not be published here. ${where} them.`);
  else if (!frames.length) lines.push("The visual check passed and recorded no frames.");
  else if (missing && result.shown.length === MAX_SHOWN) lines.push(`${missing} more not shown here. ${where} ${them}.`);
  else if (missing) lines.push(`${missing} ${missing === 1 ? "frame is" : "frames are"} not shown here: no capture record proves ${missing === 1 ? "it was" : "they were"} taken from test data. ${where} ${them}.`);
  return [START, "## Screenshots", ...lines, END].join("\n\n");
}

/** One stable section; every other byte of the description stays. */
export function withFrameSection(body: string, section: string): string {
  const start = body.indexOf(START), end = body.indexOf(END);
  if (start !== body.lastIndexOf(START) || end !== body.lastIndexOf(END) || (start < 0) !== (end < 0) || end < start)
    throw new Error("the pull request holds broken screenshot markers");
  return start < 0 ? body + (body ? "\n\n" : "") + section : body.slice(0, start) + section + body.slice(end + END.length);
}

/** A stage compares its own edit of the description; screenshots that arrive
    in the same moment are no difference it may fail on. */
export function withoutFrameSection(body: string | undefined): string | undefined {
  const start = body?.indexOf(START) ?? -1, end = body?.indexOf(END) ?? -1;
  return start < 0 || end < start ? body : body!.slice(0, start).replace(/\n\n$/, "") + body!.slice(end + END.length);
}

/* ── Which lanes have something to show ─────────────────────────────────── */

const headOf = (pipeline: Pipeline) => pipeline.publishedCommit ?? pipeline.lastPassedCommit;

/** The last passing visual check. With a critic in the lane only its passes
    count; without one, a stage that reported frames made the check. */
export function finalVisualPass(pipeline: Pipeline) {
  const critic = pipeline.stages.some(stage => stage.effectiveRole.roleId === "visual-critic");
  const last = pipeline.runs.flatMap(run => run.attempts.map(attempt => ({ stageId: run.stageId, attempt })))
    .filter(({ attempt }) => !attempt.historical && attempt.state === "passed" && attempt.verdict?.status === "pass" && attempt.completedAt
      && (critic ? attempt.effectiveRole.roleId === "visual-critic" : Boolean(attempt.verdict.frames)))
    .sort((a, b) => b.attempt.completedAt!.localeCompare(a.attempt.completedAt!) || b.attempt.n - a.attempt.n)[0];
  if (!last) return null;
  const { stageId, attempt } = last;
  return { key: `${stageId}:${attempt.n}:${attempt.completedAt}`, at: attempt.completedAt!, frames: attempt.verdict!.frames ?? [],
    head: attempt.reviewHeadSha ?? attempt.reviewedHead ?? attempt.report?.provenance.head ?? headOf(pipeline) };
}
type VisualPass = NonNullable<ReturnType<typeof finalVisualPass>>;

function targetOf(pipeline: Pipeline) {
  const delivery = pipeline.delivery?.target;
  const push = githubRepositoryOfRemote(delivery?.remote), pull = deliveryPullRequestRepository(delivery);
  if (!push || !pull || delivery?.pr === undefined || pipeline.publication === "internal") return null;
  const canonical = canonicalRepository();
  return { push: canonical(push), pull: canonical(pull), number: delivery.pr, ssh: /^(?:ssh:\/\/|git@)/i.test(delivery.remote) };
}
type Target = NonNullable<ReturnType<typeof targetOf>>;

/** An edit of the description restarts the checks that read it, so a pull
    request on its way to the base branch is left alone until it lands. A stage
    being settled edits the description itself. A lane that publishes after its
    last review can hold a newer accepted commit than its early draft shows; the
    section waits until the pull request has that commit. */
function mustWait(pipeline: Pipeline, now: number): boolean {
  if (pipeline.cursor?.state === "committing") return true;
  if (pipeline.publishAfterReview && pipeline.state !== "completed" && pipeline.publishedCommit !== pipeline.lastPassedCommit) return true;
  const merge = pipeline.merge?.state;
  if (merge) return merge === "refreshing" || PIPELINE_MERGE_LIVE_STATES.has(merge);
  if (pipeline.state !== "completed") return false;
  const finished = Math.max(...pipeline.runs.flatMap(run => run.attempts).map(attempt => Date.parse(attempt.completedAt ?? "") || 0));
  return now - finished < ENROLMENT_MS;
}

/* ── Delivery state ─────────────────────────────────────────────────────── */

const deliverySchema = z.object({
  pass: z.string(), at: z.string(), head: z.string(), tries: z.number().int().nonnegative(),
  nextAt: z.number().optional(), result: resultSchema.optional(),
  /** The lane head the section was last settled for; also set on giving up. */
  settled: z.string().optional(),
});
type Delivery = z.infer<typeof deliverySchema>;
const storeSchema = z.object({ version: z.literal(1), since: z.string(), lanes: z.record(z.string(), deliverySchema) });
const storeFile = () => statePath("pull-request-frames.json");

async function readStore(ports: FramePorts): Promise<z.infer<typeof storeSchema>> {
  // Checks that passed before the first sweep keep their pull requests as they are.
  const fresh = { version: 1 as const, since: new Date(ports.now()).toISOString(), lanes: {} };
  try { return storeSchema.parse(JSON.parse(await fs.readFile(storeFile(), "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") ports.log?.("[pr frames] unreadable state; starting over", error);
    writeJsonDurably(storeFile(), fresh);
    return fresh;
  }
}

/** Unchanged rows keep their identity in the shared list, so the attempts of
    a lane are read once per change. */
const scanned = new WeakSet<Pipeline>();

export async function sweepPullRequestFrames(ports: FramePorts): Promise<void> {
  const store = await readStore(ports);
  const save = () => writeJsonDurably(storeFile(), store);
  const now = ports.now();
  const rows = ports.loadPipelines();
  const known = new Set<string>(), due: { pipeline: Pipeline; target: Target; delivery: Delivery }[] = [];
  const newest = new Map<string, string>();
  let changed = false;
  for (const pipeline of rows) {
    known.add(pipeline.id);
    if (!scanned.has(pipeline)) {
      scanned.add(pipeline);
      const pass = finalVisualPass(pipeline);
      if (pass && pass.at >= store.since && store.lanes[pipeline.id]?.pass !== pass.key) {
        store.lanes[pipeline.id] = { pass: pass.key, at: pass.at, head: pass.head, tries: 0 };
        changed = true;
      }
    }
    const delivery = store.lanes[pipeline.id];
    const target = delivery && targetOf(pipeline);
    if (!target) continue;
    const pull = `${target.pull}#${target.number}`;
    if ((newest.get(pull) ?? "") < delivery.at) newest.set(pull, delivery.at);
    // Settled images are relabelled once each time the lane leaves the checked head or returns to it.
    const moved = Boolean(delivery.result?.commit) && delivery.settled !== undefined
      && (delivery.settled === delivery.head) !== (headOf(pipeline) === delivery.head);
    if ((delivery.settled === undefined || moved) && (delivery.nextAt ?? 0) <= now && !mustWait(pipeline, now)) due.push({ pipeline, target, delivery });
  }
  for (const id of Object.keys(store.lanes)) if (!known.has(id)) { delete store.lanes[id]; changed = true; }
  if (changed) save();
  // A later lane on the same pull request owns its section.
  const current = due.filter(({ target, delivery }) => newest.get(`${target.pull}#${target.number}`) === delivery.at)
    .sort((a, b) => (a.delivery.nextAt ?? 0) - (b.delivery.nextAt ?? 0) || a.pipeline.id.localeCompare(b.pipeline.id));
  for (const { pipeline, target, delivery } of current.slice(0, LANES_PER_SWEEP)) await deliver(pipeline, target, delivery, ports, save);
}

/** One bounded step. It settles only after a later read finds the section in
    place, which also repairs an edit lost to a concurrent writer. */
async function deliver(pipeline: Pipeline, target: Target, delivery: Delivery, ports: FramePorts, save: () => void): Promise<void> {
  const live = () => ports.loadPipelines().find(row => row.id === pipeline.id);
  const pass = finalVisualPass(pipeline);
  if (!pass || pass.key !== delivery.pass) return;
  if (delivery.settled !== undefined) { delete delivery.settled; delivery.tries = 0; }
  /** Schedule the next try; false when none is left. */
  const again = () => {
    const wait = RETRY_WAITS[delivery.tries++];
    if (wait === undefined) return false;
    delivery.nextAt = ports.now() + wait;
    return true;
  };
  if (!delivery.result) {
    try {
      delivery.result = pass.frames.length ? await publishImages(pipeline, pass, target, ports) : { shown: [] };
    } catch (error) {
      ports.log?.(`[pr frames] ${pipeline.id}: publishing the images failed`, error);
      if (again()) { save(); return; }
      delivery.result = { shown: [], failed: true };
    }
    delivery.tries = 0;
    delete delivery.nextAt;
    save();
  }
  const settle = () => { delivery.settled = headOf(pipeline); delete delivery.nextAt; };
  try {
    const section = frameSection(pass.frames, delivery.result, target.push, delivery.head, headOf(pipeline) !== delivery.head);
    const { inspectPullRequestText } = await import("./stagePullRequest");
    if (!(await inspectPullRequestText("body", section)).ok) throw new Error("the section did not pass the publication check");
    const view = JSON.parse(await ports.run(["pr", "view", String(target.number), "--repo", target.pull, "--json", "number,state,body,autoMergeRequest"])) as
      { number?: unknown; state?: unknown; body?: unknown; autoMergeRequest?: unknown };
    if (view.number !== target.number || typeof view.body !== "string") throw new Error("the pull request could not be read");
    const body = withFrameSection(view.body, section);
    if (body === view.body) settle();
    else if (view.state === "OPEN" && view.autoMergeRequest) {
      if (ports.now() - Date.parse(delivery.at) > NATIVE_AUTO_MERGE_LIMIT_MS) settle();
      else delivery.nextAt = ports.now() + 15 * MINUTE;
    } else {
      if (body.length > MAX_BODY) throw new Error("the description has no room for the screenshots");
      const row = live();
      if (!row || mustWait(row, ports.now()) || finalVisualPass(row)?.key !== delivery.pass) return;
      await editBody(target, body, ports);
      if (!again()) settle();
    }
  } catch (error) {
    ports.log?.(`[pr frames] ${pipeline.id}: updating the pull request failed`, error);
    if (!again()) settle();
  }
  save();
}

async function editBody(target: Target, body: string, ports: FramePorts): Promise<void> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pr-frames-"));
  try {
    const file = path.join(directory, "body.md");
    await fs.writeFile(file, body, { mode: 0o600 });
    const written = await ports.exec("gh", ["api", "-X", "PATCH", `repos/${target.pull}/pulls/${target.number}`, "-F", `body=@${file}`],
      directory, engineForgeWriteEnv(), { timeoutMs: 30_000 });
    if (written.code !== 0) throw new Error("the forge refused the description");
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

/* ── The images ─────────────────────────────────────────────────────────── */

/**
 * Put the images on GitHub as one parentless commit under a ref outside
 * `refs/heads` and `refs/tags`. GitHub serves its files by commit id, while
 * no branch list, clone, workflow or pull request diff includes it.
 */
async function publishImages(pipeline: Pipeline, pass: VisualPass, target: Target, ports: FramePorts): Promise<Result> {
  if (!/^[\w-]+$/.test(pipeline.id)) throw new Error("unusable lane id");
  const clean = { GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_OBJECT_DIRECTORY: undefined,
    GIT_COMMON_DIR: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined, GIT_NO_REPLACE_OBJECTS: "1" };
  const git = async (cwd: string, args: string[], env?: Partial<NodeJS.ProcessEnv>, timeoutMs = 15_000) => {
    const result = await ports.exec("git", args, cwd, { ...env, ...clean }, { timeoutMs });
    if (result.code !== 0) throw new Error(`git ${args.includes("push") ? "push" : args[0]} failed`);
    return result.stdout;
  };
  const visibility = async (repository: string) => {
    const answer = (await ports.run(["api", `repos/${repository}`, "--jq", ".visibility"])).trim();
    if (!["public", "internal", "private"].includes(answer)) throw new Error("the repository's visibility could not be read");
    return answer;
  };
  const host = await visibility(target.push);
  const everyFrame = host === "private" && (target.pull === target.push || await visibility(target.pull) === "private");
  const evidence = path.join(await fs.realpath(statePath("evidence")).catch(() => statePath("evidence")), pipeline.id);
  // Every frame of a private repository may be shown. Anywhere else a frame needs its capture record.
  const proven = everyFrame ? null : SHA.test(pipeline.baseRef ?? "") && SHA.test(pass.head)
    ? await provenFrames({ evidence, base: pipeline.baseRef, head: pass.head, startedAt: pipeline.createdAt, checkedAt: pass.at,
      git: args => git(pipeline.repoDir, args) }) : new Set<string>();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pr-frames-"));
  try {
    const shown: number[] = [], copies: string[] = [], blobs: string[] = [];
    let total = 0;
    for (const [position, frame] of pass.frames.entries()) {
      if (shown.length === MAX_SHOWN || (proven && !proven.has(frame.sha256))) continue;
      const source = path.join(evidence, frame.path);
      const media = await copyMedia(source, directory, async file => {
        // No link may lead out of this lane's evidence.
        if (await fs.realpath(file) !== file) throw new Error("not a plain file");
        return file;
      }).catch(() => null);
      if (!media || media.id !== frame.sha256 || total + media.bytes > MAX_SET_BYTES) continue;
      const bytes = await fs.readFile(path.join(directory, mediaFilename(media)));
      if (createHash("sha256").update(bytes).digest("hex") !== frame.sha256) throw new Error("a frame changed while it was copied");
      total += media.bytes;
      shown.push(position);
      copies.push(mediaFilename(media));
      blobs.push(createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex"));
    }
    if (!shown.length) return { shown };
    await git(directory, ["init", "--quiet", "--object-format=sha1"]);
    const stored = (await git(directory, ["hash-object", "-w", "--no-filters", "--", ...copies])).trim().split("\n");
    if (stored.join() !== blobs.join()) throw new Error("a frame changed while it was stored");
    const names = shown.map((position, index) => imageName(pass.frames[position]!, index));
    await git(directory, ["update-index", "--add", ...blobs.flatMap((blob, index) => ["--cacheinfo", `100644,${blob},${names[index]}`])]);
    const tree = (await git(directory, ["write-tree"])).trim();
    const commit = (await git(directory, ["commit-tree", tree, "-m", `Visual check of PR #${target.number}\n\n${DELEGATUS_COAUTHOR}`],
      { ...controllerCommitIdentityEnv(), GIT_AUTHOR_DATE: pass.at, GIT_COMMITTER_DATE: pass.at })).trim();
    if (!SHA.test(commit)) throw new Error("git wrote no commit");
    const remote = target.ssh ? `ssh://${["git", "github.com"].join("@")}/${target.push}.git` : `https://github.com/${target.push}.git`;
    // The ref belongs to this lane alone, so a newer check replaces its images.
    const ref = `refs/delegatus/pr-frames/${target.number}-${createHash("sha256").update(pipeline.id).digest("hex").slice(0, 16)}`;
    await git(directory, ["-c", "core.hooksPath=/dev/null", "push", "--quiet", "--force", "--", remote, `${commit}:${ref}`], engineForgeWriteEnv(), 45_000);
    if (host !== "public") return { commit, shown, signedIn: true };
    // The description must never link an image a reader, or the tracker audit, cannot load.
    const load = ports.fetch ?? (url => fetch(url, { signal: AbortSignal.timeout(20_000) }));
    for (const [index, name] of names.entries()) {
      const response = await load(`https://raw.githubusercontent.com/${target.push}/${commit}/${name}`);
      const digest = createHash("sha256").update(new Uint8Array(await response.arrayBuffer())).digest("hex");
      if (!response.ok || digest !== pass.frames[shown[index]!]!.sha256) throw new Error("GitHub does not serve the images yet");
    }
    return { commit, shown };
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
