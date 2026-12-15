import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { constants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { restoreStageGitGuard } from "@/lib/git/stageAttemptGuard";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";
import { materialKey, materialReceiptPath } from "./materialReceipts";
import { MAX_RECEIPT_BYTES, witnessed, type MaterialReceipt } from "./materialWitness";
import { pictureStamp } from "@/lib/reportMedia/lookup";
import { statePath } from "@/lib/configDir";
import { readWorktreeProvenance } from "@/lib/pipelines/worktreeProvenance";
import { projectIdentityFromRepositoryRoot, repositoryGitDirectories } from "@/lib/projects/identity";
import type { Pipeline } from "@/lib/pipelines/types";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import type { ExecPort, ExecResult } from "@/lib/workflows/provision";
import { commitId, isMaterialSource, laneId, publicDefaultBranch, publicDeliveryBranch, publicLaneBranch, sourceForDigest, type MaterialReach, type MaterialSource } from "./materialSource";

type Lane = Pick<Pipeline, "id" | "worktreeDir" | "repoDir" | "branch" | "project" | "createdAt">;
export type Capture = (resolved: string, stat: Stats, digest: string, retain?: (receipt: MaterialReceipt) => void,
  bind?: (expectedKey: string) => boolean) => Promise<MaterialSource>;
const unknown: Capture = async () => ({ kind: "unknown" });

/** No Git calls under the publication or report locks. All observations for
 * one set share a deadline. Neither path arguments nor client refs reach Git. */
const localGit: ExecPort = (command, args, cwd, env, options) => new Promise<ExecResult>(resolve => {
  execFile(command, args, { cwd, env: env && { ...env, NODE_ENV: env.NODE_ENV ?? process.env.NODE_ENV }, encoding: "utf8", signal: options?.signal,
    timeout: options?.timeoutMs, killSignal: "SIGKILL", maxBuffer: options?.maxOutputBytes },
    (error, stdout, stderr) => resolve({
      code: error ? typeof error.code === "number" ? error.code : null : 0, stdout, stderr,
    }));
});

function reader(run: ExecPort = localGit, signal?: AbortSignal) {
  // Start with an empty environment. Inherited Git overrides can redirect
  // a read to a different repository, index or object database.
  const env = { PATH: process.env.PATH, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
    GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: os.devNull };
  const until = performance.now() + 2000;
  const git = async (cwd: string, ...args: string[]) => {
    const timeoutMs = Math.floor(until - performance.now());
    if (timeoutMs < 1 || signal?.aborted) throw new Error("material observation expired");
    const result = await run("git", ["-c", "core.fsmonitor=false", "-c", "advice.graftFileDeprecated=false", ...args], cwd, env,
      { signal, timeoutMs, maxOutputBytes: 64 * 1024 });
    if (signal?.aborted || performance.now() > until) throw new Error("material observation expired");
    return result;
  };
  return Object.assign(git, { until });
}
type Git = ReturnType<typeof reader>;

function sameLane(observed: Lane, current: Lane | null) {
  return current !== null && current.id === observed.id && current.project === observed.project && current.repoDir === observed.repoDir
    && current.branch === observed.branch && current.worktreeDir === observed.worktreeDir && current.createdAt === observed.createdAt;
}

function registered(lane: Lane) {
  const directories = repositoryGitDirectories(lane.repoDir);
  if (!directories || projectIdentityFromRepositoryRoot(lane.repoDir)?.project !== lane.project) return null;
  const owner = readWorktreeProvenance(lane.worktreeDir, { commonDir: directories.commonDir });
  return owner?.creator === "pipeline" && owner.id === lane.id ? owner : null;
}

type PipelineStore = typeof import("@/lib/pipelines/store");

/** Compare the actual Git branch with a live delivery lease, including its
 * epoch. A safe-looking foreign branch alone grants no authority. */
export function authorizedBranch(lane: Pipeline, branch: string,
  store: Pick<PipelineStore, "pipelineDeliveryLookup" | "deliveryOwnerError">) {
  if (branch === lane.branch && publicLaneBranch(branch, lane.id)) return true;
  const claim = lane.delivery;
  if (!claim || claim.ownerId !== lane.id || !publicDeliveryBranch(branch)
    || claim.target.branch !== "refs/heads/" + branch) return false;
  const owner = store.pipelineDeliveryLookup({ ...claim.target, active: true });
  return !!owner?.delivery && sameLane(lane, owner) && owner.delivery.target.remote === claim.target.remote
    && owner.delivery.target.branch === claim.target.branch && owner.delivery.target.repository === claim.target.repository
    && !store.deliveryOwnerError(lane, owner) && !store.deliveryOwnerError(owner, owner);
}

function owned(lane: Lane, file: string) {
  return path.resolve(file) === file && [lane.worktreeDir, statePath("evidence", lane.id)]
    .some(root => file.startsWith(path.resolve(root) + path.sep));
}

function writerId(stage: string, round: number, conversation: string, launch: string) {
  return createHash("sha256").update(JSON.stringify([stage, round, conversation, launch])).digest("hex");
}

function activeWriter(lane: Pipeline) {
  if (lane.state !== "running") return;
  const writers = lane.runs.flatMap(run => run.attempts.flatMap(attempt =>
    !attempt.historical && !attempt.suspension && attempt.state === "running" && !attempt.completedAt && attempt.conversationId && attempt.launchId
      ? [{ launch: attempt.launchId, id: writerId(run.stageId, attempt.n, attempt.conversationId, attempt.launchId) }] : []));
  return writers.length === 1 ? writers[0] : undefined;
}

async function observe(lane: Pipeline, store: PipelineStore, git: Git) {
  const registration = registered(lane);
  const writer = activeWriter(lane);
  if (!registration || !writer || lane.closedAt || process.cwd() !== lane.worktreeDir) return;
  const guard = await restoreStageGitGuard(writer.launch, lane.worktreeDir, (_cmd, args, cwd) => git(cwd, ...args));
  if (!guard.LLV_STAGE_GIT_RECEIPT || guard.LLV_STAGE_GIT_RECEIPT !== process.env.LLV_STAGE_GIT_RECEIPT
    || guard.LLV_STAGE_GIT_WORKTREE !== process.env.LLV_STAGE_GIT_WORKTREE) return;
  const status = await git(lane.worktreeDir, "status", "--porcelain=v2", "--branch", "--no-ahead-behind",
    "--untracked-files=normal", "--ignore-submodules=none");
  const lines = status.stdout.trimEnd().split("\n");
  const revision = lines[0]?.match(/^# branch\.oid ([a-f0-9]+)$/)?.[1];
  const branch = lines[1]?.match(/^# branch\.head (.+)$/)?.[1];
  if (status.code !== 0 || status.stderr || !revision || !commitId.test(revision) || !branch) return;
  const current = store.findPipelineRecord(lane.id);
  if (!current || current.closedAt || !sameLane(lane, current) || !authorizedBranch(current, branch, store)
    || registered(current)?.createdAt !== registration.createdAt) return;
  if (activeWriter(current)?.id !== writer.id) return;
  return { branch, revision, writer: writer.id, tree: lines.some(line => !line.startsWith("# ")) ? "dirty" as const : "clean" as const,
    epoch: current.delivery?.epoch, registration: registration.createdAt, status: status.stdout };
}

/** Only a registered stage can launch an evidence driver. Expose a
 * comparison value, never a signer accepting an arbitrary byte callback. */
export async function beginMaterialBuild(id: string) {
  if (!laneId.test(id) || !process.env.LLV_STAGE_GIT_RECEIPT) return;
  return withViewerOperation("pipelines.evidence", async () => {
    const store = await import("@/lib/pipelines/store");
    const lane = store.findPipelineRecord(id);
    if (!lane) return;
    return observe(lane, store, reader());
  }).catch(() => undefined);
}

async function readWitness(key: string, receivedAt?: number): Promise<MaterialReceipt | undefined> {
  const handle = await fs.open(materialReceiptPath(key), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > MAX_RECEIPT_BYTES || (receivedAt !== undefined && info.ctimeMs > receivedAt)) return;
    const buffer = Buffer.alloc(MAX_RECEIPT_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) return;
    let receipt: MaterialReceipt;
    try { receipt = JSON.parse(buffer.toString("utf8", 0, bytesRead)); }
    catch { return; }
    if (witnessed(receipt) && receipt.key === key) return receipt;
  } finally { await handle.close(); }
}

// Only this module publishes receipts. Each of 256 shards holds at most
// 256 complete keys. At capacity the oldest receipt leaves first.
async function storeMaterialReceipt(receipt: MaterialReceipt, current: () => boolean) {
  const encoded = JSON.stringify(receipt);
  if (Buffer.byteLength(encoded) > MAX_RECEIPT_BYTES || !witnessed(receipt)) throw new Error("invalid material witness");
  const target = materialReceiptPath(receipt.key);
  const dir = path.dirname(target);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await withFileTransactionAsync(path.join(dir, "owner"), "report media is busy", async () => {
    const names = (await fs.readdir(dir)).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
    // A legacy unsigned entry must not suppress a new signed observation.
    const replacing = names.includes(path.basename(target));
    if (replacing) {
      const prior = await readWitness(receipt.key);
      if (prior) {
        if (!current()) throw new Error("evidence owner changed");
        if (prior.signature !== receipt.signature) throw new Error("conflicting material witness");
        return;
      }
    }
    const pending = path.join(dir, "receipt.next");
    await fs.rm(pending, { force: true });
    try {
      await fs.writeFile(pending, encoded, { flag: "wx", mode: 0o600, flush: true });
      const entries = replacing || names.length < 256 ? [] : await Promise.all(names.map(async name =>
        ({ name, at: (await fs.stat(path.join(dir, name))).mtimeMs })));
      if (!current()) throw new Error("evidence owner changed");
      entries.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
      for (const entry of entries.slice(0, Math.max(0, entries.length - 255))) await fs.unlink(path.join(dir, entry.name));
      if (entries.length && !current()) throw new Error("evidence owner changed");
      await fs.rename(pending, target);
    } finally { await fs.rm(pending, { force: true }); }
  }, { waitMs: 2000, label: "pipelines.evidence" });
}

/** Called by the owner after a separate witness has captured and signed
 * the output. No fd 3 observation can authorize this path. */
export async function acceptMaterialReceipt(file: string, input: MaterialReceipt) {
  const receipt = structuredClone(input);
  if (!witnessed(receipt)) throw new Error("invalid material witness");
  const { source, stamp } = receipt;
  const id = source.lane;
  const before = await beginMaterialBuild(id);
  if (!before || before.writer !== receipt.writer || before.revision !== source.revision
    || before.registration !== receipt.registration || (before.epoch ?? null) !== receipt.epoch
    || before.branch !== source.branch || before.tree !== source.tree) throw new Error("unverified evidence launch");
  const store = await import("@/lib/pipelines/store");
  const lane = store.findPipelineRecord(id);
  if (!lane || activeWriter(lane)?.id !== before.writer || !owned(lane, file)
    || materialKey(lane, file, stamp, source.digest) !== receipt.key || await fs.realpath(file) !== file)
    throw new Error("invalid material binding");
  const current = () => {
    const owner = store.findPipelineRecord(id);
    return !!owner && !owner.closedAt && sameLane(lane, owner) && activeWriter(owner)?.id === before.writer
      && owner.delivery?.epoch === before.epoch && registered(owner)?.createdAt === before.registration
      && authorizedBranch(owner, before.branch, store);
  };
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > 64 * 1024 * 1024 || pictureStamp(stat) !== stamp)
      throw new Error("invalid material file");
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false, end: stat.size - 1 })) hash.update(chunk);
    if (hash.digest("hex") !== source.digest || pictureStamp(await handle.stat()) !== stamp
      || pictureStamp(await fs.lstat(file)) !== stamp || JSON.stringify(await beginMaterialBuild(id)) !== JSON.stringify(before))
      throw new Error("evidence owner or build changed");
    await storeMaterialReceipt(receipt, current);
  } finally { await handle.close(); }
}

/** Stage-side collection has only its assigned evidence directory and Git
 * guard. It never needs a pipeline store, and issues no checkout receipts. */
export async function produceMaterials(driver: string, filter: string) {
  const root = process.env.LLV_EVIDENCE_DIR;
  const receipt = process.env.LLV_STAGE_GIT_RECEIPT;
  const cwd = process.cwd();
  if (!root || !path.isAbsolute(root) || !laneId.test(path.basename(root)) || await fs.realpath(root) !== root
    || !receipt || !path.isAbsolute(receipt) || process.env.LLV_STAGE_GIT_WORKTREE !== cwd)
    throw new Error("missing stage evidence context");
  const observeStage = async () => {
    const git = reader();
    const dir = await git(cwd, "rev-parse", "--absolute-git-dir");
    if (dir.code !== 0 || !path.isAbsolute(dir.stdout.trim())) throw new Error("missing stage checkout");
    const owner = path.join(dir.stdout.trim(), "delegatus-stage-owner");
    if (await fs.readFile(path.join(receipt, "owner"), "utf8") !== owner || await fs.readFile(owner, "utf8") !== receipt)
      throw new Error("evidence owner changed");
    const status = await git(cwd, "status", "--porcelain=v2", "--branch", "--no-ahead-behind",
      "--untracked-files=normal", "--ignore-submodules=none");
    const lines = status.stdout.trimEnd().split("\n");
    const head = lines[0]?.match(/^# branch\.oid ([a-f0-9]+)$/)?.[1];
    if (status.code !== 0 || status.stderr || !head || !commitId.test(head) || lines.some(line => !line.startsWith("# ")))
      throw new Error("unverified evidence revision");
    return { head, status: status.stdout };
  };
  const before = await observeStage();
  const { runPinnedDriver } = await import("./pinnedDriver");
  const outputs = await runPinnedDriver(driver, filter, before.head, root);
  if (JSON.stringify(await observeStage()) !== JSON.stringify(before)) throw new Error("evidence owner or build changed");
  return outputs.map(row => row.file);
}

/** Intake looks up one server receipt. No Git commands run per completed
 * chat message. Descriptor identity is a replay fence, never source proof. */
export async function materialCapture(id?: string, receivedAt?: number): Promise<Capture> {
  if (!id || !laneId.test(id)) return unknown;
  try {
    const { findPipelineRecord } = await import("@/lib/pipelines/store");
    const lane = findPipelineRecord(id);
    if (!lane) return unknown;
    return async (file, stat, digest, retain, bind): Promise<MaterialSource> => {
      if (!owned(lane, file)) return { kind: "external" };
      const fallback: MaterialSource = { kind: "unknown", lane: id };
      if (stat.nlink !== 1) return fallback;
      const key = materialKey(lane, file, pictureStamp(stat), digest);
      // Bind the admitted descriptor before consulting any witness document.
      if (bind && !bind(key)) return fallback;
      try {
        const receipt = await readWitness(key, receivedAt);
        if (!receipt) return fallback;
        const source = sourceForDigest(receipt.source, digest);
        const current = findPipelineRecord(id);
        if (!current || !sameLane(lane, current)) return fallback;
        const knownWriter = current.runs.some(run => run.attempts.some(attempt => attempt.launchId && attempt.conversationId
          && writerId(run.stageId, attempt.n, attempt.conversationId, attempt.launchId) === receipt.writer));
        if (!knownWriter || receipt.stamp !== pictureStamp(stat) || source?.kind !== "checkout" || source.lane !== id) return fallback;
        retain?.(receipt);
        return source;
      } catch { return fallback; }
    };
  } catch { return unknown; }
}

async function defaultTip(git: Git, cwd: string) {
  const sym = await git(cwd, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD");
  const ref = sym.stdout.trimEnd();
  const branch = /^refs\/remotes\/origin\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,47})$/.exec(ref)?.[1];
  if (sym.code !== 0 || !publicDefaultBranch(branch)) return null;
  const answer = await git(cwd, "rev-parse", "--verify", ref + "^{commit}");
  const tip = answer.stdout.trimEnd();
  return answer.code === 0 && commitId.test(tip) ? { branch, tip } : null;
}

/** Exact ancestry against the observed local origin default. No fetch,
 * guessed main, delivery target, PR state, squash or patch equivalence. */
export async function materialReach(repoDir: string, revisions: readonly string[], signal?: AbortSignal, exec?: ExecPort): Promise<Record<string, MaterialReach>> {
  const result: Record<string, MaterialReach> = {};
  const unique = [...new Set(revisions.filter(id => commitId.test(id)))];
  if (!unique.length || unique.length > 240) return result;
  try {
    const git = reader(exec, signal);
    const before = await defaultTip(git, repoDir);
    if (!before) return result;
    const shallow = await git(repoDir, "rev-parse", "--is-shallow-repository");
    // Four live children at most. All batches share the observation's
    // original deadline and one pinned default tip.
    for (let at = 0; at < unique.length; at += 4) {
      await Promise.all(unique.slice(at, at + 4).map(async sha => {
        const answer = await git(repoDir, "merge-base", "--is-ancestor", sha, before.tip);
        if (answer.stderr) return;
        if (answer.code === 0 || (answer.code === 1 && shallow.code === 0 && shallow.stdout.trim() === "false"))
          result[sha] = { ...before, contains: answer.code === 0 };
      }));
    }
    const after = await defaultTip(git, repoDir);
    if (!after || after.branch !== before.branch || after.tip !== before.tip) return {};
    return result;
  } catch { return {}; }
}

/** Only server-stored local items choose a repository or commit. */
export async function reachForMaterials(sources: readonly (MaterialSource | undefined)[], project: string, signal?: AbortSignal): Promise<Record<string, MaterialReach>> {
  const items = sources.filter(item => isMaterialSource(item) && item.kind === "checkout");
  if (!items.length) return {};
  try {
    const { findPipelineRecord } = await import("@/lib/pipelines/store");
    const first = items[0]!;
    if (first?.kind !== "checkout") return {};
    const lane = findPipelineRecord(first.lane);
    if (!lane || lane.project !== project || projectIdentityFromRepositoryRoot(lane.repoDir)?.project !== project) return {};
    const revisions = items.flatMap(item => item?.kind === "checkout" && item.lane === lane.id ? [item.revision] : []);
    const result = await withViewerOperation("pipelines.evidence", () => materialReach(lane.repoDir, revisions, signal));
    return sameLane(lane, findPipelineRecord(lane.id))
      && projectIdentityFromRepositoryRoot(lane.repoDir)?.project === project ? result : {};
  } catch { return {}; }
}
